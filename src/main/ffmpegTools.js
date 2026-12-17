const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let heicConvert = null;
try {
  heicConvert = require('heic-convert');
} catch {
  heicConvert = null;
}

function resolveBinary(name, fallbackPaths) {
  const envKey = name.toUpperCase() + '_PATH';
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) {
    return process.env[envKey];
  }
  for (const candidate of fallbackPaths) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

const FFMPEG_BIN = resolveBinary('ffmpeg', [
  process.resourcesPath ? path.join(process.resourcesPath, 'vendor', 'ffmpeg', 'ffmpeg.exe') : null,
  path.join(__dirname, '..', '..', 'vendor', 'ffmpeg', 'ffmpeg.exe'),
  'C:\\ffmpeg\\bin\\ffmpeg.exe'
]);

const FFPROBE_BIN = resolveBinary('ffprobe', [
  process.resourcesPath ? path.join(process.resourcesPath, 'vendor', 'ffmpeg', 'ffprobe.exe') : null,
  path.join(__dirname, '..', '..', 'vendor', 'ffmpeg', 'ffprobe.exe'),
  'C:\\ffmpeg\\bin\\ffprobe.exe'
]);

function execFileBuffer(bin, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stderr ? stderr.toString('utf8') : err.message;
          reject(new Error(`${path.basename(bin)} failed: ${msg}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function execFileText(bin, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr || err.message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function probeMedia(filePath) {
  const raw = await execFileText(FFPROBE_BIN, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath
  ]);
  return JSON.parse(raw);
}

function parseFrameRate(rateStr) {
  if (!rateStr || rateStr === '0/0') return null;
  const [num, den] = rateStr.split('/').map(Number);
  if (!den) return num || null;
  return Math.round((num / den) * 100) / 100;
}

function extractRotation(stream) {
  if (!stream) return 0;
  if (stream.tags && stream.tags.rotate) {
    const r = Number(stream.tags.rotate);
    if (!Number.isNaN(r)) return ((r % 360) + 360) % 360;
  }
  const sideData = stream.side_data_list || [];
  for (const sd of sideData) {
    if (typeof sd.rotation === 'number') {
      return ((sd.rotation % 360) + 360) % 360;
    }
  }
  return 0;
}

function summarizeProbe(probe, filePath) {
  const format = probe.format || {};
  const streams = probe.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const tags = { ...(format.tags || {}), ...(videoStream && videoStream.tags ? videoStream.tags : {}) };

  const sideData = (videoStream && videoStream.side_data_list) || [];
  const hasDolbyVision = sideData.some((sd) =>
    String(sd.side_data_type || '').toLowerCase().includes('dovi') ||
    String(sd.side_data_type || '').toLowerCase().includes('dolby vision')
  );
  const transfer = videoStream ? (videoStream.color_transfer || '') : '';
  const primaries = videoStream ? (videoStream.color_primaries || '') : '';
  const isHdr = hasDolbyVision || ['arib-std-b67', 'smpte2084'].includes(transfer.toLowerCase());

  const rotation = extractRotation(videoStream);
  const rawW = videoStream ? videoStream.width : null;
  const rawH = videoStream ? videoStream.height : null;
  const swapped = rotation === 90 || rotation === 270;

  let hdrLabel = null;
  if (hasDolbyVision) hdrLabel = 'Dolby Vision';
  else if (transfer.toLowerCase() === 'arib-std-b67') hdrLabel = 'HLG HDR';
  else if (transfer.toLowerCase() === 'smpte2084') hdrLabel = 'HDR10';

  const contentIdentifier =
    tags['com.apple.quicktime.content.identifier'] ||
    tags['ContentIdentifier'] ||
    tags['content_identifier'] ||
    null;

  return {
    filePath,
    formatName: format.format_name || null,
    formatLongName: format.format_long_name || null,
    duration: format.duration ? Number(format.duration) : null,
    bitRate: format.bit_rate ? Number(format.bit_rate) : null,
    sizeBytes: format.size ? Number(format.size) : null,
    width: swapped ? rawH : rawW,
    height: swapped ? rawW : rawH,
    codedWidth: rawW,
    codedHeight: rawH,
    rotation,
    videoCodec: videoStream ? videoStream.codec_name : null,
    videoCodecLong: videoStream ? videoStream.codec_long_name : null,
    profile: videoStream ? videoStream.profile : null,
    pixFmt: videoStream ? videoStream.pix_fmt : null,
    fps: videoStream ? parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate) : null,
    colorPrimaries: primaries || null,
    colorTransfer: transfer || null,
    colorSpace: videoStream ? videoStream.color_space || null : null,
    isHdr,
    hdrLabel,
    audioCodec: audioStream ? audioStream.codec_name : null,
    audioChannels: audioStream ? audioStream.channels : null,
    audioSampleRate: audioStream ? Number(audioStream.sample_rate) : null,
    cameraMake: tags['com.apple.quicktime.make'] || tags.make || tags.Make || null,
    cameraModel: tags['com.apple.quicktime.model'] || tags.model || tags.Model || null,
    creationTime: tags['com.apple.quicktime.creationdate'] || tags.creation_time || tags.DateTimeOriginal || null,
    contentIdentifier
  };
}

/**
 * Decodes HEIC / HEIF / TIFF / RAW-like still images to an in-memory PNG/JPEG buffer
 * without writing any converted file alongside the user's source files.
 */
async function decodeImageToBuffer(filePath, { maxDim = 0, format = 'png' } = {}) {
  const ext = path.extname(filePath).toLowerCase();

  try {
    const vfParts = [];
    if (maxDim > 0) {
      vfParts.push(`scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`);
    }
    const args = ['-v', 'error', '-i', filePath];
    if (vfParts.length > 0) {
      args.push('-vf', vfParts.join(','));
    }
    args.push('-frames:v', '1', '-f', 'image2pipe');
    if (format === 'jpeg' || format === 'jpg') {
      args.push('-vcodec', 'mjpeg', '-q:v', '3');
    } else if (format === 'webp') {
      args.push('-vcodec', 'libwebp', '-quality', '88');
    } else {
      args.push('-vcodec', 'png');
    }
    args.push('pipe:1');

    const buf = await execFileBuffer(FFMPEG_BIN, args, 25000);
    if (buf && buf.length > 64) {
      return {
        buffer: buf,
        mime: format === 'jpeg' || format === 'jpg'
          ? 'image/jpeg'
          : format === 'webp'
            ? 'image/webp'
            : 'image/png'
      };
    }
  } catch (ffmpegErr) {
    if ((ext === '.heic' || ext === '.heif') && heicConvert) {
      const inputBuffer = await fs.promises.readFile(filePath);
      const outFormat = format === 'jpeg' || format === 'jpg' ? 'JPEG' : 'PNG';
      const converted = await heicConvert({
        buffer: inputBuffer,
        format: outFormat,
        quality: 0.92
      });
      return {
        buffer: Buffer.from(converted),
        mime: outFormat === 'JPEG' ? 'image/jpeg' : 'image/png'
      };
    }
    throw ffmpegErr;
  }

  throw new Error(`Unable to decode image: ${filePath}`);
}

/**
 * Generates a small thumbnail JPEG in app-local cache (never in user's folder).
 */
async function generateThumbnail(filePath, mediaType, cacheDir, motionOffset = null) {
  const stat = await fs.promises.stat(filePath);
  const key = crypto
    .createHash('sha1')
    .update(`${filePath}|${stat.mtimeMs}|${stat.size}|${mediaType}`)
    .digest('hex');
  const thumbPath = path.join(cacheDir, `${key}.jpg`);

  if (fs.existsSync(thumbPath)) {
    return thumbPath;
  }

  await fs.promises.mkdir(cacheDir, { recursive: true });

  const vf = "scale='min(420,iw)':'min(420,ih)':force_original_aspect_ratio=decrease,format=yuvj420p";

  if (mediaType === 'video') {
    try {
      await execFileBuffer(FFMPEG_BIN, [
        '-y', '-v', 'error',
        '-ss', '0.5',
        '-i', filePath,
        '-frames:v', '1',
        '-vf', vf,
        '-q:v', '5',
        thumbPath
      ], 20000);
      if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
        return thumbPath;
      }
    } catch {
      // Fallback to frame 0 for ultra-short videos (<0.5s)
    }

    await execFileBuffer(FFMPEG_BIN, [
      '-y', '-v', 'error',
      '-i', filePath,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', '5',
      thumbPath
    ], 20000);
    return thumbPath;
  }

  // Photo or Live Photo still frame
  try {
    await execFileBuffer(FFMPEG_BIN, [
      '-y', '-v', 'error',
      '-i', filePath,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', '5',
      thumbPath
    ], 20000);
    if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
      return thumbPath;
    }
  } catch (err) {
    const ext = path.extname(filePath).toLowerCase();
    if ((ext === '.heic' || ext === '.heif') && heicConvert) {
      const decoded = await decodeImageToBuffer(filePath, { format: 'jpeg' });
      await fs.promises.writeFile(thumbPath, decoded.buffer);
      return thumbPath;
    }
    throw err;
  }

  return thumbPath;
}

/**
 * Checks whether a JPEG/HEIC file is an Android/Google/Samsung Motion Photo
 * and returns the byte offset where the embedded MP4 begins.
 */
async function detectMotionPhotoOffset(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (!['.jpg', '.jpeg', '.heic', '.heif'].includes(ext)) return null;

  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const stat = await fh.stat();
    if (stat.size < 4096 || stat.size > 80 * 1024 * 1024) return null;

    const headLen = Math.min(stat.size, 128 * 1024);
    const headBuf = Buffer.allocUnsafe(headLen);
    await fh.read(headBuf, 0, headLen, 0);
    const headText = headBuf.toString('latin1');

    // Classic Google Pixel XMP: GCamera:MicroVideoOffset="1234567"
    const microMatch = headText.match(/GCamera:MicroVideoOffset=["'](\d+)["']/);
    if (microMatch) {
      const offsetFromEnd = Number(microMatch[1]);
      if (offsetFromEnd > 1024 && offsetFromEnd < stat.size) {
        return stat.size - offsetFromEnd;
      }
    }

    // Modern Motion Photo (XMP Container:Directory Item:Semantic="MotionPhoto" ... Item:Length="...")
    const isMotionXmp =
      headText.includes('GCamera:MotionPhoto="1"') ||
      headText.includes("GCamera:MotionPhoto='1'") ||
      headText.includes('Semantic="MotionPhoto"') ||
      headText.includes("Semantic='MotionPhoto'");

    if (isMotionXmp) {
      // Find the embedded MP4 'ftyp' box directly in the file tail/body
      const mp4Sig = Buffer.from('ftypmp42');
      const isoSig = Buffer.from('ftypisom');
      const readLen = Math.min(stat.size, 15 * 1024 * 1024);
      const startPos = stat.size - readLen;
      const tailBuf = Buffer.allocUnsafe(readLen);
      await fh.read(tailBuf, 0, readLen, startPos);

      let idx = tailBuf.indexOf(mp4Sig);
      if (idx === -1) idx = tailBuf.indexOf(isoSig);
      if (idx >= 4) {
        return startPos + idx - 4;
      }
    }

    // Samsung MotionPhoto_Data marker
    const samsungSig = Buffer.from('MotionPhoto_Data');
    const tailLen = Math.min(stat.size, 15 * 1024 * 1024);
    const tailStart = stat.size - tailLen;
    const scanBuf = Buffer.allocUnsafe(tailLen);
    await fh.read(scanBuf, 0, tailLen, tailStart);
    const sIdx = scanBuf.indexOf(samsungSig);
    if (sIdx !== -1) {
      return tailStart + sIdx + samsungSig.length;
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
}

module.exports = {
  FFMPEG_BIN,
  FFPROBE_BIN,
  probeMedia,
  summarizeProbe,
  decodeImageToBuffer,
  generateThumbnail,
  detectMotionPhotoOffset
};

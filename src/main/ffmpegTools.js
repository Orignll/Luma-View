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

const VIDEO_FTYP_BRANDS = new Set([
  'mp41', 'mp42', 'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6',
  'avc1', 'qt  ', 'm4v ', 'm4vh', 'm4vp', '3gp4', '3gp5', '3gp6', '3g2a', 'f4v ', 'dash', 'nmp4'
]);

const IMAGE_FTYP_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis', 'crx '
]);

const MP4_NEXT_BOXES = new Set([
  'moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'meta', 'udta', 'junk'
]);

async function readHeadAndTail(fh, size, chunkBytes = 512 * 1024) {
  const headLen = Math.min(size, chunkBytes);
  const headBuf = Buffer.allocUnsafe(headLen);
  await fh.read(headBuf, 0, headLen, 0);

  if (size <= chunkBytes) {
    return { headBuf, tailBuf: Buffer.alloc(0), tailStart: size };
  }

  const tailLen = Math.min(size - headLen, chunkBytes);
  const tailStart = size - tailLen;
  const tailBuf = Buffer.allocUnsafe(tailLen);
  await fh.read(tailBuf, 0, tailLen, tailStart);
  return { headBuf, tailBuf, tailStart };
}

function findValidFtypInBuffer(buf, basePos, minAbsOffset = 0, { requireNextBox = false, requireVideoBrand = true } = {}) {
  const minRel = Math.max(4, minAbsOffset - basePos + 4);
  let searchFrom = minRel;
  while (searchFrom < buf.length - 8) {
    const idx = buf.indexOf('ftyp', searchFrom);
    if (idx === -1) break;
    searchFrom = idx + 4;

    const boxStart = idx - 4;
    if (boxStart < 0 || basePos + boxStart < minAbsOffset) continue;

    const boxSize = buf.readUInt32BE(boxStart);
    if (boxSize < 16 || boxSize > 64) continue;

    const brand = buf.subarray(idx + 4, idx + 8).toString('latin1');
    if (!/^[\x20-\x7e]{4}$/.test(brand)) continue;
    const brandLower = brand.toLowerCase();
    if (IMAGE_FTYP_BRANDS.has(brandLower)) continue;
    if (requireVideoBrand && !VIDEO_FTYP_BRANDS.has(brandLower)) continue;

    if (boxStart + boxSize + 8 <= buf.length) {
      const nextSize = buf.readUInt32BE(boxStart + boxSize);
      const nextType = buf.subarray(boxStart + boxSize + 4, boxStart + boxSize + 8).toString('latin1');
      const nextOk = (nextSize >= 8 || nextSize === 0 || nextSize === 1) && MP4_NEXT_BOXES.has(nextType);
      if (nextOk) {
        return basePos + boxStart;
      }
      if (requireNextBox) continue;
    } else if (requireNextBox) {
      continue;
    }

    return basePos + boxStart;
  }
  return null;
}

function parseContainerMotionItem(xmpText) {
  const itemBlocks = [];
  const tagMatches = xmpText.matchAll(/<Container:Item\b[^>]*\/?>/gi);
  for (const m of tagMatches) itemBlocks.push(m[0]);
  const liMatches = xmpText.matchAll(/<rdf:li\b[\s\S]*?<\/rdf:li>/gi);
  for (const m of liMatches) itemBlocks.push(m[0]);

  for (const block of itemBlocks) {
    const isMotionSemantic =
      /(?:Item:)?Semantic=["']MotionPhoto["']/i.test(block) ||
      /<(?:Item:)?Semantic>\s*MotionPhoto\s*<\/(?:Item:)?Semantic>/i.test(block);
    if (!isMotionSemantic) continue;

    const lenMatch =
      block.match(/(?:Item:)?Length=["'](\d+)["']/i) ||
      block.match(/<(?:Item:)?Length>\s*(\d+)\s*<\/(?:Item:)?Length>/i);
    if (!lenMatch) continue;

    const length = Number(lenMatch[1]);
    if (!Number.isFinite(length) || length <= 1024) continue;

    const padMatch =
      block.match(/(?:Item:)?Padding=["'](\d+)["']/i) ||
      block.match(/<(?:Item:)?Padding>\s*(\d+)\s*<\/(?:Item:)?Padding>/i);
    const padding = padMatch ? Number(padMatch[1]) || 0 : 0;
    return { length, padding };
  }
  return null;
}

function parseAppleMakerNoteContentId(buf) {
  const sig = Buffer.from('Apple iOS\0', 'latin1');
  let searchPos = 0;
  while (searchPos < buf.length - 32) {
    const base = buf.indexOf(sig, searchPos);
    if (base === -1) break;
    searchPos = base + sig.length;

    // Apple iOS MakerNote header: "Apple iOS\0" (10B) + version (2B) + optional "MM"/"II" (2B) + IFD count
    for (const ifdDelta of [14, 12]) {
      const ifdStart = base + ifdDelta;
      if (ifdStart + 2 > buf.length) continue;

      const isLittleEndian = base + 12 < buf.length && buf[base + 12] === 0x49 && buf[base + 13] === 0x49;
      const readU16 = (off) => (isLittleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
      const readU32 = (off) => (isLittleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off));

      const count = readU16(ifdStart);
      if (count < 1 || count > 180) continue;
      const entriesStart = ifdStart + 2;
      if (entriesStart + count * 12 > buf.length) continue;

      for (let i = 0; i < count; i++) {
        const entryOff = entriesStart + i * 12;
        const tag = readU16(entryOff);
        if (tag !== 0x0011) continue; // Apple MakerNote tag 0x0011 = ContentIdentifier

        const type = readU16(entryOff + 2);
        const valCount = readU32(entryOff + 4);
        if (type !== 2 || valCount < 6 || valCount > 128) continue;

        const dataOffset = readU32(entryOff + 8);
        const absData = base + dataOffset;
        if (absData >= 0 && absData + valCount <= buf.length) {
          const raw = buf.subarray(absData, absData + valCount).toString('latin1').replace(/\0+$/, '').trim();
          if (raw && /^[\x20-\x7e]+$/.test(raw)) {
            return raw;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Extracts Apple Live Photo ContentIdentifier from JPEG/HEIC EXIF MakerNote or XMP.
 */
async function extractAppleContentIdentifier(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (!['.jpg', '.jpeg', '.heic', '.heif'].includes(ext)) return null;

  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const stat = await fh.stat();
    if (stat.size < 64 || stat.size > 120 * 1024 * 1024) return null;

    const { headBuf, tailBuf } = await readHeadAndTail(fh, stat.size, 512 * 1024);
    for (const buf of [headBuf, tailBuf]) {
      if (!buf.length) continue;
      const makerId = parseAppleMakerNoteContentId(buf);
      if (makerId) return makerId;

      const text = buf.toString('latin1');
      const xmpMatch =
        text.match(/(?:ContentIdentifier|AssetIdentifier)=["']([A-Za-z0-9-]{8,128})["']/) ||
        text.match(/<[^>]*(?:ContentIdentifier|AssetIdentifier)>([A-Za-z0-9-]{8,128})<\//);
      if (xmpMatch) return xmpMatch[1];
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
}

/**
 * Checks whether a JPEG/HEIC file is an Android/Google/Samsung/Xiaomi/OPPO Motion Photo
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

    const { headBuf, tailBuf } = await readHeadAndTail(fh, stat.size, 512 * 1024);
    const metaText = headBuf.toString('latin1') + '\n' + tailBuf.toString('latin1');

    // 1. Classic Google Pixel / Xiaomi XMP: GCamera:MicroVideoOffset / MicroVideoOffset
    const microMatch =
      metaText.match(/(?:GCamera:|Camera:|MiCamera:)?MicroVideoOffset=["'](\d+)["']/i) ||
      metaText.match(/<(?:GCamera:|Camera:|MiCamera:)?MicroVideoOffset>(\d+)<\//i);
    if (microMatch) {
      const offsetFromEnd = Number(microMatch[1]);
      if (offsetFromEnd > 1024 && offsetFromEnd < stat.size) {
        return stat.size - offsetFromEnd;
      }
    }

    // 2. Motion Photo 1.0 Container:Directory Item:Length for Semantic="MotionPhoto"
    const containerItem = parseContainerMotionItem(metaText);
    if (containerItem && containerItem.length < stat.size) {
      for (const cand of [
        stat.size - containerItem.length - containerItem.padding,
        stat.size - containerItem.length
      ]) {
        if (cand <= 64 || cand >= stat.size - 16) continue;
        const probe = Buffer.allocUnsafe(Math.min(64, stat.size - cand));
        await fh.read(probe, 0, probe.length, cand);
        if (probe.subarray(4, 8).toString('latin1') === 'ftyp') {
          return cand;
        }
      }
    }

    // 3. Motion Photo XMP markers (Google, Android CameraX, Xiaomi, OPPO/OnePlus, Vivo, Samsung)
    const isMotionXmp =
      /(?:GCamera:|Camera:|OpCamera:)?MotionPhoto=["']1["']/i.test(metaText) ||
      /<(?:GCamera:|Camera:|OpCamera:)?MotionPhoto>\s*1\s*<\//i.test(metaText) ||
      /(?:Item:)?Semantic=["']MotionPhoto["']/i.test(metaText) ||
      /<(?:Item:)?Semantic>\s*MotionPhoto\s*<\/(?:Item:)?Semantic>/i.test(metaText) ||
      /(?:GCamera:|Camera:|MiCamera:)?MicroVideo=["']1["']/i.test(metaText) ||
      /OLivePhoto|OpCamera:MotionPhoto|LivePhoto=["']1["']/i.test(metaText);

    const scanLen = Math.min(stat.size, 28 * 1024 * 1024);
    const scanStart = stat.size - scanLen;
    const scanBuf = Buffer.allocUnsafe(scanLen);
    await fh.read(scanBuf, 0, scanLen, scanStart);

    // 4. Samsung MotionPhoto_Data marker (JPEG & HEIC)
    const samsungSig = Buffer.from('MotionPhoto_Data');
    const sIdx = scanBuf.indexOf(samsungSig);
    if (sIdx !== -1) {
      const afterMarker = scanStart + sIdx + samsungSig.length;
      const ftypNear = findValidFtypInBuffer(
        scanBuf.subarray(sIdx + samsungSig.length, Math.min(scanBuf.length, sIdx + samsungSig.length + 256)),
        afterMarker,
        afterMarker,
        { requireNextBox: false, requireVideoBrand: false }
      );
      return ftypNear !== null ? ftypNear : afterMarker;
    }

    const minEmbeddedOffset = ext === '.heic' || ext === '.heif' ? 64 : 128;

    if (isMotionXmp) {
      const found = findValidFtypInBuffer(scanBuf, scanStart, minEmbeddedOffset, {
        requireNextBox: false,
        requireVideoBrand: true
      });
      if (found !== null) return found;
    }

    // 5. Fallback for JPEGs with custom/unrecognized vendor XMP (e.g. Vivo/OPPO/Xiaomi variants)
    // Require strict two-box MP4 validation (ftyp + valid video brand + immediate next box)
    if (ext === '.jpg' || ext === '.jpeg') {
      const strictFound = findValidFtypInBuffer(scanBuf, scanStart, minEmbeddedOffset, {
        requireNextBox: true,
        requireVideoBrand: true
      });
      if (strictFound !== null) return strictFound;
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
  detectMotionPhotoOffset,
  extractAppleContentIdentifier
};

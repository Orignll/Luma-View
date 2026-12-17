const fs = require('fs');
const path = require('path');
const {
  probeMedia,
  summarizeProbe,
  detectMotionPhotoOffset
} = require('./ffmpegTools');

const PHOTO_EXTS = new Set([
  '.heic', '.heif', '.jpg', '.jpeg', '.png',
  '.webp', '.avif', '.gif', '.bmp', '.tif', '.tiff'
]);

const VIDEO_EXTS = new Set([
  '.mov', '.mp4', '.m4v', '.mkv', '.avi',
  '.webm', '.ts', '.mts', '.m2ts', '.3gp', '.wmv', '.flv'
]);

const LIVE_COMPANION_VIDEO_EXTS = new Set(['.mov', '.mp4', '.m4v']);

function isPhotoExt(ext) {
  return PHOTO_EXTS.has(ext.toLowerCase());
}

function isVideoExt(ext) {
  return VIDEO_EXTS.has(ext.toLowerCase());
}

function makeItemId(primaryPath) {
  return Buffer.from(primaryPath, 'utf8').toString('base64url');
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (true) {
      const current = idx++;
      if (current >= items.length) break;
      results[current] = await fn(items[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length || 1) }, () => worker());
  await Promise.all(workers);
  return results;
}

function stemKey(filePath) {
  const dir = process.platform === 'win32' ? path.dirname(filePath).toLowerCase() : path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext).toLowerCase();
  return `${dir}::${base}`;
}

function normalizedEditedStemKey(filePath) {
  const dir = process.platform === 'win32' ? path.dirname(filePath).toLowerCase() : path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  // iPhone edited photos often appear as IMG_E1234.HEIC paired with IMG_1234.MOV
  const unedited = base.replace(/^IMG_E(\d+)$/i, 'IMG_$1').toLowerCase();
  return `${dir}::${unedited}`;
}

async function verifyLivePair(photoEntry, videoEntry) {
  try {
    const videoProbeRaw = await probeMedia(videoEntry.path);
    const videoMeta = summarizeProbe(videoProbeRaw, videoEntry.path);
    const duration = videoMeta.duration;

    // If explicitly short QuickTime/MP4 clip (<= 8.5s), treat as Live Photo companion.
    // Longer clips are only paired if ContentIdentifier matches.
    if (duration !== null && duration <= 8.5) {
      return { isLive: true, videoMeta, photoMeta: null };
    }

    if (videoMeta.contentIdentifier) {
      const photoProbeRaw = await probeMedia(photoEntry.path);
      const photoMeta = summarizeProbe(photoProbeRaw, photoEntry.path);
      if (photoMeta.contentIdentifier && photoMeta.contentIdentifier === videoMeta.contentIdentifier) {
        return { isLive: true, videoMeta, photoMeta };
      }
      return { isLive: false, videoMeta, photoMeta };
    }

    return { isLive: false, videoMeta, photoMeta: null };
  } catch {
    // Fallback heuristic if ffprobe fails: small .mov (<18MB) with identical stem
    if (videoEntry.size > 0 && videoEntry.size < 18 * 1024 * 1024) {
      return { isLive: true, videoMeta: null, photoMeta: null };
    }
    return { isLive: false, videoMeta: null, photoMeta: null };
  }
}

async function collectDirectoryEntries(folderPath, recursive = false) {
  const collected = [];
  const pvtPackages = [];

  async function walk(dir) {
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      const fullPath = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (d.name.toLowerCase().endsWith('.pvt')) {
          pvtPackages.push(fullPath);
        } else if (recursive) {
          await walk(fullPath);
        }
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (isPhotoExt(ext) || isVideoExt(ext)) {
          const stat = await fs.promises.stat(fullPath);
          collected.push({
            path: fullPath,
            name: d.name,
            ext,
            size: stat.size,
            mtimeMs: stat.mtimeMs
          });
        }
      }
    }
  }

  await walk(folderPath);
  return { files: collected, pvtPackages };
}

async function scanPvtBundle(pvtPath) {
  try {
    const dirents = await fs.promises.readdir(pvtPath, { withFileTypes: true });
    let photo = null;
    let video = null;
    for (const d of dirents) {
      if (!d.isFile()) continue;
      const ext = path.extname(d.name).toLowerCase();
      const full = path.join(pvtPath, d.name);
      if (!photo && isPhotoExt(ext)) photo = full;
      if (!video && LIVE_COMPANION_VIDEO_EXTS.has(ext)) video = full;
    }
    if (photo && video) {
      const stat = await fs.promises.stat(photo);
      return {
        id: makeItemId(pvtPath),
        type: 'live-photo',
        liveSubtype: 'apple-pvt',
        name: path.basename(pvtPath),
        ext: '.pvt',
        path: photo,
        stillPath: photo,
        motionPath: video,
        motionOffset: null,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      };
    }
  } catch {
    // Ignore malformed .pvt package
  }
  return null;
}

async function buildMediaItems(fileEntries, pvtPackages = []) {
  const photosByStem = new Map();
  const videosByStem = new Map();

  for (const entry of fileEntries) {
    if (isPhotoExt(entry.ext)) {
      const k = stemKey(entry.path);
      if (!photosByStem.has(k)) photosByStem.set(k, entry);
      const ek = normalizedEditedStemKey(entry.path);
      if (!photosByStem.has(ek)) photosByStem.set(ek, entry);
    } else if (LIVE_COMPANION_VIDEO_EXTS.has(entry.ext)) {
      const k = stemKey(entry.path);
      if (!videosByStem.has(k)) videosByStem.set(k, entry);
    }
  }

  const candidatePairs = [];
  const pairedVideoPaths = new Set();
  const pairedPhotoPaths = new Set();

  for (const entry of fileEntries) {
    if (!isPhotoExt(entry.ext)) continue;
    const directKey = stemKey(entry.path);
    const editedKey = normalizedEditedStemKey(entry.path);
    const videoMatch = videosByStem.get(directKey) || videosByStem.get(editedKey);
    if (videoMatch && !pairedVideoPaths.has(videoMatch.path)) {
      candidatePairs.push({ photo: entry, video: videoMatch });
      pairedPhotoPaths.add(entry.path);
      pairedVideoPaths.add(videoMatch.path);
    }
  }

  const items = [];
  const rejectedVideos = new Set();
  const rejectedPhotos = new Set();

  // Verify candidate Apple Live Photo pairs concurrently
  await runPool(candidatePairs, 6, async ({ photo, video }) => {
    const check = await verifyLivePair(photo, video);
    if (check.isLive) {
      items.push({
        id: makeItemId(photo.path),
        type: 'live-photo',
        liveSubtype: 'apple-pair',
        name: photo.name,
        ext: photo.ext,
        path: photo.path,
        stillPath: photo.path,
        motionPath: video.path,
        motionOffset: null,
        duration: check.videoMeta ? check.videoMeta.duration : null,
        size: photo.size + video.size,
        stillSize: photo.size,
        motionSize: video.size,
        mtimeMs: photo.mtimeMs,
        prefetchedMeta: check.photoMeta || null
      });
    } else {
      rejectedPhotos.add(photo.path);
      rejectedVideos.add(video.path);
    }
  });

  // Check remaining standalone photos (also check for Android Motion Photos)
  const standalonePhotos = fileEntries.filter(
    (e) => isPhotoExt(e.ext) && (!pairedPhotoPaths.has(e.path) || rejectedPhotos.has(e.path))
  );

  await runPool(standalonePhotos, 8, async (entry) => {
    const motionOffset = await detectMotionPhotoOffset(entry.path);
    if (motionOffset !== null) {
      items.push({
        id: makeItemId(entry.path),
        type: 'live-photo',
        liveSubtype: 'motion-photo',
        name: entry.name,
        ext: entry.ext,
        path: entry.path,
        stillPath: entry.path,
        motionPath: entry.path,
        motionOffset,
        size: entry.size,
        mtimeMs: entry.mtimeMs
      });
    } else {
      items.push({
        id: makeItemId(entry.path),
        type: 'photo',
        liveSubtype: null,
        name: entry.name,
        ext: entry.ext,
        path: entry.path,
        stillPath: entry.path,
        motionPath: null,
        motionOffset: null,
        size: entry.size,
        mtimeMs: entry.mtimeMs
      });
    }
  });

  // Standalone videos
  const standaloneVideos = fileEntries.filter(
    (e) => isVideoExt(e.ext) && (!pairedVideoPaths.has(e.path) || rejectedVideos.has(e.path))
  );

  for (const entry of standaloneVideos) {
    items.push({
      id: makeItemId(entry.path),
      type: 'video',
      liveSubtype: null,
      name: entry.name,
      ext: entry.ext,
      path: entry.path,
      stillPath: null,
      motionPath: entry.path,
      motionOffset: null,
      size: entry.size,
      mtimeMs: entry.mtimeMs
    });
  }

  // .pvt Apple Live Photo bundles
  for (const pvt of pvtPackages) {
    const item = await scanPvtBundle(pvt);
    if (item) items.push(item);
  }

  items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return items;
}

async function scanFolder(folderPath, { recursive = false } = {}) {
  const { files, pvtPackages } = await collectDirectoryEntries(folderPath, recursive);
  return buildMediaItems(files, pvtPackages);
}

function pathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Inspects an explicit list of dropped/opened paths.
 * If a photo is opened alone, also peeks at its directory for a Live Photo .mov companion.
 */
async function scanDroppedPaths(targetPaths) {
  const expandedFiles = new Map();
  const pvtPackages = [];

  for (const p of targetPaths) {
    if (!fs.existsSync(p)) continue;
    const stat = await fs.promises.stat(p);
    if (stat.isDirectory()) {
      if (p.toLowerCase().endsWith('.pvt')) {
        pvtPackages.push(p);
      } else {
        const sub = await collectDirectoryEntries(p, false);
        for (const f of sub.files) expandedFiles.set(pathKey(f.path), f);
        pvtPackages.push(...sub.pvtPackages);
      }
      continue;
    }

    if (stat.isFile()) {
      const ext = path.extname(p).toLowerCase();
      if (!isPhotoExt(ext) && !isVideoExt(ext)) continue;

      expandedFiles.set(pathKey(p), {
        path: p,
        name: path.basename(p),
        ext,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      });

      // Sibling Live Photo lookup when dropping a single file
      if (isPhotoExt(ext)) {
        const dir = path.dirname(p);
        const base = path.basename(p, path.extname(p));
        const candidateBases = [base, base.replace(/^IMG_E(\d+)$/i, 'IMG_$1')];
        for (const candBase of candidateBases) {
          for (const vidExt of ['.MOV', '.mov', '.MP4', '.mp4']) {
            const sib = path.join(dir, candBase + vidExt);
            const k = pathKey(sib);
            if (!expandedFiles.has(k) && fs.existsSync(sib)) {
              const sibStat = await fs.promises.stat(sib);
              if (sibStat.isFile()) {
                expandedFiles.set(k, {
                  path: sib,
                  name: path.basename(sib),
                  ext: path.extname(sib).toLowerCase(),
                  size: sibStat.size,
                  mtimeMs: sibStat.mtimeMs
                });
                break;
              }
            }
          }
        }
      }
    }
  }

  return buildMediaItems(Array.from(expandedFiles.values()), pvtPackages);
}

module.exports = {
  PHOTO_EXTS,
  VIDEO_EXTS,
  isPhotoExt,
  isVideoExt,
  scanFolder,
  scanDroppedPaths
};

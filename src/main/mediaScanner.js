const fs = require('fs');
const path = require('path');
const {
  probeMedia,
  summarizeProbe,
  detectMotionPhotoOffset,
  extractAppleContentIdentifier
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

function dirKey(filePath) {
  const dir = path.dirname(filePath);
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

function stemKey(filePath) {
  const dir = dirKey(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext).toLowerCase();
  return `${dir}::${base}`;
}

function normalizedEditedStemKey(filePath) {
  const dir = dirKey(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  // iPhone edited photos often appear as IMG_E1234.HEIC paired with IMG_1234.MOV (or vice versa)
  const unedited = base.replace(/^IMG_E(\d+)$/i, 'IMG_$1').toLowerCase();
  return `${dir}::${unedited}`;
}

function getCandidateStemVariants(baseName) {
  const variants = [baseName];
  if (/^IMG_E(\d+)$/i.test(baseName)) {
    variants.push(baseName.replace(/^IMG_E(\d+)$/i, 'IMG_$1'));
  } else if (/^IMG_(\d+)$/i.test(baseName)) {
    variants.push(baseName.replace(/^IMG_(\d+)$/i, 'IMG_E$1'));
  }
  return variants;
}

async function getPhotoContentId(photoPath) {
  const makerCid = await extractAppleContentIdentifier(photoPath);
  if (makerCid) return { cid: makerCid, photoMeta: null };
  try {
    const raw = await probeMedia(photoPath);
    const meta = summarizeProbe(raw, photoPath);
    return { cid: meta.contentIdentifier || null, photoMeta: meta };
  } catch {
    return { cid: null, photoMeta: null };
  }
}

async function verifyLivePair(photoEntry, videoEntry) {
  try {
    const videoProbeRaw = await probeMedia(videoEntry.path);
    const videoMeta = summarizeProbe(videoProbeRaw, videoEntry.path);
    const duration = videoMeta.duration;

    if (videoMeta.contentIdentifier) {
      const { cid: photoCid, photoMeta } = await getPhotoContentId(photoEntry.path);
      if (photoCid) {
        return {
          isLive: photoCid === videoMeta.contentIdentifier,
          videoMeta,
          photoMeta
        };
      }
    }

    // Short QuickTime/MP4 companion clip (<= 8.5s) sharing stem with photo
    if (duration !== null && duration <= 8.5) {
      return { isLive: true, videoMeta, photoMeta: null };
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
    let photo = null;
    let video = null;

    async function inspectDir(dir, depth) {
      const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const d of dirents) {
        const full = path.join(dir, d.name);
        if (d.isFile()) {
          const ext = path.extname(d.name).toLowerCase();
          if (!photo && isPhotoExt(ext)) photo = full;
          if (!video && LIVE_COMPANION_VIDEO_EXTS.has(ext)) video = full;
        } else if (d.isDirectory() && depth < 1) {
          await inspectDir(full, depth + 1);
        }
      }
    }

    await inspectDir(pvtPath, 0);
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

function makeApplePairItem(photo, video, videoMeta, photoMeta) {
  return {
    id: makeItemId(photo.path),
    type: 'live-photo',
    liveSubtype: 'apple-pair',
    name: photo.name,
    ext: photo.ext,
    path: photo.path,
    stillPath: photo.path,
    motionPath: video.path,
    motionOffset: null,
    duration: videoMeta ? videoMeta.duration : null,
    size: photo.size + video.size,
    stillSize: photo.size,
    motionSize: video.size,
    mtimeMs: photo.mtimeMs,
    prefetchedMeta: photoMeta || null
  };
}

async function buildMediaItems(fileEntries, pvtPackages = []) {
  const videosByStem = new Map();

  for (const entry of fileEntries) {
    if (LIVE_COMPANION_VIDEO_EXTS.has(entry.ext)) {
      const k = stemKey(entry.path);
      if (!videosByStem.has(k)) videosByStem.set(k, entry);
      const ek = normalizedEditedStemKey(entry.path);
      if (!videosByStem.has(ek)) videosByStem.set(ek, entry);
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

  // Pass 1: Verify candidate Apple Live Photo pairs sharing filename stem
  await runPool(candidatePairs, 6, async ({ photo, video }) => {
    const check = await verifyLivePair(photo, video);
    if (check.isLive) {
      items.push(makeApplePairItem(photo, video, check.videoMeta, check.photoMeta));
    } else {
      rejectedPhotos.add(photo.path);
      rejectedVideos.add(video.path);
    }
  });

  // Pass 2: Pair remaining photos & companion videos in the same directory by Apple ContentIdentifier
  // (Handles renamed/suffixed AirDrop/iCloud/WhatsApp/Drive files like IMG_1234 (1).HEIC + IMG_1234.MOV)
  const unmatchedPhotos = fileEntries.filter(
    (e) => isPhotoExt(e.ext) && (!pairedPhotoPaths.has(e.path) || rejectedPhotos.has(e.path))
  );
  const unmatchedCompVideos = fileEntries.filter(
    (e) => LIVE_COMPANION_VIDEO_EXTS.has(e.ext) && (!pairedVideoPaths.has(e.path) || rejectedVideos.has(e.path))
  );

  if (unmatchedPhotos.length > 0 && unmatchedCompVideos.length > 0) {
    const photosByDir = new Map();
    const videosByDir = new Map();
    for (const p of unmatchedPhotos) {
      const dk = dirKey(p.path);
      if (!photosByDir.has(dk)) photosByDir.set(dk, []);
      photosByDir.get(dk).push(p);
    }
    for (const v of unmatchedCompVideos) {
      const dk = dirKey(v.path);
      if (!photosByDir.has(dk)) continue;
      if (!videosByDir.has(dk)) videosByDir.set(dk, []);
      videosByDir.get(dk).push(v);
    }

    for (const [dk, dirVideos] of videosByDir.entries()) {
      const dirPhotos = photosByDir.get(dk) || [];
      if (dirPhotos.length === 0) continue;

      const probedVideos = await runPool(dirVideos, 6, async (video) => {
        try {
          const raw = await probeMedia(video.path);
          const meta = summarizeProbe(raw, video.path);
          return meta.contentIdentifier ? { video, meta } : null;
        } catch {
          return null;
        }
      });

      const videosByCid = new Map();
      for (const pv of probedVideos) {
        if (pv && pv.meta.contentIdentifier && !videosByCid.has(pv.meta.contentIdentifier)) {
          videosByCid.set(pv.meta.contentIdentifier, pv);
        }
      }
      if (videosByCid.size === 0) continue;

      await runPool(dirPhotos, 8, async (photo) => {
        const { cid, photoMeta } = await getPhotoContentId(photo.path);
        if (!cid) return;
        const match = videosByCid.get(cid);
        if (!match) return;
        videosByCid.delete(cid);
        pairedPhotoPaths.add(photo.path);
        pairedVideoPaths.add(match.video.path);
        rejectedPhotos.delete(photo.path);
        rejectedVideos.delete(match.video.path);
        items.push(makeApplePairItem(photo, match.video, match.meta, photoMeta));
      });
    }
  }

  // Check remaining standalone photos (also check for Android/Samsung/Xiaomi/OPPO Motion Photos)
  const standalonePhotos = fileEntries.filter(
    (e) => isPhotoExt(e.ext) && (!pairedPhotoPaths.has(e.path) || rejectedPhotos.has(e.path))
  );

  await runPool(standalonePhotos, 6, async (entry) => {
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

async function getVideoContentId(videoPath, size) {
  if (size > 60 * 1024 * 1024) return null;
  try {
    const raw = await probeMedia(videoPath);
    const meta = summarizeProbe(raw, videoPath);
    return meta.contentIdentifier || null;
  } catch {
    return null;
  }
}

async function addSiblingEntry(expandedFiles, filePath, name, ext) {
  const k = pathKey(filePath);
  if (expandedFiles.has(k)) return;
  const sibStat = await fs.promises.stat(filePath);
  if (!sibStat.isFile()) return;
  expandedFiles.set(k, {
    path: filePath,
    name,
    ext,
    size: sibStat.size,
    mtimeMs: sibStat.mtimeMs
  });
}

async function findLiveSiblingInDir(filePath, ext, statSize, expandedFiles) {
  const lookingForVideo = isPhotoExt(ext);
  if (!lookingForVideo && !LIVE_COMPANION_VIDEO_EXTS.has(ext)) return;

  const matchesTargetExt = (sibExt) =>
    lookingForVideo ? LIVE_COMPANION_VIDEO_EXTS.has(sibExt) : isPhotoExt(sibExt);

  const dir = path.dirname(filePath);
  const base = path.basename(filePath, path.extname(filePath));
  const stemVariants = new Set(getCandidateStemVariants(base).map((v) => v.toLowerCase()));
  const dirDirents = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);

  for (const d of dirDirents) {
    if (!d.isFile()) continue;
    const sibExt = path.extname(d.name).toLowerCase();
    if (!matchesTargetExt(sibExt)) continue;
    const sibBase = path.basename(d.name, path.extname(d.name));
    const sibVariants = getCandidateStemVariants(sibBase).map((v) => v.toLowerCase());
    if (!sibVariants.some((v) => stemVariants.has(v))) continue;

    await addSiblingEntry(expandedFiles, path.join(dir, d.name), d.name, sibExt);
    return;
  }

  const sourceCid = lookingForVideo
    ? (await getPhotoContentId(filePath)).cid
    : await getVideoContentId(filePath, statSize);
  if (!sourceCid) return;

  for (const d of dirDirents) {
    if (!d.isFile()) continue;
    const sibExt = path.extname(d.name).toLowerCase();
    if (!matchesTargetExt(sibExt)) continue;
    const sib = path.join(dir, d.name);
    if (expandedFiles.has(pathKey(sib))) continue;

    const sibStat = await fs.promises.stat(sib).catch(() => null);
    if (!sibStat || !sibStat.isFile()) continue;
    const targetCid = lookingForVideo
      ? await getVideoContentId(sib, sibStat.size)
      : (await getPhotoContentId(sib)).cid;
    if (targetCid === sourceCid) {
      await addSiblingEntry(expandedFiles, sib, d.name, sibExt);
      return;
    }
  }
}

/**
 * Inspects an explicit list of dropped/opened paths.
 * If a photo or companion Live video is opened alone, peeks at its directory for its Live Photo pair.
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

      await findLiveSiblingInDir(p, ext, stat.size, expandedFiles);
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

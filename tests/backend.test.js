const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  FFMPEG_BIN,
  probeMedia,
  summarizeProbe,
  decodeImageToBuffer,
  generateThumbnail,
  detectMotionPhotoOffset
} = require('../src/main/ffmpegTools');
const { scanFolder, scanDroppedPaths } = require('../src/main/mediaScanner');
const { MediaServer } = require('../src/main/mediaServer');

function runFfmpeg(args) {
  execFileSync(FFMPEG_BIN, ['-y', '-v', 'error', ...args], { windowsHide: true });
}

function httpGetBuffer(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

async function main() {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lumaview-test-'));
  const mediaDir = path.join(tmpRoot, 'media');
  const cacheDir = path.join(tmpRoot, 'cache');
  await fs.promises.mkdir(mediaDir, { recursive: true });

  try {
    // 1. Create Apple Live Photo pair: IMG_1001.JPG + IMG_1001.MOV (2.2s HEVC 10-bit)
    const liveJpg = path.join(mediaDir, 'IMG_1001.JPG');
    const liveMovRaw = path.join(tmpRoot, 'IMG_1001_raw.MOV');
    const liveMov = path.join(mediaDir, 'IMG_1001.MOV');
    runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=1', '-frames:v', '1', liveJpg]);
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30:duration=2.2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.2',
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
      '-c:a', 'aac',
      '-movflags', 'use_metadata_tags',
      '-metadata', 'com.apple.quicktime.content.identifier=ABC-LIVE-001',
      liveMovRaw
    ]);
    runFfmpeg(['-display_rotation:v:0', '90', '-i', liveMovRaw, '-c', 'copy', '-movflags', 'use_metadata_tags', liveMov]);

    // 2. Create long video sharing stem with photo (should NOT pair as Live Photo)
    const clipJpg = path.join(mediaDir, 'CLIP_2002.JPG');
    const clipMov = path.join(mediaDir, 'CLIP_2002.MOV');
    runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=320x240', '-frames:v', '1', clipJpg]);
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      clipMov
    ]);

    // 3. Create synthetic Android Motion Photo (JPEG + XMP MicroVideoOffset + MP4 tail)
    const mpMp4 = path.join(tmpRoot, 'embedded.mp4');
    const mpJpgBase = path.join(tmpRoot, 'base.jpg');
    const motionJpg = path.join(mediaDir, 'PIXEL_3003.jpg');
    runFfmpeg(['-f', 'lavfi', '-i', 'color=c=green:s=320x240', '-frames:v', '1', mpJpgBase]);
    runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=1.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      mpMp4
    ]);
    const mp4Bytes = await fs.promises.readFile(mpMp4);
    const baseBytes = await fs.promises.readFile(mpJpgBase);
    const xmpTag = Buffer.from(`<?xpacket?><x:xmpmeta GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${mp4Bytes.length}" />`, 'latin1');
    const motionBytes = Buffer.concat([baseBytes.subarray(0, 20), xmpTag, baseBytes.subarray(20), mp4Bytes]);
    await fs.promises.writeFile(motionJpg, motionBytes);

    // 4. Create Apple .pvt bundle directory
    const pvtDir = path.join(mediaDir, 'BUNDLE_4004.pvt');
    await fs.promises.mkdir(pvtDir, { recursive: true });
    await fs.promises.copyFile(liveJpg, path.join(pvtDir, 'still.jpg'));
    await fs.promises.copyFile(liveMov, path.join(pvtDir, 'motion.mov'));

    // 5. Create TIFF image to verify non-native browser image decoding via FFmpeg
    const tiffImg = path.join(mediaDir, 'SAMPLE_5005.tiff');
    runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=400x300:rate=1', '-frames:v', '1', tiffImg]);

    const filesBefore = (await fs.promises.readdir(mediaDir)).sort();

    // Test probeMedia & rotation summary
    const movProbe = await probeMedia(liveMov);
    const movMeta = summarizeProbe(movProbe, liveMov);
    assert.strictEqual(movMeta.videoCodec, 'hevc');
    assert.strictEqual(movMeta.rotation, 90);
    assert.strictEqual(movMeta.width, 480);
    assert.strictEqual(movMeta.height, 640);
    assert.strictEqual(movMeta.contentIdentifier, 'ABC-LIVE-001');

    // Test scanFolder pairing
    const items = await scanFolder(mediaDir);
    const byName = new Map(items.map((i) => [i.name, i]));

    assert.strictEqual(byName.get('IMG_1001.JPG')?.type, 'live-photo');
    assert.strictEqual(byName.get('IMG_1001.JPG')?.liveSubtype, 'apple-pair');
    assert.strictEqual(byName.has('IMG_1001.MOV'), false, 'Paired Live MOV should not duplicate as standalone video');

    assert.strictEqual(byName.get('CLIP_2002.JPG')?.type, 'photo');
    assert.strictEqual(byName.get('CLIP_2002.MOV')?.type, 'video');

    assert.strictEqual(byName.get('PIXEL_3003.jpg')?.type, 'live-photo');
    assert.strictEqual(byName.get('PIXEL_3003.jpg')?.liveSubtype, 'motion-photo');

    assert.strictEqual(byName.get('BUNDLE_4004.pvt')?.type, 'live-photo');
    assert.strictEqual(byName.get('BUNDLE_4004.pvt')?.liveSubtype, 'apple-pvt');

    assert.strictEqual(byName.get('SAMPLE_5005.tiff')?.type, 'photo');

    // Test single-file sibling Live Photo detection
    const singleDrop = await scanDroppedPaths([liveJpg]);
    assert.strictEqual(singleDrop.length, 1);
    assert.strictEqual(singleDrop[0].type, 'live-photo');
    assert.strictEqual(singleDrop[0].motionPath, liveMov);

    // Test Motion Photo offset detection & HTTP Range streaming
    const detectedOffset = await detectMotionPhotoOffset(motionJpg);
    assert.strictEqual(detectedOffset, motionBytes.length - mp4Bytes.length);

    const server = new MediaServer({ cacheDir });
    await server.start();
    server.allowFiles(items);

    try {
      const tiffRes = await httpGetBuffer(server.photoUrl(tiffImg));
      assert.strictEqual(tiffRes.status, 200);
      assert.strictEqual(tiffRes.headers['content-type'], 'image/png');
      assert(tiffRes.body.length > 1000);

      const thumbRes = await httpGetBuffer(server.thumbUrl(liveMov, 'video'));
      assert.strictEqual(thumbRes.status, 200);
      assert.strictEqual(thumbRes.headers['content-type'], 'image/jpeg');
      assert(thumbRes.body.length > 500);

      const rangeRes = await httpGetBuffer(server.motionVideoUrl(motionJpg, detectedOffset), {
        Range: 'bytes=0-1023'
      });
      assert.strictEqual(rangeRes.status, 206);
      assert.strictEqual(rangeRes.body.length, 1024);
      assert(rangeRes.body.equals(mp4Bytes.subarray(0, 1024)));

      // Direct decodeImageToBuffer check
      const decoded = await decodeImageToBuffer(tiffImg, { format: 'png' });
      assert.strictEqual(decoded.mime, 'image/png');
      assert(decoded.buffer.length > 1000);

      const thumbPath = await generateThumbnail(liveJpg, 'photo', cacheDir);
      assert(fs.existsSync(thumbPath));
    } finally {
      server.dispose();
    }

    // Verify ZERO converted files were created inside source mediaDir!
    const filesAfter = (await fs.promises.readdir(mediaDir)).sort();
    assert.deepStrictEqual(filesAfter, filesBefore, 'Source media directory must stay untouched');

    console.log('ALL BACKEND TESTS PASSED:', items.length, 'media items verified cleanly.');
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

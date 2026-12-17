const assert = require('assert');
const { execFileSync } = require('child_process');
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FFMPEG_BIN } = require('../src/main/ffmpegTools');
const { MpvController } = require('../src/main/mpvController');
const { MediaServer } = require('../src/main/mediaServer');
const { scanFolder } = require('../src/main/mediaScanner');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  await app.whenReady();
  ipcMain.handle('media:consume-initial-open', () => null);

  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lumaview-e2e-'));
  const movPath = path.join(tmpRoot, 'test_hevc10.mov');
  const jpgPath = path.join(tmpRoot, 'test_hevc10.jpg');
  const mpMp4 = path.join(tmpRoot, 'embedded.mp4');
  const mpBaseJpg = path.join(tmpRoot, 'base.jpg');
  const motionJpg = path.join(tmpRoot, 'motion_test.jpg');

  execFileSync(FFMPEG_BIN, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30:duration=2.5',
    '-f', 'lavfi', '-i', 'sine=frequency=520:duration=2.5',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
    '-c:a', 'aac',
    movPath
  ], { windowsHide: true });

  execFileSync(FFMPEG_BIN, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=1',
    '-frames:v', '1',
    jpgPath
  ], { windowsHide: true });

  execFileSync(FFMPEG_BIN, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=1.6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    mpMp4
  ], { windowsHide: true });

  execFileSync(FFMPEG_BIN, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240',
    '-frames:v', '1',
    mpBaseJpg
  ], { windowsHide: true });

  const mp4Bytes = await fs.promises.readFile(mpMp4);
  const baseBytes = await fs.promises.readFile(mpBaseJpg);
  const xmpTag = Buffer.from(`<?xpacket?><x:xmpmeta GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${mp4Bytes.length}" />`, 'latin1');
  await fs.promises.writeFile(motionJpg, Buffer.concat([baseBytes.subarray(0, 20), xmpTag, baseBytes.subarray(20), mp4Bytes]));
  await fs.promises.unlink(mpMp4);
  await fs.promises.unlink(mpBaseJpg);

  const mediaServer = new MediaServer({ cacheDir: path.join(tmpRoot, 'thumbs') });
  await mediaServer.start();

  const items = await scanFolder(tmpRoot);
  assert.strictEqual(items.length, 2);
  const byName = new Map(items.map((i) => [i.name, i]));
  assert.strictEqual(byName.get('test_hevc10.jpg')?.type, 'live-photo');
  assert.strictEqual(byName.get('motion_test.jpg')?.type, 'live-photo');
  assert.strictEqual(byName.get('motion_test.jpg')?.liveSubtype, 'motion-photo');
  mediaServer.allowFiles(items);

  const mainWin = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const consoleErrors = [];
  mainWin.webContents.on('console-message', (_, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });

  await mainWin.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));

  const videoWin = new BrowserWindow({
    parent: mainWin,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    show: false,
    focusable: false
  });
  videoWin.setIgnoreMouseEvents(true);
  await videoWin.loadURL('data:text/html,<html style="background:transparent"><body style="background:transparent;margin:0"></body></html>');
  videoWin.setBounds({ x: 100, y: 100, width: 640, height: 480 });
  videoWin.showInactive();

  const mpv = new MpvController();
  const mpvLogs = [];
  mpv.on('log', (m) => mpvLogs.push(m));

  try {
    await mpv.start(videoWin.getNativeWindowHandle());
    assert.strictEqual(mpv.ready, true, 'mpv should connect IPC cleanly');

    await mpv.loadFile(movPath, { autoplay: true, loop: false, mute: true });

    // Wait for mpv to report duration & videoParams
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (mpv.state.duration > 1.5 && mpv.state.videoParams && !mpv.state.pause) break;
      await sleep(80);
    }

    assert(mpv.state.duration > 2.0, `Expected duration > 2.0, got ${mpv.state.duration}`);
    assert(mpv.state.videoParams && mpv.state.videoParams.w === 640, 'Expected video-params width 640');
    const hevcSummary = {
      duration: mpv.state.duration,
      hwdec: mpv.state.hwdecCurrent,
      videoParams: { w: mpv.state.videoParams.w, h: mpv.state.videoParams.h, pixelformat: mpv.state.videoParams.pixelformat }
    };

    await mpv.seekAbsolute(1.0);
    await sleep(150);
    await mpv.stepFrame(1);
    await sleep(120);
    assert.strictEqual(mpv.state.pause, true, 'stepFrame should pause video');

    await mpv.setSpeed(1.5);
    await sleep(100);
    assert(Math.abs(mpv.state.speed - 1.5) < 0.05, `Expected speed 1.5, got ${mpv.state.speed}`);

    // Also test Android Motion Photo HTTP Range streaming directly inside mpv
    const motionItem = byName.get('motion_test.jpg');
    const motionUrl = mediaServer.motionVideoUrl(motionItem.motionPath, motionItem.motionOffset);
    await mpv.loadFile(motionUrl, { autoplay: true, loop: false, mute: true });
    const mpDeadline = Date.now() + 8000;
    while (Date.now() < mpDeadline) {
      if (mpv.state.path === motionUrl && mpv.state.duration > 1.0 && mpv.state.videoParams && mpv.state.videoParams.w === 320) break;
      await sleep(80);
    }
    assert(mpv.state.duration > 1.0, `Expected Motion Photo duration > 1.0, got ${mpv.state.duration}`);
    const motionDuration = mpv.state.duration;

    const hasUiButtons = await mainWin.webContents.executeJavaScript(
      `Boolean(document.getElementById('btn-open-folder') && window.luma && typeof window.luma.player.playLive === 'function')`
    );
    assert.strictEqual(hasUiButtons, true, 'Renderer DOM and preload API should initialize cleanly');

    await mpv.stop();
    videoWin.hide();

    assert.strictEqual(consoleErrors.length, 0, `Renderer console errors: ${consoleErrors.join('; ')}`);

    console.log('ELECTRON + MPV SMOKE TEST PASSED:', {
      ...hevcSummary,
      motionPhotoDuration: motionDuration,
      mpvLogsCount: mpvLogs.length
    });
  } finally {
    await mpv.dispose();
    if (!videoWin.isDestroyed()) videoWin.destroy();
    if (!mainWin.isDestroyed()) mainWin.destroy();
    mediaServer.dispose();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
}

main()
  .then(() => app.exit(0))
  .catch((err) => {
    console.error('SMOKE TEST FAILED:', err);
    app.exit(1);
  });

const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { probeMedia, summarizeProbe, extractAppleContentIdentifier } = require('./ffmpegTools');
const { scanFolder, scanDroppedPaths } = require('./mediaScanner');
const { MediaServer } = require('./mediaServer');
const { MpvController } = require('./mpvController');

let mainWin = null;
let videoWin = null;
let mediaServer = null;
let mpv = null;

let stageRect = { x: 0, y: 0, width: 0, height: 0 };
let videoVisible = false;
let currentMode = 'idle'; // 'idle' | 'photo' | 'video' | 'live'
let livePlaying = false;
let liveLoop = false;
let livePreloadPromise = null;
let liveSessionSeq = 0;
const inspectCache = new Map();
let pendingInitialPaths = [];

function extractMediaArgs(argv) {
  if (!Array.isArray(argv)) return [];
  const startIdx = app.isPackaged ? 1 : 2;
  const results = [];
  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg.startsWith('-')) continue;
    try {
      const resolved = path.resolve(arg);
      if (resolved === path.resolve(app.getAppPath())) continue;
      if (fs.existsSync(resolved)) {
        results.push(resolved);
      }
    } catch {
      // Ignore invalid CLI arg
    }
  }
  return results;
}

async function buildDatasetFromPaths(targetPaths) {
  if (!Array.isArray(targetPaths) || targetPaths.length === 0) {
    return { sourceLabel: '', folderPath: null, items: [] };
  }
  const items = await scanDroppedPaths(targetPaths);
  const first = targetPaths[0];
  const isDir = fs.existsSync(first) && fs.statSync(first).isDirectory();
  return {
    sourceLabel: isDir ? first : path.dirname(first),
    folderPath: isDir ? first : path.dirname(first),
    items: enrichItems(items)
  };
}

function enrichItems(items) {
  mediaServer.allowFiles(items);
  return items.map((item) => {
    const thumbSource = item.stillPath || item.motionPath || item.path;
    const thumbType = item.type === 'video' ? 'video' : 'photo';
    return {
      ...item,
      thumbUrl: mediaServer.thumbUrl(thumbSource, thumbType),
      photoUrl: item.stillPath ? mediaServer.photoUrl(item.stillPath) : null,
      motionUrl: item.motionOffset
        ? mediaServer.motionVideoUrl(item.motionPath, item.motionOffset)
        : null
    };
  });
}

function getPlayableMotionSource(item) {
  if (!item) return null;
  if (item.motionOffset && item.motionPath) {
    return mediaServer.motionVideoUrl(item.motionPath, item.motionOffset);
  }
  return item.motionPath || item.path;
}

function syncVideoBounds() {
  if (!mainWin || mainWin.isDestroyed() || !videoWin || videoWin.isDestroyed()) return;

  if (!videoVisible || mainWin.isMinimized() || stageRect.width < 12 || stageRect.height < 12) {
    if (videoWin.isVisible()) {
      videoWin.hide();
    }
    return;
  }

  const content = mainWin.getContentBounds();
  const targetBounds = {
    x: Math.round(content.x + stageRect.x),
    y: Math.round(content.y + stageRect.y),
    width: Math.max(12, Math.round(stageRect.width)),
    height: Math.max(12, Math.round(stageRect.height))
  };

  videoWin.setBounds(targetBounds);
  if (!videoWin.isVisible()) {
    videoWin.showInactive();
  }
}

async function ensureMpvStarted() {
  if (!videoWin || videoWin.isDestroyed()) return;
  if (!mpv) {
    mpv = new MpvController();
    mpv.on('state', (state) => {
      if (currentMode === 'live' && livePlaying && state.eofReached && !liveLoop) {
        livePlaying = false;
        videoVisible = false;
        syncVideoBounds();
        mpv.pause().catch(() => {});
        mpv.seekAbsolute(0).catch(() => {});
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('player:live-ended');
        }
      }
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('player:state', {
          ...state,
          mode: currentMode,
          livePlaying
        });
      }
    });
    mpv.on('log', (msg) => {
      if (/error|failed|fatal|vo/i.test(msg)) {
        console.error('[mpv]', msg);
      }
    });
    mpv.on('exit', (code) => {
      if (code !== 0 && code !== null && mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('player:error', `mpv exited unexpectedly (code ${code})`);
      }
    });
  }
  if (!mpv.ready) {
    await mpv.start(videoWin.getNativeWindowHandle());
  }
}

async function createWindows() {
  mediaServer = new MediaServer({
    cacheDir: path.join(app.getPath('userData'), 'thumbs')
  });
  await mediaServer.start();

  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.png');
  mainWin = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#090a0e',
    title: 'LumaView',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#11131a',
      symbolColor: '#e2e8f0',
      height: 38
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  videoWin = new BrowserWindow({
    parent: mainWin,
    frame: false,
    transparent: true,
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    backgroundColor: '#00000000'
  });

  // Pass mouse clicks/hover/wheel through the video surface straight to the HTML stage
  videoWin.setIgnoreMouseEvents(true);
  await videoWin.loadURL('data:text/html,<html style="background:transparent"><body style="background:transparent;margin:0"></body></html>');

  const syncEvents = ['move', 'resize', 'maximize', 'unmaximize', 'minimize', 'restore', 'enter-full-screen', 'leave-full-screen'];
  for (const ev of syncEvents) {
    mainWin.on(ev, () => {
      syncVideoBounds();
      if (ev === 'enter-full-screen' || ev === 'leave-full-screen') {
        mainWin.webContents.send('window:fullscreen-changed', mainWin.isFullScreen());
      }
    });
  }

  mainWin.on('closed', () => {
    videoVisible = false;
    if (mpv) {
      mpv.dispose().catch(() => {});
    }
    if (mediaServer) {
      mediaServer.dispose();
    }
    mainWin = null;
    videoWin = null;
  });

  await mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  await ensureMpvStarted();
}

function registerIpcHandlers() {
  ipcMain.handle('dialog:open-folder', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Pilih Folder Foto & Video iPhone',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    const folderPath = res.filePaths[0];
    const items = await scanFolder(folderPath);
    return {
      sourceLabel: folderPath,
      folderPath,
      items: enrichItems(items)
    };
  });

  ipcMain.handle('dialog:open-files', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Buka Foto, Video, atau Live Photo',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Media Files',
          extensions: [
            'heic', 'heif', 'jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp', 'tif', 'tiff',
            'mov', 'mp4', 'm4v', 'mkv', 'avi', 'webm', 'ts', 'mts', '3gp', 'pvt'
          ]
        },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return null;
    const items = await scanDroppedPaths(res.filePaths);
    return {
      sourceLabel: res.filePaths.length === 1 ? path.dirname(res.filePaths[0]) : `${res.filePaths.length} file dipilih`,
      folderPath: res.filePaths.length === 1 ? path.dirname(res.filePaths[0]) : null,
      items: enrichItems(items)
    };
  });

  ipcMain.handle('media:scan-folder', async (_, folderPath, options = {}) => {
    if (!folderPath || !fs.existsSync(folderPath)) {
      return { sourceLabel: folderPath || '', folderPath: null, items: [] };
    }
    const items = await scanFolder(folderPath, options);
    return {
      sourceLabel: folderPath,
      folderPath,
      items: enrichItems(items)
    };
  });

  ipcMain.handle('media:open-paths', async (_, targetPaths) => {
    return buildDatasetFromPaths(targetPaths);
  });

  ipcMain.handle('media:consume-initial-open', async () => {
    if (!pendingInitialPaths.length) return null;
    const paths = pendingInitialPaths;
    pendingInitialPaths = [];
    return buildDatasetFromPaths(paths);
  });

  ipcMain.handle('media:inspect', async (_, item) => {
    if (!item) return null;
    const result = {
      type: item.type,
      liveSubtype: item.liveSubtype || null,
      still: null,
      motion: null
    };

    const probeCached = async (targetPath) => {
      if (!targetPath || !fs.existsSync(targetPath)) return null;
      const stat = await fs.promises.stat(targetPath);
      const key = `${targetPath}|${stat.mtimeMs}|${stat.size}`;
      if (inspectCache.has(key)) return inspectCache.get(key);
      const raw = await probeMedia(targetPath);
      const summary = summarizeProbe(raw, targetPath);
      inspectCache.set(key, summary);
      return summary;
    };

    if (item.stillPath) {
      try {
        result.still = await probeCached(item.stillPath);
        if (result.still && !result.still.contentIdentifier) {
          const cid = await extractAppleContentIdentifier(item.stillPath);
          if (cid) result.still.contentIdentifier = cid;
        }
      } catch {
        result.still = null;
      }
    }

    if (item.motionPath) {
      try {
        if (item.motionOffset) {
          const motionUrl = mediaServer.motionVideoUrl(item.motionPath, item.motionOffset);
          const raw = await probeMedia(motionUrl);
          result.motion = summarizeProbe(raw, item.motionPath);
        } else {
          result.motion = await probeCached(item.motionPath);
        }
      } catch {
        result.motion = null;
      }
    }

    return result;
  });

  ipcMain.on('player:set-bounds', (_, rect) => {
    if (!rect) return;
    stageRect = {
      x: Number(rect.x) || 0,
      y: Number(rect.y) || 0,
      width: Number(rect.width) || 0,
      height: Number(rect.height) || 0
    };
    syncVideoBounds();
  });

  ipcMain.handle('player:hide-surface', async () => {
    liveSessionSeq++;
    currentMode = 'photo';
    livePlaying = false;
    livePreloadPromise = null;
    videoVisible = false;
    syncVideoBounds();
    if (mpv && mpv.ready) {
      await mpv.stop();
    }
  });

  ipcMain.handle('player:load-video', async (_, item, opts = {}) => {
    liveSessionSeq++;
    await ensureMpvStarted();
    currentMode = 'video';
    livePlaying = false;
    livePreloadPromise = null;
    const src = getPlayableMotionSource(item);
    if (!src) throw new Error('Invalid video item');
    await mpv.loadFile(src, {
      autoplay: opts.autoplay !== false,
      loop: Boolean(opts.loop),
      mute: opts.mute ?? null
    });
    videoVisible = true;
    syncVideoBounds();
  });

  ipcMain.handle('player:preload-live', async (_, item) => {
    const seq = ++liveSessionSeq;
    livePreloadPromise = (async () => {
      await ensureMpvStarted();
      if (seq !== liveSessionSeq) return;
      currentMode = 'live';
      livePlaying = false;
      videoVisible = false;
      syncVideoBounds();
      const src = getPlayableMotionSource(item);
      if (!src || seq !== liveSessionSeq) return;
      await mpv.loadFile(src, { autoplay: false, loop: false });
    })();
    return livePreloadPromise;
  });

  ipcMain.handle('player:play-live', async (_, opts = {}) => {
    const seq = liveSessionSeq;
    if (livePreloadPromise) {
      await livePreloadPromise.catch(() => {});
    }
    if (seq !== liveSessionSeq) return;
    await ensureMpvStarted();
    if (seq !== liveSessionSeq) return;
    currentMode = 'live';
    liveLoop = Boolean(opts.loop);
    livePlaying = true;

    const src = opts.item ? getPlayableMotionSource(opts.item) : null;
    if (src && mpv.state.path !== src) {
      await mpv.loadFile(src, { autoplay: false, loop: liveLoop });
    }
    if (!mpv.fileLoaded) {
      await mpv.waitForFileLoaded(4000);
    }
    if (seq !== liveSessionSeq) return;

    await mpv.setProperty('loop-file', liveLoop ? 'inf' : 'no');
    if (typeof opts.mute === 'boolean') {
      await mpv.setMute(opts.mute);
    }
    await mpv.seekAbsolute(0).catch(() => {});
    await mpv.play();
    videoVisible = true;
    syncVideoBounds();
  });

  ipcMain.handle('player:stop-live', async () => {
    liveSessionSeq++;
    livePlaying = false;
    videoVisible = false;
    syncVideoBounds();
    if (mpv && mpv.ready) {
      await mpv.pause();
      await mpv.seekAbsolute(0).catch(() => {});
    }
  });

  ipcMain.handle('player:play', () => mpv && mpv.play());
  ipcMain.handle('player:pause', () => mpv && mpv.pause());
  ipcMain.handle('player:toggle-pause', () => mpv && mpv.togglePause());
  ipcMain.handle('player:seek', (_, sec) => mpv && mpv.seekAbsolute(sec));
  ipcMain.handle('player:seek-relative', (_, delta) => mpv && mpv.seekRelative(delta));
  ipcMain.handle('player:step-frame', (_, dir) => mpv && mpv.stepFrame(dir));
  ipcMain.handle('player:set-speed', (_, speed) => mpv && mpv.setSpeed(speed));
  ipcMain.handle('player:set-volume', (_, vol) => mpv && mpv.setVolume(vol));
  ipcMain.handle('player:set-mute', (_, muted) => mpv && mpv.setMute(muted));

  ipcMain.handle('window:toggle-fullscreen', () => {
    if (!mainWin) return false;
    const next = !mainWin.isFullScreen();
    mainWin.setFullScreen(next);
    return next;
  });

  ipcMain.handle('window:is-fullscreen', () => {
    return mainWin ? mainWin.isFullScreen() : false;
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  pendingInitialPaths = extractMediaArgs(process.argv);

  app.on('second-instance', async (_, commandLine) => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.focus();
      const paths = extractMediaArgs(commandLine);
      if (paths.length > 0) {
        const dataset = await buildDatasetFromPaths(paths);
        mainWin.webContents.send('media:opened-external', dataset);
      }
    }
  });

  app.on('open-file', async (event, filePath) => {
    event.preventDefault();
    if (!filePath || !fs.existsSync(filePath)) return;
    if (mainWin && !mainWin.isDestroyed() && mediaServer) {
      const dataset = await buildDatasetFromPaths([filePath]);
      mainWin.webContents.send('media:opened-external', dataset);
    } else {
      pendingInitialPaths.push(filePath);
    }
  });

  app.whenReady().then(async () => {
    registerIpcHandlers();
    await createWindows();

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindows();
      }
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

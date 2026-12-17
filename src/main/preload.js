const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('luma', {
  openFolderDialog: () => ipcRenderer.invoke('dialog:open-folder'),
  openFilesDialog: () => ipcRenderer.invoke('dialog:open-files'),
  scanFolder: (folderPath, options) => ipcRenderer.invoke('media:scan-folder', folderPath, options),
  openPaths: (paths) => ipcRenderer.invoke('media:open-paths', paths),
  consumeInitialOpen: () => ipcRenderer.invoke('media:consume-initial-open'),
  inspectItem: (item) => ipcRenderer.invoke('media:inspect', item),

  getPathsForFiles: (fileList) => {
    const paths = [];
    for (const f of fileList) {
      try {
        const p = webUtils.getPathForFile(f);
        if (p) paths.push(p);
      } catch {
        if (f && f.path) paths.push(f.path);
      }
    }
    return paths;
  },

  player: {
    loadVideo: (item, opts) => ipcRenderer.invoke('player:load-video', item, opts),
    preloadLive: (item) => ipcRenderer.invoke('player:preload-live', item),
    playLive: (opts) => ipcRenderer.invoke('player:play-live', opts),
    stopLive: () => ipcRenderer.invoke('player:stop-live'),
    hideVideoSurface: () => ipcRenderer.invoke('player:hide-surface'),
    setBounds: (rect) => ipcRenderer.send('player:set-bounds', rect),
    play: () => ipcRenderer.invoke('player:play'),
    pause: () => ipcRenderer.invoke('player:pause'),
    togglePause: () => ipcRenderer.invoke('player:toggle-pause'),
    seek: (seconds) => ipcRenderer.invoke('player:seek', seconds),
    seekRelative: (delta) => ipcRenderer.invoke('player:seek-relative', delta),
    stepFrame: (dir) => ipcRenderer.invoke('player:step-frame', dir),
    setSpeed: (speed) => ipcRenderer.invoke('player:set-speed', speed),
    setVolume: (vol) => ipcRenderer.invoke('player:set-volume', vol),
    setMute: (muted) => ipcRenderer.invoke('player:set-mute', muted)
  },

  windowControls: {
    toggleFullscreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
    isFullscreen: () => ipcRenderer.invoke('window:is-fullscreen')
  },

  onPlayerState: (cb) => {
    const handler = (_, state) => cb(state);
    ipcRenderer.on('player:state', handler);
    return () => ipcRenderer.removeListener('player:state', handler);
  },

  onLiveEnded: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('player:live-ended', handler);
    return () => ipcRenderer.removeListener('player:live-ended', handler);
  },

  onFullscreenChange: (cb) => {
    const handler = (_, flag) => cb(flag);
    ipcRenderer.on('window:fullscreen-changed', handler);
    return () => ipcRenderer.removeListener('window:fullscreen-changed', handler);
  },

  onMpvError: (cb) => {
    const handler = (_, msg) => cb(msg);
    ipcRenderer.on('player:error', handler);
    return () => ipcRenderer.removeListener('player:error', handler);
  },

  onExternalOpen: (cb) => {
    const handler = (_, dataset) => cb(dataset);
    ipcRenderer.on('media:opened-external', handler);
    return () => ipcRenderer.removeListener('media:opened-external', handler);
  }
});

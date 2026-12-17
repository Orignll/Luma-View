const el = {
  btnOpenFolder: document.getElementById('btn-open-folder'),
  btnOpenFiles: document.getElementById('btn-open-files'),
  btnEmptyFolder: document.getElementById('btn-empty-folder'),
  btnEmptyFiles: document.getElementById('btn-empty-files'),
  chkRecursive: document.getElementById('chk-recursive'),
  sourceLabel: document.getElementById('source-label'),
  btnToggleInspector: document.getElementById('btn-toggle-inspector'),
  btnCloseInspector: document.getElementById('btn-close-inspector'),

  subbar: document.getElementById('subbar'),
  btnBackGrid: document.getElementById('btn-back-grid'),
  filterGroup: document.getElementById('filter-group'),
  countAll: document.getElementById('count-all'),
  countPhoto: document.getElementById('count-photo'),
  countVideo: document.getElementById('count-video'),
  countLive: document.getElementById('count-live'),
  sortSelect: document.getElementById('sort-select'),

  emptyState: document.getElementById('empty-state'),
  galleryView: document.getElementById('gallery-view'),
  galleryGrid: document.getElementById('gallery-grid'),
  viewerView: document.getElementById('viewer-view'),

  mediaStage: document.getElementById('media-stage'),
  photoImg: document.getElementById('photo-img'),
  stageLoading: document.getElementById('stage-loading'),
  liveIndicator: document.getElementById('live-indicator'),
  liveIndicatorText: document.getElementById('live-indicator-text'),
  stageHint: document.getElementById('stage-hint'),
  btnPrev: document.getElementById('btn-prev'),
  btnNext: document.getElementById('btn-next'),

  photoControls: document.getElementById('photo-controls'),
  btnLiveTrigger: document.getElementById('btn-live-trigger'),
  btnLiveLabel: document.getElementById('btn-live-label'),
  wrapLiveHover: document.getElementById('wrap-live-hover'),
  chkLiveHover: document.getElementById('chk-live-hover'),
  wrapLiveLoop: document.getElementById('wrap-live-loop'),
  chkLiveLoop: document.getElementById('chk-live-loop'),
  btnLiveMute: document.getElementById('btn-live-mute'),
  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnZoomReset: document.getElementById('btn-zoom-reset'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnRotatePhoto: document.getElementById('btn-rotate-photo'),
  btnPhotoFullscreen: document.getElementById('btn-photo-fullscreen'),

  videoControls: document.getElementById('video-controls'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  btnStepBack: document.getElementById('btn-step-back'),
  btnStepFwd: document.getElementById('btn-step-fwd'),
  timeDisplay: document.getElementById('time-display'),
  seekSlider: document.getElementById('seek-slider'),
  speedSelect: document.getElementById('speed-select'),
  chkVideoLoop: document.getElementById('chk-video-loop'),
  btnVideoMute: document.getElementById('btn-video-mute'),
  volumeSlider: document.getElementById('volume-slider'),
  btnVideoFullscreen: document.getElementById('btn-video-fullscreen'),

  filmstrip: document.getElementById('filmstrip'),
  inspectorDrawer: document.getElementById('inspector-drawer'),
  inspectorBody: document.getElementById('inspector-body'),
  dropOverlay: document.getElementById('drop-overlay'),
  toast: document.getElementById('toast')
};

const SPEEDS = [0.25, 0.5, 1, 1.25, 1.5, 2];

const state = {
  allItems: [],
  filteredItems: [],
  folderPath: null,
  sourceLabel: '',
  filter: 'all',
  sortBy: 'name-asc',
  viewMode: 'empty', // 'empty' | 'grid' | 'viewer'
  selectedId: null,
  inspectorOpen: false,
  loadSeq: 0,

  zoom: 1,
  panX: 0,
  panY: 0,
  rotation: 0,
  dragging: false,
  dragStartX: 0,
  dragStartY: 0,

  livePlaying: false,
  liveHoldTimer: null,
  liveHolding: false,
  liveMuted: false,

  videoDuration: 0,
  videoTimePos: 0,
  videoPaused: true,
  videoSpeed: 1,
  videoVolume: 100,
  videoMuted: false,
  hwdecCurrent: null,
  isSeeking: false,
  toastTimer: null
};

function showToast(msg, durationMs = 3200) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.classList.add('hidden');
  }, durationMs);
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 10 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSelectedItem() {
  return state.filteredItems.find((i) => i.id === state.selectedId) || null;
}

function syncStageBounds() {
  if (state.viewMode !== 'viewer') {
    window.luma.player.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    return;
  }
  const rect = el.mediaStage.getBoundingClientRect();
  window.luma.player.setBounds({
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height
  });
}

const stageResizeObserver = new ResizeObserver(() => {
  syncStageBounds();
});
stageResizeObserver.observe(el.mediaStage);
window.addEventListener('resize', syncStageBounds);

function updateCounts() {
  const photos = state.allItems.filter((i) => i.type === 'photo').length;
  const videos = state.allItems.filter((i) => i.type === 'video').length;
  const lives = state.allItems.filter((i) => i.type === 'live-photo').length;
  el.countAll.textContent = state.allItems.length;
  el.countPhoto.textContent = photos;
  el.countVideo.textContent = videos;
  el.countLive.textContent = lives;
}

function applyFilterAndSort() {
  const filtered = state.allItems.filter((item) => {
    if (state.filter === 'all') return true;
    return item.type === state.filter;
  });

  filtered.sort((a, b) => {
    switch (state.sortBy) {
      case 'date-desc':
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      case 'date-asc':
        return (a.mtimeMs || 0) - (b.mtimeMs || 0);
      case 'size-desc':
        return (b.size || 0) - (a.size || 0);
      case 'name-asc':
      default:
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    }
  });

  state.filteredItems = filtered;
  renderGallery();
  renderFilmstrip();
}

function renderGallery() {
  el.galleryGrid.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const item of state.filteredItems) {
    const card = document.createElement('div');
    card.className = 'media-card';
    card.dataset.id = item.id;

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = item.thumbUrl;
    img.alt = item.name;
    card.appendChild(img);

    const badges = document.createElement('div');
    badges.className = 'card-badges';

    if (item.type === 'live-photo') {
      const b = document.createElement('span');
      b.className = 'badge badge-live';
      b.textContent = item.liveSubtype === 'motion-photo' ? 'MOTION' : 'LIVE';
      badges.appendChild(b);
    } else if (item.type === 'video') {
      const b = document.createElement('span');
      b.className = 'badge badge-video';
      b.textContent = 'VIDEO';
      badges.appendChild(b);
    } else {
      badges.appendChild(document.createElement('span'));
    }

    const extBadge = document.createElement('span');
    extBadge.className = 'badge badge-ext';
    extBadge.textContent = item.ext.replace('.', '').toUpperCase();
    badges.appendChild(extBadge);
    card.appendChild(badges);

    const footer = document.createElement('div');
    footer.className = 'card-footer';
    footer.textContent = item.name;
    card.appendChild(footer);

    card.addEventListener('click', () => {
      openViewerForItem(item.id);
    });

    frag.appendChild(card);
  }

  el.galleryGrid.appendChild(frag);
}

function renderFilmstrip() {
  el.filmstrip.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const item of state.filteredItems) {
    const thumb = document.createElement('div');
    thumb.className = 'film-item';
    if (item.id === state.selectedId) thumb.classList.add('active');
    thumb.dataset.id = item.id;
    thumb.title = item.name;

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = item.thumbUrl;
    img.alt = item.name;
    thumb.appendChild(img);

    if (item.type === 'live-photo' || item.type === 'video') {
      const dot = document.createElement('span');
      dot.className = `film-dot ${item.type === 'live-photo' ? 'live' : 'video'}`;
      thumb.appendChild(dot);
    }

    thumb.addEventListener('click', () => {
      openViewerForItem(item.id);
    });

    frag.appendChild(thumb);
  }

  el.filmstrip.appendChild(frag);
}

function setViewMode(mode) {
  state.viewMode = mode;
  el.emptyState.classList.toggle('hidden', mode !== 'empty');
  el.galleryView.classList.toggle('hidden', mode !== 'grid');
  el.viewerView.classList.toggle('hidden', mode !== 'viewer');
  el.subbar.classList.toggle('hidden', mode === 'empty');
  el.btnBackGrid.classList.toggle('hidden', mode !== 'viewer');

  if (mode !== 'viewer') {
    state.livePlaying = false;
    window.luma.player.hideVideoSurface().catch(() => {});
  }
  requestAnimationFrame(syncStageBounds);
}

async function applyDataset(dataset) {
  if (!dataset || !Array.isArray(dataset.items)) return;

  state.allItems = dataset.items;
  state.folderPath = dataset.folderPath || null;
  state.sourceLabel = dataset.sourceLabel || '';
  el.sourceLabel.textContent = state.sourceLabel
    ? `${state.sourceLabel} (${state.allItems.length} item)`
    : `${state.allItems.length} item`;

  updateCounts();
  applyFilterAndSort();

  if (state.allItems.length === 0) {
    setViewMode('empty');
    showToast('Tidak ditemukan file foto atau video yang didukung di lokasi tersebut.');
    return;
  }

  // If user dropped/opened 1–2 direct items, jump straight into Viewer!
  if (state.filteredItems.length <= 2) {
    await openViewerForItem(state.filteredItems[0].id);
  } else {
    state.selectedId = state.filteredItems[0].id;
    setViewMode('grid');
  }
}

function applyPhotoTransform() {
  el.photoImg.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom}) rotate(${state.rotation}deg)`;
  el.btnZoomReset.textContent = `${Math.round(state.zoom * 100)}%`;
  el.photoImg.style.cursor = state.zoom > 1 ? (state.dragging ? 'grabbing' : 'grab') : 'default';
}

function resetPhotoTransform() {
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  state.rotation = 0;
  applyPhotoTransform();
}

function updateLiveUi() {
  const item = getSelectedItem();
  const isLive = Boolean(item && item.type === 'live-photo');
  el.btnLiveTrigger.classList.toggle('hidden', !isLive);
  el.wrapLiveHover.classList.toggle('hidden', !isLive);
  el.wrapLiveLoop.classList.toggle('hidden', !isLive);
  el.btnLiveMute.classList.toggle('hidden', !isLive);
  el.liveIndicator.classList.toggle('hidden', !isLive);

  el.btnLiveTrigger.classList.toggle('is-playing', state.livePlaying);
  el.liveIndicator.classList.toggle('is-playing', state.livePlaying);
  el.btnLiveLabel.textContent = state.livePlaying ? 'Hentikan Live' : 'Putar Live Photo';

  el.btnLiveMute.querySelector('.ico-vol').classList.toggle('hidden', state.liveMuted);
  el.btnLiveMute.querySelector('.ico-mute').classList.toggle('hidden', !state.liveMuted);
}

async function startLivePlayback() {
  const item = getSelectedItem();
  if (!item || item.type !== 'live-photo' || state.livePlaying) return;
  if (state.zoom > 1.05 || state.rotation !== 0) {
    resetPhotoTransform();
  }
  state.livePlaying = true;
  updateLiveUi();
  syncStageBounds();
  try {
    await window.luma.player.playLive({
      item,
      loop: el.chkLiveLoop.checked,
      mute: state.liveMuted
    });
  } catch (err) {
    state.livePlaying = false;
    updateLiveUi();
    showToast(`Gagal memutar Live Photo: ${err.message}`);
  }
}

async function stopLivePlayback() {
  if (!state.livePlaying) return;
  state.livePlaying = false;
  updateLiveUi();
  await window.luma.player.stopLive().catch(() => {});
}

async function openViewerForItem(itemId) {
  const item = state.filteredItems.find((i) => i.id === itemId);
  if (!item) return;

  const seq = ++state.loadSeq;
  state.selectedId = item.id;
  state.livePlaying = false;
  state.liveHolding = false;
  clearTimeout(state.liveHoldTimer);

  setViewMode('viewer');
  resetPhotoTransform();

  for (const node of el.filmstrip.querySelectorAll('.film-item')) {
    const active = node.dataset.id === item.id;
    node.classList.toggle('active', active);
    if (active) node.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }

  el.sourceLabel.textContent = `${item.name} — ${state.sourceLabel}`;
  el.stageLoading.classList.remove('hidden');
  el.stageHint.classList.add('hidden');

  if (item.type === 'video') {
    el.photoImg.classList.add('hidden');
    el.photoControls.classList.add('hidden');
    el.videoControls.classList.remove('hidden');
    el.liveIndicator.classList.add('hidden');

    syncStageBounds();
    try {
      await window.luma.player.loadVideo(item, {
        autoplay: true,
        loop: el.chkVideoLoop.checked,
        mute: state.videoMuted
      });
    } catch (err) {
      if (seq === state.loadSeq) {
        showToast(`Gagal memutar video: ${err.message}`);
      }
    } finally {
      if (seq === state.loadSeq) {
        el.stageLoading.classList.add('hidden');
      }
    }
  } else {
    el.videoControls.classList.add('hidden');
    el.photoControls.classList.remove('hidden');
    el.photoImg.classList.remove('hidden');
    await window.luma.player.hideVideoSurface().catch(() => {});

    el.photoImg.onload = () => {
      if (seq === state.loadSeq) {
        el.stageLoading.classList.add('hidden');
      }
    };
    el.photoImg.onerror = () => {
      if (seq === state.loadSeq) {
        el.stageLoading.classList.add('hidden');
        showToast(`Gagal membuka foto ${item.name}`);
      }
    };
    el.photoImg.src = item.photoUrl;

    if (item.type === 'live-photo') {
      el.liveIndicatorText.textContent = item.liveSubtype === 'motion-photo' ? 'MOTION' : 'LIVE';
      el.stageHint.textContent = 'Tahan klik pada foto atau klik "Putar Live Photo"';
      el.stageHint.classList.remove('hidden');
      updateLiveUi();
      window.luma.player.preloadLive(item).catch(() => {});
    } else {
      updateLiveUi();
    }
  }

  if (state.inspectorOpen) {
    refreshInspector(item);
  }
}

function stepItem(delta) {
  if (state.filteredItems.length === 0) return;
  const idx = state.filteredItems.findIndex((i) => i.id === state.selectedId);
  const nextIdx = idx === -1
    ? 0
    : (idx + delta + state.filteredItems.length) % state.filteredItems.length;
  openViewerForItem(state.filteredItems[nextIdx].id);
}

async function refreshInspector(item) {
  if (!item) {
    el.inspectorBody.innerHTML = '<p class="inspector-empty">Pilih media untuk melihat detail metadata dan codec.</p>';
    return;
  }

  el.inspectorBody.innerHTML = '<p class="inspector-empty">Menganalisis codec &amp; metadata...</p>';
  try {
    const info = await window.luma.inspectItem(item);
    if (getSelectedItem()?.id !== item.id) return;

    const badges = [];
    if (item.type === 'live-photo') {
      badges.push({
        label: item.liveSubtype === 'motion-photo' ? 'Android Motion Photo' : 'Apple Live Photo',
        hdr: true
      });
    } else if (item.type === 'video') {
      badges.push({ label: 'Video Langsung (GPU)', hdr: false });
    } else {
      badges.push({ label: 'Foto', hdr: false });
    }

    const vMeta = info.motion;
    const pMeta = info.still;
    const primary = vMeta || pMeta || {};

    if (primary.videoCodec) badges.push({ label: primary.videoCodec.toUpperCase(), hdr: false });
    if (vMeta && vMeta.hdrLabel) badges.push({ label: vMeta.hdrLabel, hdr: true });
    if (state.hwdecCurrent && item.type === 'video') {
      badges.push({ label: `HW: ${state.hwdecCurrent}`, hdr: false });
    }

    const renderSection = (title, rows) => {
      const valid = rows.filter(([, v]) => v !== null && v !== undefined && v !== '');
      if (valid.length === 0) return '';
      return `
        <div class="insp-section">
          <h3>${escapeHtml(title)}</h3>
          ${valid.map(([k, v]) => `
            <div class="insp-kv">
              <span class="insp-k">${escapeHtml(k)}</span>
              <span class="insp-v">${escapeHtml(v)}</span>
            </div>
          `).join('')}
        </div>
      `;
    };

    const html = `
      <div class="insp-badges">
        ${badges.map((b) => `<span class="insp-badge ${b.hdr ? 'hdr' : ''}">${escapeHtml(b.label)}</span>`).join('')}
      </div>
      ${renderSection('File', [
        ['Nama', item.name],
        ['Format', item.ext.replace('.', '').toUpperCase()],
        ['Ukuran Total', formatBytes(item.size)],
        ['Lokasi', item.path]
      ])}
      ${pMeta ? renderSection(item.type === 'live-photo' ? 'Komponen Foto (Still)' : 'Detail Visual', [
        ['Codec', pMeta.videoCodec ? pMeta.videoCodec.toUpperCase() : null],
        ['Resolusi', pMeta.width && pMeta.height ? `${pMeta.width} × ${pMeta.height}` : null],
        ['Color Space', pMeta.colorPrimaries || pMeta.colorSpace],
        ['Pixel Format', pMeta.pixFmt],
        ['Rotasi', pMeta.rotation ? `${pMeta.rotation}°` : '0°']
      ]) : ''}
      ${vMeta ? renderSection(item.type === 'live-photo' ? 'Komponen Gerak (Live Video)' : 'Stream Video', [
        ['File Gerak', item.motionOffset ? 'Embedded MP4 di JPEG' : (item.motionPath ? item.motionPath.split(/[\\/]/).pop() : null)],
        ['Codec Video', vMeta.videoCodec ? `${vMeta.videoCodec.toUpperCase()}${vMeta.profile ? ` (${vMeta.profile})` : ''}` : null],
        ['Resolusi', vMeta.width && vMeta.height ? `${vMeta.width} × ${vMeta.height}` : null],
        ['Frame Rate', vMeta.fps ? `${vMeta.fps} fps` : null],
        ['Durasi', vMeta.duration ? `${vMeta.duration.toFixed(2)} dtk` : null],
        ['Bitrate', vMeta.bitRate ? `${Math.round(vMeta.bitRate / 1000)} kbps` : null],
        ['HDR / Transfer', vMeta.hdrLabel || vMeta.colorTransfer || 'SDR'],
        ['Color Primaries', vMeta.colorPrimaries],
        ['Pixel Format', vMeta.pixFmt],
        ['Audio', vMeta.audioCodec ? `${vMeta.audioCodec.toUpperCase()} (${vMeta.audioChannels || '?'}ch, ${vMeta.audioSampleRate || '?'} Hz)` : 'Tanpa audio']
      ]) : ''}
      ${renderSection('Kamera & Apple Metadata', [
        ['Perangkat', [primary.cameraMake, primary.cameraModel].filter(Boolean).join(' ')],
        ['Waktu Rekam', primary.creationTime],
        ['Content ID', primary.contentIdentifier],
        ['Motion Offset', item.motionOffset ? `${item.motionOffset} bytes` : null]
      ])}
    `;

    el.inspectorBody.innerHTML = html;
  } catch (err) {
    el.inspectorBody.innerHTML = `<p class="inspector-empty">Gagal membaca metadata: ${escapeHtml(err.message)}</p>`;
  }
}

function toggleInspector(forceVal) {
  state.inspectorOpen = typeof forceVal === 'boolean' ? forceVal : !state.inspectorOpen;
  el.inspectorDrawer.classList.toggle('hidden', !state.inspectorOpen);
  el.btnToggleInspector.classList.toggle('active', state.inspectorOpen);
  requestAnimationFrame(syncStageBounds);
  if (state.inspectorOpen) {
    refreshInspector(getSelectedItem());
  }
}

// Button & Dialog Listeners
async function handleOpenFolder() {
  const res = await window.luma.openFolderDialog();
  if (res) await applyDataset(res);
}

async function handleOpenFiles() {
  const res = await window.luma.openFilesDialog();
  if (res) await applyDataset(res);
}

el.btnOpenFolder.addEventListener('click', handleOpenFolder);
el.btnEmptyFolder.addEventListener('click', handleOpenFolder);
el.btnOpenFiles.addEventListener('click', handleOpenFiles);
el.btnEmptyFiles.addEventListener('click', handleOpenFiles);

el.chkRecursive.addEventListener('change', async () => {
  if (!state.folderPath) return;
  const res = await window.luma.scanFolder(state.folderPath, { recursive: el.chkRecursive.checked });
  await applyDataset(res);
});

el.btnBackGrid.addEventListener('click', () => {
  setViewMode('grid');
});

el.filterGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-pill');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  for (const p of el.filterGroup.querySelectorAll('.filter-pill')) {
    p.classList.toggle('active', p === btn);
  }
  applyFilterAndSort();
});

el.sortSelect.addEventListener('change', () => {
  state.sortBy = el.sortSelect.value;
  applyFilterAndSort();
});

el.btnToggleInspector.addEventListener('click', () => toggleInspector());
el.btnCloseInspector.addEventListener('click', () => toggleInspector(false));

el.btnPrev.addEventListener('click', () => stepItem(-1));
el.btnNext.addEventListener('click', () => stepItem(1));

// Photo zoom, pan, rotate
el.mediaStage.addEventListener('wheel', (e) => {
  const item = getSelectedItem();
  if (!item || item.type === 'video' || state.livePlaying) return;
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  state.zoom = Math.min(8, Math.max(1, state.zoom * factor));
  if (state.zoom <= 1.01) {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
  }
  applyPhotoTransform();
}, { passive: false });

el.mediaStage.addEventListener('pointerdown', (e) => {
  const item = getSelectedItem();
  if (!item) return;

  if (item.type === 'live-photo' && e.button === 0 && state.zoom <= 1.05) {
    clearTimeout(state.liveHoldTimer);
    state.liveHolding = false;
    state.liveHoldTimer = setTimeout(() => {
      state.liveHolding = true;
      startLivePlayback();
    }, 170);
    return;
  }

  if (item.type !== 'video' && state.zoom > 1 && e.button === 0) {
    state.dragging = true;
    state.dragStartX = e.clientX - state.panX;
    state.dragStartY = e.clientY - state.panY;
    el.photoImg.classList.add('is-dragging');
  }
});

window.addEventListener('pointermove', (e) => {
  if (!state.dragging) return;
  state.panX = e.clientX - state.dragStartX;
  state.panY = e.clientY - state.dragStartY;
  applyPhotoTransform();
});

window.addEventListener('pointerup', () => {
  if (state.dragging) {
    state.dragging = false;
    el.photoImg.classList.remove('is-dragging');
  }
  clearTimeout(state.liveHoldTimer);
  if (state.liveHolding) {
    state.liveHolding = false;
    stopLivePlayback();
  }
});

el.mediaStage.addEventListener('click', () => {
  const item = getSelectedItem();
  if (!item) return;
  if (item.type === 'video') {
    window.luma.player.togglePause();
  }
});

el.mediaStage.addEventListener('dblclick', () => {
  const item = getSelectedItem();
  if (!item) return;
  if (item.type === 'video') {
    window.luma.windowControls.toggleFullscreen();
  } else if (state.zoom > 1) {
    resetPhotoTransform();
  } else {
    state.zoom = 2.2;
    applyPhotoTransform();
  }
});

el.mediaStage.addEventListener('mouseenter', () => {
  const item = getSelectedItem();
  if (item && item.type === 'live-photo' && el.chkLiveHover.checked) {
    startLivePlayback();
  }
});

el.mediaStage.addEventListener('mouseleave', () => {
  clearTimeout(state.liveHoldTimer);
  if (state.liveHolding) {
    state.liveHolding = false;
    stopLivePlayback();
  } else if (el.chkLiveHover.checked && state.livePlaying) {
    stopLivePlayback();
  }
});

// Live Photo Controls
el.btnLiveTrigger.addEventListener('click', () => {
  if (state.livePlaying) {
    stopLivePlayback();
  } else {
    startLivePlayback();
  }
});

el.btnLiveMute.addEventListener('click', async () => {
  state.liveMuted = !state.liveMuted;
  updateLiveUi();
  if (state.livePlaying) {
    await window.luma.player.setMute(state.liveMuted);
  }
});

el.btnZoomIn.addEventListener('click', () => {
  state.zoom = Math.min(8, state.zoom * 1.25);
  applyPhotoTransform();
});

el.btnZoomOut.addEventListener('click', () => {
  state.zoom = Math.max(1, state.zoom / 1.25);
  if (state.zoom <= 1.01) {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
  }
  applyPhotoTransform();
});

el.btnZoomReset.addEventListener('click', resetPhotoTransform);

el.btnRotatePhoto.addEventListener('click', () => {
  state.rotation = (state.rotation + 90) % 360;
  applyPhotoTransform();
});

el.btnPhotoFullscreen.addEventListener('click', () => window.luma.windowControls.toggleFullscreen());
el.btnVideoFullscreen.addEventListener('click', () => window.luma.windowControls.toggleFullscreen());

// Video Controls
el.btnPlayPause.addEventListener('click', () => window.luma.player.togglePause());
el.btnStepBack.addEventListener('click', () => window.luma.player.stepFrame(-1));
el.btnStepFwd.addEventListener('click', () => window.luma.player.stepFrame(1));

el.seekSlider.addEventListener('pointerdown', () => {
  state.isSeeking = true;
});

el.seekSlider.addEventListener('input', () => {
  if (state.videoDuration > 0) {
    const target = (Number(el.seekSlider.value) / 1000) * state.videoDuration;
    el.timeDisplay.textContent = `${formatTime(target)} / ${formatTime(state.videoDuration)}`;
  }
});

el.seekSlider.addEventListener('change', async () => {
  if (state.videoDuration > 0) {
    const target = (Number(el.seekSlider.value) / 1000) * state.videoDuration;
    await window.luma.player.seek(target);
  }
  state.isSeeking = false;
});

el.speedSelect.addEventListener('change', () => {
  window.luma.player.setSpeed(Number(el.speedSelect.value));
});

el.chkVideoLoop.addEventListener('change', () => {
  const item = getSelectedItem();
  if (item && item.type === 'video') {
    window.luma.player.loadVideo(item, { autoplay: !state.videoPaused, loop: el.chkVideoLoop.checked });
  }
});

el.btnVideoMute.addEventListener('click', () => {
  window.luma.player.setMute(!state.videoMuted);
});

el.volumeSlider.addEventListener('input', () => {
  window.luma.player.setVolume(Number(el.volumeSlider.value));
});

// Events from Main / mpv
window.luma.onPlayerState((s) => {
  state.videoDuration = s.duration || 0;
  state.videoTimePos = s.timePos || 0;
  state.videoPaused = Boolean(s.pause);
  state.videoMuted = Boolean(s.mute);
  state.videoVolume = typeof s.volume === 'number' ? s.volume : 100;
  state.hwdecCurrent = s.hwdecCurrent || null;

  el.btnPlayPause.querySelector('.ico-play').classList.toggle('hidden', !state.videoPaused);
  el.btnPlayPause.querySelector('.ico-pause').classList.toggle('hidden', state.videoPaused);

  el.btnVideoMute.querySelector('.ico-vol').classList.toggle('hidden', state.videoMuted);
  el.btnVideoMute.querySelector('.ico-mute').classList.toggle('hidden', !state.videoMuted);

  if (!state.isSeeking) {
    const ratio = state.videoDuration > 0 ? Math.min(1, Math.max(0, state.videoTimePos / state.videoDuration)) : 0;
    el.seekSlider.value = Math.round(ratio * 1000);
    el.timeDisplay.textContent = `${formatTime(state.videoTimePos)} / ${formatTime(state.videoDuration)}`;
  }

  if (document.activeElement !== el.volumeSlider) {
    el.volumeSlider.value = Math.round(state.videoVolume);
  }
  if (typeof s.speed === 'number') {
    state.videoSpeed = s.speed;
  }
});

window.luma.onLiveEnded(() => {
  state.livePlaying = false;
  updateLiveUi();
});

window.luma.onFullscreenChange((isFs) => {
  document.body.classList.toggle('is-fullscreen', isFs);
  requestAnimationFrame(syncStageBounds);
});

window.luma.onMpvError((msg) => {
  showToast(msg, 4500);
});

window.luma.onExternalOpen(async (dataset) => {
  if (dataset) {
    await applyDataset(dataset);
  }
});

// Check if launched via Windows "Open With" or file association
(async () => {
  try {
    const initial = await window.luma.consumeInitialOpen();
    if (initial) {
      await applyDataset(initial);
    }
  } catch (err) {
    showToast(`Gagal membuka file awal: ${err.message}`);
  }
})();

// Drag & Drop across entire window
let dragDepth = 0;

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  el.dropOverlay.classList.remove('hidden');
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
});

window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    el.dropOverlay.classList.add('hidden');
  }
});

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropOverlay.classList.add('hidden');
  const paths = window.luma.getPathsForFiles(e.dataTransfer.files);
  if (paths.length > 0) {
    const res = await window.luma.openPaths(paths);
    await applyDataset(res);
  }
});

// Keyboard Shortcuts
window.addEventListener('keydown', async (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    if (e.shiftKey) await handleOpenFiles();
    else await handleOpenFolder();
    return;
  }

  if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) {
    if (e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  }

  const item = getSelectedItem();
  const key = e.key;

  if (key === 'Escape') {
    const isFs = await window.luma.windowControls.isFullscreen();
    if (isFs) {
      await window.luma.windowControls.toggleFullscreen();
    } else if (state.viewMode === 'viewer') {
      setViewMode('grid');
    }
    return;
  }

  if (key.toLowerCase() === 'i') {
    toggleInspector();
    return;
  }

  if (key.toLowerCase() === 'f' && state.viewMode === 'viewer') {
    await window.luma.windowControls.toggleFullscreen();
    return;
  }

  if (state.viewMode !== 'viewer' || !item) return;

  if (key === ' ') {
    e.preventDefault();
    if (item.type === 'video') {
      await window.luma.player.togglePause();
    } else if (item.type === 'live-photo') {
      if (state.livePlaying) await stopLivePlayback();
      else await startLivePlayback();
    }
  } else if (key === 'ArrowLeft') {
    e.preventDefault();
    if (item.type === 'video') await window.luma.player.seekRelative(-5);
    else stepItem(-1);
  } else if (key === 'ArrowRight') {
    e.preventDefault();
    if (item.type === 'video') await window.luma.player.seekRelative(5);
    else stepItem(1);
  } else if (key === 'ArrowUp' || key === 'PageUp') {
    e.preventDefault();
    stepItem(-1);
  } else if (key === 'ArrowDown' || key === 'PageDown') {
    e.preventDefault();
    stepItem(1);
  } else if (key === ',' && item.type === 'video') {
    await window.luma.player.stepFrame(-1);
  } else if (key === '.' && item.type === 'video') {
    await window.luma.player.stepFrame(1);
  } else if (key === '[' && item.type === 'video') {
    const idx = SPEEDS.indexOf(Number(el.speedSelect.value));
    const next = SPEEDS[Math.max(0, (idx === -1 ? 2 : idx) - 1)];
    el.speedSelect.value = String(next);
    await window.luma.player.setSpeed(next);
  } else if (key === ']' && item.type === 'video') {
    const idx = SPEEDS.indexOf(Number(el.speedSelect.value));
    const next = SPEEDS[Math.min(SPEEDS.length - 1, (idx === -1 ? 2 : idx) + 1)];
    el.speedSelect.value = String(next);
    await window.luma.player.setSpeed(next);
  } else if (key.toLowerCase() === 'm') {
    if (item.type === 'video') {
      await window.luma.player.setMute(!state.videoMuted);
    } else if (item.type === 'live-photo') {
      state.liveMuted = !state.liveMuted;
      updateLiveUi();
      if (state.livePlaying) await window.luma.player.setMute(state.liveMuted);
    }
  } else if (key.toLowerCase() === 'r' && item.type !== 'video') {
    state.rotation = (state.rotation + 90) % 360;
    applyPhotoTransform();
  } else if ((key === '+' || key === '=') && item.type !== 'video') {
    state.zoom = Math.min(8, state.zoom * 1.25);
    applyPhotoTransform();
  } else if (key === '-' && item.type !== 'video') {
    state.zoom = Math.max(1, state.zoom / 1.25);
    if (state.zoom <= 1.01) {
      state.zoom = 1;
      state.panX = 0;
      state.panY = 0;
    }
    applyPhotoTransform();
  } else if (key === '0' && item.type !== 'video') {
    resetPhotoTransform();
  }
});

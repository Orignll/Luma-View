const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');

function resolveMpvBinary() {
  const candidates = [
    process.env.MPV_PATH,
    process.resourcesPath ? path.join(process.resourcesPath, 'vendor', 'mpv', 'mpv.exe') : null,
    path.join(__dirname, '..', '..', 'vendor', 'mpv', 'mpv.exe'),
    'C:\\Program Files\\mpv\\mpv.exe',
    'mpv.exe'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === 'mpv.exe' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'mpv.exe';
}

function hwndBufferToId(buf) {
  if (!buf || buf.length === 0) {
    throw new Error('Invalid native window handle buffer');
  }
  if (buf.length >= 8) {
    return buf.readBigUInt64LE(0).toString();
  }
  return buf.readUInt32LE(0).toString();
}

class MpvController extends EventEmitter {
  constructor() {
    super();
    this.mpvBin = resolveMpvBinary();
    this.proc = null;
    this.socket = null;
    this.pipePath = null;
    this.wid = null;
    this.requestId = 1;
    this.pending = new Map();
    this.rxBuffer = '';
    this.ready = false;
    this.disposed = false;
    this.state = {
      path: null,
      pause: true,
      timePos: 0,
      duration: 0,
      eofReached: false,
      speed: 1,
      volume: 100,
      mute: false,
      videoParams: null,
      hwdecCurrent: null
    };
  }

  async start(nativeWindowHandleBuffer) {
    if (this.proc) return;
    this.disposed = false;
    this.wid = hwndBufferToId(nativeWindowHandleBuffer);
    this.pipePath = `\\\\.\\pipe\\lumaview-mpv-${process.pid}-${Date.now()}`;

    const args = [
      `--wid=${this.wid}`,
      `--input-ipc-server=${this.pipePath}`,
      '--idle=yes',
      '--keep-open=yes',
      '--vo=gpu-next,gpu',
      '--hwdec=auto-safe',
      '--tone-mapping=auto',
      '--hdr-compute-peak=yes',
      '--hr-seek=yes',
      '--keepaspect=yes',
      '--background-color=#090a0e',
      '--no-osc',
      '--no-osd-bar',
      '--osd-level=0',
      '--no-input-default-bindings',
      '--input-vo-keyboard=no',
      '--no-input-cursor',
      '--quiet'
    ];

    this.proc = spawn(this.mpvBin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    this.proc.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        this.emit('log', msg);
      }
    });

    this.proc.on('exit', (code) => {
      this.ready = false;
      this._rejectAllPending(new Error(`mpv exited with code ${code}`));
      if (this.socket) {
        this.socket.destroy();
        this.socket = null;
      }
      this.proc = null;
      this.emit('exit', code);
    });

    await this._connectPipeWithRetry(50, 80);
    await this._setupObservers();
    this.ready = true;
    this.emit('ready');
  }

  _connectPipeWithRetry(maxAttempts, delayMs) {
    return new Promise((resolve, reject) => {
      let attempt = 0;

      const tryConnect = () => {
        if (this.disposed || !this.proc) {
          reject(new Error('mpv stopped before IPC connected'));
          return;
        }
        attempt++;
        const client = net.createConnection(this.pipePath);

        const onError = (err) => {
          client.destroy();
          if (attempt >= maxAttempts) {
            reject(new Error(`Failed to connect to mpv IPC pipe after ${attempt} attempts: ${err.message}`));
            return;
          }
          setTimeout(tryConnect, delayMs);
        };

        client.once('error', onError);
        client.once('connect', () => {
          client.removeListener('error', onError);
          this._attachSocket(client);
          resolve();
        });
      };

      tryConnect();
    });
  }

  _attachSocket(client) {
    this.socket = client;
    this.rxBuffer = '';

    client.on('data', (chunk) => {
      this.rxBuffer += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = this.rxBuffer.indexOf('\n')) !== -1) {
        const line = this.rxBuffer.slice(0, nlIdx).trim();
        this.rxBuffer = this.rxBuffer.slice(nlIdx + 1);
        if (line) this._handleIpcLine(line);
      }
    });

    client.on('error', (err) => {
      this.emit('log', `IPC socket error: ${err.message}`);
    });
  }

  _handleIpcLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (typeof msg.request_id === 'number') {
      const waiter = this.pending.get(msg.request_id);
      if (waiter) {
        this.pending.delete(msg.request_id);
        if (msg.error && msg.error !== 'success') {
          waiter.reject(new Error(msg.error));
        } else {
          waiter.resolve(msg.data);
        }
      }
      return;
    }

    if (msg.event === 'property-change') {
      this._handlePropertyChange(msg.name, msg.data);
    } else if (msg.event === 'file-loaded') {
      this.emit('file-loaded');
    } else if (msg.event === 'end-file') {
      this.emit('end-file', msg);
    }
  }

  _handlePropertyChange(name, value) {
    switch (name) {
      case 'path':
        this.state.path = value || null;
        break;
      case 'pause':
        this.state.pause = Boolean(value);
        break;
      case 'time-pos':
        if (typeof value === 'number') this.state.timePos = value;
        break;
      case 'duration':
        if (typeof value === 'number') this.state.duration = value;
        break;
      case 'eof-reached':
        this.state.eofReached = Boolean(value);
        break;
      case 'speed':
        if (typeof value === 'number') this.state.speed = value;
        break;
      case 'volume':
        if (typeof value === 'number') this.state.volume = value;
        break;
      case 'mute':
        this.state.mute = Boolean(value);
        break;
      case 'video-params':
        this.state.videoParams = value || null;
        break;
      case 'hwdec-current':
        this.state.hwdecCurrent = value || null;
        break;
      default:
        break;
    }
    this.emit('state', { ...this.state });
  }

  async _setupObservers() {
    const props = [
      'path',
      'pause',
      'time-pos',
      'duration',
      'eof-reached',
      'speed',
      'volume',
      'mute',
      'video-params',
      'hwdec-current'
    ];
    for (let i = 0; i < props.length; i++) {
      await this.command(['observe_property', i + 1, props[i]]);
    }
  }

  command(cmdArray) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('mpv IPC socket is not connected'));
        return;
      }
      const id = this.requestId++;
      this.pending.set(id, { resolve, reject });
      const payload = JSON.stringify({ command: cmdArray, request_id: id }) + '\n';
      this.socket.write(payload, 'utf8', (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async setProperty(name, value) {
    return this.command(['set_property', name, value]);
  }

  async getProperty(name) {
    return this.command(['get_property', name]);
  }

  async loadFile(targetPath, { autoplay = true, loop = false, mute = null, start = 0 } = {}) {
    await this.setProperty('pause', !autoplay);
    await this.setProperty('loop-file', loop ? 'inf' : 'no');
    if (mute !== null) {
      await this.setProperty('mute', Boolean(mute));
    }
    const opts = start > 0 ? `start=${start}` : '';
    if (opts) {
      await this.command(['loadfile', targetPath, 'replace', -1, opts]);
    } else {
      await this.command(['loadfile', targetPath, 'replace']);
    }
  }

  async stop() {
    if (!this.ready) return;
    try {
      await this.command(['stop']);
      this.state.path = null;
      this.state.timePos = 0;
      this.state.duration = 0;
      this.state.eofReached = false;
      this.emit('state', { ...this.state });
    } catch {
      // Ignore if already idle
    }
  }

  async play() {
    if (this.state.eofReached) {
      await this.seekAbsolute(0);
    }
    await this.setProperty('pause', false);
  }

  async pause() {
    await this.setProperty('pause', true);
  }

  async togglePause() {
    if (this.state.eofReached) {
      await this.seekAbsolute(0);
      await this.setProperty('pause', false);
      return;
    }
    await this.command(['cycle', 'pause']);
  }

  async seekAbsolute(seconds) {
    const target = Math.max(0, Number(seconds) || 0);
    await this.command(['seek', target, 'absolute+exact']);
  }

  async seekRelative(deltaSeconds) {
    await this.command(['seek', Number(deltaSeconds) || 0, 'relative']);
  }

  async stepFrame(direction = 1) {
    await this.setProperty('pause', true);
    if (direction >= 0) {
      await this.command(['frame-step']);
    } else {
      await this.command(['frame-back-step']);
    }
  }

  async setSpeed(speed) {
    const clamped = Math.min(4, Math.max(0.1, Number(speed) || 1));
    await this.setProperty('speed', clamped);
  }

  async setVolume(volume) {
    const clamped = Math.min(130, Math.max(0, Number(volume)));
    await this.setProperty('volume', clamped);
  }

  async setMute(muted) {
    await this.setProperty('mute', Boolean(muted));
  }

  _rejectAllPending(err) {
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  async dispose() {
    this.disposed = true;
    this.ready = false;
    this._rejectAllPending(new Error('MpvController disposed'));
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(JSON.stringify({ command: ['quit'] }) + '\n');
      } catch {
        // Ignore
      }
      this.socket.destroy();
      this.socket = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      setTimeout(() => {
        if (!p.killed) {
          try {
            p.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }
      }, 400);
    }
  }
}

module.exports = {
  MpvController,
  resolveMpvBinary
};

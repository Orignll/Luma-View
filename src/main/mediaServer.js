const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { decodeImageToBuffer, generateThumbnail } = require('./ffmpegTools');

const NATIVE_PHOTO_MIMES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif'
};

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }

  acquire() {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      this.active++;
      next();
    }
  }
}

function normalizePathKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

class MediaServer {
  constructor({ cacheDir }) {
    this.cacheDir = cacheDir;
    this.server = null;
    this.port = 0;
    this.allowedPaths = new Set();
    this.photoCache = new Map(); // path -> { buffer, mime, mtimeMs }
    this.maxPhotoCacheEntries = 20;
    this.inflightPhoto = new Map();
    this.inflightThumb = new Map();
    this.thumbSemaphore = new Semaphore(4);
    this.decodeSemaphore = new Semaphore(3);
  }

  allowFiles(items) {
    for (const item of items) {
      if (item.path) this.allowedPaths.add(normalizePathKey(item.path));
      if (item.stillPath) this.allowedPaths.add(normalizePathKey(item.stillPath));
      if (item.motionPath) this.allowedPaths.add(normalizePathKey(item.motionPath));
    }
  }

  allowPath(filePath) {
    if (filePath) {
      this.allowedPaths.add(normalizePathKey(filePath));
    }
  }

  isAllowed(filePath) {
    if (!filePath) return false;
    return this.allowedPaths.has(normalizePathKey(filePath));
  }

  start() {
    if (this.server) return Promise.resolve(this.port);
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          }
          res.end(err.message || 'Internal Server Error');
        });
      });

      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address();
        this.port = addr.port;
        resolve(this.port);
      });
    });
  }

  getBaseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  photoUrl(filePath) {
    return `${this.getBaseUrl()}/api/photo?path=${encodeURIComponent(filePath)}`;
  }

  thumbUrl(filePath, mediaType) {
    return `${this.getBaseUrl()}/api/thumb?path=${encodeURIComponent(filePath)}&type=${encodeURIComponent(mediaType)}`;
  }

  motionVideoUrl(filePath, offset) {
    return `${this.getBaseUrl()}/api/motion-video?path=${encodeURIComponent(filePath)}&offset=${Number(offset)}`;
  }

  async _handleRequest(req, res) {
    const parsed = new URL(req.url, this.getBaseUrl());
    const filePath = parsed.searchParams.get('path');

    if (!filePath || !this.isAllowed(filePath) || !fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Media not found or not authorized');
      return;
    }

    if (parsed.pathname === '/api/photo') {
      await this._servePhoto(filePath, res);
      return;
    }

    if (parsed.pathname === '/api/thumb') {
      const mediaType = parsed.searchParams.get('type') || 'photo';
      await this._serveThumb(filePath, mediaType, res);
      return;
    }

    if (parsed.pathname === '/api/motion-video') {
      const offset = Number(parsed.searchParams.get('offset'));
      await this._serveMotionSlice(filePath, offset, req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }

  async _servePhoto(filePath, res) {
    const ext = path.extname(filePath).toLowerCase();
    const nativeMime = NATIVE_PHOTO_MIMES[ext];
    if (nativeMime) {
      const stat = await fs.promises.stat(filePath);
      res.writeHead(200, {
        'Content-Type': nativeMime,
        'Content-Length': stat.size,
        'Cache-Control': 'private, max-age=300'
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    const stat = await fs.promises.stat(filePath);
    const cached = this.photoCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      // Refresh LRU position
      this.photoCache.delete(filePath);
      this.photoCache.set(filePath, cached);
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Length': cached.buffer.length,
        'Cache-Control': 'private, max-age=300'
      });
      res.end(cached.buffer);
      return;
    }

    let promise = this.inflightPhoto.get(filePath);
    if (!promise) {
      promise = (async () => {
        await this.decodeSemaphore.acquire();
        try {
          const decoded = await decodeImageToBuffer(filePath, { format: 'png' });
          const entry = { buffer: decoded.buffer, mime: decoded.mime, mtimeMs: stat.mtimeMs };
          this.photoCache.set(filePath, entry);
          while (this.photoCache.size > this.maxPhotoCacheEntries) {
            const oldestKey = this.photoCache.keys().next().value;
            this.photoCache.delete(oldestKey);
          }
          return entry;
        } finally {
          this.decodeSemaphore.release();
          this.inflightPhoto.delete(filePath);
        }
      })();
      this.inflightPhoto.set(filePath, promise);
    }

    const result = await promise;
    res.writeHead(200, {
      'Content-Type': result.mime,
      'Content-Length': result.buffer.length,
      'Cache-Control': 'private, max-age=300'
    });
    res.end(result.buffer);
  }

  async _serveThumb(filePath, mediaType, res) {
    const key = `${filePath}|${mediaType}`;
    let promise = this.inflightThumb.get(key);
    if (!promise) {
      promise = (async () => {
        await this.thumbSemaphore.acquire();
        try {
          return await generateThumbnail(filePath, mediaType, this.cacheDir);
        } finally {
          this.thumbSemaphore.release();
          this.inflightThumb.delete(key);
        }
      })();
      this.inflightThumb.set(key, promise);
    }

    const thumbPath = await promise;
    const stat = await fs.promises.stat(thumbPath);
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=3600'
    });
    fs.createReadStream(thumbPath).pipe(res);
  }

  async _serveMotionSlice(filePath, offset, req, res) {
    const stat = await fs.promises.stat(filePath);
    if (!Number.isFinite(offset) || offset <= 0 || offset >= stat.size) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid motion offset');
      return;
    }

    const sliceLength = stat.size - offset;
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const startRel = Number(match[1]);
        const endRel = match[2] ? Math.min(Number(match[2]), sliceLength - 1) : sliceLength - 1;
        if (startRel >= sliceLength || startRel > endRel) {
          res.writeHead(416, { 'Content-Range': `bytes */${sliceLength}` });
          res.end();
          return;
        }
        const chunkLen = endRel - startRel + 1;
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${startRel}-${endRel}/${sliceLength}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkLen
        });
        fs.createReadStream(filePath, {
          start: offset + startRel,
          end: offset + endRel
        }).pipe(res);
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': sliceLength
    });
    fs.createReadStream(filePath, {
      start: offset,
      end: stat.size - 1
    }).pipe(res);
  }

  dispose() {
    this.photoCache.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}

module.exports = {
  MediaServer
};

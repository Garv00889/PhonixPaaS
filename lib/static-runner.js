const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm'
};

function startStaticServer(rootDir, port, { spaFallback = true, logger = console.log } = {}) {
  const absRoot = path.resolve(rootDir);

  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    let decodedPath = '/';
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      decodedPath = rawPath;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let candidate = path.resolve(absRoot, rel);

    if (!candidate.startsWith(absRoot + path.sep) && candidate !== absRoot) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }

    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      candidate = path.join(candidate, 'index.html');
    }

    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      const fallback = path.join(absRoot, 'index.html');
      if (spaFallback && fs.existsSync(fallback)) {
        candidate = fallback;
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('404 Not Found');
      }
    }

    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
    });
    fs.createReadStream(candidate).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      logger(`[Phonix Static] Serving ${absRoot} on port ${port}`);
      resolve(server);
    });
  });
}

// Entrypoint when invoked as: node static-runner.js <rootDir> <port>
if (require.main === module) {
  const targetDir = process.argv[2] || '.';
  const targetPort = parseInt(process.argv[3] || process.env.PORT || '3001', 10);
  startStaticServer(targetDir, targetPort).catch((err) => {
    console.error('[Phonix Static] Failed to start:', err.message);
    process.exit(1);
  });
}

module.exports = {
  MIME_TYPES,
  startStaticServer,
  waitForPortOrExit
};

function waitForPortOrExit(port, child, timeoutMs = 2000) {
  if (!port) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const start = Date.now();
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    if (child) child.once('close', finish);
    const probe = () => {
      if (done) return;
      const sock = net.connect({ host: '127.0.0.1', port: parseInt(port, 10) });
      sock.once('connect', () => {
        sock.destroy();
        finish();
      });
      sock.once('error', () => {
        sock.destroy();
        if (done || Date.now() - start >= timeoutMs) {
          finish();
        } else {
          setTimeout(probe, 60);
        }
      });
    };
    setTimeout(probe, 50);
  });
}

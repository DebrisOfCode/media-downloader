// Small static HTTP server with Range support, for the tests.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const TYPES = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.aac': 'audio/aac',
  '.mp3': 'audio/mpeg',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
};

/**
 * Starts the server. `routes` allows dynamic responses: (req, res, url) => true if handled.
 * Options: requireReferer (string) -> 403 if the Referer does not contain it.
 */
export function startServer(root, { port = 0, host = '127.0.0.1', routes = null, requireReferer = null, log = null } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (log) log.push({ path: url.pathname, method: req.method, headers: req.headers, status: null });
    if (routes && routes(req, res, url)) return;
    if (requireReferer && url.pathname.startsWith('/protected/') && !String(req.headers.referer || '').includes(requireReferer)) {
      if (log) log[log.length - 1].status = 403;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('missing referer');
      return;
    }
    const file = path.join(root, decodeURIComponent(url.pathname).replace(/^\/protected\//, '/'));
    if (!file.startsWith(path.resolve(root)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const size = fs.statSync(file).size;
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const common = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
    if (range) {
      const start = +range[1];
      const end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
      res.writeHead(206, { ...common, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...common, 'Content-Length': size });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(file).pipe(res);
    }
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address();
      resolve({ url: `http://127.0.0.1:${p}`, port: p, close: () => new Promise((r) => server.close(r)), server });
    });
  });
}

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApi } from './api.mjs';
import { paths, isUnder, consolePort } from './util.mjs';
import { accessLink } from './auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '..', 'dist');
const PORT = consolePort();
// No remote images, scripts or frames: a model reply can hold markdown images pointing anywhere.
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json' };

const api = createApi();

const server = http.createServer((req, res) => {
  api(req, res, () => {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(req.headers.host ?? ''))) {
      res.statusCode = 403;
      return res.end('local host only');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    let file;
    try {
      file = path.join(DIST, decodeURIComponent(url.pathname));
    } catch {
      file = '';
    }
    if (!file || !isUnder(file, DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
    if (!fs.existsSync(file)) {
      res.statusCode = 503;
      return res.end('Pi Console is not built yet: run npm run build');
    }
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    fs.createReadStream(file).pipe(res);
  });
});

// A server started by /api/restart waits for the old one to let go of the port.
let retryUntil = process.env.PI_CONSOLE_TAKEOVER ? Date.now() + 20_000 : 0;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && Date.now() < retryUntil) return setTimeout(() => server.listen(PORT, '127.0.0.1'), 250);
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is busy: Pi Console is probably running already (http://127.0.0.1:${PORT}).`);
  else console.error(e);
  process.exit(1);
});
server.on('listening', () => {
  console.log(`Pi Console on http://127.0.0.1:${PORT} (pid ${process.pid})`);
  // the link carries the access token: print it to a terminal, never into the log file
  if (process.stdout.isTTY) console.log(`Open: ${accessLink(api.token, PORT)}`);
});
server.listen(PORT, '127.0.0.1');

const stop = () => {
  api.shutdown();
  setTimeout(() => process.exit(0), 1500);
};
api.onShutdown = stop;
api.onRestart = () => {
  api.shutdown();
  const log = path.join(paths.logsDir, 'server.log');
  let out = 'ignore';
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    out = fs.openSync(log, 'a');
  } catch {}
  const env = { ...process.env, PI_CONSOLE_TAKEOVER: '1' };
  spawn(process.execPath, [path.join(HERE, 'serve.mjs')], { cwd: path.resolve(HERE, '..'), env, detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref();
  server.close();
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 1500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

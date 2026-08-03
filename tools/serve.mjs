/**
 * Static server for the built game.
 *
 * Exists because `python3 -m http.server` sends no Cache-Control header at all.
 * With no explicit directive a browser falls back to HEURISTIC caching and may
 * serve a stale index.html without revalidating — which meant a rebuilt game
 * kept booting the previous bundle, and a fix could look like it had not landed.
 *
 * Caching rules:
 *   *.html            no-store          — always the current build
 *   /assets/*         immutable, 1y     — content-hashed, safe to keep forever
 *   models/tex/audio  no-cache          — stable names, so revalidate every time
 *
 *   node tools/serve.mjs [--port 5173] [--dir dist]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };

const PORT = Number(arg('port', 5173));
const DIR = path.resolve(ROOT, arg('dir', 'dist'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const cacheFor = (rel, ext) => {
  if (ext === '.html') return 'no-store, must-revalidate';
  // Vite content-hashes everything under assets/, so the name changes whenever
  // the bytes do — these can be cached indefinitely without risk of staleness.
  if (rel.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  return 'no-cache';
};

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';

  const full = path.join(DIR, rel);
  // Refuse to serve outside the served directory.
  if (!full.startsWith(DIR)) { res.writeHead(403).end('forbidden'); return; }

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cacheFor(rel, ext),
      // Needed if anything ever reaches for SharedArrayBuffer / threaded decode.
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(full).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  if (!fs.existsSync(path.join(DIR, 'index.html'))) {
    console.warn(`WARNING: no index.html in ${DIR} — run "npx vite build" first.`);
  }
  console.log(`serving ${path.relative(ROOT, DIR)}/ on http://localhost:${PORT}/`);
});

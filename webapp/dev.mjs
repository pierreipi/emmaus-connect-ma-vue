// Test local, sur cette machine seulement : node webapp/dev.mjs puis http://localhost:8787
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import worker from './worker.mjs';
const here = new URL('.', import.meta.url);
const FILES = { '/': ['public/index.html', 'text/html'], '/boot.js': ['public/boot.js', 'text/javascript'], '/icon.svg': ['public/icon.svg', 'image/svg+xml'], '/apple-touch-icon.png': ['public/apple-touch-icon.png', 'image/png'], '/app.js': ['../emmaus-connect-ma-vue.user.js', 'text/javascript'] };
const ASSETS = { fetch: async req => {
  const f = FILES[new URL(req.url).pathname];
  return f ? new Response(await readFile(new URL(f[0], here)), { headers: { 'Content-Type': f[1] + '; charset=utf-8' } }) : new Response('404', { status: 404 });
} };
http.createServer(async (q, s) => {
  const chunks = []; for await (const c of q) chunks.push(c);
  const r = await worker.fetch(new Request('http://localhost:8787' + q.url, { method: q.method, headers: q.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), { ASSETS });
  s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer()));
}).listen(8787, '127.0.0.1', () => console.log('http://localhost:8787'));

import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FJTPServer, FJTPClient } from './build/protocol.js';
import Codec from './build/codec.js';
const t = async (n, f) => { try { console.log(n, '=>', await f()); } catch (e) { console.log(n, '=> THROWS', e.name, e.message); } };
process.on('uncaughtException', e => console.log('   [uncaughtException]', e.name, e.message));
process.on('unhandledRejection', e => console.log('   [unhandledRejection]', e.message));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const P = '\\\\.\\pipe\\fjtp-probe-' + process.pid;

await t('codec: every split point of 2 frames', () => {
  const e = new Codec(); const buf = Buffer.concat([e.encode('[0,"hello"]'), e.encode('[1,"world"]')]);
  const bad = {}; for (let i = 1; i < buf.length; i++) { const c = new Codec(); const out = [];
    try { c.decode(buf.subarray(0, i), x => out.push(x)); c.decode(buf.subarray(i), x => out.push(x)); if (out.length !== 2) bad[i] = 'got ' + out.length; } catch (err) { bad[i] = err.name; } }
  return JSON.stringify(bad) + ' of ' + (buf.length - 1) + ' splits';
});
for (const h of [2, 8]) await t('codec: headerSize ' + h, () => { const c = new Codec({ headerSize: h }); let o; c.decode(c.encode('[0,"hello"]'), x => o = x); return String(o); });
await t('codec: ascii roundtrip of é/日', () => { const c = new Codec({ encoding: 'ascii' }); let o; c.decode(c.encode('é日'), x => o = x); return JSON.stringify(o); });

let conn;
const srv = new FJTPServer().onConnection(s => { conn = s; s.on('error', () => {}); s.onRequest(m => {
  if (m === 'async') return Promise.resolve({ ok: 1 });
  if (m === 'reject') return Promise.reject(new Error('boom'));
  if (m === 'throw') throw new Error('bad');
  if (m === 'die') { s.on; conn.network.socket.destroy(); return 1; }
  return m; }); });
await new Promise(r => srv.listen(P, r));
const c = new FJTPClient(); c.on('error', () => {}); await new Promise(r => c.connect(P, r));
await t('rpc echo', async () => JSON.stringify(await c.rpc({ a: 1 })));
await t('rpc throw', () => c.rpc('throw'));
await t('rpc async handler', async () => JSON.stringify(await c.rpc('async')));
await t('rpc rejecting handler', async () => JSON.stringify(await c.rpc('reject')));
await t('server connection.socket is live socket', () => conn.socket === conn.network.socket);
await t('1000 concurrent', async () => { const r = await Promise.all(Array.from({ length: 1000 }, (_, i) => c.rpc(i))); return r.every((v, i) => v === i); });
const raw = net.connect(P); raw.on('error', () => {}); await sleep(50);
console.log('raw client sends 1 byte:'); raw.write(Buffer.from([0])); await sleep(100);
const raw2 = net.connect(P); await sleep(50);
console.log('raw client sends invalid JSON:'); raw2.write(Buffer.from([0, 0, 0, 1, 0x7b])); await sleep(100);
const t0 = Date.now(); await t('rpc when peer disconnects (timeout 1500)', () => c.rpc('die', 1500)); console.log('   settled after', Date.now() - t0, 'ms');
await t('listen() on path of a regular file', async () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fjtp-probe-')); const f = path.join(dir, 'regular.txt'); fs.writeFileSync(f, 'data'); const s = new FJTPServer(); s.on('error', e => console.log('   listen error', e.code)); s.listen(f); await sleep(50); const exists = fs.existsSync(f); fs.rmSync(dir, { recursive: true }); return 'file still exists: ' + exists; });

const mk = (mb) => { const b = new Codec().encode('x'.repeat(mb * 1048576)); const a = []; for (let i = 0; i < b.length; i += 65536) a.push(b.subarray(i, i + 65536)); return a; };
for (const mb of [0.25, 0.75, 4, 16]) { const a = mk(mb); const n = mb < 1 ? 50 : 3; let s = performance.now(); for (let k = 0; k < n; k++) { const d = new Codec(); for (const x of a) d.decode(x, () => {}); } const cur = (performance.now() - s) / n;
  s = performance.now(); for (let k = 0; k < n; k++) Buffer.concat(a).subarray(4).toString('utf-8'); console.log(`decode ${mb}MB: current ${cur.toFixed(2)}ms, single concat ${((performance.now() - s) / n).toFixed(2)}ms`); }
process.exit(0);

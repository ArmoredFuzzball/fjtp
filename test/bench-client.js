const [, , lib, path, bytes, mode, ms] = process.argv;
const { FJTPClient } = await import(lib);
function payload(n) {
  if (n < 100) return {};
  const o = { items: [], pad: '' }; let i = 0, len = JSON.stringify(o).length;
  while (true) { const r = { id: i, name: 'user' + i, token: (i * 2654435761 >>> 0).toString(16).padStart(8, '0').repeat(4), active: i % 2 === 0, score: i * 1.5 };
    const l = JSON.stringify(r).length + 1; if (len + l > n) break; o.items.push(r); len += l; i++; }
  o.pad = 'x'.repeat(Math.max(0, n - JSON.stringify(o).length)); return o;
}
const data = payload(+bytes), size = JSON.stringify(data).length;
const c = new FJTPClient(); c.on('error', e => { console.error(e.code); process.exit(3); }); c.on('close', () => process.exit(4));
await new Promise(r => c.connect(path, r));
const conc = mode === 'seq' ? 1 : 32;
async function run(dur, lat) {
  const start = performance.now(), end = start + dur; let n = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    let t = performance.now();
    while (t < end) { await c.rpc(data, 60000); const u = performance.now(); if (lat) lat.push(u - t); t = u; n++; }
  }));
  return n / ((performance.now() - start) / 1000);
}
await run(+ms / 2);
const lat = []; const rps = await run(+ms, lat); lat.sort((a, b) => a - b);
process.send({ size, rps, p50: lat[lat.length >> 1], p99: lat[Math.floor(lat.length * .99)], n: lat.length }, () => process.exit(0));

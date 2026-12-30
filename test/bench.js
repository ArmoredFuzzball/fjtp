import { fork } from 'child_process'; import { pathToFileURL } from 'url'; import fs from 'fs'; import os from 'os';
const [, , dir, outFile, rounds = 5, ms = 1000] = process.argv; const here = import.meta.dirname;
const lib = pathToFileURL(`${dir}/protocol.js`).href;
const sizes = [0, 1, 4, 16, 64, 128, 256, 512, 1024, 4096]; let k = 0; const res = {};
const once = (kb, mode) => new Promise(done => {
  const p = `\\\\.\\pipe\\fjtp-bench-${process.pid}-${k++}`; let err = '', out = null;
  const srv = fork(`${here}/bench-server.js`, [lib, p], { silent: true }); srv.stderr.on('data', d => err += 'server: ' + d);
  srv.once('message', () => { const cl = fork(`${here}/bench-client.js`, [lib, p, kb * 1024, mode, ms], { silent: true });
    cl.stderr.on('data', d => err += 'client: ' + d); cl.on('message', m => out = m);
    const to = setTimeout(() => { err += 'bench timeout'; cl.kill(); }, 30000);
    cl.on('exit', code => { clearTimeout(to); srv.kill(); done(out ?? { fail: (err.match(/\w*Error.*|timeout/) ?? ['exit ' + code])[0], who: err.slice(0, 7) }); }); }); });
for (let r = 0; r < rounds; r++) for (const kb of sizes) for (const mode of ['seq', 'c32']) ((res[kb] ??= {})[mode] ??= []).push(await once(kb, mode));
const med = a => a.sort((x, y) => x - y)[a.length >> 1];
console.log(os.cpus()[0].model, '| node', process.version, '| rounds', rounds, '| ms', ms);
console.log('KB\tseq rps\tmin-max\tp50ms\tp99ms\tc32 rps\tmin-max\tfailures');
for (const kb of sizes) { const row = [kb]; const fails = [];
  for (const mode of ['seq', 'c32']) { const ok = res[kb][mode].filter(x => !x.fail); res[kb][mode].filter(x => x.fail).forEach(f => fails.push(`${mode} ${f.who} ${f.fail}`));
    if (!ok.length) { row.push('-', '-'); if (mode === 'seq') row.push('-', '-'); continue; }
    const v = ok.map(x => x.rps); row.push(Math.round(med([...v])), `${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))}`);
    if (mode === 'seq') row.push(med(ok.map(x => x.p50)).toFixed(4), med(ok.map(x => x.p99)).toFixed(4)); }
  console.log(row.join('\t') + '\t' + fails.join('; ')); }
fs.writeFileSync(outFile, JSON.stringify({ node: process.version, cpu: os.cpus()[0].model, rounds, ms, res }, null, 1));

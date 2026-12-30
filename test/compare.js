// Compares FJTP with Fastify + fetch for the table in README.md. Fastify is not a dependency of this
// project, so install it in another folder and pass that folder:
//   npm run build
//   node test/compare.js <folder with fastify installed> <out.json> [rounds=5] [ms=300]
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sizes = [0, 0.5, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 72, 96, 128, 256, 512, 768]; // KB
const [role] = process.argv.slice(2);

if (role === '--server') await runServer(...process.argv.slice(3));
else if (role === '--client') await runClient(...process.argv.slice(3));
else await compare(...process.argv.slice(2));

async function runServer(library, fastifyDir, socketPath) {
  if (library === 'FJTP') {
    const { FJTPServer } = await import('../dist/protocol.js');
    new FJTPServer().onConnection((connection) => {
      connection.on('error', () => {});
      connection.onRequest((message) => message);
    }).listen(socketPath, () => process.send(socketPath));
  } else {
    const require = createRequire(pathToFileURL(path.resolve(fastifyDir, 'index.js')));
    const server = require('fastify')();
    server.post('/', async (request) => request.body);
    process.send(await server.listen({ host: '127.0.0.1', port: 0 }));
  }
}

async function runClient(library, address, ms, reverse) {
  let call;
  if (library === 'FJTP') {
    const { FJTPClient } = await import('../dist/protocol.js');
    const client = new FJTPClient().on('error', (error) => { throw error; });
    await new Promise((resolve) => client.connect(address, resolve));
    call = (data) => client.rpc(data);
  } else {
    const headers = { 'content-type': 'application/json' };
    call = async (data) => (await fetch(address, { method: 'POST', headers, body: JSON.stringify(data) })).json();
  }

  await measure(call, payload(1024), 1000); // let Node optimise the code before the first size
  const results = {};
  for (const size of reverse === 'true' ? sizes.toReversed() : sizes) {
    const data = payload(size * 1024);
    assert.deepEqual(await call(data), data); // both must really echo the message
    await measure(call, data, ms / 2); // warm up
    results[size] = await measure(call, data, +ms);
  }
  process.send(results, () => process.exit(0));
}

// One call at a time.
async function measure(call, data, ms) {
  const latencies = [];
  const start = performance.now();
  let previous = start;
  while (previous - start < ms) {
    await call(data);
    const now = performance.now();
    latencies.push(now - previous);
    previous = now;
  }
  return { rps: latencies.length / ((previous - start) / 1000), latency: median(latencies) };
}

// A list of small records, the kind of data these calls usually carry, padded to the exact size.
function payload(bytes) {
  if (bytes === 0) return {};
  const data = { items: [], pad: '' };
  let length = JSON.stringify(data).length;
  for (let id = 0; ; id++) {
    const item = { id, name: `user${id}`, token: (id * 2654435761 >>> 0).toString(16).padStart(8, '0').repeat(4), active: id % 2 === 0, score: id * 1.5 };
    length += JSON.stringify(item).length + 1;
    if (length > bytes) break;
    data.items.push(item);
  }
  data.pad = 'x'.repeat(bytes - JSON.stringify(data).length);
  return data;
}

function median(values) {
  return values.toSorted((a, b) => a - b)[values.length >> 1];
}

async function compare(fastifyDir, outFile, rounds = 5, ms = 300) {
  const self = fileURLToPath(import.meta.url);
  const results = { Fastify: [], FJTP: [] };
  for (let round = 0; round < rounds; round++) {
    // alternate which library goes first and the order of the sizes
    for (const library of round % 2 ? ['FJTP', 'Fastify'] : ['Fastify', 'FJTP']) {
      const name = `fjtp-compare-${process.pid}-${round}`;
      const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
      const server = fork(self, ['--server', library, fastifyDir, socketPath]);
      const address = await reply(server);
      results[library].push(await reply(fork(self, ['--client', library, address, ms, round % 2 === 1])));
      server.kill();
    }
  }

  const fastify = createRequire(pathToFileURL(path.resolve(fastifyDir, 'index.js')))('fastify/package.json').version;
  fs.writeFileSync(outFile, JSON.stringify({ node: process.version, platform: process.platform, fastify, rounds, ms, results }, null, 1));
  console.log(`Fastify ${fastify}, Node.js ${process.version}, ${process.platform}. Median of ${rounds} rounds, with the range of req/s.`);
  console.log('KB\tFastify req/s\t\tFJTP req/s\t\tFastify ms\tFJTP ms');
  for (const size of sizes) {
    const row = [size];
    for (const library of ['Fastify', 'FJTP']) {
      const rps = results[library].map((round) => Math.round(round[size].rps));
      row.push(`${median(rps)} (${Math.min(...rps)}-${Math.max(...rps)})`);
    }
    for (const library of ['Fastify', 'FJTP']) row.push(median(results[library].map((round) => round[size].latency)).toFixed(4));
    console.log(row.join('\t'));
  }
}

function reply(child) {
  return new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', (code) => reject(new Error(`benchmark process exited with code ${code}`)));
  });
}

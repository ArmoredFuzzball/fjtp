// Runs against the compiled code: npx tsc --outDir test/build
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { FJTPServer, FJTPClient } from './build/protocol.js';

let pathCounter = 0;
function socketPath() {
  const name = `fjtp-test-${process.pid}-${pathCounter++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(os.tmpdir(), `${name}.sock`);
}

function frame(body) {
  const bytes = Buffer.from(body);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

// Sends raw bytes to an echo server, then checks whether a second, normal client is still served.
async function sendToServer(bytes) {
  const path = socketPath();
  const errors = [];
  const handled = [];
  const server = new FJTPServer().onConnection((connection) => {
    connection.on('error', (error) => errors.push(error.message));
    connection.onRequest((message) => {
      handled.push(message);
      return message;
    });
  });
  server.listen(path);
  await once(server.server, 'listening');

  const raw = net.connect(path);
  raw.on('error', () => {});
  raw.resume();
  const closed = new Promise((resolve) => raw.once('close', () => resolve(true)));
  raw.write(bytes);
  const wasClosed = await Promise.race([closed, sleep(1000, false)]);

  const client = new FJTPClient().on('error', () => {});
  client.connect(path);
  await once(client.socket, 'connect');
  const echo = await client.rpc('still up', 1000);

  raw.destroy();
  client.socket.destroy();
  server.server.close();
  return { errors, handled, wasClosed, echo };
}

const rejected = {
  errors: ['Received an invalid message'],
  handled: ['still up'],
  wasClosed: true,
  echo: 'still up',
};

test('server closes only the connection that sent invalid JSON', async () => {
  assert.deepEqual(await sendToServer(frame('{')), rejected);
});

test('server closes only the connection that sent null', async () => {
  assert.deepEqual(await sendToServer(frame('null')), rejected);
});

test('server closes only the connection that sent a non-array message', async () => {
  assert.deepEqual(await sendToServer(frame('{"a":1}')), rejected);
});

test('server does not run requests that follow an invalid message', async () => {
  const bytes = Buffer.concat([frame('[0,"before"]'), frame('{'), frame('[1,"after"]')]);
  const result = await sendToServer(bytes);
  assert.deepEqual(result, { ...rejected, handled: ['before', 'still up'] });
});

test('client reports an invalid reply as a socket error', async () => {
  const path = socketPath();
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', () => socket.write(frame('null')));
  });
  server.listen(path);
  await once(server, 'listening');

  const errors = [];
  const client = new FJTPClient().on('error', (error) => errors.push(error.message));
  client.connect(path);
  await once(client.socket, 'connect');
  await assert.rejects(client.rpc('hello', 300));

  client.socket.destroy();
  server.close();
  assert.deepEqual(errors, ['Received an invalid message']);
});

test('server closes only the connection that sent a message too long for a string', async (t) => {
  // Node throws when a string would exceed about 512 million characters. Simulate that for one
  // small message instead of sending a real one.
  const body = '[0,"pretend this is over 512 MB"]';
  const toString = Buffer.prototype.toString;
  t.mock.method(Buffer.prototype, 'toString', function (...args) {
    if (this.length === body.length) throw new Error('Cannot create a string longer than 0x1fffffe8 characters');
    return toString.apply(this, args);
  });
  assert.deepEqual(await sendToServer(frame(body)), rejected);
});

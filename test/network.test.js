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

// A client sends 500 requests at once and does not read the 20 KB replies for a while.
async function checkUnreadReplies(t, handler) {
  const path = socketPath();
  let handled = 0;
  const server = new FJTPServer().onConnection((connection) => {
    connection.on('error', () => {});
    connection.onRequest((message) => {
      handled++;
      return handler(message);
    });
  });
  server.listen(path);
  await once(server.server, 'listening');
  const raw = net.connect(path).on('error', () => {});
  t.after(() => {
    raw.destroy();
    server.server.close();
  });
  await once(raw, 'connect');
  raw.pause();
  raw.write(Buffer.concat(Array.from({ length: 500 }, (_, id) => frame(`[${id},${id}]`))));
  while (handled === 0) await sleep(5);
  await sleep(200);
  assert.ok(handled < 200, `${handled} of 500 requests were handled while no reply was being read`);

  // once the client reads again, it gets every reply in order
  const expected = Buffer.concat(Array.from({ length: 500 }, (_, id) => frame(JSON.stringify([id, longReply(id)]))));
  const chunks = [];
  let received = 0;
  await new Promise((resolve) => {
    raw.on('data', (chunk) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= expected.length) resolve();
    });
    raw.resume();
  });
  assert.ok(Buffer.concat(chunks).equals(expected), 'replies are missing or out of order');
}

const longReply = (id) => `${id}`.padEnd(20_000, 'x');

test('replies do not pile up on the server when a client stops reading', { timeout: 10_000 }, (t) => checkUnreadReplies(t, longReply));

test('replies from async handlers do not pile up when a client stops reading', { timeout: 10_000 }, (t) => checkUnreadReplies(t, async (id) => longReply(id)));

test('many large calls at once do not leave both sides waiting for each other', { timeout: 10_000 }, async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection((connection) => {
    connection.on('error', () => {});
    connection.onRequest((message) => message);
  });
  server.listen(path);
  await once(server.server, 'listening');
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  const messages = Array.from({ length: 50 }, (_, id) => `${id}`.padEnd(1_000_000, 'x'));
  const replies = await Promise.all(messages.map((message) => client.rpc(message, 5000)));
  assert.ok(replies.every((reply, id) => reply === messages[id]));
});

// Windows pipes report the end of a connection late, which hides problems. TCP behaves like Unix sockets on every system.
for (const [name, address] of [['a socket path', () => ({ path: socketPath() })], ['TCP', () => ({ port: 0, host: '127.0.0.1' })]]) {
  test(`all requests are answered when a client ends its connection right after sending them (${name})`, { timeout: 10_000 }, async (t) => {
    const server = new FJTPServer().onConnection((connection) => {
      connection.on('error', () => {});
      connection.onRequest(async (message) => message);
    });
    server.server.listen(address());
    await once(server.server, 'listening');
    const client = new FJTPClient().on('error', () => {});
    t.after(() => {
      client.close();
      server.close();
    });
    const listening = server.server.address();
    client.socket.connect(typeof listening === 'string' ? { path: listening } : listening);
    await once(client.socket, 'connect');
    const messages = Array.from({ length: 200 }, (_, id) => id);
    const replies = Promise.all(messages.map((message) => client.rpc(message, 5000)));
    client.socket.end();
    assert.deepEqual(await replies, messages);
  });
}

// Runs against the compiled code: npx tsc --outDir test/build
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { FJTPServer, FJTPClient } from './build/protocol.js';

let pathCounter = 0;
function socketPath() {
  const name = `fjtp-protocol-${process.pid}-${pathCounter++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(os.tmpdir(), `${name}.sock`);
}

// Starts a server with the given request handler and returns a client connected to it.
function connect(t, handler) {
  return connectTo(t, new FJTPServer().onConnection(handleWith(handler)));
}

function handleWith(handler) {
  return (connection) => {
    connection.on('error', () => {});
    connection.onRequest(handler);
  };
}

// Starts the given server and returns a client connected to it.
async function connectTo(t, server, clientOptions) {
  const path = socketPath();
  server.listen(path);
  await once(server.server, 'listening');

  const client = new FJTPClient(clientOptions).on('error', () => {});
  client.connect(path);
  await once(client.socket, 'connect');
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  return client;
}

test('async handler result reaches the client', async (t) => {
  const client = await connect(t, async (message) => ({ echo: message }));
  assert.deepEqual(await client.rpc('hello', 1000), { echo: 'hello' });
});

test('async handler rejection reaches the client', async (t) => {
  const client = await connect(t, async () => { throw new Error('boom'); });
  await assert.rejects(client.rpc('hello', 1000), /boom/);
});

test('async handler result that cannot be serialized is reported to the client', async (t) => {
  const circular = {};
  circular.self = circular;
  const client = await connect(t, async () => circular);
  await assert.rejects(client.rpc('hello', 1000), /circular/);
});

test('a slow async handler does not hold up a later request', async (t) => {
  let finishSlow;
  const slowWork = new Promise((resolve) => { finishSlow = resolve; });
  const client = await connect(t, (message) => (message === 'slow' ? slowWork : message));

  const finished = [];
  const slow = client.rpc('slow', 1000).then((result) => finished.push(result));
  await client.rpc('fast', 1000).then((result) => finished.push(result));
  finishSlow('slow');
  await slow;
  assert.deepEqual(finished, ['fast', 'slow']);
});

// Resolves with the error event from listen(), or undefined if the server started.
function listen(t, path) {
  const server = new FJTPServer();
  t.after(() => server.server.close());
  return new Promise((resolve) => {
    server.on('error', resolve);
    server.listen(path, () => resolve(undefined));
  });
}

test('listen() does not delete a regular file at the path', async (t) => {
  const directory = fs.mkdtempSync(join(os.tmpdir(), 'fjtp-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const path = join(directory, 'important.txt');
  fs.writeFileSync(path, 'data');

  const error = await listen(t, path);
  assert.ok(error, 'listen() should report an error');
  assert.equal(fs.readFileSync(path, 'utf8'), 'data');
});

test('listen() on a pipe in use emits an error and leaves the running server alone', {
  skip: process.platform !== 'win32' && 'Windows only',
}, async (t) => {
  const path = socketPath();
  let connections = 0;
  const running = net.createServer(() => connections++).listen(path);
  t.after(() => running.close());
  await once(running, 'listening');

  const error = await listen(t, path);
  await sleep(50); // time for any stray connection to be counted
  assert.equal(error?.code, 'EADDRINUSE');
  assert.equal(connections, 0);
});

const needsSocketFile = { skip: process.platform === 'win32' && 'Windows pipes leave no file behind' };

// Kills a server so that its socket file stays behind, and returns the path.
async function leaveSocketBehind(t) {
  const path = socketPath();
  t.after(() => fs.rmSync(path, { force: true }));
  const script = "require('net').createServer().listen(process.argv[1], () => console.log('ready'))";
  const child = spawn(process.execPath, ['-e', script, path]);
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(fs.lstatSync(path).isSocket(), 'the killed server should leave its socket');
  return path;
}

test('listen() replaces a socket left behind by a killed server', needsSocketFile, async (t) => {
  const path = await leaveSocketBehind(t);
  assert.equal(await listen(t, path), undefined);
});

test('listen() works when another server deletes a leftover socket while it looks at it', async (t) => {
  const path = socketPath();
  const server = new FJTPServer();
  t.after(() => server.close());
  const { platform } = process;
  t.mock.method(fs, 'existsSync', () => true); // the file is gone right after this
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' }); // Windows skips the check
    syncBuiltinESMExports();
    server.listen(path);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await once(server.server, 'listening');
});

test('closing a server while listen() checks a leftover socket keeps it closed', needsSocketFile, async (t) => {
  const path = await leaveSocketBehind(t);
  const server = new FJTPServer().on('error', () => {});
  t.after(() => server.server.close());
  server.listen(path);
  server.server.close();
  await sleep(50); // time for the check to finish
  assert.equal(server.server.listening, false);
});

test('calling listen() again throws and leaves the server running', needsSocketFile, async (t) => {
  const path = await leaveSocketBehind(t);
  const server = new FJTPServer().onConnection(handleWith((message) => message));
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
    server.server.unref(); // or a server that still starts would keep the test process running
  });
  server.listen(path);
  assert.throws(() => server.listen(path), { message: 'listen() was already called' });
  await once(server.server, 'listening');
  assert.throws(() => server.listen(path), { code: 'ERR_SERVER_ALREADY_LISTEN' });

  client.connect(path);
  assert.equal(await client.rpc('hello', 1000), 'hello');
});

test('listen() refuses a missing path or a port number instead of opening a network port', (t) => {
  for (const path of [undefined, null, '', 0, 48123, '48123']) {
    const server = new FJTPServer();
    t.after(() => server.server.close());
    assert.throws(() => server.listen(path), { code: 'ERR_INVALID_ARG_VALUE' });
  }
});

const withEncoding = (encoding) => ({ UDSInterfaceOptions: { payloadCodecOptions: { encoding } } });

test('onConnection() uses the clientOptions given to the server constructor', async (t) => {
  const server = new FJTPServer({ clientOptions: withEncoding('utf16le') });
  server.onConnection(handleWith((message) => message));
  const client = await connectTo(t, server, withEncoding('utf16le'));
  assert.equal(await client.rpc('é日', 1000), 'é日');
});

test('options passed to onConnection() override those given to the constructor', async (t) => {
  const server = new FJTPServer({ clientOptions: withEncoding('ascii') });
  server.onConnection(handleWith((message) => message), withEncoding('utf16le'));
  const client = await connectTo(t, server, withEncoding('utf16le'));
  assert.equal(await client.rpc('é日', 1000), 'é日');
});

// Returns a connected client and the server's raw end of its connection.
async function connectWithServerSocket(t, handler) {
  const server = new FJTPServer().onConnection(handleWith(handler));
  const connected = once(server.server, 'connection');
  const client = await connectTo(t, server);
  const [serverSocket] = await connected;
  return { client, serverSocket };
}

test('waiting calls fail as soon as the server drops the connection', async (t) => {
  let received = 0;
  let allReceived;
  const bothArrived = new Promise((resolve) => { allReceived = resolve; });
  const { client, serverSocket } = await connectWithServerSocket(t, () => {
    if (++received === 2) allReceived();
    return new Promise(() => {}); // never replies
  });

  const calls = [client.rpc('a', 1000), client.rpc('b', 1000)];
  const results = Promise.allSettled(calls);
  await bothArrived;
  serverSocket.destroy();
  const messages = (await results).map((result) => result.reason?.message);
  assert.deepEqual(messages, ['Connection closed', 'Connection closed']);
});

test('a call made after the connection dropped is refused', async (t) => {
  const { client, serverSocket } = await connectWithServerSocket(t, (message) => message);
  const closed = once(client.socket, 'close');
  serverSocket.destroy();
  await closed;
  await assert.rejects(client.rpc('hello', 1000), { message: 'Not connected' });
});

test('a call made before connect() is refused without a socket error', async () => {
  const errors = [];
  const client = new FJTPClient().on('error', (error) => errors.push(error.message));
  await assert.rejects(client.rpc('hello', 1000), { message: 'Not connected' });
  assert.deepEqual(errors, []);
});

test('a call made while still connecting is sent once connected', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => message));
  server.listen(path);
  await once(server.server, 'listening');

  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  assert.equal(client.socket.connecting, true);
  assert.equal(await client.rpc('early', 1000), 'early');
});

test('half a reply left by a dropped connection does not affect the next one', async (t) => {
  const reply = Buffer.from('\0\0\0\x0a[0,"good"]');
  const path = socketPath();
  let connections = 0;
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    if (++connections === 1) socket.end(reply.subarray(0, 7));
    else socket.on('data', () => socket.write(reply));
  });
  server.listen(path);
  await once(server, 'listening');

  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.close();
  });
  client.connect(path);
  await once(client.socket, 'close');
  client.connect(path);
  assert.equal(await client.rpc('hello', 1000), 'good');
});

// Drops the client's connection with an error while a call is waiting. The client's error
// handler, which runs before "close", reconnects and makes a new call straight away.
async function reconnectInErrorHandler(t) {
  const path = socketPath();
  const server = new FJTPServer();
  server.onConnection(handleWith((message) => (message === 'old' ? new Promise(() => {}) : message)));
  server.listen(path);
  await once(server.server, 'listening');

  const client = new FJTPClient();
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  await once(client.socket, 'connect');

  const oldCall = client.rpc('old', 1000);
  const newCall = new Promise((resolve, reject) => {
    client.on('error', () => {
      client.connect(path);
      client.rpc('new', 1000).then(resolve, reject);
    });
  });
  client.socket.destroy(new Error('connection lost'));
  return Promise.allSettled([oldCall, newCall]);
}

test('a call made after reconnecting in an error handler succeeds', async (t) => {
  const [, newCall] = await reconnectInErrorHandler(t);
  assert.deepEqual(newCall, { status: 'fulfilled', value: 'new' });
});

test('a waiting call fails when an error handler reconnects', async (t) => {
  const [oldCall] = await reconnectInErrorHandler(t);
  assert.equal(oldCall.reason?.message, 'Connection closed');
});

// Returns a client whose server answers the first request with the given raw JSON messages.
async function connectToRawReplies(t, replies) {
  const path = socketPath();
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      for (const reply of replies) {
        const body = Buffer.from(reply);
        const header = Buffer.alloc(4);
        header.writeUInt32BE(body.length);
        socket.write(Buffer.concat([header, body]));
      }
    });
  });
  server.listen(path);
  await once(server, 'listening');

  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.close();
  });
  client.connect(path);
  await once(client.socket, 'connect');
  return client;
}

test('replies whose id is not a number are ignored', async (t) => {
  const deeplyNested = '['.repeat(200000) + ']'.repeat(200000);
  const ids = ['"toString"', '"constructor"', '"__proto__"', 'null', '{}', deeplyNested];
  const replies = ids.flatMap((id) => [`[${id},1]`, `[${id},"error",true]`]);
  const client = await connectToRawReplies(t, [...replies, '[0,"real reply"]']);
  assert.equal(await client.rpc('hello', 1000), 'real reply');
});

test('an error reply whose text is not a string rejects the call', async (t) => {
  for (const text of ['{"toString":1}', '{}', 'null']) {
    const client = await connectToRawReplies(t, [`[0,${text},true]`]);
    await assert.rejects(client.rpc('hello', 1000), { message: 'Unknown error' }, `text ${text}`);
  }
});

// Returns a connected client and the FJTPConnection the server created for it.
async function connectWithServerConnection(t) {
  const server = new FJTPServer();
  const connected = new Promise((resolve) => {
    server.onConnection((connection) => {
      connection.on('error', () => {});
      resolve(connection);
    });
  });
  const client = await connectTo(t, server);
  return { client, connection: await connected };
}

// Resolves to true if the socket closes within a second.
function closes(socket) {
  return Promise.race([once(socket, 'close').then(() => true), sleep(1000, false, { ref: false })]);
}

test('destroying connection.socket on the server disconnects the client', async (t) => {
  const { client, connection } = await connectWithServerConnection(t);
  const clientClosed = closes(client.socket);
  connection.socket.destroy();
  assert.equal(await clientClosed, true);
});

test('connection.socket on the server closes when the client leaves', async (t) => {
  const { client, connection } = await connectWithServerConnection(t);
  const connectionClosed = closes(connection.socket);
  client.socket.destroy();
  assert.equal(await connectionClosed, true);
});

test('a request that arrives before onRequest() is rejected, and later ones work', async (t) => {
  let connection;
  const server = new FJTPServer().onConnection((newConnection) => {
    connection = newConnection;
    connection.on('error', () => {});
  });
  const client = await connectTo(t, server);
  await assert.rejects(client.rpc('early', 1000), { message: 'No request handler' });
  connection.onRequest((message) => message);
  assert.equal(await client.rpc('later', 1000), 'later');
});

test('an onConnection() listener without a request handler does not interfere with one that has it', async (t) => {
  const logOnly = (connection) => connection.on('error', () => {});
  const server = new FJTPServer({}, logOnly);
  server.onConnection(handleWith((message) => message));
  server.onConnection(logOnly);
  const client = await connectTo(t, server);
  assert.equal(await client.rpc('hello', 1000), 'hello');
});

test('a request is handled once when two onConnection() listeners set a handler', async (t) => {
  const handledBy = [];
  const server = new FJTPServer();
  server.onConnection(handleWith(() => handledBy.push('first')));
  server.onConnection(handleWith(() => handledBy.push('second')));
  const client = await connectTo(t, server);
  await client.rpc('one', 1000);
  await client.rpc('two', 1000); // by now any second handling of the first request has happened
  assert.deepEqual(handledBy, ['second', 'second']);
});

test('a handler that throws a value with no text form does not take down the server', async (t) => {
  const thrown = [Object.create(null), Object.assign(new Error(), { message: Object.create(null) })];
  const client = await connect(t, (message) => {
    if (message in thrown) throw thrown[message];
    return message;
  });
  for (const index of thrown.keys()) {
    await assert.rejects(client.rpc(index, 1000), { message: 'Unknown error' });
  }
  assert.equal(await client.rpc('still up', 1000), 'still up');
});

test('error text drops a plain "Error: " prefix but keeps other error names', async (t) => {
  const client = await connect(t, (message) => {
    throw message === 'plain' ? new Error('boom') : new TypeError('boom');
  });
  await assert.rejects(client.rpc('plain', 1000), { message: 'boom' });
  await assert.rejects(client.rpc('typed', 1000), { message: 'TypeError: boom' });
});

test('timeouts longer than setTimeout supports do not expire early', async (t) => {
  const client = await connect(t, async (message) => {
    await sleep(50);
    return message;
  });
  assert.equal(await client.rpc('forever', Infinity), 'forever');
  assert.equal(await client.rpc('25 days', 2 ** 31), '25 days');
});

test('rpc() rejects instead of throwing when data cannot be serialized', async (t) => {
  const client = await connect(t, (message) => message);
  const circular = {};
  circular.self = circular;
  for (const data of [circular, 1n]) {
    let call;
    assert.doesNotThrow(() => { call = client.rpc(data, 1000); });
    await assert.rejects(call, TypeError);
  }
  assert.equal(await client.rpc('next', 1000), 'next');
});

test('connect() on an open connection is refused and leaves that connection working', async (t) => {
  const client = await connect(t, async (message) => {
    await sleep(50);
    return message;
  });
  const call = client.rpc('in progress', 1000);
  assert.throws(() => client.connect(socketPath()), { message: 'Already connected or connecting' });
  assert.equal(await call, 'in progress');
  assert.equal(await client.rpc('next', 1000), 'next');
});

test('connect() while still connecting is refused and the first attempt goes through', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => message)).listen(path);
  await once(server.server, 'listening');
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  assert.throws(() => client.connect(path), { message: 'Already connected or connecting' });
  assert.equal(await client.rpc('hello', 1000), 'hello');
});

test('a server with invalid codec options fails at startup, not when a client connects', () => {
  const listener = () => {};
  const clientOptions = withEncoding('hex');
  const expected = { message: 'The hex encoding cannot carry JSON' };
  assert.throws(() => new FJTPServer({ clientOptions }, listener), expected);
  assert.throws(() => new FJTPServer({ clientOptions }).onConnection(listener), expected);
  assert.throws(() => new FJTPServer().onConnection(listener, clientOptions), expected);
});

// Makes connection attempts that fail because nothing is listening yet.
async function failToConnect(client, path, attempts, connectionListener) {
  for (let i = 0; i < attempts; i++) {
    client.connect(path, connectionListener);
    client.rpc(`failed attempt ${i}`, 1000).catch(() => {});
    await new Promise((resolve) => client.socket.once('close', resolve));
  }
}

test('a bad path is refused and the client can still connect', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => message)).listen(path);
  t.after(() => server.server.close());
  await once(server.server, 'listening');

  for (const badPath of [undefined, null, '', 99999, true]) {
    const client = new FJTPClient().on('error', () => {});
    t.after(() => client.socket.destroy());
    let staleCalls = 0;
    assert.throws(() => client.connect(badPath, () => staleCalls++), { message: 'The socket path must be a non-empty string' });
    client.connect(path);
    assert.equal(await client.rpc('hello', 1000), 'hello', `after ${badPath}`);
    assert.equal(staleCalls, 0);
  }
});

test('connect() never opens a network port', async (t) => {
  let connections = 0;
  const other = net.createServer((socket) => {
    connections++;
    socket.destroy();
  }).listen(0, '127.0.0.1');
  t.after(() => other.close());
  await once(other, 'listening');
  const { port } = other.address();

  const client = new FJTPClient();
  t.after(() => client.socket.destroy());
  client.connect(String(port)); // text is a socket path, and none exists there
  const [error] = await once(client.socket, 'error', { signal: AbortSignal.timeout(1000) });
  assert.equal(error.code, 'ENOENT');
  await once(client.socket, 'close');
  assert.throws(() => client.connect(port), { message: 'The socket path must be a non-empty string' });
  assert.equal(connections, 0);
});

test('the connect() callback runs once after failed attempts', async (t) => {
  const path = socketPath();
  const client = new FJTPClient().on('error', () => {});
  let calls = 0;
  const countCall = () => calls++;
  await failToConnect(client, path, 2, countCall);

  const server = new FJTPServer().onConnection(handleWith((message) => message)).listen(path);
  await once(server.server, 'listening');
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path, countCall);
  await once(client.socket, 'connect');
  await sleep(20);
  assert.equal(calls, 1);
});

test('calls from a failed attempt are not sent once a later attempt succeeds', async (t) => {
  const path = socketPath();
  const client = new FJTPClient().on('error', () => {});
  await failToConnect(client, path, 2);

  const received = [];
  const server = new FJTPServer().onConnection(handleWith((message) => received.push(message))).listen(path);
  await once(server.server, 'listening');
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  await client.rpc('first', 1000);
  await client.rpc('second', 1000);
  assert.deepEqual(received, ['first', 'second']);
});

test('calls followed by socket.end() while connecting are still answered', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => message)).listen(path);
  await once(server.server, 'listening');
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  client.connect(path);
  const calls = [client.rpc('one', 1000), client.rpc('two', 1000)];
  client.socket.end();
  assert.deepEqual(await Promise.all(calls), ['one', 'two']);
});

test('a reply that cannot be sent closes only its own connection', async (t) => {
  // Replies fail when they are too long for a string. Simulate that instead of sending a real one.
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.[0] === 'huge id') throw new RangeError('Invalid string length');
    return stringify(value, ...args);
  });
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => message)).listen(path);
  await once(server.server, 'listening');
  const client = new FJTPClient().on('error', () => {});
  const other = net.connect(path).on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    other.destroy();
    server.server.close();
  });
  client.connect(path);
  const body = Buffer.from('["huge id",1]');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  other.resume(); // "close" only fires once the socket is being read
  other.write(Buffer.concat([header, body]));
  await once(other, 'close', { signal: AbortSignal.timeout(1000) });
  assert.equal(await client.rpc('hello', 1000), 'hello');
});

test('a second server on the same path is refused and the first keeps working', async (t) => {
  const path = socketPath();
  const first = new FJTPServer().onConnection(handleWith(() => 'first')).listen(path);
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    first.server.close();
  });
  await once(first.server, 'listening');
  const error = await listen(t, path);
  assert.equal(error?.code, 'EADDRINUSE');

  client.connect(path);
  assert.equal(await client.rpc('who', 1000), 'first');
});

test('close() on a client fails its waiting calls and leaves it able to reconnect', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => (message === 'wait' ? new Promise(() => {}) : message))).listen(path);
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  await once(server.server, 'listening');
  client.close(); // not connected yet, so nothing happens
  client.connect(path);
  assert.equal(await client.rpc('hello', 1000), 'hello');

  const waiting = client.rpc('wait', 1000);
  client.close();
  client.close();
  await assert.rejects(waiting, /^Error: Connection closed$/);
  await assert.rejects(client.rpc('hello', 1000), /^Error: Not connected$/);
  client.connect(path);
  assert.equal(await client.rpc('hello again', 1000), 'hello again');
});

test('close() on a server disconnects its clients and frees the path', { timeout: 10_000 }, async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection(handleWith((message) => (message === 'wait' ? new Promise(() => {}) : message))).listen(path);
  const clients = [new FJTPClient(), new FJTPClient()];
  t.after(() => {
    for (const client of clients) client.socket.destroy();
    server.server.close();
  });
  await once(server.server, 'listening');
  for (const client of clients) client.on('error', () => {}).connect(path);
  await Promise.all(clients.map((client) => client.rpc('hello', 1000)));

  const waiting = clients.map((client) => client.rpc('wait', 5000));
  const failed = Promise.all(waiting.map((call) => assert.rejects(call, /^Error: Connection closed$/)));
  await new Promise((resolve) => server.close(resolve));
  await failed;
  await new Promise((resolve) => server.close(resolve)); // closing it again does no harm

  server.listen(path);
  await once(server.server, 'listening');
  clients[0].connect(path);
  assert.equal(await clients[0].rpc('hello again', 1000), 'hello again');
});

test('close() on a connection disconnects only that client', async (t) => {
  const path = socketPath();
  const server = new FJTPServer().onConnection((connection) => {
    connection.on('error', () => {});
    connection.onRequest((message) => (message === 'leave' ? connection.close() : message));
  }).listen(path);
  const clients = [new FJTPClient(), new FJTPClient()];
  t.after(() => {
    for (const client of clients) client.socket.destroy();
    server.server.close();
  });
  await once(server.server, 'listening');
  for (const client of clients) client.on('error', () => {}).connect(path);
  await assert.rejects(clients[0].rpc('leave', 1000), /^Error: Connection closed$/);
  assert.equal(await clients[1].rpc('hello', 1000), 'hello');
});

test('close() disconnects clients even when no onConnection() listener was added', { timeout: 10_000 }, async (t) => {
  const path = socketPath();
  const server = new FJTPServer().listen(path);
  const client = new FJTPClient().on('error', () => {});
  t.after(() => {
    client.socket.destroy();
    server.server.close();
  });
  await once(server.server, 'listening');
  const connected = once(server.server, 'connection');
  client.connect(path);
  await connected;
  const closed = new Promise((resolve) => server.close(() => resolve('closed')));
  assert.equal(await Promise.race([closed, sleep(1000, 'still open')]), 'closed');
});

test('the listen() callback runs once after failed attempts', async (t) => {
  const path = socketPath();
  const first = new FJTPServer().listen(path);
  const server = new FJTPServer();
  t.after(() => {
    first.server.close();
    server.server.close();
  });
  await once(first.server, 'listening');

  const calls = [];
  assert.throws(() => server.listen(undefined, () => calls.push('no path')));
  for (const attempt of ['one', 'two']) {
    const failed = new Promise((resolve) => server.server.once('error', resolve));
    server.listen(path, () => calls.push(attempt));
    assert.equal((await failed).code, 'EADDRINUSE');
  }
  await new Promise((resolve) => first.close(resolve));
  await new Promise((resolve) => server.listen(path, () => {
    calls.push('three');
    setImmediate(resolve);
  }));
  assert.deepEqual(calls, ['three']);

  // listening again is refused, and leaves nothing behind for the next time
  assert.throws(() => server.listen(path, () => calls.push('already listening')));
  await new Promise((resolve) => server.close(resolve));
  await once(server.listen(path).server, 'listening');
  await sleep(10);
  assert.deepEqual(calls, ['three']);
});

// Without an "error" listener, an error here would crash the server.
for (const [name, finish] of [['returns', () => 'late'], ['throws', () => { throw new Error('late'); }]]) {
  test(`a handler that ${name} after the connection has ended causes no error on the server`, { timeout: 10_000 }, async (t) => {
    const path = socketPath();
    const errors = [];
    const closed = Promise.withResolvers();
    const server = new FJTPServer().onConnection((connection) => {
      connection.on('error', (error) => errors.push(error));
      connection.on('close', closed.resolve);
      connection.onRequest(async () => {
        await once(connection.socket, 'end');
        await new Promise(setImmediate); // the server ends its side now, but the socket is not closed yet
        return finish();
      });
    });
    const client = new FJTPClient().on('error', () => {});
    t.after(() => {
      client.close();
      server.close();
    });
    server.listen(path);
    await once(server.server, 'listening');
    client.connect(path);
    await once(client.socket, 'connect');
    const reply = client.rpc('request', 5000);
    client.socket.end();
    await assert.rejects(reply, /Connection closed/);
    await closed.promise;
    assert.deepEqual(errors, []);
  });
}

test('a server accepts a connection listener as its only argument', async (t) => {
  const path = socketPath();
  const server = new FJTPServer((connection) => connection.onRequest((message) => message));
  const client = new FJTPClient();
  t.after(() => {
    client.close();
    server.close();
  });
  await once(server.listen(path).server, 'listening');
  client.connect(path);
  assert.equal(await client.rpc('hello'), 'hello');
});

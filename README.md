<h1>Fast JSON Transfer Protocol</h1>
This simple library provides a fast and efficient way to communicate between different Node.js processes using JSON over Unix Domain Sockets.

It requires Node.js 22 or newer.

<h2>Performance</h2>
For small to medium payloads, this library offers extremely high speed communication with minimal overhead, considerably higher bandwidth and lower latency than popular alternatives.
<br>
NOTE: The advantage shrinks as payloads grow, because converting the JSON then takes most of the time. In the benchmarks below, FJTP is about 5 times as fast for the smallest payloads and about 1.4 times as fast at 768 KB, the largest size tested.

<h3>Benchmarks</h3>

<table class="center">
  <caption>Performance comparison of Fastify+Fetch and FJTP</caption>
  <thead>
    <tr>
      <th rowspan="2">Payload<br>size (KB)</th>
      <th colspan="2">Req/sec</th>
      <th colspan="2">Latency (ms)</th>
      <th rowspan="2">Speedup</th>
    </tr>
    <tr>
      <th>Fastify</th>
      <th>FJTP</th>
      <th>Fastify</th>
      <th>FJTP</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>~0</td><td>12,700</td><td>68,800</td><td>0.065</td><td>0.014</td><td>5.4×</td></tr>
    <tr><td>0.5</td><td>11,800</td><td>53,800</td><td>0.068</td><td>0.017</td><td>4.6×</td></tr>
    <tr><td>1</td><td>12,500</td><td>49,100</td><td>0.066</td><td>0.018</td><td>3.9×</td></tr>
    <tr><td>2</td><td>11,500</td><td>39,100</td><td>0.073</td><td>0.023</td><td>3.4×</td></tr>
    <tr><td>4</td><td>9,620</td><td>29,100</td><td>0.084</td><td>0.031</td><td>3.0×</td></tr>
    <tr><td>8</td><td>7,740</td><td>19,100</td><td>0.109</td><td>0.048</td><td>2.5×</td></tr>
    <tr><td>12</td><td>6,510</td><td>14,700</td><td>0.133</td><td>0.064</td><td>2.3×</td></tr>
    <tr><td>16</td><td>5,410</td><td>11,100</td><td>0.162</td><td>0.084</td><td>2.1×</td></tr>
    <tr><td>24</td><td>4,080</td><td>8,370</td><td>0.216</td><td>0.113</td><td>2.1×</td></tr>
    <tr><td>32</td><td>3,580</td><td>6,490</td><td>0.249</td><td>0.149</td><td>1.8×</td></tr>
    <tr><td>48</td><td>2,970</td><td>4,740</td><td>0.307</td><td>0.206</td><td>1.6×</td></tr>
    <tr><td>64</td><td>1,860</td><td>3,220</td><td>0.467</td><td>0.296</td><td>1.7×</td></tr>
    <tr><td>72</td><td>1,990</td><td>3,060</td><td>0.485</td><td>0.320</td><td>1.5×</td></tr>
    <tr><td>96</td><td>1,580</td><td>2,230</td><td>0.606</td><td>0.431</td><td>1.4×</td></tr>
    <tr><td>128</td><td>1,130</td><td>1,610</td><td>0.804</td><td>0.593</td><td>1.4×</td></tr>
    <tr><td>256</td><td>579</td><td>881</td><td>1.504</td><td>1.092</td><td>1.5×</td></tr>
    <tr><td>512</td><td>245</td><td>366</td><td>3.709</td><td>2.595</td><td>1.5×</td></tr>
    <tr><td>768</td><td>183</td><td>263</td><td>5.245</td><td>3.611</td><td>1.4×</td></tr>
  </tbody>
</table>

*Test conducted with FJTP 3.0.0, Fastify 5.12.10, Node.js v26.15.1 on Windows, where FJTP uses named pipes. Each call sends a JSON object and gets it back, one call at a time. Figures are medians of 5 rounds and are not comparable with earlier versions of this table, which used a different test.*

FJTP is best suited for scenarios where you need high bandwidth and low latency with small to medium JSON payloads (for example, a backend authentication service, which just transmits tokens or user credentials to other services).

<h3>Getting the most speed</h3>

**Make small calls at the same time.** The table shows one call at a time, but a client can have many waiting at once. With 1 KB messages, 32 calls at a time handled about 5 times as many per second as one by one:

```js
// slower: each call waits for the one before it
for (const id of ids) await socket.rpc({ id });

// faster: all calls are sent right away
const users = await Promise.all(ids.map((id) => socket.rpc({ id })));
```

The gain shrinks as messages grow, and there is little or none from about 64 KB. Send very long lists in parts: every call's timeout starts when you make it, and all of them take up memory until they are answered.

**Use a recent Node.js version.** In our tests on Windows, Node.js 26 handled about 1.5 times as many small calls per second as Node.js 22, and nearly twice as many with 64 KB messages.

<h2>Security</h2>
Unix Domain Sockets are not exposed to the network. Instead, they are files in the file system. This typically makes them more secure than communication over localhost. Care should still be taken to ensure that the folder which contains the Unix Domain Socket file is properly permissioned and accessible only to trusted users. This helps prevent unauthorized access to the communication channel.

<h2>Windows</h2>
On Windows, Node.js uses named pipes instead of Unix Domain Sockets. The examples below work the same way, but the socket path must be a pipe path:

```js
const SOCKET_PATH = '\\\\.\\pipe\\my_socket';
```

Unlike Unix Domain Sockets, named pipes can be reached from other computers through Windows file sharing. Windows permissions still apply: by default, only the user running the server, administrators and the SYSTEM account can send requests.

<h2>Server Example</h2>

```js
import { FJTPServer } from '@armoredfuzzball/fjtp';
const SOCKET_PATH = './secure_directory/my_socket.sock';

const server = new FJTPServer();

// Handle incoming connections
server.onConnection((socket) => {
  console.log('Client connected');

  // Handle incoming messages
  socket.onRequest((message) => {
    console.log('Received message:', message);
    return { anything: 'Hello from server!' };
    //or throw an error to the client
    throw new Error("Something went wrong!");
  });

  // Handle socket disconnect
  socket.on('close', () => {
    console.log('Client disconnected');
  });

  // Handle socket errors
  socket.on('error', (error) => {
    console.error('Socket error:', error);
  });
});

// Listen for incoming connections
server.listen(SOCKET_PATH, () => console.log(`Server listening on ${SOCKET_PATH}`));
```

Always add an `error` listener to each connection, as above. Without one, a client that disconnects abruptly can crash the server.

Call `onRequest()` right away in the `onConnection()` listener, before any `await`. Requests that arrive before a handler is set are rejected with `No request handler`. If a handler needs something that takes time to load, wait for it inside the handler, or before the server starts listening.

Request handlers can also be `async`. The client receives the resolved value, or an error if the promise rejects. Requests can overlap, so a slow handler does not hold up later ones:

```js
socket.onRequest(async (message) => {
  const user = await findUser(message.id);
  return { user };
});
```

<h2>Client Example</h2>

```js
import { FJTPClient } from '@armoredfuzzball/fjtp';
const SOCKET_PATH = './secure_directory/my_socket.sock';

const socket = new FJTPClient();

// Handle socket errors
socket.on('error', (error) => {
  console.error('Socket error:', error);
});

// Connect to the server
socket.connect(SOCKET_PATH, () => {
  console.log("Connected to the server");

  // Send a message and wait for a response
  socket.rpc({ anything: 'Hello from client!' }, 3000) //custom timeout ms
    .then(response => {
      console.log('Received response:', response);
    })
    .catch(error => {
      console.error('RPC error:', error);
    });
});
```

<h2>Timeouts</h2>
A call rejects with `RPC timeout` if no reply arrives within 5 seconds. To change that, pass a number of milliseconds as the second argument of `rpc()`. The longest possible timeout is about 24.8 days, which is also what `Infinity` gives you.

A timeout only stops the client from waiting. The server may still handle the request, so be careful when retrying anything that must not happen twice.

Calls can also time out when the client itself is too busy. If its code blocks Node.js for longer than the timeout, waiting calls reject with `RPC timeout` even if their replies have already arrived. Use a longer timeout for clients that do heavy work.

<h2>Reconnecting</h2>
A client does not reconnect by itself. When its connection is lost, waiting calls reject with `Connection closed` and new ones with `Not connected`. Call `connect()` again from a `close` handler, which also runs after a failed attempt:

```js
let reconnect = true; // set this to false before you call close()

socket.on('close', () => {
  setTimeout(() => {
    if (reconnect) socket.connect(SOCKET_PATH);
  }, 1000);
});
```

Calls that failed are not sent again. Calling `connect()` while the client is connected or connecting throws an error.

<h2>Options</h2>
Most programs don't need any. The message format can be changed with `payloadCodecOptions`, which must be the same on the client and the server:

```js
const clientOptions = {
  UDSInterfaceOptions: {
    payloadCodecOptions: { headerSize: 8, encoding: 'utf16le' }
  }
};

const socket = new FJTPClient(clientOptions);
const server = new FJTPServer({ clientOptions });
```

- `headerSize`: bytes in front of each message, at least 4 (the default). The first 4 hold the message length and the rest are zeros.
- `encoding`: how text is turned into bytes, `'utf-8'` by default. `'utf16le'` also works for all text. `'latin1'` and `'ascii'` damage characters they don't support, which can even close the connection. `'hex'` and `'base64'` are refused.

If the two sides don't match, calls time out or the connection closes.

Options for Node.js itself can be passed too: `serverOptions` in `new FJTPServer({ serverOptions })` goes to `net.Server`, and `socketConstructorOpts` in a client's `UDSInterfaceOptions` goes to `net.Socket`. The latter has no effect on a server.

For TypeScript, the types `FJTPClientOptions`, `FJTPServerOptions`, `UDSInterfaceOptions`, `PayloadCodecOptions` and `FJTPConnection` (what `onConnection()` listeners receive) are exported.

<h2>Closing</h2>

```js
socket.close(); // disconnect a client
server.close(() => console.log('Server closed')); // stop listening and disconnect all clients
```

On the server, calling `close()` on a connection disconnects only that client. All of these take effect at once: calls still waiting for a reply reject with `Connection closed`, and anything not fully sent yet is lost. To avoid that, wait for your calls to finish before closing. A closed client can connect again with `connect()`.

Node's own `socket.socket.end()` does not wait for your calls either. Requests that were already sent are still handled, but a call whose handler needs more than a moment usually rejects with `Connection closed`, especially on Linux and macOS.
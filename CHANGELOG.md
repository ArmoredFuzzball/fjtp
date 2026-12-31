# Changelog

## 3.3.0 - 2026-12-31

### Changed

- The package now states that it needs Node.js 22 or newer. Older versions were never tested. On those that were tried (up to 20.0), requests from a failed connection attempt were still sent after reconnecting, even though their calls had already been rejected.

### Fixed

- On Linux and macOS, `listen()` no longer throws `ENOENT` when another server deletes a leftover socket file at the same moment. This could crash a server or `cluster` worker when several start at once after a crash.

## 3.2.4 - 2026-12-31

### Fixed

- `new FJTPServer(listener)` now compiles in TypeScript. It already worked in JavaScript, but the types only accepted options as the first argument.

## 3.2.3 - 2026-12-31

### Fixed

- A request handler that finishes just after its connection has ended no longer causes an `ERR_STREAM_WRITE_AFTER_END` error on the server, which crashed servers without an `error` listener. Since 3.2.2, this could happen when a client called `socket.end()` while a handler was still running. Since 3.0.0, it happened when a handler called `connection.socket.end()` itself.

## 3.2.2 - 2026-12-30

### Fixed

- On Linux and macOS, requests are no longer dropped when a client calls `socket.end()` right after sending more than 64 of them. Only the first 64 were handled, and the other calls failed with `Connection closed`. With large replies, even fewer were answered. This came with 3.0.4, so upgrade servers running 3.0.4 to 3.2.1.

## 3.2.1 - 2026-12-30

### Fixed

- A server's `close()` now also disconnects clients when no `onConnection()` listener was added. Before, it never finished while such a client stayed connected.
- The `listen()` callback now runs once when an earlier attempt failed. Before, it also ran once for every failed attempt.

## 3.2.0 - 2026-12-30

### Added

- TypeScript types for the options (`FJTPClientOptions`, `FJTPServerOptions`, `UDSInterfaceOptions` and `PayloadCodecOptions`) and for the connections a server receives (`FJTPConnection`).
- The README now covers timeouts, reconnecting and the main options.

## 3.1.0 - 2026-12-30

### Added

- `close()` on clients, on servers and on the connections a server receives. A server's `close()` stops listening and also disconnects its clients, which `server.server.close()` does not do. Calls still waiting for a reply reject with `Connection closed`.

## 3.0.4 - 2026-12-30

### Fixed

- A client that sends requests but doesn't read the replies no longer makes the server's memory grow without limit. Once 1 MB of replies is waiting for a client, the server stops reading that client's requests, and continues when the replies have been sent. Other clients are not affected. A large burst of requests to slow `async` handlers can still use a lot of memory, because they all start before the first reply is ready.

FJTP clients need no changes. If you wrote your own client, it must read replies while it is still sending requests, or both sides can end up waiting for each other.

### Faster

- Servers handle many calls at once faster. In a test with 32 calls at once, 64 KB messages were about 1.1 times as fast, and 1 MB messages about 1.6 times.

## 3.0.3 - 2026-12-30

### Security

- Messages no longer contain leftover memory when `headerSize` is above 4. The extra header bytes were never cleared, so they could hold parts of other messages, including those of other clients. The default `headerSize` of 4 is not affected. Each side only clears what it sends, so upgrade both clients and servers.
- `connect()` no longer connects to a network port. Given a number, or text such as `'48123'`, the client connected to that TCP port on the same machine and sent its calls to whatever was listening there. A number now throws an error, and text is always treated as a socket path.

If you used `connect()` with a port number on purpose, that no longer works: FJTP only connects to Unix sockets and Windows named pipes.

### Fixed

- A bad path, such as `null` or an empty string, no longer breaks the client for good. Before, every later `connect()` failed with `Already connected or connecting`. Now `connect()` throws `The socket path must be a non-empty string`, and you can try again with a correct path.
- The callback given to a `connect(undefined)` that failed no longer runs when a later connection succeeds.

## 3.0.2 - 2026-12-30

### Security

- `listen()` no longer opens a network port when the path is missing. `undefined` or `null`, for example from an environment variable that isn't set, made the server listen on a random TCP port on every network interface and answer requests there. A number, or text such as `'48123'`, opened that port. All of these now throw an error. Earlier versions are affected too, so upgrade if your path could be missing.

If you used `listen()` with a port number on purpose, that no longer works: FJTP only listens on Unix sockets and Windows named pipes.

### Fixed

Both of these came with 3.0.1 and only happened on Linux and macOS, when there was already a socket file at the path:

- A server closed right after `listen()` no longer starts anyway.
- Calling `listen()` a second time throws an error you can catch, instead of crashing the process.

## 3.0.1 - 2026-12-30

Fixes for servers on Linux and macOS. Windows is not affected.

### Fixed

- A second server started on the same path no longer takes over a running server's clients. It now emits an `EADDRINUSE` error, and the first server keeps working.
- Servers with several `cluster` workers can now be reached. Before, each new worker deleted the socket the others were using.
- `listen()` no longer throws when a leftover socket file can't be deleted. The server emits an `error` event instead.

When there is already a socket file at the path, `listen()` now connects to it briefly to see whether a server answers. A running server will see that as a client connecting and leaving.

## 3.0.0 - 2026-12-30

This release fixes several ways one bad message or call could crash a client or server. Some of the fixes change behaviour you may rely on, so check the breaking changes before upgrading.

The message format is unchanged: with the default options, 2.0.2 and 3.0.0 can talk to each other, so clients and servers can be upgraded separately.

### Breaking changes

- **Error messages no longer start with `Error: `.** When a handler throws `new Error('boom')`, the client's `error.message` is now `boom` instead of `Error: boom`. Other names are kept, as in `TypeError: boom`. The text comes from the server, so it changes when the server is upgraded.
- **`connect()` throws `Already connected or connecting`** when the client already has a connection or is making one. To reconnect, call it from a `close` handler, not an `end` handler. Retry timers should stop once connected.
- **`rpc()` always reports failure by rejecting.** Data that can't be serialized used to throw straight away. If you catch that with `try`/`catch`, make sure the call is awaited.
- **Calls fail sooner, with new messages.** These cases used to end in `RPC timeout`:
  - `Not connected`: the client has no connection.
  - `Connection closed`: the connection dropped while the call was waiting.
  - `No request handler`: the server hasn't called `onRequest()` for that connection yet.
- **All `onConnection()` listeners now share one connection object.** If several of them call `onRequest()`, only the last handler runs. Before, they all ran. If they pass different `clientOptions`, those of the first listener apply.
- **`clientOptions` given to `new FJTPServer()` now apply to `onConnection()` listeners.** They used to be ignored there. If you set them, make sure your clients use the same `payloadCodecOptions`. Options passed to `onConnection()` itself still take priority.
- **Options that break every message are refused** when you create a client or add a connection listener: a `headerSize` below 4 or not a whole number, the `hex` and `base64` encodings, and unknown encodings.
- **`listen()` only removes leftover socket files.** If the path is any other kind of file, the server emits an `error` event. Before, the file was deleted.

### Fixed

Crashes:

- A message that isn't valid, or is too long for Node.js to turn into a string (about 512 million characters), now closes only the connection it came from, with an `error` event. As before, every client and connection needs an `error` listener, or that event will stop the process.
- A message whose first 4 bytes arrive in separate pieces is now read correctly.
- A reply with an unexpected id, such as `"toString"`, is now ignored by the client.
- Half a reply left over from a dropped connection no longer breaks the client after it reconnects.
- An error reply that is too long to send now closes that connection. Before, the server crashed.
- A handler can now throw any value. Those that can't be turned into text reach the client as `Unknown error`.

Other fixes:

- Retrying after a failed connection no longer repeats requests. Before, the `connect()` callback ran once for every earlier failed attempt as well, and calls that had already failed could still reach the server.
- Request handlers can be `async`. Before, the client received `{}` instead of the result, and a rejected promise crashed the server.
- Timeouts longer than about 24.8 days, including `Infinity`, no longer expire at once. They now wait 24.8 days, the longest Node.js supports.
- `connection.socket` on the server is now the real socket instead of an unused one.

### Faster

- Large messages take less time to receive. In a test sending a message back and forth, one call at a time, 1 MB messages were about 1.3 times as fast as in 2.0.2, and 4 MB messages about 2.1 times.

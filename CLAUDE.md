# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

FJTP (`@armoredfuzzball/fjtp`) is a request/response RPC library for Node.js processes on one machine, sending JSON over Unix domain sockets. Its selling point is low overhead for small to medium payloads (under ~256 KB), so changes to the send/receive path should be benchmarked. It has no runtime dependencies. The minimum is Node 22 (`engines`): on 20.0 and older, `reset()` does not stop Node from sending messages of a failed attempt after reconnecting.

## Commands

```sh
npm run build                      # tsc: src/ -> dist/ (gitignored); npm publish runs it too
npx tsc --noEmit                   # type-check only
npx tsc --outDir test/build        # refresh the build that the socket tests and probes import
npm test                           # refresh test/build, then run all tests
node --test "test/*.test.js"       # run the tests without refreshing it (add --test-name-pattern="..." for one)
node test/probe.js                 # print behaviour of known edge cases
node test/probe2.js                # print what a pending call does on disconnect
node test/bench.js <buildDir> <out.json> [rounds=5] [ms=1000]
```

There is no linter. Tests use `node:test`. `codec.test.js` imports `src/codec.ts` directly, so it needs a Node version that strips types; the other test files import `test/build/`, so rebuild that after every source change or they test old code. Some `listen()` tests are platform-specific and skipped elsewhere; the leftover-socket tests only run on Linux and macOS. Windows pipes also hide bugs in how connections end, because they report it late. TCP on `127.0.0.1` behaves like Unix sockets there, so test that with `server.server.listen({ port: 0, host: '127.0.0.1' })`. GitHub Actions runs `npm test` on Linux, macOS and Windows, each with Node 22 and 26, for every push (`.github/workflows/test.yml`). Always pass the test files: a bare `node --test` also runs the probes and benchmark in `test/`. The probes print results for reading; they have no assertions and always exit 0. Don't pipe `probe.js` into `head`: its `uncaughtException` handler loops forever on the broken pipe. Probes and benchmark use Windows named pipe paths (`\\.\pipe\...`), so they need a path change to run elsewhere.

### Benchmarking

`test/baseline-5eda877.json` holds the results for commit `5eda877`, taken with 5 rounds of 400 ms. To measure the current code the same way:

```sh
npx tsc --outDir test/build
node test/bench.js test/build test/build/current.json 5 400
```

Results shift with machine and Node version, so for a fair comparison rebuild the old code and measure both in the same session:

```sh
git worktree add --detach test/build/old 5eda877
npx tsc -p test/build/old
node test/bench.js test/build/old/dist test/build/old.json 5 400
git worktree remove test/build/old
```

Each run takes about 80 seconds. Don't run anything else heavy alongside it. Round-to-round spread was up to ~11% at 0-1 KB and ~7% above that, so smaller differences are noise. The numbers are not comparable with the README table, which comes from `test/compare.js`: it runs FJTP from `dist/` against Fastify + `fetch`, one call at a time. Fastify is deliberately not a dependency, so install it in a folder outside the project and pass that folder:

```sh
npm run build
node test/compare.js <folder with fastify installed> <out.json> 5 300
```

## Architecture

Three layers, each wrapping the one below:

- `src/codec.ts`: framing. Each message is a 4-byte big-endian length followed by the encoded body. `decode` collects chunks in a list and joins them only once a whole header or frame has arrived (`needed`). Joining on every chunk would make the cost grow quadratically with message size. `encode` uses `allocUnsafe` for speed, so it must write every byte it sends, including the extra ones when `headerSize` is above 4. Anything it skips can hold data from another connection's messages. One codec instance holds the receive state of one connection.
- `src/network.ts`: `UDSInterface` pairs a `net.Socket` with a codec and does the JSON conversion. A message that is not a JSON array, or is too long for a JavaScript string (about 512 million characters), destroys that socket with an `error` event, so connections need an `error` listener. The `try` in `read` covers decoding, parsing and the listener, so listeners must not throw synchronously for other reasons.
- `src/protocol.ts`: the package entry point, exporting `FJTPClient` and `FJTPServer`, plus the types users need. Export new option types there too.

A server stops reading from a client that has 1 MB of replies waiting to be sent (`MAX_UNSENT`), and continues on `drain`. Pausing the socket is not enough, because one read can hold thousands of small requests and their replies are only written after the whole read is decoded. So `decode` stops when its callback returns `false`, which `read` does after `BATCH_SIZE` requests. `read` puts the undecoded rest back into the socket with `unshift()`: if the codec kept it, Node would see everything as read, and end the connection of a client that has finished sending before its last requests were handled. For the replies to the last batch, `read` also turns on `allowHalfOpen` and ends the server's side itself, one `setImmediate` after `end`, because Node would do it before those replies are written. The socket stays open for a moment after that, and writing to it then raises `ERR_STREAM_WRITE_AFTER_END`, which crashes a server without an `error` listener. So `processRequest` and `sendError` drop replies once `writableEnded` is set. Never turn `limitUnsent` on for clients: with both sides paused, each waits for the other to read.

Wire format above the framing: requests are `[id, data]`; responses are `[id, result]`, or `[id, message, true]` for errors. The message is the error's text without a plain `Error: ` prefix; other names such as `TypeError: ` are kept so clients can tell errors apart. An error reply that cannot be serialized closes the connection (`sendError`). The client matches responses to `pendingRequests` by id, so many calls can be in flight on one socket. Ids are numbers chosen by the client, and it ignores replies whose id is not a number or matches no pending call. Request handlers may be async and overlap without limit, so replies can arrive out of order. Only clients initiate calls.

When the socket closes, all pending calls reject with `Connection closed`. `rpc()` rejects with `Not connected` when there is no connection, but calls made while still connecting must keep working. `UDSInterface.write` corks the socket for those until it connects: Node keeps the first uncorked message and the `connect()` callback of a failed attempt and uses them on a later connection, so `reset()` also removes that callback. On the client, `rpc()` reports every failure by rejecting, never by throwing. Timeouts are capped at 2^31 - 1 ms (about 24.8 days), the longest `setTimeout` supports, so `Infinity` means that. A client can reconnect with `connect()` once its connection is gone; while one is open or being made, `connect()` throws `Already connected or connecting`. `cleanUpConnection` drops the old connection's pending calls and half-received bytes, and runs from both `close` and `connect()`: when user code reconnects in an `error` handler, the old `close` event fires after the new connection has started and must not touch it. Reconnecting in an `end` handler throws too, because the socket is still open then.

`FJTPConnection` (the server's side of a socket, exported only as a type) extends `FJTPClient` but blocks `rpc` and `connect`. The inherited constructor creates a socket that is never used; the real one then replaces it in both `this.socket` and `this.network.socket`, which must stay the same. Listeners the inherited constructor adds stay on the discarded socket, so `cleanUpConnection` never runs on the server side, where nothing needs it. All `onConnection()` listeners share one `FJTPConnection` per socket (`connections` in `FJTPServer`), so the last `onRequest()` handler wins. A request that arrives before any handler is set is rejected with `No request handler`; without the sharing, a listener that sets no handler would reject requests meant for another.

`close()` destroys sockets instead of ending them, so that a peer that has stopped reading cannot hold it up. The price is that replies not fully sent yet are lost. `FJTPServer.close()` uses `sockets`, which holds every open socket, including those no `onConnection()` listener has seen. Without them the server would never finish closing.

Client and server must use the same `payloadCodecOptions`; nothing is negotiated. The codec constructor throws on options that would break every message: a `headerSize` below 4 (the length always takes 4 bytes) or not a whole number, and encodings that cannot carry JSON, such as `hex`. A server creates its codecs only when clients connect, so `wrapListener` also creates one up front; without that, bad options would crash the server on its first connection. On the server, `clientOptions` given to the `FJTPServer` constructor apply to every `onConnection()` handler unless that call passes its own, which replace them entirely. With several listeners, the options of the first one registered apply. The `ascii` and `latin1` encodings corrupt characters outside `latin1`, and can turn them into bytes that make the JSON invalid, which closes the connection.

On Linux and macOS a killed server leaves its socket file behind. When one exists, `listen()` connects to it first and deletes it only on `ECONNREFUSED`, so in that case listening starts asynchronously. In every other case it calls `server.listen()` anyway: that reports `EADDRINUSE` for a running server, and lets `cluster` workers share one socket. Node doesn't know the server is starting while that check runs, so `probe` holds the check's connection: closing the server cancels it, and a second `listen()` throws `listen() was already called`. The `listen()` callback is kept in `listeningListener` instead of being given to Node, which would keep it after a failed attempt and run it on a later one.

Pass the path to Node as `{ path }`, never on its own: `server.listen(undefined)` or `server.listen(48123)` opens a TCP port on every network interface, and `socket.connect('48123')` connects to one. For clients that is not enough: Node marks the socket as connecting before it checks the path, so a path that throws leaves it stuck. `FJTPClient.connect()` therefore checks the path itself first.

## Known issues

Remove entries as they are fixed.

- On Linux and macOS, two servers that start at the same moment on a leftover socket can both think they are listening (3 of 15 tries on Linux): one can delete the socket the other has just created.
- Many calls at once to slow async handlers can still fill the server's memory, even when the client reads its replies: all of them start at once, and their requests stay in memory until the handlers finish (400 calls of 1 MB took 473 MB). `MAX_UNSENT` only counts replies. Limiting how many run at once could block calls that wait for a later call on the same connection.
- There is no message size limit: a peer can make the receiver hold up to 4 GB, because a message that is too long is only rejected once all of it has arrived.

## Conventions

- Relative imports need the `.js` extension (NodeNext ESM), and type-only imports need `type` (`verbatimModuleSyntax`).
- Tests go in `test/`, not `src/`: everything under `src/` is compiled and published.

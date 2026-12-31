import { createConnection, Server, type Socket, type ServerOpts } from "net";
import { existsSync, lstatSync, unlinkSync } from "fs";
import PayloadCodec, { type PayloadCodecOptions } from "./codec.js";
import UDSInterface, { type UDSInterfaceOptions } from "./network.js";

// Only the type of FJTPConnection is exported: servers create the connections.
export type { FJTPConnection, PayloadCodecOptions, UDSInterfaceOptions };

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timeout: NodeJS.Timeout;
}

export interface FJTPClientOptions {
  UDSInterfaceOptions?: UDSInterfaceOptions;
}

export class FJTPClient {
  public socket: Socket;
  private requestCounter: number;
  private pendingRequests: { [id: number]: PendingRequest } = {};
  protected network: UDSInterface;

  constructor(options: FJTPClientOptions = {}) {
    this.network = new UDSInterface(options.UDSInterfaceOptions);
    this.socket = this.network.socket;
    this.requestCounter = 0;
    this.network.read(this.processResponse.bind(this));
    this.socket.on('close', this.cleanUpConnection.bind(this));
  }

  private cleanUpConnection(): void {
    if (!this.socket.destroyed) return; // new, or already reconnecting
    this.network.reset();
    const requests = Object.values(this.pendingRequests);
    this.pendingRequests = {};
    for (const { timeout, reject } of requests) {
      clearTimeout(timeout);
      reject(new Error('Connection closed'));
    }
  }

  private addPendingRequest(id: number, resolve: (value: any) => void, reject: (reason: Error) => void, timeoutMs: number) {
    this.pendingRequests[id] = {
      resolve,
      reject,
      timeout: setTimeout(() => {
        delete this.pendingRequests[id];
        reject(new Error("RPC timeout"));
      }, Math.min(timeoutMs, 2 ** 31 - 1)) // setTimeout cannot wait any longer than this
    };
  }

  private processResponse(response: any): void {
    const requestId = response[0];
    if (typeof requestId !== 'number') return; // built-in names like "toString" are not calls
    const pending = this.pendingRequests[requestId];
    if (!pending) return; // No pending request with this ID

    clearTimeout(pending.timeout);
    delete this.pendingRequests[requestId];

    if (!response[2]) pending.resolve(response[1]);
    else pending.reject(new Error(typeof response[1] === 'string' ? response[1] : 'Unknown error'));
  }

  public rpc(data: any, timeoutMs: number = 5000): Promise<any> {
    const { connecting, pending, writable } = this.socket;
    if (!connecting && (pending || !writable)) return Promise.reject(new Error('Not connected'));
    const requestId = this.requestCounter++;
    return new Promise((resolve, reject) => {
      this.network.write([requestId, data]); // rejects if data cannot be serialized
      this.addPendingRequest(requestId, resolve, reject, timeoutMs);
    });
  }

  public on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    this.network.socket.on(eventName, listener);
    return this;
  }

  public connect(path: string, connectionListener?: () => void): this {
    const { connecting, pending } = this.socket;
    if (connecting || !pending) throw new Error('Already connected or connecting');
    // Node would take a number for a network port, and some bad paths leave its socket stuck connecting
    if (typeof path !== 'string' || !path) throw new TypeError('The socket path must be a non-empty string');
    this.cleanUpConnection(); // "close" may not have fired yet
    this.network.connect(path, connectionListener);
    return this;
  }

  /** Disconnects at once. Calls that are still waiting reject with "Connection closed". */
  public close(): void {
    this.socket.destroy();
  }
}

class FJTPConnection extends FJTPClient {
  private handler?: (data: any) => any;

  constructor(socket: Socket, clientOptions: FJTPClientOptions = {}) {
    super(clientOptions);
    this.socket = this.network.socket = socket;
    this.network.read(this.processRequest.bind(this), true);
  }

  public override rpc(data: any, timeoutMs: number = 5000): Promise<any> {
    throw new Error('FJTPConnection does not support initiating RPC calls.');
  }

  public override connect(path: string, connectionListener?: (() => void)): this {
    throw new Error('FJTPConnection instances are already connected.');
  }

  private async processRequest(request: any): Promise<void> {
    if (!this.handler) return this.sendError(request[0], 'No request handler');
    try {
      const response = await this.handler(request[1]);
      if (this.socket.writableEnded) return; // too late to reply
      this.network.write([request[0], response]);
    } catch (error) {
      this.sendError(request[0], this.describeError(error));
    }
  }

  private sendError(requestId: unknown, message: string): void {
    if (this.socket.writableEnded) return; // too late to reply
    try {
      this.network.write([requestId, message, true]);
    } catch (error) { // the id or message is too long to send
      this.socket.destroy(new Error('Could not send a reply', { cause: error }));
    }
  }

  private describeError(error: unknown): string {
    try {
      return String(error instanceof Error && error.name === 'Error' ? error.message : error);
    } catch {
      return 'Unknown error'; // some values cannot be converted to a string
    }
  }

  public onRequest(handler: (data: any) => any): void {
    this.handler = handler;
  }
}

export interface FJTPServerOptions {
  clientOptions?: FJTPClientOptions;
  serverOptions?: ServerOpts;
}

export class FJTPServer {
  public server: Server;
  private clientOptions?: FJTPClientOptions;
  private sockets = new Set<Socket>(); // all open ones, for close()
  private connections = new WeakMap<Socket, FJTPConnection>();
  private listeningListener?: (() => void) | undefined; // waiting for the current attempt
  private probe?: Socket | undefined; // checks whether a server answers before listening

  constructor(options: FJTPServerOptions | ((socket: FJTPConnection) => void) = {}, connectionListener?: (socket: FJTPConnection) => void) {
    if (typeof options === 'function') {
      connectionListener = options;
      options = {};
    }
    this.clientOptions = options.clientOptions;
    this.server = new Server(options.serverOptions);
    this.server.on('connection', (rawSocket) => {
      this.sockets.add(rawSocket);
      rawSocket.on('close', () => this.sockets.delete(rawSocket));
    });
    this.server.on('listening', () => {
      const listener = this.listeningListener;
      this.listeningListener = undefined;
      listener?.call(this.server);
    });
    if (connectionListener) this.onConnection(connectionListener);
  }

  public onConnection(connectionListener: (socket: FJTPConnection) => void, clientOptions = this.clientOptions): this {
    this.server.on('connection', this.wrapListener(connectionListener, clientOptions));
    return this;
  }

  public on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    if (eventName === 'connection') throw new Error('Use onConnection() to listen for new connections');
    this.server.on(eventName, listener);
    return this;
  }

  private wrapListener(listener: (socket: FJTPConnection) => void, options?: FJTPClientOptions): (rawSocket: Socket) => void {
    new PayloadCodec(options?.UDSInterfaceOptions?.payloadCodecOptions); // throws here if the options are invalid, not when a client connects
    return (rawSocket: Socket) => {
      // all listeners share one connection, so a request is only handled once
      let connection = this.connections.get(rawSocket);
      if (!connection) {
        connection = new FJTPConnection(rawSocket, options);
        this.connections.set(rawSocket, connection);
      }
      listener(connection);
    };
  };

  public listen(path: string, listeningListener?: (() => void)): this {
    if (this.probe) throw new Error('listen() was already called');
    // Given a missing path or a number, listen(path) would open a network port. listen({ path }) throws.
    // Node would keep the listener of a failed attempt and run it on a later one, so it is not passed on.
    const listen = () => {
      if (!this.server.listening) this.listeningListener = listeningListener;
      this.server.listen({ path });
    };
    // Windows named pipes leave no file behind
    if (process.platform === 'win32' || this.server.listening || !existsSync(path) || !lstatSync(path, { throwIfNoEntry: false })?.isSocket()) {
      listen();
      return this;
    }
    // Remove a socket file left by a previous run, but only if no server answers on it. Otherwise listen() reports EADDRINUSE.
    const probe = this.probe = createConnection({ path });
    const stopProbe = () => {
      this.server.off('close', stopProbe);
      this.probe = undefined;
      probe.destroy();
    };
    this.server.on('close', stopProbe); // closed before it started listening
    probe.on('connect', () => {
      stopProbe();
      listen();
    });
    probe.on('error', (error: NodeJS.ErrnoException) => {
      stopProbe();
      try {
        if (error.code === 'ECONNREFUSED') unlinkSync(path);
      } catch {} // listen() reports the problem
      listen();
    });
    return this;
  }

  /** Stops listening and disconnects all clients at once. The listener runs when that is done. */
  public close(closeListener?: () => void): void {
    if (closeListener) this.server.once('close', closeListener);
    this.server.close();
    for (const rawSocket of this.sockets) rawSocket.destroy();
  }
}
import { Socket, type SocketConstructorOpts } from "net";
import PayloadCodec, { type PayloadCodecOptions } from './codec.js';

export interface UDSInterfaceOptions {
  payloadCodecOptions?: PayloadCodecOptions;
  socketConstructorOpts?: SocketConstructorOpts;
}

// A server stops reading requests from a client that has this many bytes of replies waiting to be sent.
const MAX_UNSENT = 2 ** 20;
// Requests handled in one go. Their replies are only written afterwards, so more would run before any reply is counted.
const BATCH_SIZE = 64;

export default class UDSInterface {
  public socket: Socket;
  private codec: PayloadCodec;
  private connectionListener?: (() => void) | undefined; // waiting for the current attempt

  constructor(options: UDSInterfaceOptions = {}) {
    this.socket = new Socket(options.socketConstructorOpts);
    this.codec = new PayloadCodec(options.payloadCodecOptions);
    this.socket.on('connect', () => {
      this.connectionListener = undefined;
      this.socket.uncork();
    });
  }

  public write(data: any): void {
    const payload = JSON.stringify(data);
    const encoded = this.codec.encode(payload);
    // Hold messages back while connecting. If the attempt fails, Node would keep the first one and send it on a later connection.
    if (this.socket.connecting && !this.socket.writableCorked) this.socket.cork();
    this.socket.write(encoded);
  }

  /** `limitUnsent` is only for servers. If both sides stopped reading, they would wait for each other forever. */
  public read(listener: (payload: any) => void, limitUnsent = false): void {
    let paused = false;
    const tooMuchUnsent = () => this.socket.writableNeedDrain && this.socket.writableLength >= MAX_UNSENT;
    const receive = (data: Buffer) => {
      let count = 0;
      try {
        const rest = this.codec.decode(data, (decoded) => {
          if (this.socket.destroyed) return true; // closed while handling an earlier message
          const payload = JSON.parse(decoded);
          if (!Array.isArray(payload)) throw new TypeError('Message is not an array');
          listener(payload);
          return !limitUnsent || (++count < BATCH_SIZE && !tooMuchUnsent());
        });
        if (!rest) return;
        paused = true;
        this.socket.pause();
        // The socket must hold the rest. If we did, it would end the connection before we had handled it.
        if (rest.length > 0) this.socket.unshift(rest);
        setImmediate(proceed);
      } catch (error) {
        this.codec.reset();
        this.socket.destroy(new Error('Received an invalid message', { cause: error }));
      }
    };
    const proceed = () => {
      if (!paused || tooMuchUnsent()) return; // "drain" calls this again
      paused = false;
      this.socket.resume();
    };
    this.socket.on('data', receive);
    if (!limitUnsent) return;
    this.socket.on('drain', proceed);
    if (this.socket.allowHalfOpen) return; // the user ends connections
    // When the client stops sending, Node would end the connection before the last replies are written.
    this.socket.allowHalfOpen = true;
    this.socket.on('end', () => setImmediate(() => this.socket.end()));
  }

  public reset(): void {
    this.codec.reset();
    this.socket.uncork();
    if (this.connectionListener) this.socket.off('connect', this.connectionListener);
    this.connectionListener = undefined;
  }

  public connect(path: string, connectionListener?: () => void): this {
    this.connectionListener = connectionListener;
    this.socket.connect({ path }, connectionListener);
    return this;
  }
}
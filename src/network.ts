import { Socket, type SocketConstructorOpts } from "net";
import PayloadCodec, { type PayloadCodecOptions } from './codec.js';

export interface UDSInterfaceOptions {
  payloadCodecOptions?: PayloadCodecOptions;
  socketConstructorOpts?: SocketConstructorOpts;
}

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

  public read(listener: (payload: any) => void): void {
    this.socket.on('data', (data: Buffer) => {
      try {
        this.codec.decode(data, (decoded) => {
          if (this.socket.destroyed) return; // closed while handling an earlier message
          const payload = JSON.parse(decoded);
          if (!Array.isArray(payload)) throw new TypeError('Message is not an array');
          listener(payload);
        });
      } catch (error) {
        this.codec.reset();
        this.socket.destroy(new Error('Received an invalid message', { cause: error }));
      }
    });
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
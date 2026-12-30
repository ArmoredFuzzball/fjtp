import { Socket, type SocketConstructorOpts } from "net";
import PayloadCodec, { type PayloadCodecOptions } from './codec.js';

export interface UDSInterfaceOptions {
  payloadCodecOptions?: PayloadCodecOptions;
  socketConstructorOpts?: SocketConstructorOpts;
}

export default class UDSInterface {
  public socket: Socket;
  private codec: PayloadCodec;
  
  constructor(options: UDSInterfaceOptions = {}) {
    this.socket = new Socket(options.socketConstructorOpts);
    this.codec = new PayloadCodec(options.payloadCodecOptions);
  }

  public write(data: any): void {
    const payload = JSON.stringify(data);
    const encoded = this.codec.encode(payload);
    this.socket.write(encoded);
  }

  public read(listener: (payload: any) => void): void {
    this.socket.on('data', (data: Buffer) => {
      this.codec.decode(data, (decoded) => {
        if (this.socket.destroyed) return; // an earlier message was invalid
        let payload: any;
        try {
          payload = JSON.parse(decoded);
          if (!Array.isArray(payload)) throw new TypeError('Message is not an array');
        } catch (error) {
          this.socket.destroy(new Error('Received an invalid message', { cause: error }));
          return;
        }
        listener(payload);
      });
    });
  }

  public reset(): void {
    this.codec.reset();
  }

  public connect(path: string, connectionListener?: () => void): this {
    this.socket.connect(path, connectionListener);
    return this;
  }
}
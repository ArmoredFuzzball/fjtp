export interface PayloadCodecOptions {
  headerSize?: number;
  encoding?: BufferEncoding;
}

export default class PayloadCodec {
  private HEADER_BYTES: number;
  private ENCODING: BufferEncoding;
  private chunks: Buffer[] = []; // received but not yet decoded
  private received = 0; // total bytes in chunks
  private needed: number; // bytes required before decoding can continue

  constructor(payloadCodecOptions: PayloadCodecOptions = {}) {
    this.HEADER_BYTES = payloadCodecOptions.headerSize ?? 4;
    this.ENCODING = payloadCodecOptions.encoding ?? "utf-8";
    this.needed = this.HEADER_BYTES;
    if (!Number.isInteger(this.HEADER_BYTES) || this.HEADER_BYTES < 4) throw new RangeError('headerSize must be a whole number of at least 4');
    // hex and base64 turn bytes into text, so they cannot carry JSON
    if (Buffer.from('[]', this.ENCODING).toString(this.ENCODING) !== '[]') throw new TypeError(`The ${this.ENCODING} encoding cannot carry JSON`);
  }

  public reset(): void {
    this.chunks = [];
    this.received = 0;
    this.needed = this.HEADER_BYTES;
  }

  public encode(payload: string) {
    const bodyLen = Buffer.byteLength(payload, this.ENCODING);
    const out = Buffer.allocUnsafe(this.HEADER_BYTES + bodyLen);
    out.writeUInt32BE(bodyLen, 0);
    if (this.HEADER_BYTES > 4) out.fill(0, 4, this.HEADER_BYTES); // allocUnsafe leaves data from earlier messages there
    out.write(payload, this.HEADER_BYTES, bodyLen, this.ENCODING);
    return out;
  }

  /** If the callback returns false, decoding stops and the bytes that are left are returned instead of kept. */
  public decode(chunk: Buffer, callback: (payload: string) => boolean | void): Buffer | undefined {
    // collect chunks, and only join them once there is something to decode
    this.chunks.push(chunk);
    this.received += chunk.length;
    if (this.received < this.needed) return;
    let buffer = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks, this.received);
    this.needed = this.HEADER_BYTES;
    while (buffer.length >= this.HEADER_BYTES) {
      const frameSize = this.HEADER_BYTES + buffer.readUInt32BE(0);
      if (buffer.length < frameSize) {
        this.needed = frameSize; // no full payload yet
        break;
      }
      const payloadBuf = buffer.subarray(this.HEADER_BYTES, frameSize);
      const more = callback(payloadBuf.toString(this.ENCODING));
      buffer = buffer.subarray(frameSize);
      if (more === false) {
        this.reset();
        return buffer;
      }
    }
    this.chunks = buffer.length > 0 ? [buffer] : [];
    this.received = buffer.length;
  }
}
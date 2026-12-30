import { test } from 'node:test';
import assert from 'node:assert/strict';
import PayloadCodec from '../src/codec.ts';

const messages = ['[0,"hello"]', '[1,"world"]', '[2,"é日"]'];

function encodeAll(payloads) {
  const codec = new PayloadCodec();
  return Buffer.concat(payloads.map((payload) => codec.encode(payload)));
}

function decodeAll(chunks) {
  const codec = new PayloadCodec();
  const received = [];
  for (const chunk of chunks) codec.decode(chunk, (payload) => received.push(payload));
  return received;
}

test('decodes messages split at any position', () => {
  const bytes = encodeAll(messages);
  for (let i = 1; i < bytes.length; i++) {
    assert.deepEqual(decodeAll([bytes.subarray(0, i), bytes.subarray(i)]), messages, `split at byte ${i}`);
  }
});

test('decodes messages arriving one byte at a time', () => {
  const bytes = encodeAll(messages);
  const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
  assert.deepEqual(decodeAll(chunks), messages);
});

test('does not mistake the rest of a split header for a complete frame', () => {
  // After a 1-byte chunk, the remainder starts with 00 00 0b 5b ("[" is 0x5b).
  // Read as a header that is 2907, so a 2911-byte remainder looks like one whole frame.
  const payloads = ['[0,"hello"]', `[1,"${'x'.repeat(2887)}"]`];
  const bytes = encodeAll(payloads);
  const rest = bytes.subarray(1);
  assert.equal(4 + rest.readUInt32BE(0), rest.length, 'test data must look like a complete frame');
  assert.deepEqual(decodeAll([bytes.subarray(0, 1), rest]), payloads);
});

function splitIntoChunks(bytes, size) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
  return chunks;
}

test('decodes a large message in many chunks with a small one right behind it', () => {
  const payloads = [`[0,"${'é日x'.repeat(200000)}"]`, '[1,"small"]'];
  const chunks = splitIntoChunks(encodeAll(payloads), 65536);
  assert.ok(chunks.length > 10);
  assert.deepEqual(decodeAll(chunks), payloads);
});

test('bytes copied while joining chunks stay in proportion to the message size', (t) => {
  const payload = `[0,"${'x'.repeat(4 * 1024 * 1024)}"]`;
  const bytes = encodeAll([payload]);
  const chunks = splitIntoChunks(bytes, 65536);

  const concat = Buffer.concat;
  let copied = 0;
  t.mock.method(Buffer, 'concat', (...args) => {
    const joined = concat(...args);
    copied += joined.length;
    return joined;
  });
  const received = decodeAll(chunks);
  t.mock.restoreAll();

  assert.equal(received[0], payload);
  assert.ok(copied <= 2 * bytes.length, `copied ${(copied / bytes.length).toFixed(1)}x the message size`);
});

test('options that would break every message are refused', () => {
  for (const headerSize of [0, 3, -1, 4.5, NaN, Infinity, '8']) {
    assert.throws(() => new PayloadCodec({ headerSize }), { message: 'headerSize must be a whole number of at least 4' });
  }
  for (const encoding of ['hex', 'base64', 'base64url']) {
    assert.throws(() => new PayloadCodec({ encoding }), { message: `The ${encoding} encoding cannot carry JSON` });
  }
  assert.throws(() => new PayloadCodec({ encoding: 'nonsense' }), { message: 'Unknown encoding: nonsense' });
});

test('valid options carry a message', () => {
  const message = '[0,"hello"]';
  for (const options of [{ headerSize: 4 }, { headerSize: 8 }, { encoding: 'utf8' }, { encoding: 'utf16le' }, { encoding: 'latin1' }, { encoding: 'ascii' }]) {
    const codec = new PayloadCodec(options);
    const received = [];
    codec.decode(codec.encode(message), (payload) => received.push(payload));
    assert.deepEqual(received, [message]);
  }
});

test('a header longer than 4 bytes does not contain leftover memory', (t) => {
  const message = '[0,"hello"]';
  const allocUnsafe = Buffer.allocUnsafe;
  t.mock.method(Buffer, 'allocUnsafe', (size) => allocUnsafe(size).fill('secret'));
  const frame = new PayloadCodec({ headerSize: 16 }).encode(message);
  t.mock.restoreAll();

  assert.deepEqual(frame.subarray(4, 16), Buffer.alloc(12));
  assert.equal(frame.readUInt32BE(0), message.length);
  assert.equal(frame.toString('utf8', 16), message);
});

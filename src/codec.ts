import { promisify } from 'node:util';
import * as zlib from 'node:zlib';

/**
 * Binary envelope used for every value stored in Redis.
 *
 *   byte 0      format version (1)
 *   byte 1      compression (0 none, 1 gzip, 2 brotli)
 *   bytes 2..   payload, possibly compressed:
 *               u32 jsonLength | json | u32 bufferCount | (u32 length | bytes)*
 *
 * Binary fields (Buffer / Uint8Array, e.g. RSC payloads, route bodies, images)
 * are stored raw instead of base64 inside JSON (33% smaller, no base64 CPU),
 * and `Map` instances (e.g. `segmentData`) survive the round trip.
 */

const FORMAT_VERSION = 1;
const BUFFER_MARK = '\u0000b';
const MAP_MARK = '\u0000m';

export type Compression = 'none' | 'gzip' | 'brotli';

export interface CodecOptions {
  compression?: Compression;
  /** Payloads smaller than this (bytes) are never compressed. Default 1024. */
  compressionThreshold?: number;
}

const COMPRESSION_CODE: Record<Compression, number> = { none: 0, gzip: 1, brotli: 2 };

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const brotli = promisify(zlib.brotliCompress);
const unbrotli = promisify(zlib.brotliDecompress);

export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodecError';
  }
}

function serialize(value: unknown): Buffer {
  const buffers: Uint8Array[] = [];
  const json = JSON.stringify(value, function replacer(this: Record<string, unknown>, key, current) {
    // `this[key]` is the raw value, before Buffer#toJSON runs.
    const raw = this[key];
    if (raw instanceof Uint8Array) {
      buffers.push(raw);
      return { [BUFFER_MARK]: buffers.length - 1 };
    }
    if (raw instanceof Map) {
      return { [MAP_MARK]: [...raw.entries()] };
    }
    return current;
  });
  const jsonBytes = Buffer.from(json ?? 'null', 'utf8');
  let size = 4 + jsonBytes.length + 4;
  for (const b of buffers) size += 4 + b.byteLength;
  const out = Buffer.allocUnsafe(size);
  let offset = out.writeUInt32BE(jsonBytes.length, 0);
  offset += jsonBytes.copy(out, offset);
  offset = out.writeUInt32BE(buffers.length, offset);
  for (const b of buffers) {
    offset = out.writeUInt32BE(b.byteLength, offset);
    out.set(b, offset);
    offset += b.byteLength;
  }
  return out;
}

function deserialize(payload: Buffer): unknown {
  if (payload.length < 8) throw new CodecError('Truncated payload');
  const jsonLength = payload.readUInt32BE(0);
  let offset = 4 + jsonLength;
  if (offset + 4 > payload.length) throw new CodecError('Truncated payload');
  const json = payload.toString('utf8', 4, offset);
  const count = payload.readUInt32BE(offset);
  offset += 4;
  const buffers: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 4 > payload.length) throw new CodecError('Truncated payload');
    const length = payload.readUInt32BE(offset);
    offset += 4;
    if (offset + length > payload.length) throw new CodecError('Truncated payload');
    buffers.push(payload.subarray(offset, offset + length));
    offset += length;
  }
  return JSON.parse(json, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (BUFFER_MARK in record) {
        const buffer = buffers[record[BUFFER_MARK] as number];
        if (!buffer) throw new CodecError('Unknown buffer reference');
        return buffer;
      }
      if (MAP_MARK in record) return new Map(record[MAP_MARK] as Array<[unknown, unknown]>);
    }
    return value;
  });
}

export async function encode(value: unknown, options: CodecOptions = {}): Promise<Buffer> {
  const payload = serialize(value);
  const compression = options.compression ?? 'none';
  let code = 0;
  let body = payload;
  if (compression !== 'none' && payload.length >= (options.compressionThreshold ?? 1024)) {
    const compressed = compression === 'gzip' ? await gzip(payload) : await brotli(payload);
    if (compressed.length < payload.length) {
      body = compressed;
      code = COMPRESSION_CODE[compression];
    }
  }
  const header = Buffer.from([FORMAT_VERSION, code]);
  return Buffer.concat([header, body], header.length + body.length);
}

export async function decode<T = unknown>(data: Buffer): Promise<T> {
  if (data.length < 2) throw new CodecError('Truncated envelope');
  if (data[0] !== FORMAT_VERSION) throw new CodecError(`Unsupported format version ${data[0]}`);
  const body = data.subarray(2);
  switch (data[1]) {
    case 0:
      return deserialize(body) as T;
    case 1:
      return deserialize(await gunzip(body)) as T;
    case 2:
      return deserialize(await unbrotli(body)) as T;
    default:
      throw new CodecError(`Unknown compression ${data[1]}`);
  }
}

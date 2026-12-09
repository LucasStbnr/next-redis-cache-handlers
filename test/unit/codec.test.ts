import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CodecError, decode, encode, type Compression } from '../../src/codec';

// Values shaped like Next.js cache values: JSON + binary fields + Map (segmentData).
const bytes = fc.uint8Array({ maxLength: 4096 }).map((a) => Buffer.from(a));
const json = fc.jsonValue({ maxDepth: 3 });
const nextLike = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    json,
    bytes,
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 8 }), tie('value'), { maxKeys: 4 }),
    fc.array(fc.tuple(fc.string({ maxLength: 8 }), bytes), { maxLength: 4 }).map((entries) => new Map(entries)),
  ),
})).value;

const compressions: Compression[] = ['none', 'gzip', 'brotli'];

/** Reference oracle: structural equality where Buffers compare by bytes. */
function normalize(value: unknown): unknown {
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString('hex') };
  if (value instanceof Map) return { map: [...value.entries()].map(([k, v]) => [k, normalize(v)]) };
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, normalize(v)]));
  }
  // JSON.stringify turns -0 into 0.
  return Object.is(value, -0) ? 0 : value;
}

describe('codec', () => {
  for (const compression of compressions) {
    it(`round-trips any Next-like value (${compression})`, async () => {
      await fc.assert(
        fc.asyncProperty(nextLike, async (value) => {
          const encoded = await encode(value, { compression, compressionThreshold: 0 });
          const decoded = await decode(encoded);
          expect(normalize(decoded)).toEqual(normalize(value));
        }),
        { numRuns: 200 },
      );
    });
  }

  it('stores binary fields raw (no base64 inflation)', async () => {
    const body = Buffer.alloc(100_000, 7);
    const encoded = await encode({ kind: 'APP_ROUTE', body, status: 200 });
    expect(encoded.length).toBeLessThan(body.length + 200);
    const decoded = await decode<{ body: Buffer }>(encoded);
    expect(Buffer.isBuffer(decoded.body)).toBe(true);
    expect(decoded.body.equals(body)).toBe(true);
  });

  it('keeps segmentData Maps (lost by @neshca)', async () => {
    const segmentData = new Map([['/_tree', Buffer.from('tree')]]);
    const decoded = await decode<{ segmentData: Map<string, Buffer> }>(await encode({ segmentData }));
    expect(decoded.segmentData).toBeInstanceOf(Map);
    expect(decoded.segmentData.get('/_tree')?.toString()).toBe('tree');
  });

  it('only compresses above the threshold and when it helps', async () => {
    const small = await encode({ a: 'x'.repeat(10) }, { compression: 'gzip' });
    expect(small[1]).toBe(0);
    const large = await encode({ a: 'x'.repeat(10_000) }, { compression: 'brotli' });
    expect(large[1]).toBe(2);
    expect(large.length).toBeLessThan(200);
    const random = await encode({ b: Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919) % 251)) }, { compression: 'gzip', compressionThreshold: 0 });
    expect([0, 1]).toContain(random[1]);
  });

  it('rejects truncated or foreign data instead of returning garbage', async () => {
    const encoded = await encode({ body: Buffer.alloc(64, 1) });
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: encoded.length - 1 }), async (cut) => {
        await expect(decode(encoded.subarray(0, cut))).rejects.toThrow();
      }),
    );
    await expect(decode(Buffer.from('{"kind":"FETCH"}'))).rejects.toBeInstanceOf(CodecError);
  });
});

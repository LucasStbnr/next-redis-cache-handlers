import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isAssetKey, isImplicitTag, MAX_INT32, promiseWithTimeout, TimeoutError } from '../../src/helpers';
import { BufferLru } from '../../src/lru';

describe('isImplicitTag', () => {
  it('matches the Next.js implicit tag prefix only', () => {
    expect(isImplicitTag('_N_T_/blog/layout')).toBe(true);
    expect(isImplicitTag('_N_T_')).toBe(true);
    expect(isImplicitTag('product')).toBe(false);
    expect(isImplicitTag('x_N_T_/')).toBe(false);
  });
});

describe('isAssetKey (legacy skip lists)', () => {
  // Oracle: the two literal get/set predicates of a typical @neshca setup.
  const legacyGetSkip = (key: string) =>
    ['/image/', '/images/', '/static/', '/statics/'].some((p) => key.includes(p)) ||
    ['.js', '.css', '.jpg', '.jpeg', '.png', '.webp'].some((e) => key.endsWith(e));
  const legacySetSkip = (key: string) =>
    key.includes('/_next/') || ['.js', '.css', '.jpg', '.jpeg', '.png', '.webp'].some((e) => key.endsWith(e));

  it('is the union of the legacy get/set skip lists', () => {
    const segment = fc.constantFrom('_next', 'image', 'images', 'static', 'statics', 'img', 'produits', 'a.b', 'static-page');
    const ext = fc.constantFrom('', '.js', '.css', '.jpg', '.jpeg', '.png', '.webp', '.json', '.html', '.rsc');
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), ext, (segments, extension) => {
        const key = `/route-cache/app/abc/${segments.join('/')}${extension}`;
        expect(isAssetKey(key)).toBe(legacyGetSkip(key) || legacySetSkip(key));
      }),
    );
  });
});

describe('promiseWithTimeout', () => {
  it('rejects with TimeoutError after the delay', async () => {
    const start = Date.now();
    await expect(promiseWithTimeout(new Promise(() => {}), 50)).rejects.toBeInstanceOf(TimeoutError);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('is disabled for invalid timeouts (same as @neshca)', async () => {
    for (const ms of [0, -1, Number.NaN, Infinity, MAX_INT32 + 1]) {
      const op = Promise.resolve(ms);
      expect(promiseWithTimeout(op, ms)).toBe(op);
    }
  });

  it('propagates results and errors', async () => {
    await expect(promiseWithTimeout(Promise.resolve(1), 100)).resolves.toBe(1);
    await expect(promiseWithTimeout(Promise.reject(new Error('boom')), 100)).rejects.toThrow('boom');
  });
});

describe('BufferLru', () => {
  it('behaves like a reference LRU (model-based)', () => {
    const maxItems = 5;
    const maxBytes = 64;
    type Op = { type: 'set'; key: string; size: number; ttl: number } | { type: 'get'; key: string } | { type: 'tick'; ms: number };
    const key = fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g');
    const op: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ type: fc.constant('set' as const), key, size: fc.integer({ min: 0, max: 80 }), ttl: fc.integer({ min: 1, max: 50 }) }),
      fc.record({ type: fc.constant('get' as const), key }),
      fc.record({ type: fc.constant('tick' as const), ms: fc.integer({ min: 0, max: 30 }) }),
    );
    fc.assert(
      fc.property(fc.array(op, { maxLength: 60 }), (ops) => {
        const lru = new BufferLru({ maxItems, maxBytes });
        // Oracle: array ordered from least to most recently used.
        let model: Array<{ key: string; size: number; expiresAt: number }> = [];
        let now = 0;
        for (const o of ops) {
          if (o.type === 'tick') now += o.ms;
          else if (o.type === 'set') {
            lru.set(o.key, Buffer.alloc(o.size), now + o.ttl);
            if (o.size > maxBytes) continue;
            model = model.filter((e) => e.key !== o.key);
            model.push({ key: o.key, size: o.size, expiresAt: now + o.ttl });
            while (model.length > maxItems || model.reduce((s, e) => s + e.size, 0) > maxBytes) model.shift();
          } else {
            const got = lru.get(o.key, now);
            const idx = model.findIndex((e) => e.key === o.key);
            const entry = model[idx];
            if (!entry || entry.expiresAt <= now) {
              if (entry) model.splice(idx, 1);
              expect(got).toBeUndefined();
            } else {
              expect(got?.length).toBe(entry.size);
              model.splice(idx, 1);
              model.push(entry);
            }
          }
          expect(lru.size).toBe(model.length);
        }
      }),
    );
  });
});

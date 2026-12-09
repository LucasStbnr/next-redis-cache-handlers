import calculateSlot from 'cluster-key-slot';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TagStore } from '../../src/tag-store';

describe('Redis Cluster compatibility', () => {
  it('the three tag keys of a prefix always hash to the same slot (Lua scripts touch them together)', () => {
    fc.assert(
      fc.property(fc.string(), (keyPrefix) => {
        const store = new TagStore({ client: undefined, keyPrefix, timeoutMs: 1, retentionMs: 1, syncIntervalMs: 0, log: () => {} });
        const keys = (store as unknown as { keys: string[] }).keys;
        expect(new Set(keys.map((k) => calculateSlot(k))).size).toBe(1);
      }),
    );
  });
});

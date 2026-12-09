/**
 * Small in-process LRU used as a fallback when Redis is unavailable
 * (equivalent of `@neshca/cache-handler/local-lru`). Values are the encoded
 * buffers, so the size accounting is exact.
 */
export interface LruOptions {
  /** Maximum number of entries. Default 1000 (same as `local-lru`). */
  maxItems?: number;
  /** Maximum total size in bytes. Default 100 MB (same as `local-lru`). */
  maxBytes?: number;
}

interface Slot {
  data: Buffer;
  expiresAt: number;
}

export class BufferLru {
  private readonly map = new Map<string, Slot>();
  private bytes = 0;
  readonly maxItems: number;
  readonly maxBytes: number;

  constructor(options: LruOptions = {}) {
    this.maxItems = options.maxItems ?? 1000;
    this.maxBytes = options.maxBytes ?? 100 * 1024 * 1024;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string, now: number): Buffer | undefined {
    const slot = this.map.get(key);
    if (!slot) return undefined;
    if (slot.expiresAt <= now) {
      this.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, slot);
    return slot.data;
  }

  set(key: string, data: Buffer, expiresAt: number): void {
    if (this.maxItems <= 0 || data.byteLength > this.maxBytes) return;
    this.delete(key);
    this.map.set(key, { data, expiresAt });
    this.bytes += data.byteLength;
    while (this.map.size > this.maxItems || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value as string;
      this.delete(oldest);
    }
  }

  delete(key: string): void {
    const slot = this.map.get(key);
    if (!slot) return;
    this.map.delete(key);
    this.bytes -= slot.data.byteLength;
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }
}

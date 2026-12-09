import net from 'node:net';

/**
 * In-process TCP proxy in front of Redis to inject failures:
 * - `down()`   : drops every connection and refuses new ones (Redis crash)
 * - `blackhole()`: accepts connections/bytes but never answers (network partition)
 * - `up()`     : back to normal
 */
export class FaultProxy {
  private server: net.Server;
  private sockets = new Set<net.Socket>();
  private mode: 'up' | 'down' | 'blackhole' = 'up';
  port = 0;

  constructor(private readonly target: { host: string; port: number }) {
    this.server = net.createServer((client) => this.onConnection(client));
  }

  static async start(redisUrl: string): Promise<FaultProxy> {
    const url = new URL(redisUrl);
    const proxy = new FaultProxy({ host: url.hostname, port: Number(url.port || 6379) });
    await new Promise<void>((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
    proxy.port = (proxy.server.address() as net.AddressInfo).port;
    return proxy;
  }

  get url(): string {
    return `redis://127.0.0.1:${this.port}`;
  }

  private onConnection(client: net.Socket) {
    if (this.mode === 'down') {
      client.destroy();
      return;
    }
    this.sockets.add(client);
    client.on('close', () => this.sockets.delete(client));
    client.on('error', () => {});
    if (this.mode === 'blackhole') {
      client.on('data', () => {});
      return;
    }
    const upstream = net.connect(this.target);
    this.sockets.add(upstream);
    upstream.on('close', () => {
      this.sockets.delete(upstream);
      client.destroy();
    });
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    client.on('data', (chunk) => {
      if (this.mode === 'up') upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (this.mode === 'up') client.write(chunk);
    });
  }

  down() {
    this.mode = 'down';
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  /** Existing connections stay open but silently drop traffic. */
  blackhole() {
    this.mode = 'blackhole';
  }

  up() {
    this.mode = 'up';
  }

  async close() {
    this.down();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

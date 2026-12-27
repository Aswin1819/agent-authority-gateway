// Small JSON-over-HTTP helpers. Connections are reused: this machine runs short of sockets.
import { Agent, createServer, request, type IncomingMessage, type Server } from 'node:http';

const agent = new Agent({ keepAlive: true, maxSockets: 32 });

export type Reply = { status: number; body: any };
/** `sent` runs when the request has been handed to the operating system. */
export function call(method: string, url: string, body?: unknown, opts: { headers?: Record<string, string>; timeoutMs?: number; sent?: () => void } = {}): Promise<Reply> {
  return new Promise((ok, bad) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = request(url, { method, agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...opts.headers } }, (res) => {
      read(res, 10_000_000).then((t) => { clearTimeout(timer); ok({ status: res.statusCode ?? 0, body: t ? JSON.parse(t) : null }); }).catch(fail);
    });
    const fail = (e: unknown) => { clearTimeout(timer); req.destroy(); bad(e); };
    const timer = setTimeout(() => fail(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), opts.timeoutMs ?? 10_000);
    req.on('error', fail);
    req.end(text, () => opts.sent?.());
  });
}

async function read(m: IncomingMessage, limit = 100_000): Promise<string> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of m) { n += (c as Buffer).length; if (n > limit) throw new Error('body too large'); parts.push(c as Buffer); }
  return Buffer.concat(parts).toString('utf8');
}

export type Handler = (body: any, path: string[], req: IncomingMessage) => Promise<Reply | null>;
/** Routes are "METHOD first-path-part". A handler that returns null drops the connection. */
export function serve(port: number, routes: Record<string, Handler>): Promise<Server> {
  const server = createServer((req, res) => {
    void (async () => {
      let reply: Reply | null;
      try {
        const path = (req.url ?? '/').slice(1).split('/').map(decodeURIComponent);
        const h = routes[`${req.method} ${path[0]}`];
        const text = await read(req);
        let body: unknown = null, bad = false;
        try { body = text ? JSON.parse(text) : null; } catch { bad = true; }
        reply = !h ? { status: 404, body: { error: 'no_such_route' } } : bad ? { status: 400, body: { error: 'bad_json' } } : await h(body, path.slice(1), req);
      } catch (e) {
        console.error(e);
        reply = { status: 500, body: { error: 'internal' } };
      }
      if (reply === null) { req.socket.destroy(); return; }
      const out = JSON.stringify(reply.body ?? null);
      res.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) }).end(out);
    })();
  });
  server.keepAliveTimeout = 60_000;
  return new Promise((ok, bad) => server.on('error', bad).listen(port, '127.0.0.1', () => ok(server)));
}
export const json = (status: number, body: unknown): Reply => ({ status, body });

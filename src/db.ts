import pg from 'pg';

pg.types.setTypeParser(20, Number); // bigint: ids and cents here stay far below 2^53
export type Tx = pg.PoolClient;
export const pool = (db: string, max = 8): pg.Pool => {
  const p = new pg.Pool({ connectionString: `postgresql://postgres@127.0.0.1:${process.env['PGPORT'] ?? 4600}/${db}`, max, idleTimeoutMillis: 0 });
  p.on('error', () => undefined); // an idle connection died; the next query reports it
  // Without this, a connection that dies while in use ends the whole process. The running query still fails.
  p.on('connect', (c) => c.on('error', () => undefined));
  // While the database is away, do not open a connection per request: fail at once and try again every 250 ms.
  const connect = p.connect.bind(p) as (cb: (e: Error | undefined, c?: Tx, done?: (x?: unknown) => void) => void) => void;
  let quietUntil = 0;
  const guarded = (cb: (e: Error | undefined, c?: Tx, done?: (x?: unknown) => void) => void): void => {
    if (Date.now() < quietUntil) { process.nextTick(cb, new Error('database unavailable')); return; }
    connect((e, c, done) => { if (e) quietUntil = Date.now() + 250; cb(e, c, done); });
  };
  p.connect = ((cb?: Parameters<typeof guarded>[0]) => cb ? guarded(cb) : new Promise((ok, bad) => guarded((e, c) => (e ? bad(e) : ok(c!))))) as typeof p.connect;
  return p;
};

export async function tx<T>(p: pg.Pool, work: (c: Tx) => Promise<T>): Promise<T> {
  const c = await p.connect();
  try {
    await c.query('begin');
    const out = await work(c);
    await c.query('commit');
    c.release();
    return out;
  } catch (e) {
    await c.query('rollback').then(() => c.release(), (x: Error) => c.release(x));
    throw e;
  }
}

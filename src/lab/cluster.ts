// Runs real PostgreSQL servers from npm-installed binaries: no Docker, no system install.
import { execFile, spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function binaries(): Promise<string> {
  const name = `@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  try {
    const mod = (await import(name)) as { initdb: string };
    return dirname(mod.initdb);
  } catch (e) {
    throw new Error(`PostgreSQL binaries (${name}) are missing. Run "npm ci" again; the download is about 40 MB.`, { cause: e });
  }
}

export class Cluster {
  readonly name: string;
  readonly dir: string;
  readonly port: number;
  constructor(name: string, dir: string, port: number) {
    this.name = name; this.dir = resolve(dir, name); this.port = port;
  }

  url(user = 'postgres', app = 'agw'): string {
    return `postgresql://${user}@127.0.0.1:${this.port}/postgres?application_name=${app}`;
  }

  async create(settings: Record<string, string> = {}): Promise<void> {
    const bin = await binaries();
    if (existsSync(this.dir)) { await this.stop('immediate'); await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    await mkdir(dirname(this.dir), { recursive: true });
    await run(join(bin, 'initdb'), ['-D', this.dir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', '--no-sync']);
    const conf: Record<string, string> = {
      port: String(this.port), listen_addresses: '127.0.0.1', unix_socket_directories: '', wal_level: 'minimal',
      shared_buffers: '48MB', max_connections: '60', max_wal_senders: '0',
      max_wal_size: '256MB', autovacuum_naptime: '10s', log_min_messages: 'warning', TimeZone: 'UTC',
      // A dead gateway must not keep a grant locked.
      idle_in_transaction_session_timeout: '10s', ...settings,
    };
    await appendFile(join(this.dir, 'postgresql.conf'), '\n' + Object.entries(conf).map(([k, v]) => `${k} = '${v}'`).join('\n') + '\n');
  }

  async start(): Promise<void> {
    const bin = await binaries();
    // stdio must be ignored: the server inherits the handles and would keep a pipe open for ever.
    const code = await new Promise<number | null>((ok, bad) => {
      spawn(join(bin, 'pg_ctl'), ['start', '-w', '-t', '60', '-D', this.dir, '-l', join(this.dir, 'server.log')], { stdio: 'ignore', windowsHide: true })
        .on('error', bad).on('exit', ok);
    });
    if (code !== 0) throw new Error(`${this.name} did not start:\n${(await readFile(join(this.dir, 'server.log'), 'utf8').catch(() => '')).slice(-2000)}`);
  }

  /** immediate = the server's equivalent of a crash: no checkpoint, recovery on the next start. */
  async stop(mode: 'fast' | 'immediate' = 'fast'): Promise<void> {
    if (!existsSync(join(this.dir, 'postmaster.pid'))) return;
    await run(join(await binaries(), 'pg_ctl'), ['stop', '-w', '-m', mode, '-D', this.dir]).catch(() => undefined);
  }

  async destroy(): Promise<void> {
    await this.stop('immediate');
    await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

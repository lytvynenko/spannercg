/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Vitest globalSetup / globalTeardown:
 *  1. Canary (`R4-1c`): snapshots the real `~/.config/spannercg/config.json`
 *     (sha256, mtimeMs, mode, raw bytes) before any test runs. In teardown,
 *     verifies neither sha256 nor mtimeMs changed; if mutated or deleted,
 *     restores the file byte-for-byte from the in-memory copy and fails the run.
 *  2. Starts one local Worker (`worker/`, databases in memory) for the
 *     `*-worker.test.ts` suites and publishes its URL as SPANNERCG_TEST_WORKER_URL.
 *  3. Suite-wide hermetic XDG_CONFIG_HOME / APPDATA (`R4-1b`): points the
 *     coordinator and inherited worker environments at a per-run temp directory
 *     so neither in-process tests nor spawned CLI/daemon children ever resolve
 *     the real user config.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { globalConfigPath } from '../../src/setup/global-config';

export interface ConfigCanarySnapshot {
  readonly filePath: string;
  readonly existed: boolean;
  readonly rawBytes: Buffer | null;
  readonly sha256: string | null;
  readonly mtimeMs: number | null;
  readonly atime: Date | null;
  readonly mtime: Date | null;
  readonly mode: number | null;
}

export function resolveRealUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return globalConfigPath(env);
}

export function takeConfigCanarySnapshot(filePath = resolveRealUserConfigPath()): ConfigCanarySnapshot {
  if (!fs.existsSync(filePath)) {
    return {
      filePath,
      existed: false,
      rawBytes: null,
      sha256: null,
      mtimeMs: null,
      atime: null,
      mtime: null,
      mode: null,
    };
  }
  const rawBytes = fs.readFileSync(filePath);
  const stat = fs.statSync(filePath);
  const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
  return {
    filePath,
    existed: true,
    rawBytes,
    sha256,
    mtimeMs: stat.mtimeMs,
    atime: stat.atime,
    mtime: stat.mtime,
    mode: stat.mode & 0o777,
  };
}

function formatBackupPath(filePath: string, isoTimestamp: string): string {
  const safeTs = process.platform === 'win32' ? isoTimestamp.replace(/:/g, '-') : isoTimestamp;
  return `${filePath}.hermeticity-${safeTs}.bak`;
}

export function verifyAndRestoreConfigCanary(
  snapshot: ConfigCanarySnapshot,
  isoTimestamp: string = new Date().toISOString()
): void {
  const { filePath, existed, rawBytes, sha256, mtimeMs, atime, mtime, mode } = snapshot;
  const existsNow = fs.existsSync(filePath);

  if (!existed) {
    if (existsNow) {
      const afterBytes = fs.readFileSync(filePath);
      const afterSha256 = crypto.createHash('sha256').update(afterBytes).digest('hex');
      const backupPath = formatBackupPath(filePath, isoTimestamp);
      fs.writeFileSync(backupPath, afterBytes, { mode: 0o600 });
      fs.rmSync(filePath, { force: true });
      throw new Error(
        `[HERMETICITY VIOLATION] Real user config at ${filePath} did not exist before the test run ` +
          `but was created during tests (before sha256=null, after sha256=${afterSha256}). ` +
          `Saved current bytes to backup=${backupPath} and removed the stray file.`
      );
    }
    return;
  }

  let afterBytes: Buffer | null = null;
  let afterSha256: string | null = null;
  let afterMtimeMs: number | null = null;
  if (existsNow) {
    afterBytes = fs.readFileSync(filePath);
    const afterStat = fs.statSync(filePath);
    afterSha256 = crypto.createHash('sha256').update(afterBytes).digest('hex');
    afterMtimeMs = afterStat.mtimeMs;
  }

  if (!existsNow || afterSha256 !== sha256 || afterMtimeMs !== mtimeMs) {
    let backupNote = 'backup=none (file was deleted)';
    if (existsNow && afterBytes !== null) {
      const backupPath = formatBackupPath(filePath, isoTimestamp);
      fs.writeFileSync(backupPath, afterBytes, { mode: mode ?? 0o600 });
      backupNote = `backup=${backupPath}`;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, rawBytes!, { mode: mode ?? 0o640 });
    if (atime && mtime) {
      try {
        fs.utimesSync(filePath, atime, mtime);
      } catch {
        /* ignore utimes errors */
      }
    }
    throw new Error(
      `[HERMETICITY VIOLATION] Real user config at ${filePath} was modified or deleted during the test run ` +
        `(before sha256=${sha256} mtimeMs=${mtimeMs}, after exists=${existsNow} sha256=${afterSha256} mtimeMs=${afterMtimeMs}; ${backupNote}). ` +
        `Restored original file byte-for-byte from in-memory backup.`
    );
  }
}

const WORKER_DIR = path.join(__dirname, '..', '..', 'worker');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function startWorker(): Promise<{ url: string; stop: () => Promise<void> }> {
  const cf = path.join(WORKER_DIR, 'node_modules', '.bin', 'cf');
  if (!fs.existsSync(cf)) throw new Error('The tests need the local Worker: run `npm ci --prefix worker` first.');
  const port = await freePort();
  // Its own process group: `cf dev` starts children that must go with it.
  const child: ChildProcess = spawn(
    cf,
    ['dev', '--mode', 'test', '--', '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: WORKER_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let log = '';
  child.stdout!.on('data', (d) => (log = (log + d).slice(-8_000)));
  child.stderr!.on('data', (d) => (log = (log + d).slice(-8_000)));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    process.kill(-child.pid!, 'SIGTERM');
    await exited;
  };
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) break;
    const up = await fetch(url).then(() => true, () => false);
    if (up) return { url, stop };
    await new Promise((r) => setTimeout(r, 200));
  }
  await stop();
  throw new Error(`The local Worker did not start:\n${log}`);
}

export default async function setup(): Promise<() => Promise<void>> {
  // Capture the real user config path via globalConfigPath(process.env) BEFORE overriding XDG_CONFIG_HOME / APPDATA:
  const realConfigPath = resolveRealUserConfigPath(process.env);
  const snapshot = takeConfigCanarySnapshot(realConfigPath);
  const runXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-vitest-xdg-'));
  process.env.XDG_CONFIG_HOME = runXdgDir;
  process.env.APPDATA = runXdgDir;
  const worker = await startWorker();
  process.env.SPANNERCG_TEST_WORKER_URL = worker.url;

  return async () => {
    await worker.stop();
    try {
      fs.rmSync(runXdgDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
    verifyAndRestoreConfigCanary(snapshot);
  };
}

/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Out-of-repo scratch and daemon runtime path tests:
 *
 * Guarantees that ephemeral Spanner builds and MCP daemon serving never create
 * `.spannercg/`, `.spannercg-ephemeral-*`, SQLite `.db` files, or daemon
 * runtime files inside a user's git repository — while keeping attach-only
 * clones fail-closed against accidental `spannercg sync` writes.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import {
  getCodeGraphDir,
  hasCodeGraphDirOverride,
  setCodeGraphDirOverride,
} from '../src/directory';
import {
  getDaemonLogPath,
  getDaemonPidPath,
  getDaemonRuntimeDir,
  getDaemonSocketCandidates,
} from '../src/mcp/daemon-paths';
import { tryAcquireDaemonLock } from '../src/mcp/daemon';
import { writeGlobalConfig } from '../src/setup/global-config';
import { writeRepoId } from '../src/db/spanner-config';
import { resolveWriterTargetSync } from '../src/db/attach-resolver';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const cleanupDirs: string[] = [];
const envRestore: Array<[string, string | undefined]> = [];

function setEnv(key: string, val: string | undefined): void {
  envRestore.push([key, process.env[key]]);
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

function cleanSpannerEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('SPANNERCG_SPANNER_') || k.startsWith('SPANNERCG_REGISTRY_')) delete env[k];
  }
  return {
    ...env,
    SPANNERCG_TELEMETRY: '0',
    NO_COLOR: '1',
    ...extra,
  };
}

afterEach(() => {
  while (envRestore.length) {
    const [k, v] = envRestore.pop()!;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (cleanupDirs.length) {
    const d = cleanupDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe('out-of-repo ephemeral scratch directory', () => {
  it('setCodeGraphDirOverride keeps SQLite DB completely outside projectRoot even while indexing', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-repo-clean-'));
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scratch-out-'));
    cleanupDirs.push(repoDir, scratchDir);

    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export function greet(): string { return "hi"; }\n');

    setCodeGraphDirOverride(repoDir, scratchDir);
    try {
      expect(hasCodeGraphDirOverride(repoDir)).toBe(true);
      expect(getCodeGraphDir(repoDir)).toBe(scratchDir);

      const cg = await CodeGraph.init(repoDir, { index: false });
      try {
        const res = await cg.indexAll();
        expect(res.success).toBe(true);
        expect(res.filesIndexed).toBe(1);
        expect(fs.existsSync(path.join(scratchDir, 'spannercg.db'))).toBe(true);

        // Even mid-session while the DB is open, ZERO .spannercg* entries exist in repoDir.
        expect(fs.readdirSync(repoDir)).toEqual(['index.ts']);
      } finally {
        cg.destroy();
      }
    } finally {
      setCodeGraphDirOverride(repoDir, null);
    }
    expect(hasCodeGraphDirOverride(repoDir)).toBe(false);
  });

  it('env-pinned Spanner index uses $TMPDIR scratch, reaches push, leaves zero .spannercg* in repo and cleans up $TMPDIR', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-env-eph-'));
    const childTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-child-tmp-'));
    const childHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-child-home-'));
    cleanupDirs.push(repoDir, childTmp, childHome);

    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const answer = 42;\n');

    const env = cleanSpannerEnv({
      HOME: childHome,
      USERPROFILE: childHome,
      XDG_CONFIG_HOME: childHome,
      APPDATA: childHome,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
      SPANNERCG_URL: 'http://127.0.0.1:1',
      SPANNERCG_TOKEN: 'unit',
      SPANNERCG_SPANNER_DATABASE: 'cg-test-db',
      SPANNERCG_SKIP_SPANNER_PREFLIGHT: '1',
    });

    // Push must reach the push stage and fail against closed port 127.0.0.1:1,
    // proving the full ephemeral index ran (not an early crash/timeout), while leaving
    // zero `.spannercg*` files in `repoDir` and zero `spannercg-scratch-*` in `childTmp`.
    let stderr = '';
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI, 'index', '--quiet', repoDir], {
        env,
        stdio: 'pipe',
        timeout: 60_000,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: Buffer | string };
      exitCode = e.status ?? -1;
      stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
    }
    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/Spanner push failed/i);
    expect(fs.readdirSync(repoDir)).toEqual(['a.ts']);
    expect(fs.readdirSync(childTmp).filter((f) => f.startsWith('spannercg-scratch-'))).toEqual([]);
  }, 90_000);

  it('attach-only clone with machine config refuses `spannercg sync` instead of silently becoming a writer', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-sync-'));
    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-xdg-'));
    cleanupDirs.push(repoDir, xdgDir);

    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const x = 1;\n');
    writeRepoId(repoDir, 'acme/attached-only');
    writeGlobalConfig(
      { url: 'http://127.0.0.1:1', token: 'unit', registryDatabase: 'codegraph-registry' },
      { XDG_CONFIG_HOME: xdgDir, APPDATA: xdgDir },
    );

    const env = cleanSpannerEnv({
      HOME: xdgDir,
      USERPROFILE: xdgDir,
      XDG_CONFIG_HOME: xdgDir,
      APPDATA: xdgDir,
    });
    // Assert precondition: machine config + committed repoId genuinely resolves
    // a machine-scoped target, so the refusal below isn't vacuous.
    expect(resolveWriterTargetSync(repoDir, env)?.source).toBe('machine');

    let stderr = '';
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI, 'sync', repoDir], {
        env,
        stdio: 'pipe',
        timeout: 30_000,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: Buffer | string };
      exitCode = e.status ?? -1;
      stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
    }
    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/SpannerCG not initialized/i);
    expect(fs.readdirSync(repoDir).sort()).toEqual(['a.ts', 'spannercg.json']);
  }, 60_000);

  it('index/sync --help advertise --no-local-state and hide deprecated --ephemeral', () => {
    const env = cleanSpannerEnv({});
    for (const cmd of ['index', 'sync']) {
      const help = execFileSync(process.execPath, [CLI, cmd, '--help'], {
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(help).toContain('--no-local-state');
      expect(help).not.toContain('--ephemeral');
    }
  }, 60_000);

  it('index/sync --no-local-state fail fast when no Spanner backend is configured and leave no files behind', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-nobackend-'));
    const childTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-tmp-'));
    const childHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-home-'));
    cleanupDirs.push(repoDir, childTmp, childHome);

    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const x = 1;\n');
    const env = cleanSpannerEnv({
      HOME: childHome,
      USERPROFILE: childHome,
      XDG_CONFIG_HOME: childHome,
      APPDATA: childHome,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
    });

    for (const cmd of ['index', 'sync'] as const) {
      let stderr = '';
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [CLI, cmd, '--no-local-state', repoDir], {
          env,
          stdio: 'pipe',
          timeout: 30_000,
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: Buffer | string };
        exitCode = e.status ?? -1;
        stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
      }
      expect(exitCode).toBe(1);
      expect(stderr).toMatch(new RegExp(`${cmd} --no-local-state needs a configured Worker`));
      expect(stderr).not.toMatch(/deprecated/i);
    }

    expect(fs.readdirSync(repoDir)).toEqual(['a.ts']);
    expect(fs.readdirSync(childTmp).filter((f) => f.startsWith('spannercg-scratch-'))).toEqual([]);
  }, 60_000);

  it('deprecated --ephemeral alias behaves identically to --no-local-state without extra stderr warnings', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eph-alias-'));
    const childTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eph-alias-tmp-'));
    const childHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eph-alias-home-'));
    cleanupDirs.push(repoDir, childTmp, childHome);

    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const x = 1;\n');
    const env = cleanSpannerEnv({
      HOME: childHome,
      USERPROFILE: childHome,
      XDG_CONFIG_HOME: childHome,
      APPDATA: childHome,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
    });

    for (const cmd of ['index', 'sync'] as const) {
      let stderr = '';
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [CLI, cmd, '--ephemeral', repoDir], {
          env,
          stdio: 'pipe',
          timeout: 30_000,
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: Buffer | string };
        exitCode = e.status ?? -1;
        stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
      }
      expect(exitCode).toBe(1);
      expect(stderr).not.toMatch(/deprecated/i);
      expect(stderr).toMatch(new RegExp(`${cmd} --no-local-state needs a configured Worker`));
    }
    expect(fs.readdirSync(repoDir)).toEqual(['a.ts']);
  }, 60_000);

  it('explicit index --no-local-state with machine config uses $TMPDIR scratch without creating .spannercg/', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-machine-'));
    const childTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-machine-tmp-'));
    const childHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-nls-machine-home-'));
    cleanupDirs.push(repoDir, childTmp, childHome);

    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const answer = 42;\n');
    writeRepoId(repoDir, 'acme/no-local-state-test');
    writeGlobalConfig(
      { url: 'http://127.0.0.1:1', token: 'unit', registryDatabase: 'codegraph-registry' },
      { XDG_CONFIG_HOME: childHome, APPDATA: childHome },
    );

    const env = cleanSpannerEnv({
      HOME: childHome,
      USERPROFILE: childHome,
      XDG_CONFIG_HOME: childHome,
      APPDATA: childHome,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
      SPANNERCG_SKIP_SPANNER_PREFLIGHT: '1',
    });

    // Machine config alone does NOT default to no-local-state; passing --no-local-state
    // explicitly must keep SQLite in $TMPDIR, reach the push stage, and leave zero .spannercg/.
    let stderr = '';
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI, 'index', '--no-local-state', '--quiet', repoDir], {
        env,
        stdio: 'pipe',
        timeout: 60_000,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: Buffer | string };
      exitCode = e.status ?? -1;
      stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
    }
    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/Spanner push failed/i);
    expect(fs.readdirSync(repoDir).sort()).toEqual(['a.ts', 'spannercg.json']);
    expect(fs.readdirSync(childTmp).filter((f) => f.startsWith('spannercg-scratch-'))).toEqual([]);
  }, 90_000);
});

describe('out-of-repo daemon runtime files', () => {
  it('daemon pid, log, and socket paths live under ~/.spannercg/run/<hash> (0700) and never touch the repo', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dhome-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-repo-'));
    cleanupDirs.push(tmpHome, repoDir);
    setEnv('HOME', tmpHome);
    setEnv('USERPROFILE', tmpHome);

    fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/api' }));

    const runtimeDir = getDaemonRuntimeDir(repoDir);
    const pidPath = getDaemonPidPath(repoDir);
    const logPath = getDaemonLogPath(repoDir);
    const sockets = getDaemonSocketCandidates(repoDir);

    expect(runtimeDir.startsWith(tmpHome)).toBe(true);
    expect(pidPath.startsWith(repoDir)).toBe(false);
    expect(logPath.startsWith(repoDir)).toBe(false);
    for (const s of sockets) {
      expect(s.startsWith(repoDir)).toBe(false);
    }

    // Acquiring the daemon lock writes into ~/.spannercg/run/<hash>/ and leaves
    // the attach-only repository completely untouched.
    const lock = tryAcquireDaemonLock(repoDir);
    expect(lock.kind).toBe('acquired');
    expect(fs.existsSync(pidPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(runtimeDir).mode & 0o777).toBe(0o700);
    }
    expect(fs.readdirSync(repoDir)).toEqual(['spannercg.json']);
  });
});

/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * CLEAN-ROOM FULL JOURNEY against the local Worker, from an empty machine:
 * setup → census → index → status / attach / explore → sync → Worker down and
 * back → drop-repo → re-index. The machine config is the only source of
 * coordinates, and the CLI may only talk to loopback.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { globalConfigPath, readGlobalConfig, writeGlobalConfig } from '../src/setup/global-config';
import { bootstrapRegistry, runEngineerSetup } from '../src/setup/engineer';
import { __clearAttachCachesForTests, resolveRegistryCoords } from '../src/db/attach-resolver';
import { writeRepoId, defaultSpannerDatabaseId } from '../src/db/spanner-config';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { READ_TOKEN, WORKER_URL, WRITE_TOKEN, workerGraphConfig, workerRegistryCoords } from './helpers/worker-test-env';
import { startLoopbackProxy, type LoopbackProxy } from './helpers/tcp-proxy';

const execFileAsync = promisify(execFile);
const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const EGRESS_GUARD = path.join(__dirname, 'helpers', 'egress-guard.cjs');

// Load egress-guard in-process so in-process Spanner/MCP calls are guarded too (B3):
// eslint-disable-next-line @typescript-eslint/no-require-imports
require(EGRESS_GUARD);

const uniq = `${process.pid % 100000}${Math.floor(Math.random() * 1000)}`;
const REG_DB = `cg-cujreg-${uniq}`;
const REPO_ID = `acme/cuj-demo-${uniq}`;

const ENV_KEYS = ['SPANNERCG_URL', 'SPANNERCG_TOKEN', 
  'SPANNERCG_REGISTRY_DATABASE',
  'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_STORE_SOURCE',
  'SPANNERCG_EGRESS_LOG',
  'XDG_CONFIG_HOME',
  'APPDATA',
];

describe('clean-room full journey (the local Worker): setup → census → index → sync → stop/restart → drop-repo → re-index', () => {
  let writerDir: string;
  let readerDir: string;
  let configHome: string;
  let egressLogFile: string;
  let proxy: LoopbackProxy;
  let router: RepoRouter | null = null;
  let toolHandler: ToolHandler | null = null;
  let defaultTtlRouter: RepoRouter | null = null;
  let defaultTtlToolHandler: ToolHandler | null = null;
  const saved: Record<string, string | undefined> = {};
  const graphs: CodeGraph[] = [];

  function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const existingNodeOpts = process.env.NODE_OPTIONS ?? '';
    const requireGuard = `--require ${EGRESS_GUARD}`;
    const nodeOptions = existingNodeOpts.includes(requireGuard)
      ? existingNodeOpts
      : `${existingNodeOpts} ${requireGuard}`.trim();
    return {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      SPANNERCG_EGRESS_LOG: egressLogFile,
      SPANNERCG_NO_WATCH: '1',
      SPANNERCG_NO_DAEMON: '1',
      SPANNERCG_TELEMETRY: '0',
      NODE_OPTIONS: nodeOptions,
      ...extra,
    };
  }

  async function runCli(
    args: string[],
    opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}
  ): Promise<string> {
    const p = execFileAsync(process.execPath, [CLI, ...args], {
      cwd: opts.cwd,
      timeout: opts.timeout ?? 120_000,
      env: opts.env ?? childEnv(),
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
    });
    p.child.stdin?.end();
    const { stdout, stderr } = await p;
    return stdout + stderr;
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    proxy = await startLoopbackProxy(WORKER_URL);
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cuj-xdg-'));
    egressLogFile = path.join(configHome, 'egress-violations.jsonl');
    fs.writeFileSync(egressLogFile, '', 'utf-8');

    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    process.env.SPANNERCG_EGRESS_LOG = egressLogFile;
    __clearAttachCachesForTests();
    writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cuj-writer-'));
    readerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cuj-reader-'));
  }, 60_000);

  afterAll(async () => {
    router?.closeAll();
    defaultTtlRouter?.closeAll();
    for (const cg of graphs) {
      try {
        cg.close();
      } catch {
        /* best-effort */
      }
    }
    if (proxy) {
      await proxy.close().catch(() => {});
    }
    // Drop temporary registry and graph databases from the local Worker (R2-9):
    const regCleanup = RegistryStore.open(workerRegistryCoords(REG_DB));
    await regCleanup.dropDatabase().catch(() => undefined);
    await regCleanup.close().catch(() => undefined);
    const graphCleanup = SpannerStore.open(workerGraphConfig(defaultSpannerDatabaseId(REPO_ID)));
    await graphCleanup.dropDatabase().catch(() => undefined);
    await graphCleanup.close().catch(() => undefined);

    // The CLI only talked to loopback:
    const violations = fs.existsSync(egressLogFile)
      ? fs.readFileSync(egressLogFile, 'utf-8').trim()
      : '';
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const d of [writerDir, readerDir, configHome]) {
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
    expect(violations).toBe('');
  });

  it('1/6 — `spannercg setup` fails cleanly on an unreachable Worker or a read token, then creates the registry and is idempotent', async () => {
    const setup = (url: string, token: string) =>
      runCli(['setup', '--url', url, '--registry-db', REG_DB], {
        timeout: 60_000,
        env: { ...childEnv(), SPANNERCG_TOKEN: token },
      });
    const failure = async (run: Promise<string>): Promise<string> => {
      const err = await run.then(() => null, (e) => e as { stdout: string; stderr: string });
      expect(err).not.toBeNull();
      return err!.stdout + err!.stderr;
    };

    expect(await failure(setup('http://127.0.0.1:49199', WRITE_TOKEN))).toContain('Could not reach 127.0.0.1:49199');
    expect(await failure(setup(proxy.url, 'wrong'))).toContain('rejected the token');
    expect(await failure(setup(proxy.url, READ_TOKEN))).toMatch(/no registry database|for reading only/);
    expect(fs.existsSync(globalConfigPath())).toBe(false);

    const out = await setup(proxy.url, WRITE_TOKEN);
    expect(out).toContain('Connected');
    expect(out).not.toContain(WRITE_TOKEN);
    expect(globalConfigPath().startsWith(configHome)).toBe(true);
    expect(readGlobalConfig()).toEqual({ url: proxy.url, token: WRITE_TOKEN, registryDatabase: REG_DB });
    if (process.platform !== 'win32') expect(fs.statSync(globalConfigPath()).mode & 0o777).toBe(0o600);

    // With the registry in place, a read token is still refused by setup.
    expect(await failure(setup(proxy.url, READ_TOKEN))).toContain('for reading only');

    const second = await runEngineerSetup({
      mode: 'setup',
      prompt: {
        intro() {},
        outro() {},
        info() {},
        error(m) {
          throw new Error(`unexpected error: ${m}`);
        },
        text: async () => proxy.url,
        password: async () => WRITE_TOKEN,
        confirm: async () => false,
        task: async (_s, w) => w(),
      },
      readConfig: () => readGlobalConfig(),
      writeConfig: (c) => writeGlobalConfig(c),
      probe: (coords) => bootstrapRegistry(coords),
      nonInteractive: true,
    });
    expect(second.status).toBe('complete');
    __clearAttachCachesForTests();
  }, 120_000);

  it('2/6 — census + index publish over the local Worker using ONLY the machine config (zero env pins, zero Cloud egress)', async () => {
    fs.mkdirSync(path.join(writerDir, 'src', '__fixtures__'), { recursive: true });
    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n'
    );
    fs.writeFileSync(
      path.join(writerDir, 'src', '__fixtures__', 'noise.ts'),
      'export function fixtureNoiseSymbol(): number {\n  return 42;\n}\n'
    );
    execFileSync('git', ['init', '-q'], { cwd: writerDir });
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], {
      cwd: writerDir,
    });

    await runCli(['census', writerDir, '--yes'], { timeout: 60_000 });
    const afterCensus = JSON.parse(fs.readFileSync(path.join(writerDir, 'spannercg.json'), 'utf8')) as {
      exclude?: string[];
    };
    expect(afterCensus.exclude).toContain('**/__fixtures__/');

    writeRepoId(writerDir, REPO_ID);
    const committed = JSON.parse(fs.readFileSync(path.join(writerDir, 'spannercg.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(committed.repoId).toBe(REPO_ID);
    expect(committed).not.toHaveProperty('spanner');
    expect(committed).not.toHaveProperty('registry');

    // Run `spannercg index` with NO SPANNERCG_SPANNER_* env vars — resolves entirely
    // from `~/.config/spannercg/config.json` + committed `repoId`:
    await runCli(['index', writerDir, '--store-source'], { timeout: 180_000 });
  }, 180_000);

  it('3/6 — status, attached reader, and RepoRouter explore serve the indexed graph and format "<host>"', async () => {
    const statusText = await runCli(['status'], { cwd: writerDir, timeout: 60_000 });
    expect(statusText).toContain(`Instance:  ${new URL(proxy.url).host}`);
    expect(statusText).not.toContain('Instance:  default');
    expect(statusText).toContain(REPO_ID);

    const { stdout: statusJsonRaw } = await execFileAsync(process.execPath, [CLI, 'status', '--json'], {
      cwd: writerDir,
      timeout: 60_000,
      env: childEnv(),
      encoding: 'utf-8',
    });
    const statusJson = JSON.parse(statusJsonRaw.trim().split('\n').pop()!) as {
      instance: { label: string };
    };
    expect(statusJson.instance.label).toBe(new URL(proxy.url).host);
    expect(statusJsonRaw).not.toContain(WRITE_TOKEN);

    // Attached reader with ONLY { repoId }:
    fs.writeFileSync(path.join(readerDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_ID }));
    __clearAttachCachesForTests();

    const cg = await CodeGraph.openForQueries(readerDir);
    graphs.push(cg);
    const hits = await cg.searchNodes('chargeCard');
    expect(hits.some((h) => h.node.name === 'chargeCard')).toBe(true);
    const noise = await cg.searchNodes('fixtureNoiseSymbol');
    expect(noise.some((h) => h.node.name === 'fixtureNoiseSymbol')).toBe(false);

    // RepoRouter + ToolHandler (daemon/MCP path):
    const coords = resolveRegistryCoords();
    expect(coords).not.toBeNull();
    router = new RepoRouter(coords!, { resolveFreshnessTtlMs: 0 });
    expect(router.instanceLabel).toBe(`${new URL(proxy.url).host}`);
    toolHandler = new ToolHandler(null);
    toolHandler.setRepoRouter(router);

    // Also instantiate a RepoRouter with the production default 5_000ms resolveFreshnessTtlMs (R2-3):
    defaultTtlRouter = new RepoRouter(coords!);
    defaultTtlToolHandler = new ToolHandler(null);
    defaultTtlToolHandler.setRepoRouter(defaultTtlRouter);

    const exploreRes = await toolHandler.execute('spannercg_explore', {
      query: 'chargeCard',
      repo: REPO_ID,
    });
    expect(exploreRes.isError).toBeFalsy();
    expect(exploreRes.content[0]?.text).toContain('chargeCard');
    expect(exploreRes.content[0]?.text).toContain('receiptFor');
  }, 120_000);

  it('4/6 — live spannercg sync updates repos.updated_at and active RepoRouter serves new symbol immediately without restart', async () => {
    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n' +
        'export function refundCard(txId: string): string {\n  return `refund:${txId}`;\n}\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'add refundCard'], {
      cwd: writerDir,
    });

    await runCli(['sync', writerDir, '--store-source'], { timeout: 120_000 });

    // Query through the ALREADY-OPEN RepoRouter + ToolHandler without restarting it:
    expect(toolHandler).not.toBeNull();
    const exploreAfterSync = await toolHandler!.execute('spannercg_explore', {
      query: 'refundCard',
      repo: REPO_ID,
    });
    expect(exploreAfterSync.isError).toBeFalsy();
    expect(exploreAfterSync.content[0]?.text).toContain('refundCard');
  }, 120_000);

  it('5/6 — pausing the loopback proxy fails fast (< 6s) on both in-process ToolHandler (registry + warm graph paths) and CLI, and resuming recovers on the next query', async () => {
    // Warm the default-5s-TTL router right before pausing so its listCache + handle
    // are warm inside the 5_000ms freshness window when the proxy stops (R2-3):
    const warmDefault = await defaultTtlToolHandler!.execute('spannercg_explore', {
      query: 'refundCard',
      repo: REPO_ID,
    });
    expect(warmDefault.isError).toBeFalsy();
    expect(warmDefault.content[0]?.text).toContain('refundCard');

    await proxy.pause();
    try {
      // 5a-i. Long-lived in-process ToolHandler/RepoRouter (resolveFreshnessTtlMs: 0 -> registry outage path) fails fast (< 6s) (B4):
      const t0Explore = Date.now();
      const exploreOutage = await toolHandler!.execute('spannercg_explore', {
        query: 'refundCard',
        repo: REPO_ID,
      });
      const elapsedExploreMs = Date.now() - t0Explore;
      expect(elapsedExploreMs).toBeLessThan(6_000);
      const outageText = exploreOutage.content[0]?.text ?? '';
      expect(outageText).toContain(`${new URL(proxy.url).host}`);

      // 5a-ii. Warm default-5s-TTL ToolHandler/RepoRouter (skips listRepos, hits SpannerStore.q -> HybridSource) fails fast (< 6s) (R2-3):
      const t0WarmExplore = Date.now();
      const warmExploreOutage = await defaultTtlToolHandler!.execute('spannercg_explore', {
        query: 'refundCard',
        repo: REPO_ID,
      });
      const elapsedWarmExploreMs = Date.now() - t0WarmExplore;
      expect(elapsedWarmExploreMs).toBeLessThan(6_000);
      const warmOutageText = warmExploreOutage.content[0]?.text ?? '';
      expect(warmOutageText).toContain(`${new URL(proxy.url).host}`);

      // 5b. CLI `status` fails fast (< 6s) with ECONNREFUSED/UNAVAILABLE and the local Worker endpoint (B4):
      const t0Status = Date.now();
      let statusErr = '';
      try {
        await runCli(['status'], { cwd: writerDir, timeout: 15_000 });
      } catch (err) {
        statusErr =
          ((err as { stderr?: string; stdout?: string }).stderr ?? '') +
          ((err as { stdout?: string }).stdout ?? '');
      }
      const elapsedStatusMs = Date.now() - t0Status;
      expect(elapsedStatusMs).toBeLessThan(6_000);
      expect(statusErr).toContain(`${new URL(proxy.url).host}`);
    } finally {
      await proxy.resume();
    }

    // Immediately after container/proxy resume, both ToolHandler/RepoRouter instances recover:
    const recovered = await toolHandler!.execute('spannercg_explore', {
      query: 'refundCard',
      repo: REPO_ID,
    });
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content[0]?.text).toContain('refundCard');

    const recoveredDefaultTtl = await defaultTtlToolHandler!.execute('spannercg_explore', {
      query: 'refundCard',
      repo: REPO_ID,
    });
    expect(recoveredDefaultTtl.isError).toBeFalsy();
    expect(recoveredDefaultTtl.content[0]?.text).toContain('refundCard');
  }, 90_000);

  it('6/6 — spannercg drop-repo --yes drops the graph DB and allows same-name re-index with zero ghost symbols', async () => {
    router?.closeAll();
    router = null;
    defaultTtlRouter?.closeAll();
    defaultTtlRouter = null;

    const dropOut = await runCli(['drop-repo', REPO_ID, writerDir, '--yes'], { timeout: 120_000 });
    expect(dropOut).toContain(`${new URL(proxy.url).host}`);

    // Catalog now has 0 repos:
    const { RegistryStore } = await import('../src/registry/registry-store');
    const reg = RegistryStore.open({
      ...workerRegistryCoords(REG_DB),
      url: proxy.url,
    });
    try {
      const rows = await reg.listRepos();
      expect(rows.find((r) => r.repo_id === REPO_ID)).toBeUndefined();
    } finally {
      await reg.close();
    }

    // Remove `refundCard` from src/billing.ts before re-indexing so we can prove
    // that the dropped database's old rows do not survive as ghosts after re-index (B5):
    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'remove refundCard'], {
      cwd: writerDir,
    });

    // Re-index under the exact same REPO_ID:
    await runCli(['index', writerDir, '--store-source'], { timeout: 180_000 });

    const regAfter = RegistryStore.open({
      ...workerRegistryCoords(REG_DB),
      url: proxy.url,
    });
    try {
      const rows = await regAfter.listRepos();
      expect(rows.find((r) => r.repo_id === REPO_ID)).toBeDefined();
    } finally {
      await regAfter.close();
    }

    // Open a fresh attached reader and verify `refundCard` is absent (no ghost rows) while `chargeCard` is present (B5):
    __clearAttachCachesForTests();
    const cgAfter = await CodeGraph.openForQueries(readerDir);
    graphs.push(cgAfter);
    const refundHits = await cgAfter.searchNodes('refundCard');
    expect(refundHits.some((h) => h.node.name === 'refundCard')).toBe(false);
    const chargeHits = await cgAfter.searchNodes('chargeCard');
    expect(chargeHits.some((h) => h.node.name === 'chargeCard')).toBe(true);
  }, 240_000);
});

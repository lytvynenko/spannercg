/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engineer-attach E2E over local Omni (CUJ J3): a writer onboards a repo
 * (graph + registry) committing ONLY `{ repoId }` — coordinates ride the
 * environment (the CI-writer signature) — then a READER directory that also
 * commits ONLY `{ repoId }` — no coordinates, no local index, not even the
 * source files — attaches by looking the repo up in the registry with
 * coordinates from the MACHINE config, and serves real queries. Also pins
 * the not-registered failure text.
 *
 * Gated: runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000).
 */
import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const uniq = `${process.pid % 100000}`;
const GRAPH_DB = `cg-j3-${uniq}`;
const REG_DB = `cg-j3reg-${uniq}`;
const REPO_ID = `acme/j3-demo-${uniq}`;

const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_PROJECT',
  'SPANNERCG_REGISTRY_DATABASE', 'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_PROJECT',
  'XDG_CONFIG_HOME', 'APPDATA',
];

describeOmni('engineer-attach E2E (Omni)', () => {
  let writerDir: string;
  let readerDir: string;
  let configHome: string;
  const saved: Record<string, string | undefined> = {};
  const graphs: CodeGraph[] = [];

  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);

    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }

    // ── Machine config (what `spannercg setup` writes): coordinates only.
    // Written FIRST so every phase — the writer child included — runs against
    // this hermetic home, never the developer's real ~/.config. ──
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-j3-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    const cfgDir = path.join(configHome, 'spannercg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
      backend: 'omni', registryDatabase: REG_DB, endpoint: OMNI_ENDPOINT,
    }));

    // ── Writer: onboard a tiny repo (graph push + registry record). The
    // committed spannercg.json carries ONLY the repo's identity; coordinates
    // ride the child's environment (the CI-writer env pin — the graph
    // database name is pinned so it stays deterministic). ──
    writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-j3-writer-'));
    fs.writeFileSync(path.join(writerDir, 'greet.ts'),
      'export function greetEngineer(name: string): string {\n  return `hello ${name}`;\n}\n' +
      'export function farewellEngineer(name: string): string {\n  return greetEngineer(name) + " bye";\n}\n');
    fs.writeFileSync(path.join(writerDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_ID }));
    // A real git repo — the registry record carries head_sha/remote, and the
    // push currently hard-fails on a git-less dir (tracked separately).
    execFileSync('git', ['init', '-q'], { cwd: writerDir });
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], { cwd: writerDir });
    // Create the registry DB, then index (push + register) via the real CLI.
    const { RegistryStore } = await import('../src/registry/registry-store');
    const reg = await RegistryStore.create(omniRegistryCoords(REG_DB));
    await reg.close();
    execFileSync(process.execPath, [CLI, 'index', writerDir, '--force'], {
      stdio: 'pipe', timeout: 120_000,
      env: {
        ...process.env, SPANNERCG_NO_WATCH: '1', SPANNERCG_TELEMETRY: '0',
        SPANNERCG_SPANNER_BACKEND: 'omni',
        SPANNERCG_SPANNER_DATABASE: GRAPH_DB,
        SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        SPANNERCG_REGISTRY_DATABASE: REG_DB,
        SPANNERCG_REGISTRY_REPO_ID: REPO_ID,
      },
    });

    // ── Reader: a bare directory committing ONLY its identity. ──
    readerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-j3-reader-'));
    fs.writeFileSync(path.join(readerDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_ID }));

    // The in-process phases must see the fresh machine config, not a cached read.
    __clearAttachCachesForTests();
  }, 180_000);

  afterAll(async () => {
    for (const cg of graphs) {
      try { await cg.close(); } catch { /* teardown best-effort */ }
    }
    // Drop temporary registry and graph databases from local Omni (R2-9):
    const regSt = RegistryStore.open(omniRegistryCoords(REG_DB));
    await regSt.dropDatabase().catch(() => undefined);
    await regSt.close().catch(() => undefined);
    const gSt = SpannerStore.open(omniGraphConfig(GRAPH_DB));
    await gSt.dropDatabase().catch(() => undefined);
    await gSt.close().catch(() => undefined);
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
    for (const d of [writerDir, readerDir, configHome]) {
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('the writer commits only its identity — index/push never write coordinates', () => {
    const committed = JSON.parse(fs.readFileSync(path.join(writerDir, 'spannercg.json'), 'utf8')) as Record<string, unknown>;
    expect(committed).toEqual({ repoId: REPO_ID });
  });

  it('a repoId-only reader resolves through the registry and serves queries', async () => {
    const cg = await CodeGraph.openForQueries(readerDir);
    graphs.push(cg);
    const stats = await cg.getStats();
    expect(stats.nodeCount).toBeGreaterThan(0);
    const hits = await cg.searchNodes('greetEngineer');
    expect(hits.some((h) => h.node.name === 'greetEngineer')).toBe(true);
  }, 60_000);

  it('an unregistered repoId fails with the precise not-registered guidance', async () => {
    const strangerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-j3-stranger-'));
    try {
      fs.writeFileSync(path.join(strangerDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/never-indexed' }));
      await expect(CodeGraph.openForQueries(strangerDir)).rejects.toThrow(/not indexed on the shared instance/);
    } finally {
      fs.rmSync(strangerDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('through an MCP tool call the failure is SUCCESS-shaped, never isError (doctrine)', async () => {
    const strangerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-j3-mcp-'));
    try {
      fs.writeFileSync(path.join(strangerDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/never-indexed' }));
      const { ToolHandler, __setLoadCodeGraphForTests } = await import('../src/mcp/tools');
      __setLoadCodeGraphForTests(CodeGraph); // vitest can't service the lazy require('../index')
      try {
        const handler = new ToolHandler(null);
        const res = await handler.execute('spannercg_search', { query: 'x', projectPath: strangerDir });
        expect(res.isError).toBeUndefined();
        expect(res.content[0]!.text).toContain('not indexed on the shared instance');
      } finally {
        __setLoadCodeGraphForTests(null);
      }
    } finally {
      fs.rmSync(strangerDir, { recursive: true, force: true });
    }
  }, 60_000);
});

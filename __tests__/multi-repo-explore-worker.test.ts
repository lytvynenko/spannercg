/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Multi-repo explore over live Omni: THREE small codebases indexed to the
 * shared instance, then `spannercg_explore` exercised exactly the way an
 * agent (MCP) and a human (CLI) use it:
 *
 *   MCP  — no `repo` param → answers about the LOCAL repo (default project);
 *          `repo: <name>` → answers about a REMOTE repo, checkout-free;
 *          spannercg_list_repos shows all three.
 *   CLI  — `spannercg explore` in the local repo (rides the warm daemon);
 *          `spannercg explore --repo <name>` for a remote repo.
 *
 * Machine-config-only model: each repo commits ONLY `{ repoId }`. The writer
 * phase pins coordinates per push via env (SPANNERCG_SPANNER_* names the
 * graph database, SPANNERCG_REGISTRY_* records the repo in the shared
 * registry); the reader phase carries ONLY registry coordinates
 * (SPANNERCG_REGISTRY_* in the spawned CLI/daemon env — never the graph pin,
 * which would pin every repo to one database).
 *
 * Cross-contamination is asserted BOTH ways: a local answer must not carry
 * remote symbols, and a remote answer must not carry local ones — proving
 * the repo param really re-targets the graph, not just decorates output.
 *
 * Gated: runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000).
 */
import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { RepoRouter } from '../src/mcp/repo-router';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const uniq = `${process.pid % 100000}`;
const REG_DB = `cg-mrreg-${uniq}`;

/** Three mini-codebases with DISTINCT cross-file flows, so each answer is
 *  attributable to exactly one repo. */
const REPOS = [
  {
    repoId: `acme/payments-${uniq}`, db: `cg-mr-pay-${uniq}`,
    files: {
      'src/charge.ts':
        "import { validateCard } from './validate';\nimport { receiptFor } from './receipt';\n" +
        'export function chargeCard(card: string, amount: number): string {\n' +
        '  if (!validateCard(card)) throw new Error("bad card");\n  return receiptFor(amount);\n}\n',
      'src/validate.ts': 'export function validateCard(card: string): boolean {\n  return card.length === 16;\n}\n',
      'src/receipt.ts': 'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n',
    },
    flowQuery: 'how does chargeCard validate and produce a receipt? chargeCard validateCard receiptFor',
    ownSymbols: ['chargeCard', 'validateCard', 'receiptFor'],
  },
  {
    repoId: `acme/inventory-${uniq}`, db: `cg-mr-inv-${uniq}`,
    files: {
      'src/reserve.ts':
        "import { checkWarehouse } from './warehouse';\nimport { auditLog } from './audit';\n" +
        'export function reserveStock(sku: string, qty: number): boolean {\n' +
        '  const ok = checkWarehouse(sku) >= qty;\n  auditLog(`reserve ${sku}`);\n  return ok;\n}\n',
      'src/warehouse.ts': 'export function checkWarehouse(sku: string): number {\n  return sku.length * 7;\n}\n',
      'src/audit.ts': 'export function auditLog(entry: string): void {\n  console.log(entry);\n}\n',
    },
    flowQuery: 'how does reserveStock check the warehouse? reserveStock checkWarehouse',
    ownSymbols: ['reserveStock', 'checkWarehouse', 'auditLog'],
  },
  {
    repoId: `acme/gateway-${uniq}`, db: `cg-mr-gw-${uniq}`,
    files: {
      'src/route.ts':
        "import { authenticate } from './auth';\nimport { forwardToService } from './forward';\n" +
        'export function routeRequest(token: string, target: string): string {\n' +
        '  if (!authenticate(token)) return "401";\n  return forwardToService(target);\n}\n',
      'src/auth.ts': 'export function authenticate(token: string): boolean {\n  return token.startsWith("v1.");\n}\n',
      'src/forward.ts': 'export function forwardToService(target: string): string {\n  return `sent:${target}`;\n}\n',
    },
    flowQuery: 'how does routeRequest authenticate? routeRequest authenticate forwardToService',
    ownSymbols: ['routeRequest', 'authenticate', 'forwardToService'],
  },
] as const;

const LOCAL = REPOS[0];   // payments doubles as the LOCAL project
const REMOTE = REPOS[1];  // inventory queried by repoId
const REMOTE2 = REPOS[2]; // gateway queried by repoId

const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_PROJECT',
  'SPANNERCG_REGISTRY_DATABASE', 'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_REGISTRY_REPO_ID',
  'SPANNERCG_SPANNER_ENDPOINT', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_SPANNER_PROJECT', 'XDG_CONFIG_HOME', 'APPDATA',
];

describeOmni('multi-repo explore (Omni): local + remote repo param, MCP then CLI', () => {
  const dirs = new Map<string, string>();
  let configHome: string;
  const saved: Record<string, string | undefined> = {};
  let handler: ToolHandler | null = null;
  // MCP answers stashed for the CLI parity assertions (same query → same text).
  const mcpText = new Map<string, string>();
  let localCg: CodeGraph | null = null;
  let router: RepoRouter | null = null;

  /** Writer env — the CI-writer signature: graph target pinned to this repo's
   *  database, registry stage pointed at the shared REG_DB. No .spannercg/ →
   *  `index` defaults to the ephemeral stateless writer (push + register,
   *  nothing persists locally). */
  const writerEnv = (r: { repoId: string; db: string }): NodeJS.ProcessEnv => ({
    ...process.env, SPANNERCG_NO_WATCH: '1', SPANNERCG_TELEMETRY: '0',
    SPANNERCG_STORE_SOURCE: '1',
    SPANNERCG_SPANNER_BACKEND: 'omni',
    SPANNERCG_SPANNER_DATABASE: r.db,
    SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
    SPANNERCG_REGISTRY_DATABASE: REG_DB,
    SPANNERCG_REGISTRY_REPO_ID: r.repoId,
  } as NodeJS.ProcessEnv);

  /** Reader env for the CLI (and the daemon it spawns): Layer 1 profile +
   *  registryDatabase ONLY — never the SPANNERCG_SPANNER_DATABASE graph pin. */
  const readerEnv = (): NodeJS.ProcessEnv => ({
    ...process.env, SPANNERCG_TELEMETRY: '0',
    SPANNERCG_SPANNER_BACKEND: 'omni',
    SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
    SPANNERCG_REGISTRY_DATABASE: REG_DB,
  } as NodeJS.ProcessEnv);

  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    // Hermetic config home with NO config.json: machine coordinates resolve to
    // nothing — coordinates come only from the env each phase provides.
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mr-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    __clearAttachCachesForTests();

    const { RegistryStore } = await import('../src/registry/registry-store');
    const reg = await RegistryStore.create(omniRegistryCoords(REG_DB));
    await reg.close();

    // Index all three codebases to the shared instance via the real CLI —
    // stateless writer pushes, coordinates pinned per repo in the child env.
    for (const r of REPOS) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cg-mr-${r.repoId.split('/')[1]}-`));
      dirs.set(r.repoId, dir);
      for (const [rel, body] of Object.entries(r.files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
      }
      // The committed config carries ONLY the repo's identity.
      fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: r.repoId }, null, 2));
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], { cwd: dir });
      try {
        execFileSync(process.execPath, [CLI, 'index', dir], {
          stdio: 'pipe', timeout: 120_000, env: writerEnv(r),
        });
      } catch (err) {
        const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
        throw new Error(`writer index failed for ${r.repoId}:\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`);
      }
    }

    // payments doubles as the LOCAL project: build its .spannercg/ workbench
    // with NO coordinates in the env (purely local — no ephemeral default, no
    // push; the CLI daemon and openForQueries serve this local graph).
    execFileSync(process.execPath, [CLI, 'index', dirs.get(LOCAL.repoId)!], {
      stdio: 'pipe', timeout: 120_000,
      env: { ...process.env, SPANNERCG_NO_WATCH: '1', SPANNERCG_TELEMETRY: '0' },
    });

    // The MCP surface, wired the way the engine wires it in production:
    // local default project + a cross-repo router over the shared registry.
    localCg = await CodeGraph.openForQueries(dirs.get(LOCAL.repoId)!);
    handler = new ToolHandler(localCg);
    router = new RepoRouter({
      backend: 'omni', gcpProjectId: 'default', instance: 'default', database: REG_DB, endpoint: OMNI_ENDPOINT, repoId: LOCAL.repoId,
    });
    handler.setRepoRouter(router);
  }, 300_000);

  afterAll(async () => {
    try { handler?.setRepoRouter(null); } catch { /* teardown */ }
    try { await localCg?.close(); } catch { /* teardown */ }
    // Reap any daemons the CLI tests spawned.
    const { getDaemonPidPath, getDaemonRuntimeDir } = await import('../src/mcp/daemon-paths');
    for (const dir of dirs.values()) {
      const canonical = (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })();
      try {
        const rec = JSON.parse(fs.readFileSync(getDaemonPidPath(canonical), 'utf8')) as { pid?: number };
        if (rec.pid) process.kill(rec.pid);
      } catch { /* none */ }
      fs.rmSync(getDaemonRuntimeDir(canonical), { recursive: true, force: true });
    }
    // Drop temporary registry and graph databases from local Omni (R2-9):
    const regSt = RegistryStore.open(omniRegistryCoords(REG_DB));
    await regSt.dropDatabase().catch(() => undefined);
    await regSt.close().catch(() => undefined);
    for (const r of REPOS) {
      const gSt = SpannerStore.open(omniGraphConfig(r.db));
      await gSt.dropDatabase().catch(() => undefined);
      await gSt.close().catch(() => undefined);
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
    for (const dir of dirs.values()) fs.rmSync(dir, { recursive: true, force: true });
    if (configHome) fs.rmSync(configHome, { recursive: true, force: true });
  });

  // ── MCP: the agent's surface ──

  it('MCP explore, no repo param → the LOCAL repo answers, uncontaminated', async () => {
    const res = await handler!.execute('spannercg_explore', { query: LOCAL.flowQuery });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    mcpText.set('local', text);
    for (const sym of LOCAL.ownSymbols) expect(text).toContain(sym);
    expect(text).toContain('chargeCard(card: string, amount: number)'); // real source, not just names
    for (const sym of REMOTE.ownSymbols) expect(text).not.toContain(sym);
  }, 60_000);

  it('MCP explore, repo: inventory → the REMOTE repo answers, checkout-free', async () => {
    const res = await handler!.execute('spannercg_explore', { query: REMOTE.flowQuery, repo: REMOTE.repoId });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    mcpText.set('remote', text);
    for (const sym of REMOTE.ownSymbols) expect(text).toContain(sym);
    expect(text).toContain('checkWarehouse(sku)');                       // real remote source
    for (const sym of LOCAL.ownSymbols) expect(text).not.toContain(sym); // no bleed-through
  }, 60_000);

  it('MCP explore, repo: gateway (unique-suffix name) → resolves and answers', async () => {
    // The router resolves unique suffixes — agents pass short names.
    const res = await handler!.execute('spannercg_explore', { query: REMOTE2.flowQuery, repo: `gateway-${uniq}` });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    for (const sym of REMOTE2.ownSymbols) expect(text).toContain(sym);
  }, 60_000);

  it('MCP list_repos shows all three', async () => {
    const res = await handler!.execute('spannercg_list_repos', {});
    expect(res.isError).toBeUndefined();
    for (const r of REPOS) expect(res.content[0]!.text).toContain(r.repoId);
  }, 60_000);

  // ── CLI: the human's surface (rides the daemon) ──

  it('CLI explore in the local repo → local answer', () => {
    const out = execFileSync(process.execPath,
      [CLI, 'explore', LOCAL.flowQuery, '-p', dirs.get(LOCAL.repoId)!],
      { encoding: 'utf8', timeout: 120_000, env: readerEnv() });
    for (const sym of LOCAL.ownSymbols) expect(out).toContain(sym);
    for (const sym of REMOTE.ownSymbols) expect(out).not.toContain(sym);
    // PARITY: the CLI (via the daemon) and the MCP tool are the same handler
    // over the same graph — same query must produce the same text.
    expect(out.trim()).toBe(mcpText.get('local')!.trim());
  }, 130_000);

  it('CLI explore --repo inventory from the payments checkout → remote answer', () => {
    const out = execFileSync(process.execPath,
      [CLI, 'explore', REMOTE.flowQuery, '-p', dirs.get(LOCAL.repoId)!, '--repo', REMOTE.repoId],
      { encoding: 'utf8', timeout: 120_000, env: readerEnv() });
    for (const sym of REMOTE.ownSymbols) expect(out).toContain(sym);
    for (const sym of LOCAL.ownSymbols) expect(out).not.toContain(sym);
    // PARITY, remote form: CLI --repo equals the MCP repo: param answer.
    expect(out.trim()).toBe(mcpText.get('remote')!.trim());
  }, 130_000);
});

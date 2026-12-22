/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The failure-domain suite (implementation plan phase 4): §6's matrix run
 * against local Omni with REAL PROCESSES — every scenario forks the actual
 * CLI, kills or freezes it at a labeled §4.6 boundary, and ends with the
 * convergence oracle: one clean run must converge BOTH databases to local
 * truth and a further run must report zero work. TTLs are env-compressed.
 *
 * Rows here: F1/F14 (die after claim), F2 (mid-graph), F3 (between pushes),
 * F4 (mid-registry), F5 (before commit), F6 (SIGSTOP zombie), F7 (claim
 * race via a held claimant), F9 (repeated FAILED pattern), F10 (registry
 * down ⇒ no writes), F11 (purge), F12 (TTL policy present), the #38
 * damaged-graph rebuild via drop-repo + index (the Aug-14 incident class),
 * and the #58 onboarding gate (DONE refuses index / interrupted resumes).
 * F16 lives in the lifecycle suite; F8/F13's endpoint-down variants run in
 * the nightly chaos pass, their in-process seams covered by F9/F4 here.
 */
import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { RegistryStore } from '../src/registry/registry-store';
import { SpannerStore, loadSpannerModule, loadSpannerClient } from '../src/db/spanner-store';
import { sampledRowOracle } from './helpers/row-sample-oracle';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const TTL_MS = 4_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixture + harness
// ---------------------------------------------------------------------------
let dir: string;
let graphDb: string;
let regDb: string;
const REPO = 'acme/matrix';

function baseEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Cloud coordinates live OFF-repo (machine-config-only model): the
    // committed spannercg.json carries only { repoId }; children get the
    // graph target and the registry stage pinned via env. Every value is set
    // explicitly so nothing leaks in from the outer shell; per-scenario
    // overrides (e.g. F10's bogus endpoint) win via `extra`.
    SPANNERCG_SPANNER_BACKEND: 'omni',
    SPANNERCG_SPANNER_DATABASE: graphDb,
    SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
    SPANNERCG_REGISTRY_DATABASE: regDb,
    SPANNERCG_REGISTRY_REPO_ID: REPO,
    SPANNERCG_JOB_TTL_MS: String(TTL_MS),
    SPANNERCG_PUSH_FILE_SLAB: '1',       // multi-slab pushes on a tiny repo
    SPANNERCG_REGISTRY_GROUPS: '1',      // one file per registry request
    SPANNERCG_NO_WATCHDOG: '1',
    SPANNERCG_PPID_POLL_MS: '0',
    SPANNERCG_WASM_RELAUNCHED: '1', // no startup re-exec: the spawned pid IS
                                    // the worker, so SIGSTOP/SIGCONT freeze
                                    // the real process (the zombie rig)
    ...extra,
  };
}

interface RunResult { code: number | null; out: string }

// The matrix's default CLI verb is `sync` — the daily writer. It rides the
// same push/claim/fence/heal machinery (and the same SPANNERCG_TEST_* seams)
// as `index`, but is NOT subject to the onboarding gate: after the fixture's
// first build the repo is DONE, and `index` on a DONE repo refuses by design
// (#58 — rebuild = drop-repo + index, exercised in its own scenario below).
function runCli(env: Record<string, string | undefined> = {}, args: string[] = ['sync']): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: baseEnv(env) });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

function spawnCli(env: Record<string, string | undefined> = {}): { child: ChildProcess; done: Promise<RunResult> } {
  const child = spawn(process.execPath, [CLI, 'sync'], { cwd: dir, env: baseEnv(env) });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const done = new Promise<RunResult>((resolve) => child.on('exit', (code) => resolve({ code, out })));
  return { child, done };
}

function clearHold(): void {
  for (const f of ['.cg-hold-reached', '.cg-hold-release']) {
    try { fs.rmSync(path.join(dir, f)); } catch { /* absent */ }
  }
}

async function waitForFile(p: string, timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  while (!fs.existsSync(p)) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${p}`);
    await sleep(100);
  }
}

/** The convergence oracle every scenario ends with. */
async function convergedOracle(): Promise<void> {
  const heal = await runCli();
  expect(heal.code, `heal run failed:\n${heal.out}`).toBe(0);
  const again = await runCli();
  expect(again.code).toBe(0);
  expect(again.out).toMatch(/already up to date|0 unchanged|pushed 0|unchanged\)/);

  const g = SpannerStore.open(omniGraphConfig(graphDb));
  const reg = RegistryStore.open(omniRegistryCoords(regDb));
  try {
    const counts = await g.getNodeAndEdgeCount();
    expect(counts.nodes).toBeGreaterThan(0);
    const remoteUnresolved = await g.getUnresolvedReferencesCount();
    const { createDatabase } = await import('../src/db/sqlite-adapter');
    const { db: localDb } = createDatabase(path.join(dir, '.spannercg', 'spannercg.db'), { readOnly: true });
    try {
      const localCnt = (t: string) =>
        Number((localDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
      expect(counts.nodes).toBe(localCnt('nodes'));
      expect(counts.edges).toBe(localCnt('edges'));
      expect(remoteUnresolved).toBe(localCnt('unresolved_refs'));
    } finally {
      localDb.close();
    }
    const rq = (reg as unknown as { q<T>(s: string, p?: object): Promise<T[]> }).q.bind(reg);
    const receipts = Number((await rq<{ n: number }>('SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r', { r: REPO }))[0]!.n);
    expect(receipts).toBe(3); // the fixture's three files, receipted
    const latest = (await rq<{ state: string }>(
      'SELECT state FROM index_jobs WHERE repo_id = @r ORDER BY created_at DESC LIMIT 1', { r: REPO }
    ))[0]!;
    expect(latest.state).toBe('DONE');

    // Beyond counts: sample rows from every data-plane table on both sides
    // and verify column-level equality (maintainer requirement). ONE client
    // for all ~60 point queries — a client per query costs ~0.5-1s of
    // channel/session setup each and made the suite minutes slower.
    const mod = await loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    try {
      const gdb = client.instance('default').database(graphDb);
      const rdb = client.instance('default').database(regDb);
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const q = (db: any) => async (sql: string, params?: Record<string, unknown>) =>
        (await db.run({ sql, params, json: true }))[0] as never;
      await sampledRowOracle({
        localDbPath: path.join(dir, '.spannercg', 'spannercg.db'),
        gq: q(gdb),
        rq: q(rdb),
        repoId: REPO,
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        extractorVersion: require('../package.json').version as string,
      });
    } finally {
      client.close();
    }
  } finally {
    await g.close().catch(() => undefined);
    await reg.close().catch(() => undefined);
  }
}


async function regQuery<T>(sql: string, params?: object): Promise<T[]> {
  const reg = RegistryStore.open(omniRegistryCoords(regDb));
  try {
    return await (reg as unknown as { q<T2>(s: string, p?: object): Promise<T2[]> }).q<T>(sql, params);
  } finally {
    await reg.close().catch(() => undefined);
  }
}

async function formatMatrixDiagnostics(label: string): Promise<string> {
  const parts: string[] = [`[diag:${label}] graphDb=${graphDb} regDb=${regDb}`];
  try {
    const jobs = await regQuery<{
      job_id: string;
      state: string;
      epoch: number;
      error_stage: string | null;
      error_message: string | null;
    }>(
      'SELECT job_id, state, epoch, error_stage, error_message FROM index_jobs WHERE repo_id = @r ORDER BY created_at DESC LIMIT 5',
      { r: REPO }
    );
    parts.push(`index_jobs=${JSON.stringify(jobs)}`);
  } catch (err) {
    parts.push(`regDb query failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const g = SpannerStore.open(omniGraphConfig(graphDb));
  try {
    const counts = await g.getNodeAndEdgeCount();
    const fence = await g.getMetadata(`writer_epoch:${REPO}`);
    parts.push(`graphDb counts=${JSON.stringify(counts)} fence=${String(fence)}`);
  } catch (err) {
    parts.push(`graphDb query failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await g.close().catch(() => undefined);
  }
  return parts.join(' | ');
}

/** Post-drop invariant of the machine-config-only model: `drop-repo` KEEPS
 *  the committed identity + corpus settings, and cloud-coordinate keys never
 *  (re)appear in spannercg.json — re-onboarding needs no rebind step. */
function expectCleanBinding(): void {
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'spannercg.json'), 'utf-8')) as Record<string, unknown>;
  expect(parsed.repoId).toBe(REPO);
  expect(parsed).not.toHaveProperty('spanner');
  expect(parsed).not.toHaveProperty('registry');
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------
describeOmni('failure-domain matrix (real process kills, local Omni)', () => {
  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-matrix-'));
    const suffix = `${process.pid % 10000}-${Date.now().toString(36).slice(-4)}`;
    graphDb = `cg-it-mx-${suffix}`;
    regDb = `cg-it-mxreg-${suffix}`;
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(dir, `m${i}.ts`), `export function f${i}(): number {\n  return ${i};\n}\n`);
    }
    // The committed binding is IDENTITY ONLY — coordinates ride the env pins
    // in baseEnv().
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    // Pre-create .spannercg/ (the same call the CLI's own self-bootstrap makes):
    // with the SPANNERCG_SPANNER_* pin set and no .spannercg/ yet, `index`
    // defaults to --ephemeral (the stateless CI shape) — this matrix is about
    // the persistent local-workbench writer, so pin the mode by initializing.
    const boot = await CodeGraph.init(dir, { index: false });
    boot.destroy();
    // `index` IS the onboarding command (#58): passes the gate (empty registry
    // = fresh) and performs the first full build + push.
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dir, env: baseEnv() as NodeJS.ProcessEnv });
  }, 120_000);

  afterAll(async () => {
    if (!dir) return;
    const regSt = RegistryStore.open(omniRegistryCoords(regDb));
    await regSt.dropDatabase().catch(() => undefined);
    await regSt.close().catch(() => undefined);
    const gSt = SpannerStore.open(omniGraphConfig(graphDb));
    await gSt.dropDatabase().catch(() => undefined);
    await gSt.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it('F12: the ledger TTL policy exists in the DDL', async () => {
    const { getRegistrySchemaDDL } = await import('../src/registry/registry-store');
    expect(getRegistrySchemaDDL().join('\n')).toMatch(/ROW DELETION POLICY/);
  });

  it('F1/F14: dies right after claiming — zero residue, one-TTL takeover', async (ctx) => {
    await requireOrSkipOmni(ctx);
    const f1TtlMs = 10_000; // 2x cold regQuery + CLI spawn exceeds 4s on 2-vCPU containers
    const receiptsBefore = Number((await regQuery<{ n: number }>(
      'SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r', { r: REPO }))[0]!.n);
    const r = await runCli({ SPANNERCG_TEST_CRASH_AT: 'after-claim', SPANNERCG_JOB_TTL_MS: String(f1TtlMs) });
    expect(r.code).toBe(43);
    // Claim landed; NOTHING moved beyond the pre-existing baseline (the
    // fixture's init performed the first full push — receipts exist).
    const jobs = await regQuery<{ state: string }>('SELECT state FROM index_jobs WHERE repo_id = @r', { r: REPO });
    expect(jobs.some((j) => j.state === 'PENDING')).toBe(true);
    const receipts = await regQuery<{ n: number }>('SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r', { r: REPO });
    expect(Number(receipts[0]!.n)).toBe(receiptsBefore);
    // An immediate rerun is REFUSED (claim-time heartbeat keeps the repo
    // busy for one TTL — F14's no-wedge, no-stampede shape). NOTE the CLI's
    // writer mode deliberately soft-warns on push refusal ("local index is
    // fine") and exits 0 — refusal-class outcomes are asserted on OUTPUT;
    // only injected process crashes carry exit 43.
    const refused = await runCli({ SPANNERCG_JOB_TTL_MS: String(f1TtlMs) });
    expect(refused.out).toMatch(/already running/);
    await sleep(f1TtlMs + 1_000);
    await convergedOracle();
  }, 120_000);

  it('F2: dies mid-graph-push — receipts bound the remainder', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm0.ts'), '// f2\n');
    fs.appendFileSync(path.join(dir, 'm1.ts'), '// f2\n');
    fs.appendFileSync(path.join(dir, 'm2.ts'), '// f2\n');
    const r = await runCli({ SPANNERCG_TEST_CRASH_AT: 'graph-slab:2' });
    expect(r.code).toBe(43); // died after slab 1 of 3
    await sleep(TTL_MS + 1_000);
    await convergedOracle();
  }, 120_000);

  it('F3: dies between pushes — the registry wall drives the heal', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm1.ts'), '// f3\n');
    const before = Number((await regQuery<{ n: number }>(
      "SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r", { r: REPO }))[0]!.n);
    const r = await runCli({ SPANNERCG_TEST_CRASH_AT: 'between-pushes' });
    expect(r.code).toBe(43);
    // Graph got the change; the registry's receipt for m1 is still OLD.
    expect(Number((await regQuery<{ n: number }>(
      "SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r", { r: REPO }))[0]!.n)).toBe(before);
    await sleep(TTL_MS + 1_000);
    await convergedOracle();
  }, 120_000);

  it('F4: dies mid-registry-push — atomic groups, receipts exact', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm0.ts'), '// f4\n');
    fs.appendFileSync(path.join(dir, 'm2.ts'), '// f4\n');
    const r = await runCli({ SPANNERCG_TEST_CRASH_AT: 'registry-request:2' });
    expect(r.code).toBe(43); // one file's group landed, one didn't
    await sleep(TTL_MS + 1_000);
    await convergedOracle();
  }, 120_000);

  it('F5: dies before the commit point — next run no-ops and flips', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm0.ts'), '// f5\n');
    const r = await runCli({ SPANNERCG_TEST_CRASH_AT: 'before-commit' });
    expect(r.code).toBe(43);
    const shaBefore = (await regQuery<{ head_sha: string | null }>(
      'SELECT head_sha FROM repos WHERE repo_id = @r', { r: REPO }))[0]!.head_sha;
    await sleep(TTL_MS + 1_000);
    await convergedOracle();
    // head_sha only ever moves at a commit point; the heal run performed one.
    const shaAfter = (await regQuery<{ head_sha: string | null }>(
      'SELECT head_sha FROM repos WHERE repo_id = @r', { r: REPO }))[0]!.head_sha;
    expect(shaAfter).not.toBeNull();
    expect(shaAfter).toBe(shaBefore); // same target sha — F5 crashed AFTER data, sha flip is the only delta
  }, 120_000);

  it('F6: the SIGSTOP zombie — fenced on resume, successor owns the world', async (ctx) => {
    await requireOrSkipOmni(ctx);
    clearHold();
    fs.appendFileSync(path.join(dir, 'm1.ts'), '// f6\n');
    const a = spawnCli({ SPANNERCG_TEST_HOLD_AT: 'graph-slab' });
    await waitForFile(path.join(dir, '.cg-hold-reached'), 30_000);
    a.child.kill('SIGSTOP');           // the honest zombie: timers frozen too
    await sleep(TTL_MS + 1_500);       // heartbeat goes stale
    const b = await runCli();          // takeover + full completion
    expect(b.code, b.out).toBe(0);
    a.child.kill('SIGCONT');           // wake the zombie...
    fs.writeFileSync(path.join(dir, '.cg-hold-release'), '1');
    const ra = await a.done;           // ...its next fence read must stop it
    expect(ra.out).toMatch(/fenced|taken over|self-fence/); // soft-warn, output is the signal
    const jobs = await regQuery<{ state: string }>(
      'SELECT state FROM index_jobs WHERE repo_id = @r ORDER BY created_at DESC LIMIT 2', { r: REPO });
    expect(jobs.map((j) => j.state).sort()).toEqual(['ABANDONED', 'DONE']);
    clearHold();
    await convergedOracle();
  }, 180_000);

  it('F7: claim race — the held claimant excludes, release converges', async (ctx) => {
    await requireOrSkipOmni(ctx);
    clearHold();
    fs.appendFileSync(path.join(dir, 'm2.ts'), '// f7\n');
    const a = spawnCli({ SPANNERCG_TEST_HOLD_AT: 'after-plan' });
    await waitForFile(path.join(dir, '.cg-hold-reached'), 30_000);
    const b = await runCli();          // B collides with A's fresh claim
    expect(b.out).toMatch(/already running/); // soft-warn refusal
    fs.writeFileSync(path.join(dir, '.cg-hold-release'), '1');
    const ra = await a.done;
    expect(ra.code, ra.out).toBe(0);   // A completes normally
    clearHold();
    await convergedOracle();
  }, 120_000);

  it('F9: repeated FAILED is a queryable pattern, then heals', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm0.ts'), '// f9\n');
    for (let i = 0; i < 2; i++) {
      const r = await runCli({ SPANNERCG_TEST_REGISTRY_FAIL_AFTER: '0' });
      expect(r.out).toMatch(/FAIL_AFTER tripped|Could not update the remote codebase knowledge/); // soft-warned; ledger has the truth
    }
    const failed = await regQuery<{ error_stage: string }>(
      "SELECT error_stage FROM index_jobs WHERE repo_id = @r AND state = 'FAILED' AND error_stage = 'PUSH_REGISTRY'",
      { r: REPO });
    expect(failed.length).toBeGreaterThanOrEqual(2);
    await convergedOracle();
  }, 120_000);

  it('F10: registry unreachable at start — hard refusal, graph untouched', async (ctx) => {
    await requireOrSkipOmni(ctx);
    fs.appendFileSync(path.join(dir, 'm1.ts'), '// f10\n');
    const g = SpannerStore.open(omniGraphConfig(graphDb));
    const before = await g.getNodeAndEdgeCount();
    const r = await runCli({ SPANNERCG_SPANNER_ENDPOINT: 'localhost:1' });
    // The contract is behavioral, not textual (the soft-warn line can be
    // swallowed by output buffering under parallel-suite load): no push may
    // have happened, and the graph must be untouched (asserted below).
    expect(r.out).not.toMatch(/Remote codebase knowledge: updated [1-9]/);
    const after = await g.getNodeAndEdgeCount();
    await g.close();
    expect(after).toEqual(before); // policy: no ledger ⇒ no writes anywhere
    await convergedOracle();
  }, 120_000);

  it('#38: out-of-band damage — sync is blind (as designed); drop-repo + index rebuilds', async (ctx) => {
    await requireOrSkipOmni(ctx);
    // Damage: delete one file's graph nodes, KEEP its files marker — the
    // state fingerprint diffs are structurally blind to.
    const mod = loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    const gdb = client.instance('default').database(graphDb);
    const [nodeRows] = await gdb.run({ sql: "SELECT id FROM nodes WHERE file_path = 'm0.ts'", json: true });
    expect(nodeRows.length).toBeGreaterThan(0);
    await gdb.runTransactionAsync(async (txn) => {
      txn.deleteRows('nodes', (nodeRows as Array<{ id: string }>).map((n) => [n.id]));
      await txn.commit();
    });
    const plain = await runCli();
    expect(plain.code).toBe(0);
    expect(plain.out).toMatch(/already up to date|pushed 0|unchanged\)/); // blind, as designed
    const damaged = await gdb.run({ sql: "SELECT COUNT(*) AS n FROM nodes WHERE file_path = 'm0.ts'", json: true });
    expect(Number((damaged[0] as Array<{ n: number }>)[0]!.n)).toBe(0);
    // Close BEFORE the drop — the database is about to be destroyed and
    // recreated; stale session pools would poison the post-rebuild query.
    await gdb.close();
    client.close();
    // The repair ritual that replaced --force-full: drop the repo (graph DB +
    // registry rows; the committed identity survives), then index from
    // scratch — no rebind step exists in the machine-config-only model.
    const dropped = await runCli({}, ['drop-repo', REPO, '--yes']);
    expect(dropped.code, dropped.out).toBe(0);
    expectCleanBinding();
    const rebuilt = await runCli({}, ['index']);
    expect(rebuilt.code, rebuilt.out).toBe(0);
    const client2 = loadSpannerClient(loadSpannerModule(), 'default', OMNI_ENDPOINT);
    const gdb2 = client2.instance('default').database(graphDb);
    const repaired = await gdb2.run({ sql: "SELECT COUNT(*) AS n FROM nodes WHERE file_path = 'm0.ts'", json: true });
    expect(Number((repaired[0] as Array<{ n: number }>)[0]!.n)).toBeGreaterThan(0);
    await gdb2.close();
    client2.close();
    await convergedOracle();
  }, 240_000);

  it('#37: artifact-less sync over a SCIP-covered graph is refused (exit 1) even with stale local stamps', async (ctx) => {
    await requireOrSkipOmni(ctx);
    // Stamp remote m0.ts AND a stale local stamp on m1.ts so the old
    // `localHasScip` proxy would have silently bypassed the guard.
    const mod = loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    const gdb = client.instance('default').database(graphDb);
    const { createDatabase } = await import('../src/db/sqlite-adapter');
    const setLocalStamp = (filePath: string, hash: string | null) => {
      const { db } = createDatabase(path.join(dir, '.spannercg', 'spannercg.db'));
      try {
        db.prepare('UPDATE files SET scip_doc_hash = ? WHERE path = ?').run(hash, filePath);
      } finally {
        db.close();
      }
    };
    try {
      await gdb.runTransactionAsync(async (txn) => {
        txn.update('files', { path: 'm0.ts', scip_doc_hash: 'deadbeef' });
        await txn.commit();
      });
      setLocalStamp('m1.ts', 'stale-local-stamp');

      const refused = await runCli();
      expect(refused.code, refused.out).toBe(1);
      expect(refused.out).toMatch(/SCIP|downgrade/);
      expect(refused.out).toMatch(/--no-scip-guard/);

      const acked = await runCli({}, ['sync', '--no-scip-guard']);
      expect(acked.code, acked.out).toBe(0); // acknowledged: proceeds
    } finally {
      // Clear synthetic m1.ts stamp on both sides so convergedOracle stays clean.
      setLocalStamp('m1.ts', null);
      await gdb.runTransactionAsync(async (txn) => {
        txn.update('files', { path: 'm1.ts', scip_doc_hash: null });
        await txn.commit();
      }).catch(() => undefined);
      await gdb.close();
      client.close();
    }
    await convergedOracle();
  }, 120_000);

  it('#37b: sync --no-local-state fails fast before hydration (exit 1) and forwards --no-scip-guard', async (ctx) => {
    await requireOrSkipOmni(ctx);
    const mod = loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    const gdb = client.instance('default').database(graphDb);
    const m0Path = path.join(dir, 'm0.ts');
    const origM0 = fs.readFileSync(m0Path, 'utf8');
    try {
      // Stamp TWO files remotely so m1.ts would keep a hydrated stamp while m0.ts
      // is modified on disk (reproduces the stale-stamp bypass in --no-local-state).
      await gdb.runTransactionAsync(async (txn) => {
        txn.update('files', { path: 'm0.ts', scip_doc_hash: 'deadbeef' });
        txn.update('files', { path: 'm1.ts', scip_doc_hash: 'cafebabe' });
        await txn.commit();
      });
      fs.writeFileSync(m0Path, `${origM0}\n// no-local-state scip guard touch\n`);
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(m0Path, future, future);

      const refused = await runCli({}, ['sync', '--no-local-state']);
      expect(refused.code, refused.out).toBe(1);
      expect(refused.out).not.toMatch(/Hydrated from Spanner/); // proves fail-fast before hydration
      expect(refused.out).toMatch(/--no-scip-guard/);

      // Remote m0.ts must remain untouched after refusal.
      const [afterRefusal] = await gdb.run({
        sql: "SELECT scip_doc_hash FROM files WHERE path = 'm0.ts'",
        json: true,
      });
      expect((afterRefusal as Array<{ scip_doc_hash: string | null }>)[0]?.scip_doc_hash).toBe('deadbeef');

      // Forwarding --no-scip-guard allows the --no-local-state sync to succeed.
      const acked = await runCli({}, ['sync', '--no-local-state', '--no-scip-guard']);
      expect(acked.code, acked.out).toBe(0);
      const [afterAck] = await gdb.run({
        sql: "SELECT scip_doc_hash FROM files WHERE path = 'm0.ts'",
        json: true,
      });
      expect((afterAck as Array<{ scip_doc_hash: string | null }>)[0]?.scip_doc_hash ?? null).toBeNull();
    } finally {
      // Clear synthetic m1.ts stamp so local + remote converge cleanly.
      await gdb.runTransactionAsync(async (txn) => {
        txn.update('files', { path: 'm1.ts', scip_doc_hash: null });
        await txn.commit();
      }).catch(() => undefined);
      await gdb.close();
      client.close();
    }
    await convergedOracle();
  }, 180_000);

  it('#37c: artifact_policy=required allows --no-scip-guard for one run and stays required', async (ctx) => {
    await requireOrSkipOmni(ctx);
    const mod = loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    const rdb = client.instance('default').database(regDb);
    try {
      await rdb.runTransactionAsync(async (txn) => {
        txn.update('repos', { repo_id: REPO, artifact_policy: 'required' });
        await txn.commit();
      });

      const refused = await runCli();
      expect(refused.code, refused.out).toBe(1);
      expect(refused.out).toMatch(/--no-scip-guard/);

      const acked = await runCli({}, ['sync', '--no-scip-guard']);
      expect(acked.code, acked.out).toBe(0);

      const [rows] = await rdb.run({
        sql: 'SELECT artifact_policy FROM repos WHERE repo_id = @r',
        params: { r: REPO },
        json: true,
      });
      expect((rows as Array<{ artifact_policy: string }>)[0]?.artifact_policy).toBe('required');
    } finally {
      await rdb.runTransactionAsync(async (txn) => {
        txn.update('repos', { repo_id: REPO, artifact_policy: 'optional' });
        await txn.commit();
      }).catch(() => undefined);
      await rdb.close();
      client.close();
    }
    await convergedOracle();
  }, 180_000);

  it('F11: purge removes one repo bottom-up, neighbors untouched', async (ctx) => {
    await requireOrSkipOmni(ctx);
    const reg = RegistryStore.open(omniRegistryCoords(regDb));
    try {
      await reg.ensureRepo('acme/neighbor', { graphDatabase: 'cg-n' });
      await reg.purgeRepo(REPO);
      const rq = (reg as unknown as { q<T>(s: string, p?: object): Promise<T[]> }).q.bind(reg);
      expect((await rq('SELECT 1 AS one FROM repos WHERE repo_id = @r', { r: REPO })).length).toBe(0);
      expect(Number((await rq<{ n: number }>('SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r', { r: REPO }))[0]!.n)).toBe(0);
      expect(Number((await rq<{ n: number }>('SELECT COUNT(*) AS n FROM index_jobs WHERE repo_id = @r', { r: REPO }))[0]!.n)).toBe(0);
      expect((await rq('SELECT 1 AS one FROM repos WHERE repo_id = @r', { r: 'acme/neighbor' })).length).toBe(1);
      // And the world can be rebuilt from scratch afterwards.
      const rebuild = await runCli();
      expect(rebuild.code, rebuild.out).toBe(0);
      expect(rebuild.out).not.toMatch(/Could not update the remote codebase knowledge/);
    } finally {
      await reg.close().catch(() => undefined);
    }
    await convergedOracle();
  }, 180_000);

  it('#58: onboarding gate — DONE refuses index, drop-repo reopens, interrupted resumes', async (ctx) => {
    await requireOrSkipOmni(ctx);
    // F11 left the repo rebuilt and DONE: `index` must refuse with the
    // rebuild guidance instead of silently re-running the whole pipeline.
    const gated = await runCli({}, ['index']);
    if (gated.code !== 1) {
      const diag = await formatMatrixDiagnostics('#58-gated');
      expect(gated.code, `${gated.out}\n${diag}`).toBe(1);
    }
    expect(gated.code, gated.out).toBe(1);
    expect(gated.out).toMatch(/already has remote codebase knowledge/);
    expect(gated.out).toMatch(/drop-repo/);
    // `sync` is the daily driver — the gate does not apply to it.
    const daily = await runCli();
    expect(daily.code, daily.out).toBe(0);
    // The sanctioned rebuild: drop (graph DB + registry rows; committed
    // identity kept — no coordinate keys ever reappear)…
    const dropped = await runCli({}, ['drop-repo', REPO, '--yes']);
    expect(dropped.code, dropped.out).toBe(0);
    expectCleanBinding();
    // …then an onboarding index that dies mid-flight leaves an interrupted
    // job (claim landed, nothing pushed)…
    const crashed = await runCli({ SPANNERCG_TEST_CRASH_AT: 'after-claim' }, ['index']);
    expect(crashed.code).toBe(43);
    await sleep(TTL_MS + 1_000);
    // …which a re-run announces and resumes to completion (non-interactive:
    // no prompt, just the takeover-healing path).
    const resumed = await runCli({}, ['index']);
    expect(resumed.code, resumed.out).toBe(0);
    expect(resumed.out).toMatch(/Resuming the interrupted knowledge build/);
    await convergedOracle();
  }, 300_000);
});

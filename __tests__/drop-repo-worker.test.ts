/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * drop-repo — integration against a REAL local Spanner endpoint (Omni).
 * Gate: SPANNERCG_OMNI_ENDPOINT=host:port (skipped otherwise).
 *
 * Verifies the whole P6 contract:
 *  - every registry table is emptied for the repo (files/defs/refs/jobs/
 *    events/planned — children first, repos row last) with the CONCURRENT
 *    purge path;
 *  - the graph database is gone (NOT_FOUND on reopen);
 *  - a NEIGHBOR repo on the same instance is untouched;
 *  - the local spannercg.json (repoId + exclude — the committed shape, which
 *    never carries coordinates) survives the drop untouched, while a LEGACY
 *    file's stale spanner/registry blocks are stripped with repoId + exclude
 *    kept;
 *  - a live writer (fresh heartbeat) blocks the drop, a terminal job doesn't;
 *  - re-running the drop converges (idempotent), including the
 *    killed-mid-drop shape (registry purged, DB already gone).
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore, type RegistryFileBundle } from '../src/registry/registry-store';
import { planDropRepo, executeDropRepo } from '../src/registry/drop-repo';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const RUN = Date.now().toString(36);
const REG_DB = `cg-dropreg-${RUN}`;
const GRAPH_A = `cg-dropa-${RUN}`;
const GRAPH_B = `cg-dropb-${RUN}`;
const REPO_A = 'acme/serviceA';
const REPO_B = 'acme/serviceB';

const cfg = (database: string) => omniGraphConfig(database);

const hash = (s: string): Buffer => Buffer.from(s.padEnd(32, '0').slice(0, 32));

function bundles(prefix: string): RegistryFileBundle[] {
  return [0, 1, 2].map((i) => ({
    path: `${prefix}/f${i}.ts`,
    fingerprint: `fp-${prefix}-${i}`,
    defs: [
      { symbolHash: hash(`${prefix}d${i}a`), symbolNorm: `${prefix}.sym${i}`, symbolFull: `${prefix}.sym${i}().`, nodeId: `n${i}`, kind: 'function' },
      { symbolHash: hash(`${prefix}d${i}b`), symbolNorm: `${prefix}.other${i}`, symbolFull: `${prefix}.other${i}().`, nodeId: `m${i}`, kind: 'function' },
    ],
    refs: [
      { symbolHash: hash(`${prefix}d${i}a`), symbolNorm: `${prefix}.sym${i}`, symbolFull: `${prefix}.sym${i}().`, edgeKind: 'calls', nodeId: `r${i}`, occCount: 2, firstLine: 4 },
    ],
  }));
}

/** Seed one repo end-to-end: graph DB with a node, registry row + bundles +
 *  a COMMITTED job (so the latest job is terminal). */
async function seedRepo(reg: RegistryStore, repoId: string, graphDb: string, prefix: string): Promise<void> {
  const g = await SpannerStore.create(cfg(graphDb));
  try {
    await g.storeFileBundles([{
      file: { path: `${prefix}/f0.ts`, contentHash: 'h0', language: 'typescript', size: 10, modifiedAt: 1, indexedAt: 1 } as never,
      nodes: [{ id: `${prefix}-n0`, kind: 'function', name: 'fn', qualifiedName: `${prefix}.fn`, filePath: `${prefix}/f0.ts`, language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 0 } as never],
      edges: [],
      refs: [],
    }]);
  } finally {
    await g.close().catch(() => undefined);
  }
  await reg.ensureRepo(repoId, { graphDatabase: graphDb });
  const b = bundles(prefix);
  const existing = await reg.getExistingSymbolKeys(repoId, b.map((x) => x.path));
  await reg.pushFileBundles(repoId, b, [], existing);
  const ledger = new JobLedger(reg);
  const claim = await ledger.claim({ repoId, jobId: newJobId(), kind: 'index', targetSha: 'a'.repeat(40), artifactCarried: false });
  if (!claim.claimed) throw new Error('seed claim failed');
  // Walk the real state machine to a TERMINAL job — commitPoint is
  // predicated on PUSH_REGISTRY, so the full chain is required.
  await ledger.transition(claim.handle, 'PENDING', 'PUSH_GRAPH', 'seed');
  await ledger.transition(claim.handle, 'PUSH_GRAPH', 'PUSH_REGISTRY', 'seed');
  const committed = await ledger.commitPoint(claim.handle, { targetSha: 'a'.repeat(40), artifactCarried: false });
  if (!committed) throw new Error('seed commitPoint failed');
}

const q = (reg: RegistryStore) => (reg as unknown as { q<T>(s: string, p?: object): Promise<T[]> }).q.bind(reg);

async function repoRowCounts(reg: RegistryStore, repoId: string) {
  const rq = q(reg);
  const c = async (t: string) => Number((await rq<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE repo_id = @r`, { r: repoId }))[0]!.n);
  return {
    repos: (await rq('SELECT 1 AS one FROM repos WHERE repo_id = @r', { r: repoId })).length,
    files: await c('registry_files'),
    defs: await c('symbol_defs'),
    refs: await c('symbol_refs'),
    jobs: await c('index_jobs'),
    events: await c('job_events'),
  };
}

let reg: RegistryStore | undefined;
let repoDir: string | undefined;
let legacyDir: string | undefined;

describeOmni('drop-repo against real Omni', () => {
  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    reg = await RegistryStore.openOrCreate(cfg(REG_DB));
    await seedRepo(reg, REPO_A, GRAPH_A, 'a');
    await seedRepo(reg, REPO_B, GRAPH_B, 'b');
    // The committed shape under the machine-config model: identity + corpus
    // policy ONLY — coordinates never live in the repo.
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-drop-'));
    fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({
      repoId: REPO_A,
      exclude: ['**/testData/'],
    }, null, 2));
    // A LEGACY checkout (pre-machine-config): stale spanner/registry blocks
    // still on disk — the drop must strip them and keep repoId + exclude.
    legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-drop-legacy-'));
    fs.writeFileSync(path.join(legacyDir, 'spannercg.json'), JSON.stringify({
      repoId: REPO_B,
      exclude: ['**/testData/'],
      spanner: { instance: 'default', database: GRAPH_B, gcpProjectId: 'default', endpoint: OMNI_ENDPOINT },
      registry: { instance: 'default', database: REG_DB, repoId: REPO_B, endpoint: OMNI_ENDPOINT },
    }, null, 2));
  }, 120_000);

  afterAll(async () => {
    if (!reg) return;
    // Best-effort cleanup of everything this suite created.
    for (const db of [GRAPH_A, GRAPH_B]) {
      const g = SpannerStore.open(cfg(db));
      await g.dropDatabase().catch(() => undefined);
      await g.close().catch(() => undefined);
    }
    const r = RegistryStore.open(cfg(REG_DB));
    await r.dropDatabase().catch(() => undefined);
    await r.close().catch(() => undefined);
    await reg?.close().catch(() => undefined);
    for (const d of [repoDir, legacyDir]) {
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  }, 120_000);

  it('drops one repo completely: registry emptied, graph DB gone, neighbor + excludes untouched', async () => {
    // Sanity: both repos fully seeded.
    const beforeA = await repoRowCounts(reg!, REPO_A);
    expect(beforeA).toMatchObject({ repos: 1, files: 3, defs: 6, refs: 3 });
    expect(beforeA.jobs).toBeGreaterThan(0);
    expect(beforeA.events).toBeGreaterThan(0);

    const plan = await planDropRepo(reg!, REPO_A);
    expect(plan.repoRowExists).toBe(true);
    expect(plan.graphDatabase).toBe(GRAPH_A);
    expect(plan.liveWriter).toBeNull(); // seed job is COMMITTED — terminal
    expect(plan.counts).toMatchObject({ files: 3, defs: 6, refs: 3 });

    const result = await executeDropRepo({
      reg: reg!,
      openGraph: async (db) => SpannerStore.open(cfg(db)),
      createGraph: async (db) => SpannerStore.create(cfg(db)),
      plan,
      unbindRoot: repoDir!,
    });
    expect(result.graphDatabase).toBe('dropped');
    expect(result.registry).toMatchObject({ files: 3, defs: 6, refs: 3 });
    // The committed file never carried coordinate keys — nothing to unbind.
    expect(result.unboundKeys).toEqual([]);

    // Registry: every table empty for A, including the job cascade.
    expect(await repoRowCounts(reg!, REPO_A)).toEqual({ repos: 0, files: 0, defs: 0, refs: 0, jobs: 0, events: 0 });
    // Graph DB: durably neutralized. Absent is the real-Spanner outcome; on
    // Omni's lazy teardown the name can flicker back briefly as an EMPTY
    // shell after the zombie-burn's final drop — the stable property to pin
    // is "no old data and no stale fence", never "name absent right now".
    const gone = SpannerStore.open(cfg(GRAPH_A));
    try {
      expect((await gone.getNodeAndEdgeCount()).nodes).toBe(0);
      expect(await gone.getMetadata(`writer_epoch:${REPO_A}`)).toBeNull();
    } catch (err) {
      const code = (err as { grpcCode?: number; code?: number }).grpcCode ?? (err as { code?: number }).code;
      expect(code).toBe(5); // NOT_FOUND: fully absent
    }
    await gone.close().catch(() => undefined);
    // Neighbor: fully intact.
    expect(await repoRowCounts(reg!, REPO_B)).toMatchObject({ repos: 1, files: 3, defs: 6, refs: 3 });
    const gb = SpannerStore.open(cfg(GRAPH_B));
    expect((await gb.getNodeAndEdgeCount()).nodes).toBeGreaterThan(0);
    await gb.close();
    // Local config: identity + corpus policy survive UNTOUCHED — the file
    // holds exactly repoId + exclude, and coordinate keys never existed.
    const cfgAfter = JSON.parse(fs.readFileSync(path.join(repoDir!, 'spannercg.json'), 'utf8'));
    expect(cfgAfter).toEqual({ repoId: REPO_A, exclude: ['**/testData/'] });
  }, 180_000);

  it('re-running the drop converges (idempotent, incl. the killed-mid-drop shape)', async () => {
    const plan = await planDropRepo(reg!, REPO_A, { localGraphDatabase: GRAPH_A });
    expect(plan.repoRowExists).toBe(false);
    const result = await executeDropRepo({
      reg: reg!,
      openGraph: async (db) => SpannerStore.open(cfg(db)),
      createGraph: async (db) => SpannerStore.create(cfg(db)),
      plan,
      unbindRoot: repoDir!,
    });
    expect(result.registry).toBeNull();          // nothing left to purge
    // The DB is already gone; endpoints differ on whether dropping a missing
    // database reports OK (Omni) or NOT_FOUND (typical real Spanner). Either
    // way the contract holds: it converged, and the DB is absent.
    expect(['dropped', 'not-found']).toContain(result.graphDatabase);
    // Same stable-property check as the first scenario: absent, or (Omni's
    // lazy-teardown flicker) a transiently-answering EMPTY shell.
    const stillGone = SpannerStore.open(cfg(GRAPH_A));
    try {
      expect((await stillGone.getNodeAndEdgeCount()).nodes).toBe(0);
      expect(await stillGone.getMetadata(`writer_epoch:${REPO_A}`)).toBeNull();
    } catch (err) {
      const code = (err as { grpcCode?: number; code?: number }).grpcCode ?? (err as { code?: number }).code;
      expect(code).toBe(5); // NOT_FOUND: fully absent
    }
    await stillGone.close().catch(() => undefined);
    expect(result.unboundKeys).toEqual([]);      // still nothing to unbind — no coordinate keys, ever
    // The re-run leaves the committed identity/corpus file exactly as-is.
    const cfgAfter = JSON.parse(fs.readFileSync(path.join(repoDir!, 'spannercg.json'), 'utf8'));
    expect(cfgAfter).toEqual({ repoId: REPO_A, exclude: ['**/testData/'] });
  }, 60_000);

  it('a live writer blocks the drop; the block clears when the job terminates', async () => {
    const ledger = new JobLedger(reg!);
    const claim = await ledger.claim({ repoId: REPO_B, jobId: newJobId(), kind: 'index', targetSha: 'b'.repeat(40), artifactCarried: false });
    expect(claim.claimed).toBe(true);
    await ledger.transition(claim.handle, 'PENDING', 'PUSH_GRAPH', 'live'); // fresh heartbeat

    const livePlan = await planDropRepo(reg!, REPO_B);
    expect(livePlan.liveWriter).not.toBeNull();
    await expect(executeDropRepo({
      reg: reg!, openGraph: async (db) => SpannerStore.open(cfg(db)),
      createGraph: async (db) => SpannerStore.create(cfg(db)), plan: livePlan, unbindRoot: legacyDir!,
    })).rejects.toThrow(/indexing run is active/i);
    // Neighbor untouched by the refused attempt — including the local file:
    // a refusal must not strip anything.
    expect((await repoRowCounts(reg!, REPO_B)).repos).toBe(1);
    const refused = JSON.parse(fs.readFileSync(path.join(legacyDir!, 'spannercg.json'), 'utf8'));
    expect(refused.spanner).toBeDefined();
    expect(refused.registry).toBeDefined();

    // Terminal state clears the block.
    await ledger.fail(claim.handle, { stage: 'PUSH_GRAPH', message: 'test teardown' });
    const donePlan = await planDropRepo(reg!, REPO_B);
    expect(donePlan.liveWriter).toBeNull();
    const result = await executeDropRepo({
      reg: reg!, openGraph: async (db) => SpannerStore.open(cfg(db)),
      createGraph: async (db) => SpannerStore.create(cfg(db)), plan: donePlan, unbindRoot: legacyDir!,
    });
    expect(result.graphDatabase).toBe('dropped');
    expect(await repoRowCounts(reg!, REPO_B)).toEqual({ repos: 0, files: 0, defs: 0, refs: 0, jobs: 0, events: 0 });
    // The LEGACY checkout is upgraded in place: stale coordinate blocks are
    // stripped; identity + corpus policy are kept for a re-index.
    expect(result.unboundKeys.sort()).toEqual(['registry', 'spanner']);
    const upgraded = JSON.parse(fs.readFileSync(path.join(legacyDir!, 'spannercg.json'), 'utf8'));
    expect(upgraded).toEqual({ repoId: REPO_B, exclude: ['**/testData/'] });
  }, 180_000); // same budget as the first drop — identical drop-verification machinery
});

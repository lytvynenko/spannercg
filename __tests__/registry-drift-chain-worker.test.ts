/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Weeks-drift chain over BOTH stores (maintainer requirement): the
 * multi-snapshot chains elsewhere (#26 Spring, #28 TS/django) validate the
 * LOCAL graph only. This chain drives five "weekly" snapshots of a git
 * fixture through sync --scip + fused pushes against local Omni and, per
 * hop, verifies the graph db AND the registry stay aligned with local
 * truth: counts, sampled rows across all six data-plane tables, head_sha,
 * job DONE. The closing oracle indexes the FINAL tree from scratch into
 * separate databases and demands both stores' contents match the chained
 * result exactly.
 *
 * Mutation classes across hops: add, signature change (population change),
 * comment-only touch (gate no-op), remove, rename, and one hop syncing
 * against a STALE artifact (the realistic CI regime) before the next
 * regeneration.
 *
 * Runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000).
 */

import { it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { loadSpannerModule, loadSpannerClient } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { sampledRowOracle } from './helpers/row-sample-oracle';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import type { QueryBuilder } from '../src/db/queries';
import { OMNI_ENDPOINT, describeOmni, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

// ---- minimal proto3 scip writer (mirrors scip-sync.test.ts) ---------------
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[] | Buffer): number[] {
  const bytes = Array.isArray(payload) ? payload : [...payload];
  return [...field(num, 2), ...varint(bytes.length), ...bytes];
}
function str(num: number, s: string): number[] { return lenDelim(num, Buffer.from(s, 'utf8')); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occurrence(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function document(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}
function scipIndex(docs: number[][]): Buffer { return Buffer.from(docs.flat()); }

const sym = (f: string, fn: string) => `scip-x npm t 1 \`${f}\`/${fn}().`;

/** Emit a corpus for the tree state: each .ts file's first function is its
 *  def; callers reference callees by symbol. */
function writeCorpus(dir: string, files: Record<string, { fn: string; line: number; calls?: Array<{ sym: string; line: number }> }>): string {
  const docs: number[][] = [];
  for (const [file, d] of Object.entries(files)) {
    const parts: number[][] = [occurrence(d.line, sym(file, d.fn), 1)];
    for (const c of d.calls ?? []) parts.push(occurrence(c.line, c.sym));
    docs.push(document(file, parts));
  }
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, scipIndex(docs));
  return p;
}

describeOmni('weeks-drift chain: graph + registry stay aligned (local Omni)', () => {
  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    await initGrammars();
    await loadAllGrammars();
  });

  it('5 hops of drift converge both stores; fresh index+push of the final tree matches', async () => {
    const suffix = process.pid % 10000;
    const graphDb = `cg-it-drift-${suffix}`;
    const regDb = `cg-it-driftreg-${suffix}`;
    const REPO = 'drift-fixture';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-drift-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    const commit = (msg: string) => {
      git('add', '-A');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', msg);
    };

    // Snapshot 1: a.ts defines alpha; b.ts defines beta and calls alpha.
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
    fs.writeFileSync(path.join(dir, 'b.ts'), "import { alpha } from './a';\nexport function beta(): number {\n  return alpha();\n}\n");
    // The committed config is identity-only (machine-config-only model);
    // coordinates ride the env pins below.
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    git('init', '-q');
    commit('week 0');

    // Env pins: the graph target short-circuits pushToSpanner to graphDb;
    // the registry pin (Layer 1 + repoId) activates the claim/ledger stage
    // against regDb. The closing oracle re-points the two database values at
    // the reference stores (and clears the resolver caches at every flip).
    const pins: Record<string, string> = {
      SPANNERCG_SPANNER_BACKEND: 'omni',
      SPANNERCG_SPANNER_DATABASE: graphDb,
      SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
      SPANNERCG_REGISTRY_DATABASE: regDb,
      SPANNERCG_REGISTRY_REPO_ID: REPO,
    };
    const savedEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(pins)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
    __clearAttachCachesForTests();
    let scip = writeCorpus(dir, {
      'a.ts': { fn: 'alpha', line: 0 },
      'b.ts': { fn: 'beta', line: 1, calls: [{ sym: sym('a.ts', 'alpha'), line: 2 }] },
    });

    const cg = await CodeGraph.init(dir, { index: false });
    const mod = await loadSpannerModule();
    const client = loadSpannerClient(mod, 'default', OMNI_ENDPOINT);
    const cleanupDbs = async () => {
      const reg = RegistryStore.open(omniRegistryCoords(regDb));
      await reg.dropDatabase().catch(() => undefined);
      await reg.close().catch(() => undefined);
      await client.instance('default').database(graphDb).delete().catch(() => undefined);
    };

    try {
      await cg.indexAll({ scipIndexPath: scip });
      await cg.pushToSpanner();
      await assertAligned('hop0');

      // Hop 1 (week 1): ADD c.ts calling beta; regenerate corpus.
      fs.writeFileSync(path.join(dir, 'c.ts'), "import { beta } from './b';\nexport function gamma(): number {\n  return beta();\n}\n");
      commit('week 1: add c.ts');
      scip = writeCorpus(dir, {
        'a.ts': { fn: 'alpha', line: 0 },
        'b.ts': { fn: 'beta', line: 1, calls: [{ sym: sym('a.ts', 'alpha'), line: 2 }] },
        'c.ts': { fn: 'gamma', line: 1, calls: [{ sym: sym('b.ts', 'beta'), line: 2 }] },
      });
      await hop('hop1');

      // Hop 2 (week 2): comment-only touch of a.ts, STALE artifact (no
      // regeneration) — the gate no-op regime.
      fs.appendFileSync(path.join(dir, 'a.ts'), '// weekly note\n');
      commit('week 2: comment touch');
      await hop('hop2');

      // Hop 3 (week 3): signature-shift alpha (moves +2 lines: unbind →
      // its call becomes heuristic), REMOVE c.ts; regenerate corpus.
      fs.writeFileSync(path.join(dir, 'a.ts'), '// header\n// header\n// header\nexport function alpha(): number {\n  return 2;\n}\n');
      fs.rmSync(path.join(dir, 'c.ts'));
      commit('week 3: shift alpha, remove c.ts');
      scip = writeCorpus(dir, {
        'a.ts': { fn: 'alpha', line: 3 },
        'b.ts': { fn: 'beta', line: 1, calls: [{ sym: sym('a.ts', 'alpha'), line: 2 }] },
      });
      await hop('hop3');

      // Hop 4 (week 4): RENAME b.ts → core.ts; regenerate corpus.
      fs.renameSync(path.join(dir, 'b.ts'), path.join(dir, 'core.ts'));
      commit('week 4: rename b.ts to core.ts');
      scip = writeCorpus(dir, {
        'a.ts': { fn: 'alpha', line: 3 },
        'core.ts': { fn: 'beta', line: 1, calls: [{ sym: sym('a.ts', 'alpha'), line: 2 }] },
      });
      await hop('hop4');

      // Hop 5 (week 5): modify core.ts adding delta() calling alpha.
      fs.writeFileSync(path.join(dir, 'core.ts'),
        "import { alpha } from './a';\nexport function beta(): number {\n  return alpha();\n}\nexport function delta(): number {\n  return alpha();\n}\n");
      commit('week 5: add delta to core.ts');
      scip = writeCorpus(dir, {
        'a.ts': { fn: 'alpha', line: 3 },
        'core.ts': { fn: 'beta', line: 1, calls: [{ sym: sym('a.ts', 'alpha'), line: 2 }, { sym: sym('a.ts', 'alpha'), line: 4 }] },
      });
      await hop('hop5');

      // ---- Closing oracle: fresh index+push of the FINAL tree into
      // separate databases must match the chained stores exactly. ----
      const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-drift-ref-'));
      const refGraphDb = `${graphDb}-ref`;
      const refRegDb = `${regDb}-ref`;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.ts') || f === 'index.scip') fs.copyFileSync(path.join(dir, f), path.join(refDir, f));
      }
      fs.writeFileSync(path.join(refDir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
      // Re-point the env pins at the reference databases for the fresh push
      // (same instance/endpoint, same repoId — different graph + registry DBs).
      process.env.SPANNERCG_SPANNER_DATABASE = refGraphDb;
      process.env.SPANNERCG_REGISTRY_DATABASE = refRegDb;
      __clearAttachCachesForTests();
      const rgit = (...args: string[]) => execFileSync('git', args, { cwd: refDir, stdio: 'pipe' });
      rgit('init', '-q');
      rgit('add', '-A');
      rgit('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'final tree');
      const cgRef = await CodeGraph.init(refDir, { index: false });
      try {
        await cgRef.indexAll({ scipIndexPath: path.join(refDir, 'index.scip') });
        await cgRef.pushToSpanner();
        const chained = await registryContents(regDb);
        const fresh = await registryContents(refRegDb);
        expect(chained.receipts).toEqual(fresh.receipts);
        expect(chained.defs).toEqual(fresh.defs);
        expect(chained.refs).toEqual(fresh.refs);
        const chainedGraph = await graphCounts(graphDb);
        const freshGraph = await graphCounts(refGraphDb);
        expect(chainedGraph).toEqual(freshGraph);
      } finally {
        cgRef.destroy();
        const refReg = RegistryStore.open(omniRegistryCoords(refRegDb));
        await refReg.dropDatabase().catch(() => undefined);
        await refReg.close().catch(() => undefined);
        await client.instance('default').database(refGraphDb).delete().catch(() => undefined);
        fs.rmSync(refDir, { recursive: true, force: true });
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      __clearAttachCachesForTests();
      cg.destroy();
      await cleanupDbs();
      client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    async function hop(label: string): Promise<void> {
      const r = await cg.sync({ scipIndexPath: scip });
      expect(r.filesChecked, `${label}: sync ran`).toBeGreaterThan(0);
      await cg.pushToSpanner();
      await assertAligned(label);
    }

    async function assertAligned(label: string): Promise<void> {
      const gdb = client.instance('default').database(graphDb);
      const rdb = client.instance('default').database(regDb);
      const q = (db: typeof gdb) => async (sql: string, params?: Record<string, unknown>) =>
        (await db.run({ sql, params, json: true }))[0] as never;

      // Counts across both stores vs local truth.
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db;
      const lc = raw.prepare('SELECT (SELECT COUNT(*) FROM nodes) n,(SELECT COUNT(*) FROM edges) e,(SELECT COUNT(*) FROM files) f,(SELECT COUNT(*) FROM scip_defs) d,(SELECT COUNT(*) FROM scip_ext_refs) x').get() as Record<string, number>;
      const [gc] = (await gdb.run({ sql: 'SELECT (SELECT COUNT(*) FROM nodes) n,(SELECT COUNT(*) FROM edges) e,(SELECT COUNT(*) FROM files) f', json: true }))[0] as Array<Record<string, unknown>>;
      for (const k of ['n', 'e', 'f'] as const) {
        expect(Number((gc as Record<string, unknown>)[k]), `${label}: graph ${k}`).toBe(Number(lc[k]));
      }
      const [rc] = (await rdb.run({ sql: `SELECT (SELECT COUNT(*) FROM registry_files WHERE repo_id='${REPO}') f,(SELECT COUNT(*) FROM symbol_defs WHERE repo_id='${REPO}') d,(SELECT COUNT(*) FROM symbol_refs WHERE repo_id='${REPO}') x`, json: true }))[0] as Array<Record<string, unknown>>;
      expect(Number((rc as Record<string, unknown>).f), `${label}: receipts`).toBe(Number(lc.f));

      // head_sha tracks git HEAD; no live job.
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim();
      const [repoRow] = (await rdb.run({ sql: `SELECT head_sha, active_job_id FROM repos WHERE repo_id='${REPO}'`, json: true }))[0] as Array<{ head_sha: string; active_job_id: string | null }>;
      expect(repoRow.head_sha, `${label}: head_sha`).toBe(head);
      expect(repoRow.active_job_id, `${label}: no live job`).toBeNull();

      // Sampled row-level equality across all six data-plane tables.
      await sampledRowOracle({
        localDbPath: path.join(dir, '.spannercg', 'spannercg.db'),
        gq: q(gdb),
        rq: q(rdb),
        repoId: REPO,
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        extractorVersion: require('../package.json').version as string,
      });
    }

    async function registryContents(db: string) {
      const rdb = client.instance('default').database(db);
      const [receipts] = await rdb.run({ sql: `SELECT file_path, fingerprint FROM registry_files WHERE repo_id='${REPO}' ORDER BY file_path`, json: true });
      const [defs] = await rdb.run({ sql: `SELECT file_path, symbol_full, node_id, kind FROM symbol_defs WHERE repo_id='${REPO}' ORDER BY file_path, symbol_full`, json: true });
      const [refs] = await rdb.run({ sql: `SELECT file_path, symbol_norm, edge_kind, occ_count FROM symbol_refs WHERE repo_id='${REPO}' ORDER BY file_path, symbol_norm, edge_kind`, json: true });
      return { receipts, defs, refs };
    }

    async function graphCounts(db: string) {
      const gdb = client.instance('default').database(db);
      const [rows] = await gdb.run({ sql: 'SELECT (SELECT COUNT(*) FROM nodes) n,(SELECT COUNT(*) FROM edges) e,(SELECT COUNT(*) FROM files) f', json: true });
      return rows[0];
    }
  }, 420_000);
});

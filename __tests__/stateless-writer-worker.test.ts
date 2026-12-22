/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Task #25 (stateless writer) integration tests against a local Spanner Omni.
 * Runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000) and
 * reachable — same gate as scip-sync-omni.test.ts.
 *
 *  1. Derivation-aware push fingerprints: an unchanged repo pushes nothing;
 *     an ARTIFACT-ONLY refresh (regenerated corpus, byte-identical sources)
 *     re-pushes exactly the covered file whose document changed.
 *  2. `index --no-local-state`: the CLI indexes into a disposable workspace,
 *     pushes, and leaves zero local state; a remote reader sees the graph.
 *
 * Config model: the repo commits NO cloud coordinates (spannercg.json may
 * carry only `repoId`/`exclude`; these fixtures need neither). The writer
 * target is pinned via SPANNERCG_SPANNER_* env in the spawned CLI's env —
 * the explicit single-database CI mode.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpanner } from '../src/db/spanner-push';
import type { QueryBuilder } from '../src/db/queries';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

let xdgHome = '';
beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
  xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sw-xdg-'));
});
afterAll(() => {
  if (xdgHome) fs.rmSync(xdgHome, { recursive: true, force: true });
});

/**
 * Env for spawned CLI writers: the inherited env scrubbed of any ambient
 * SPANNERCG_SPANNER_* / SPANNERCG_REGISTRY_* pins and pointed at an EMPTY
 * machine-config home, so the only cloud coordinates the child can resolve
 * are the ones the test passes explicitly. (Coordinates never live in the
 * repo anymore — the SPANNERCG_SPANNER_* env pin IS the CI-writer signature.)
 */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('SPANNERCG_SPANNER_') || k.startsWith('SPANNERCG_REGISTRY_')) continue;
    env[k] = v;
  }
  return {
    ...env,
    XDG_CONFIG_HOME: xdgHome,
    APPDATA: xdgHome,
    SPANNERCG_TELEMETRY: '0',
    SPANNERCG_SKIP_SPANNER_PREFLIGHT: '1',
    SPANNER_DISABLE_BUILTIN_METRICS: 'true',
    ...extra,
  };
}

// ---- minimal proto3 writer (same as scip-sync-omni.test.ts) ----------------
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[]): number[] { return [...field(num, 2), ...varint(payload.length), ...payload]; }
function str(num: number, s: string): number[] { return lenDelim(num, [...Buffer.from(s, 'utf8')]); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occ(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function doc(rel: string, parts: number[][]): number[] { return lenDelim(2, [...str(1, rel), ...parts.flat()]); }

const SYM = { greet: 'scip-x npm t 1 `a.ts`/greet().', hello: 'scip-x npm t 1 `b.ts`/hello().' };
const A_TS = "export function greet(): string {\n  return 'hi';\n}\n";
const B_TS = "import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n";

describeOmni('stateless writer against local Omni (integration)', () => {
  it('push fingerprints: no-op when unchanged; artifact-only refresh re-pushes exactly the covered file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-fp-it-'));
    const dbName = `cg-it-fingerp-${process.pid % 10000}`;
    const cfg = omniGraphConfig(dbName);

    const writeScip = (withExtraARef: boolean) => {
      const aParts = [occ(0, SYM.greet, 1), ...(withExtraARef ? [occ(2, SYM.greet)] : [])];
      const buf = Buffer.from([
        ...doc('a.ts', aParts),
        ...doc('b.ts', [occ(1, SYM.hello, 1), occ(2, SYM.greet)]),
      ]);
      fs.writeFileSync(path.join(dir, 'index.scip'), buf);
      return path.join(dir, 'index.scip');
    };

    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
    const cg = await CodeGraph.init(dir, { index: false });
    let store: SpannerStore | null = null;
    try {
      await cg.indexAll({ scipIndexPath: writeScip(false) });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(cfg);

      const first = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: true });
      expect(first.filesPushed).toBe(2);

      // Same repo, same artifact: composite fingerprints agree remote/local.
      const second = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: false });
      expect(second.filesPushed).toBe(0);
      expect(second.unchanged).toBe(2);

      // ARTIFACT-ONLY refresh: a.ts's document gains an occurrence; source
      // bytes untouched. The corpus-hash gate re-applies the overlay, a.ts's
      // doc hash changes, and the push re-transfers exactly a.ts.
      const synced = await cg.sync({ scipIndexPath: writeScip(true) });
      expect(synced.filesChecked).toBeGreaterThanOrEqual(0); // no file changes required
      const third = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: false });
      expect(third.filesPushed).toBe(1);
      expect(third.unchanged).toBe(1);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('index --no-local-state: pushes to Spanner and leaves zero local state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-eph-it-'));
    const dbName = `cg-it-ephemer-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
      fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
      // No spannercg.json: coordinates never live in the repo. The CI writer
      // is pinned to its target database purely via SPANNERCG_SPANNER_* env.

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      execFileSync(process.execPath, [cli, 'index', '--no-local-state', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });

      // zero local state: no .spannercg* workspace survives AND no config
      // file was materialized (coordinates are never written to the repo) —
      // the tree is byte-for-byte the two sources we started with.
      expect(fs.readdirSync(dir).sort()).toEqual(['a.ts', 'b.ts']);

      // a remote reader sees the pushed graph
      store = SpannerStore.open(omniGraphConfig(dbName));
      const greet = (await store.getNodesByName('greet')).find((n) => n.filePath === 'a.ts');
      expect(greet).toBeTruthy();
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describeOmni('level 2: stateless incremental sync (integration)', () => {
  it('hydrate → sync → push ≡ full index (golden oracle), with reattach + retry + removal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2-it-'));
    const dbName = `cg-it-lvltwo-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      // Seed state: b.ts calls greet (cross-file edge INTO a.ts) and
      // futureFn (unresolvable → parked failed → pushed retry row).
      // c.ts exists to be deleted later. b.ts is NEVER touched again.
      fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
      fs.writeFileSync(path.join(dir, 'b.ts'),
        "import { greet } from './a';\nexport function hello(): string {\n  futureFn();\n  return greet();\n}\n");
      fs.writeFileSync(path.join(dir, 'c.ts'), 'export function gone(): number { return 1; }\n');
      // No spannercg.json — under the machine-config model the repo commits
      // no coordinates; the CI runner's target arrives via env (below).
      const seed = await CodeGraph.init(dir, { index: false });
      await seed.indexAll({});
      const q0 = (seed as unknown as { queries: QueryBuilder }).queries;
      const raw0 = (q0 as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(omniGraphConfig(dbName));
      await pushGraphToSpanner({ raw: raw0, queries: q0, store, projectRoot: dir, full: true });
      seed.destroy();

      // The CI-runner premise: NO local state survives.
      fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });

      // The week's commits: a.ts shifts (its nodes get new identities —
      // b.ts's edge must reattach), d.ts appears defining futureFn (b.ts's
      // parked ref must connect via the pulled retry queue), c.ts dies.
      fs.writeFileSync(path.join(dir, 'a.ts'), '// v2\n' + A_TS);
      fs.writeFileSync(path.join(dir, 'd.ts'), 'export function futureFn(): void { }\n');
      fs.rmSync(path.join(dir, 'c.ts'));

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      // NO --no-local-state flag: the stateless default must engage on its own
      // (SPANNERCG_SPANNER_* env pin + no local .spannercg = CI-runner
      // signature under the machine-config model).
      execFileSync(process.execPath, [cli, 'sync', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });
      // Zero local state: no workspace left behind, and no spannercg.json
      // materialized (coordinates never get written to the repo).
      expect(fs.readdirSync(dir).sort()).toEqual(['a.ts', 'b.ts', 'd.ts']);

      // Golden oracle: a from-scratch index of the SAME final tree.
      const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2-ref-'));
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
      }
      const cgRef = await CodeGraph.init(ref, { index: false });
      await cgRef.indexAll({});
      const qRef = (cgRef as unknown as { queries: QueryBuilder }).queries;
      const rawRef = (qRef as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
      const freshNodes = (rawRef.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      const freshEdges = (rawRef.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      cgRef.destroy();
      fs.rmSync(ref, { recursive: true, force: true });

      const remote = await store.dumpGraphForVerification();
      expect(remote.nodes).toEqual(freshNodes);
      expect(remote.edges).toEqual(freshEdges);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('supertype touch pulls the implementer family (golden oracle) — regression: the family read once selected columns the Spanner schema does not have', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2fam-it-'));
    const dbName = `cg-it-lvlfam-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      // Seed: an interface with implementers in OTHER files. Touching the
      // interface's file later puts `Handler` in the changed set's defined
      // classes, which drives the family pulls (implements edges → implementer
      // nodes → their method sets) — the one hydrate path the original oracle
      // scenario never reached with data, which is how a family query that
      // named nonexistent columns (start_col/doc_comment/parent_id) survived
      // to production.
      fs.writeFileSync(path.join(dir, 'iface.ts'),
        'export interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');
      fs.writeFileSync(path.join(dir, 'impl1.ts'),
        "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcOne implements Handler {\n  handle(x: number): number { return base(x) + 1; }\n}\n");
      fs.writeFileSync(path.join(dir, 'impl2.ts'),
        "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcTwo implements Handler {\n  handle(x: number): number { return base(x) + 2; }\n}\n");
      // No spannercg.json — coordinates never live in the repo; the spawned
      // sync below is pinned via SPANNERCG_SPANNER_* env (childEnv), same as
      // the level-2 scenario above.
      const seed = await CodeGraph.init(dir, { index: false });
      await seed.indexAll({});
      const q0 = (seed as unknown as { queries: QueryBuilder }).queries;
      const raw0 = (q0 as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(omniGraphConfig(dbName));
      await pushGraphToSpanner({ raw: raw0, queries: q0, store, projectRoot: dir, full: true });
      seed.destroy();

      fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });

      // Touch ONLY the supertype's file — the implementers stay unchanged, so
      // every family row must come from the hydrate pulls, not re-extraction.
      fs.writeFileSync(path.join(dir, 'iface.ts'),
        '// v2\nexport interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      execFileSync(process.execPath, [cli, 'sync', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });
      expect(fs.readdirSync(dir).filter((n) => n.startsWith('.spannercg'))).toEqual([]);

      // Golden oracle: a from-scratch index of the SAME final tree.
      const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2fam-ref-'));
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
      }
      const cgRef = await CodeGraph.init(ref, { index: false });
      await cgRef.indexAll({});
      const qRef = (cgRef as unknown as { queries: QueryBuilder }).queries;
      const rawRef = (qRef as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
      const freshNodes = (rawRef.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      const freshEdges = (rawRef.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      cgRef.destroy();
      fs.rmSync(ref, { recursive: true, force: true });

      const remote = await store.dumpGraphForVerification();
      expect(remote.nodes).toEqual(freshNodes);
      expect(remote.edges).toEqual(freshEdges);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});

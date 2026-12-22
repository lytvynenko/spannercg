/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * End-to-end the local Worker integration suite for BatchWrite replay idempotency,
 * Stage-1 crash & orphan healing (`T3`, `T4`, `F6`), and registry `MAX_GROUP_MODS`
 * receipt-last splitting (`F4(b)`).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpanner } from '../src/db/spanner-push';
import { RegistryStore } from '../src/registry/registry-store';
import { pushRegistry } from '../src/registry/registry-push';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import type { QueryBuilder } from '../src/db/queries';
import type { UnresolvedReference } from '../src/types';
import { WORKER_URL, WRITE_TOKEN, workerGraphConfig, workerRegistryConfig, workerRegistryCoords } from './helpers/worker-test-env';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

// ---- minimal SCIP proto3 helpers for F4(b) the local Worker test ----
function varint(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] {
  return varint((num << 3) | wt);
}
function lenDelim(num: number, payload: number[]): number[] {
  return [...field(num, 2), ...varint(payload.length), ...payload];
}
function str(num: number, s: string): number[] {
  return lenDelim(num, [...Buffer.from(s, 'utf8')]);
}
function vint(num: number, n: number): number[] {
  return [...field(num, 0), ...varint(n)];
}
function occ(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [
    ...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]),
    ...str(2, symbol),
    ...(roles ? vint(3, roles) : []),
  ]);
}
function scipDoc(relPath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relPath), ...parts.flat()]);
}

describe('BatchWrite replay idempotency & crash recovery against the local Worker', () => {
  it('T3: calling storeFileBundles twice on the local Worker produces zero ALREADY_EXISTS and 1:1 unresolved_refs count', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bw-t3-'));
    const dbName = `cg-it-bwt3-${process.pid % 10000}-${Date.now() % 10000}`;
    let store: SpannerStore | null = null;
    try {
      fs.writeFileSync(
        path.join(dir, 'svc.go'),
        [
          'package svc',
          'import "ext/client"',
          'func Run() {',
          '  client.Dial("a")',
          '  client.Close()',
          '}',
        ].join('\n'),
      );
      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const file = queries.getFileByPath('svc.go')!;
      const nodes = queries.getNodesByFile('svc.go');
      const edges = queries.getEdgesForNodes(nodes.map((n) => n.id), 'outgoing');
      const fnNode = nodes.find((n) => n.kind === 'function')!;

      // Include two exact-duplicate unresolved refs + one distinct ref.
      const dupRef: UnresolvedReference = {
        fromNodeId: fnNode.id,
        referenceName: 'client.Dial',
        referenceKind: 'call',
        line: 4,
        column: 3,
        filePath: 'svc.go',
        language: 'go',
      };
      const otherRef: UnresolvedReference = {
        fromNodeId: fnNode.id,
        referenceName: 'client.Close',
        referenceKind: 'call',
        line: 5,
        column: 3,
        filePath: 'svc.go',
        language: 'go',
      };
      const bundle = { nodes, edges, refs: [dupRef, { ...dupRef }, otherRef], file };

      store = await SpannerStore.create(workerGraphConfig(dbName));
      await store.storeFileBundles([bundle]);
      const countAfterFirst = await store.getUnresolvedReferencesCount();
      expect(countAfterFirst).toBe(3);

      // Replay identical slab: must NOT throw ALREADY_EXISTS and must NOT double rows!
      await store.storeFileBundles([bundle]);
      const countAfterReplay = await store.getUnresolvedReferencesCount();
      expect(countAfterReplay).toBe(3);

      cg.destroy();
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('T4 + F6: Stage-1 crash (Slab-0 empty files table AND mid-push un-receipted file + edit + legacy UUID ref) heals 1:1 with SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bw-t4-'));
    const dbName = `cg-it-bwt4-${process.pid % 10000}-${Date.now() % 10000}`;
    let store: SpannerStore | null = null;
    try {
      fs.writeFileSync(
        path.join(dir, 'alpha.go'),
        [
          'package main',
          'import "ext/rpc"',
          'func OldAlpha() {',
          '  rpc.Send("v1")',
          '}',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(dir, 'beta.go'),
        [
          'package main',
          'import "ext/rpc"',
          'func Beta() {',
          '  rpc.Recv()',
          '  OldAlpha()',
          '}',
        ].join('\n'),
      );

      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;

      store = await SpannerStore.create(workerGraphConfig(dbName));

      // Simulate a crash right after Slab-0 Stage 1 (`nodes` + a legacy random-UUID
      // `unresolved_refs` row landed on Spanner, `files` table still has ZERO rows!).
      const oldAlphaNodes = queries.getNodesByFile('alpha.go');
      const rawDb = (store as unknown as { db: { runTransactionAsync: (fn: (txn: { upsert: (t: string, r: unknown) => void; commit: () => Promise<void> }) => Promise<void>) => Promise<void> } }).db;
      await rawDb.runTransactionAsync(async (txn) => {
        for (const n of oldAlphaNodes) {
          txn.upsert('nodes', {
            id: n.id,
            kind: n.kind,
            name: n.name,
            name_lower: n.name.toLowerCase(),
            qualified_name: n.qualifiedName,
            file_path: n.filePath,
            language: n.language,
            start_line: n.startLine,
            end_line: n.endLine,
            start_column: n.startColumn,
            end_column: n.endColumn,
            is_exported: true,
            is_async: false,
            is_static: false,
            is_abstract: false,
            file_seq: 0,
            updated_at: 1,
          });
        }
        txn.upsert('unresolved_refs', {
          ref_id: 'legacy-random-uuid-0000-000000000001',
          seq: 0,
          from_node_id: oldAlphaNodes[0]!.id,
          reference_name: 'rpc.ObsoleteGhostCall',
          reference_kind: 'call',
          line: 4,
          col: 3,
          file_path: 'alpha.go',
          language: 'go',
          status: 'pending',
          name_tail: '',
        });
        await txn.commit();
      });

      expect((await store.getAllFiles()).length).toBe(0);
      expect(await store.hasAnyGraphRows()).toBe(true);

      // User also edits `alpha.go` (renaming OldAlpha -> NewAlpha) before re-running push!
      fs.writeFileSync(
        path.join(dir, 'alpha.go'),
        [
          'package main',
          'import "ext/rpc"',
          'func NewAlpha() {',
          '  rpc.Send("v2")',
          '}',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(dir, 'beta.go'),
        [
          'package main',
          'import "ext/rpc"',
          'func Beta() {',
          '  rpc.Recv()',
          '  NewAlpha()',
          '}',
        ].join('\n'),
      );
      await cg.sync();

      // Recovery push: must detect un-receipted Stage-1 rows despite `files` being empty,
      // purge OldAlpha + legacy random-UUID ref, and converge 1:1 with local SQLite!
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });

      const localStats = await cg.getStats();
      const localUnresolved = (
        raw.prepare('SELECT COUNT(*) AS n FROM unresolved_refs').all() as Array<{ n: number }>
      )[0]!.n;
      const remoteCounts = await store.getNodeAndEdgeCount();
      const remoteUnresolved = await store.getUnresolvedReferencesCount();
      const remoteFiles = await store.getAllFiles();

      expect(remoteFiles.length).toBe(localStats.fileCount);
      expect(remoteCounts.nodes).toBe(localStats.nodeCount);
      expect(remoteCounts.edges).toBe(localStats.edgeCount);
      expect(remoteUnresolved).toBe(localUnresolved);
      expect(await store.getNodesByName('OldAlpha')).toEqual([]);

      // Also verify mid-push un-receipted orphan cleanup when `remoteByPath.size > 0`:
      // Add `gamma.go`, seed Stage-1 partial writes (an un-receipted `nodes` row
      // + a legacy random-UUID `unresolved_refs` row) for `gamma.go`, then push!
      fs.writeFileSync(
        path.join(dir, 'gamma.go'),
        ['package main', 'import "ext/rpc"', 'func Gamma() { rpc.Ping() }'].join('\n'),
      );
      await cg.sync();
      const gammaNodes = queries.getNodesByFile('gamma.go');
      await rawDb.runTransactionAsync(async (txn) => {
        txn.upsert('nodes', {
          id: gammaNodes[0]!.id,
          kind: gammaNodes[0]!.kind,
          name: gammaNodes[0]!.name,
          name_lower: gammaNodes[0]!.name.toLowerCase(),
          qualified_name: gammaNodes[0]!.qualifiedName,
          file_path: 'gamma.go',
          language: 'go',
          start_line: gammaNodes[0]!.startLine,
          end_line: gammaNodes[0]!.endLine,
          start_column: gammaNodes[0]!.startColumn,
          end_column: gammaNodes[0]!.endColumn,
          is_exported: true,
          is_async: false,
          is_static: false,
          is_abstract: false,
          file_seq: 0,
          updated_at: 1,
        });
        txn.upsert('unresolved_refs', {
          ref_id: 'legacy-random-uuid-0000-000000000002',
          seq: 99,
          from_node_id: gammaNodes[0]!.id,
          reference_name: 'rpc.GhostGamma',
          reference_kind: 'call',
          line: 1,
          col: 1,
          file_path: 'gamma.go',
          language: 'go',
          status: 'pending',
          name_tail: '',
        });
        await txn.commit();
      });

      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });

      const localStats2 = await cg.getStats();
      const localUnresolved2 = (
        raw.prepare('SELECT COUNT(*) AS n FROM unresolved_refs').all() as Array<{ n: number }>
      )[0]!.n;
      expect((await store.getNodeAndEdgeCount()).nodes).toBe(localStats2.nodeCount);
      expect((await store.getNodeAndEdgeCount()).edges).toBe(localStats2.edgeCount);
      expect(await store.getUnresolvedReferencesCount()).toBe(localUnresolved2);

      cg.destroy();
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('F4(b): Registry receipt-last multi-group split under SPANNERCG_REGISTRY_MAX_GROUP_MODS=100 converges on the local Worker', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bw-f4b-'));
    const cfg = workerRegistryCoords(`cg-it-bwf4b-${process.pid % 10000}-${Date.now() % 10000}`);
    let regStore: RegistryStore | null = null;
    const savedMaxMods = process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS;
    try {
      // Build a single TS file with 15 exported functions and 10 external symbol uses
      // (~15*11 + 10*14 + 3 = 308 mutations > 100 -> forces multi-group split!).
      const writeGenFile = (fnCount: number, extCount: number): string => {
        const lines: string[] = [];
        const scipOccurrences: number[][] = [];
        for (let i = 0; i < fnCount; i++) {
          const lineIdx = lines.length;
          lines.push(`export function genFn${i}(): number { return ${i}; }`);
          scipOccurrences.push(occ(lineIdx, `scip-ts npm pkg 1.0 \`gen\`/genFn${i}().`, 1));
          if (i < extCount) {
            scipOccurrences.push(occ(lineIdx, `scip-ts npm extpkg 1.0 \`ext\`/extCall${i}().`, 0));
          }
        }
        fs.writeFileSync(path.join(dir, 'generated.ts'), lines.join('\n') + '\n');
        const scipPath = path.join(dir, 'index.scip');
        fs.writeFileSync(scipPath, Buffer.from(scipDoc('generated.ts', scipOccurrences)));
        return scipPath;
      };

      const scipPath = writeGenFile(15, 10);
      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll({ scipIndexPath: scipPath });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).db;

      regStore = await RegistryStore.create(cfg);
      process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS = '100';

      // (1) Fail after request 2 (sentinel `__pending__` + data chunks committed, final receipt NOT yet written):
      process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '2';
      await expect(
        pushRegistry({ raw, queries, store: regStore, repoId: 'org/gen', graphDatabase: 'cg-gen' }),
      ).rejects.toThrow(/SPANNERCG_TEST_REGISTRY_FAIL_AFTER tripped/);
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;

      expect((await regStore.getRegistryFiles('org/gen')).get('generated.ts')).toBe('__pending__');

      // (2) Re-run heals completely and writes final receipt:
      const push1 = await pushRegistry({ raw, queries, store: regStore, repoId: 'org/gen', graphDatabase: 'cg-gen' });
      expect(push1.filesPushed).toBe(1);
      const counts1 = await regStore.countRepoData('org/gen');
      expect(counts1).toEqual({ files: 1, defs: 15, refs: 10, jobs: 0 });

      // (3) Shrink file to 6 defs + 3 refs -> stale keys deleted cleanly under MAX_GROUP_MODS=100:
      const scipPath2 = writeGenFile(6, 3);
      await cg.sync({ scipIndexPath: scipPath2 });
      const push2 = await pushRegistry({ raw, queries, store: regStore, repoId: 'org/gen', graphDatabase: 'cg-gen' });
      expect(push2.filesPushed).toBe(1);
      const counts2 = await regStore.countRepoData('org/gen');
      expect(counts2).toEqual({ files: 1, defs: 6, refs: 3, jobs: 0 });

      // (4) Brand-new oversized file (`org/gen-eph`) crashes after preReceiptDataGroups,
      //     then is deleted locally before retry -> sentinel receipt purges all partial rows:
      const scipPath3 = writeGenFile(12, 8);
      await cg.sync({ scipIndexPath: scipPath3 });
      process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '2';
      await expect(
        pushRegistry({ raw, queries, store: regStore, repoId: 'org/gen-eph', graphDatabase: 'cg-gen-eph' }),
      ).rejects.toThrow(/SPANNERCG_TEST_REGISTRY_FAIL_AFTER tripped/);
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
      expect((await regStore.getRegistryFiles('org/gen-eph')).get('generated.ts')).toBe('__pending__');
      expect((await regStore.countRepoData('org/gen-eph')).defs).toBe(12);
      expect((await regStore.countRepoData('org/gen-eph')).refs).toBe(8);

      // Delete generated.ts locally before retry -> sentinel receipt drives `removed` cleanup!
      fs.unlinkSync(path.join(dir, 'generated.ts'));
      await cg.sync();
      const push3 = await pushRegistry({ raw, queries, store: regStore, repoId: 'org/gen-eph', graphDatabase: 'cg-gen-eph' });
      expect(push3.filesRemoved).toBe(1);
      expect((await regStore.getRegistryFiles('org/gen-eph')).size).toBe(0);
      expect(await regStore.countRepoData('org/gen-eph')).toEqual({ files: 0, defs: 0, refs: 0, jobs: 0 });

      cg.destroy();
    } finally {
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
      if (savedMaxMods === undefined) delete process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS;
      else process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS = savedMaxMods;
      await regStore?.dropDatabase().catch(() => undefined);
      await regStore?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('Takeover plannedHeal restores incoming cross-file edges from BOTH unchanged and changed-but-unhealed files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bw-heal-edges-'));
    const graphDbName = `cg-it-bwheal-g-${process.pid % 10000}-${Date.now() % 10000}`;
    const regDbName = `cg-it-bwheal-r-${process.pid % 10000}-${Date.now() % 10000}`;
    let graphStore: SpannerStore | null = null;
    let regStore: RegistryStore | null = null;
    const savedEnv: Record<string, string | undefined> = {};
    const ENV_KEYS = ['SPANNERCG_URL', 'SPANNERCG_TOKEN', 
      'SPANNERCG_SPANNER_DATABASE',
      'SPANNERCG_REGISTRY_DATABASE',
      'SPANNERCG_REGISTRY_REPO_ID',
      'SPANNERCG_JOB_TTL_MS',
    ];
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    try {
      // a.ts defines targetFn(); b.ts (unchanged) and c.ts (changed in successor)
      // both call targetFn() across files (edges b.ts->a.ts and c.ts->a.ts).
      fs.writeFileSync(path.join(dir, 'a.ts'), 'export function targetFn(): number {\n  return 1;\n}\n');
      fs.writeFileSync(
        path.join(dir, 'b.ts'),
        "import { targetFn } from './a';\nexport function unchangedCaller(): number {\n  return targetFn();\n}\n",
      );
      fs.writeFileSync(
        path.join(dir, 'c.ts'),
        "import { targetFn } from './a';\nexport function changedCaller(): number {\n  return targetFn();\n}\n",
      );

      const gCfg = workerGraphConfig(graphDbName);
      const rCfg = workerRegistryConfig(regDbName, 'org/heal-edges');
      graphStore = await SpannerStore.create(gCfg);
      regStore = await RegistryStore.create(workerRegistryCoords(regDbName));

      process.env.SPANNERCG_URL = WORKER_URL;
      process.env.SPANNERCG_SPANNER_DATABASE = graphDbName;
      process.env.SPANNERCG_TOKEN = WRITE_TOKEN;
      process.env.SPANNERCG_REGISTRY_DATABASE = regDbName;
      process.env.SPANNERCG_REGISTRY_REPO_ID = rCfg.repoId;
      process.env.SPANNERCG_JOB_TTL_MS = '5000';

      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll();
      await cg.pushToSpanner();

      // Simulate an interrupted incremental push that planned ONLY ['a.ts'] in
      // state PUSH_GRAPH (e.g. crashed after pushing a.ts, before commitPoint).
      const ledger = new JobLedger(regStore, 5_000);
      const claim = await ledger.claim({
        repoId: rCfg.repoId,
        jobId: newJobId(),
        kind: 'sync',
        targetSha: null,
        artifactCarried: false,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) throw new Error('expected claim');
      expect(await ledger.persistPlannedFiles(claim.handle, ['a.ts'])).toBe(true);
      expect(await ledger.transition(claim.handle, 'PENDING', 'PUSH_GRAPH', 'planned 1')).toBe(true);

      // Let the predecessor's 5s lease expire; meanwhile edit c.ts locally so
      // the successor has `diff.allChanged = ['c.ts']`, `unchanged = ['a.ts', 'b.ts']`,
      // and `plannedHeal = ['a.ts']`!
      await new Promise((r) => setTimeout(r, 5_500));
      fs.appendFileSync(path.join(dir, 'c.ts'), '// successor edit\n');
      await cg.sync();

      await cg.pushToSpanner();

      const localStats = await cg.getStats();
      const remoteCounts = await graphStore.getNodeAndEdgeCount();
      expect(remoteCounts.nodes).toBe(localStats.nodeCount);
      expect(remoteCounts.edges).toBe(localStats.edgeCount);

      // Explicitly verify BOTH b.ts -> a.ts AND c.ts -> a.ts incoming edges exist remotely!
      const targetNodes = await graphStore.getNodesByName('targetFn');
      expect(targetNodes.length).toBeGreaterThanOrEqual(1);
      const fnNode = targetNodes.find((n) => n.kind === 'function')!;
      const incoming = await graphStore.getEdgesForNodes([fnNode.id], 'incoming');
      const incomingCallEdges = incoming.filter((e) => e.kind === 'calls');
      expect(incomingCallEdges.length).toBe(2);

      cg.destroy();
    } finally {
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      await graphStore?.dropDatabase().catch(() => undefined);
      await graphStore?.close().catch(() => undefined);
      await regStore?.dropDatabase().catch(() => undefined);
      await regStore?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});

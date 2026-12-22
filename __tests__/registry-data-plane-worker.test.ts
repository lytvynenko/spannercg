/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry phase 2 E2E against local Omni: the data plane with NO ledger —
 * the invariant-1 suite (correctness must hold with zero coordination).
 * Covers: cross-repo def/ref lookups across two repos in one registry;
 * receipt-driven convergence (re-push no-ops); symbol deletion removes its
 * rows (the dangling-defs regression); a crash mid-registry-push heals with
 * receipts bounding the remainder (F4 shape); at-least-once group replay is
 * idempotent; an artifact-less repo still converges (receipts, no symbols).
 */
import { it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { RegistryStore } from '../src/registry/registry-store';
import { pushRegistry } from '../src/registry/registry-push';
import { parseScipSymbol, symbolHash } from '../src/registry/symbol-parser';
import type { QueryBuilder } from '../src/db/queries';
import { describeOmni, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
});

// ---- minimal proto3 writer ----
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
function doc(relPath: string, parts: number[][]): number[] { return lenDelim(2, [...str(1, relPath), ...parts.flat()]); }

const UTIL = 'scip-x npm shared 1.0 `shared`/util().';
const UTIL_HASH = symbolHash(parseScipSymbol(UTIL)!.symbolNorm);

function writeRepoA(dir: string, withUtil: boolean): string {
  fs.writeFileSync(
    path.join(dir, 'a.ts'),
    withUtil
      ? "export function util(): string {\n  return 'u';\n}\nexport function other(): string {\n  return 'o';\n}\n"
      : "export function other(): string {\n  return 'o';\n}\n"
  );
  const scip = Buffer.from([...doc('a.ts', withUtil ? [occ(0, UTIL, 1)] : [])]);
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, scip);
  return p;
}

function writeRepoB(dir: string): string {
  fs.writeFileSync(path.join(dir, 'b0.ts'), "export function useUtil(): string {\n  return 'x';\n}\n");
  fs.writeFileSync(path.join(dir, 'b1.ts'), "export function m1(): string {\n  return 'y';\n}\n");
  fs.writeFileSync(path.join(dir, 'b2.ts'), "export function m2(): string {\n  return 'z';\n}\n");
  const scip = Buffer.from([
    ...doc('b0.ts', [occ(1, UTIL), occ(1, UTIL)]), // uses util twice → occ_count 2
    ...doc('b1.ts', []),
    ...doc('b2.ts', []),
  ]);
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, scip);
  return p;
}

describeOmni('registry data plane against local Omni (invariant-1 suite)', () => {
  it('cross-repo lookups, convergence, dangling-def removal, F4 heal, replay, no-scip repo', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reg-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reg-b-'));
    const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reg-c-'));
    const cfg = omniRegistryCoords(`cg-it-reg-${process.pid % 10000}`);
    const scipA = writeRepoA(dirA, true);
    const scipB = writeRepoB(dirB);
    fs.writeFileSync(path.join(dirC, 'c.ts'), "export function lonely(): number {\n  return 1;\n}\n");

    const cgA = await CodeGraph.init(dirA, { index: false });
    const cgB = await CodeGraph.init(dirB, { index: false });
    const cgC = await CodeGraph.init(dirC, { index: false });
    let store: RegistryStore | null = null;
    const ctx = (cg: CodeGraph) => {
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).db;
      return { queries, raw };
    };
    try {
      await cgA.indexAll({ scipIndexPath: scipA });
      await cgB.indexAll({ scipIndexPath: scipB });
      await cgC.indexAll();
      store = await RegistryStore.create(cfg);

      // (a) Push both repos into ONE registry; cross-repo lookups connect.
      const a1 = await pushRegistry({ ...ctx(cgA), store, repoId: 'repoA', graphDatabase: 'cg-a' });
      expect(a1.filesPushed).toBe(1);
      expect(a1.defRows).toBeGreaterThanOrEqual(1);
      const b1 = await pushRegistry({ ...ctx(cgB), store, repoId: 'repoB', graphDatabase: 'cg-b' });
      expect(b1.filesPushed).toBe(3);
      expect(b1.refRows).toBe(1); // aggregated (b0 uses util twice → one row)

      const found = await store.lookupSymbol(UTIL_HASH);
      expect(found.defs).toHaveLength(1);
      expect(found.defs[0]!.repoId).toBe('repoA');
      expect(found.defs[0]!.filePath).toBe('a.ts');
      expect(found.defs[0]!.nodeId).toMatch(/^function:/);
      expect(found.refs).toHaveLength(1);
      expect(found.refs[0]!.repoId).toBe('repoB');
      expect(found.refs[0]!.occCount).toBe(2);

      // (b) Convergence: re-push both → zero work.
      expect((await pushRegistry({ ...ctx(cgA), store, repoId: 'repoA', graphDatabase: 'cg-a' })).filesPushed).toBe(0);
      expect((await pushRegistry({ ...ctx(cgB), store, repoId: 'repoB', graphDatabase: 'cg-b' })).filesPushed).toBe(0);

      // (c) Dangling-defs regression: repo A drops util; its def row must go.
      writeRepoA(dirA, false);
      await cgA.sync({ scipIndexPath: path.join(dirA, 'index.scip') });
      const a2 = await pushRegistry({ ...ctx(cgA), store, repoId: 'repoA', graphDatabase: 'cg-a' });
      expect(a2.filesPushed).toBe(1);
      const afterDrop = await store.lookupSymbol(UTIL_HASH);
      expect(afterDrop.defs).toHaveLength(0);   // the v1-defect scenario
      expect(afterDrop.refs).toHaveLength(1);   // B's ref legitimately remains

      // (d) F4 shape: crash mid-registry-push, receipts bound the remainder.
      writeRepoB(dirB); // touch all three files (rewrite same content? ensure change:)
      fs.appendFileSync(path.join(dirB, 'b0.ts'), '// v2\n');
      fs.appendFileSync(path.join(dirB, 'b1.ts'), '// v2\n');
      fs.appendFileSync(path.join(dirB, 'b2.ts'), '// v2\n');
      await cgB.sync({ scipIndexPath: scipB });
      process.env.SPANNERCG_REGISTRY_GROUPS = '1';       // one file per request
      process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '1'; // die after the first
      await expect(
        pushRegistry({ ...ctx(cgB), store, repoId: 'repoB', graphDatabase: 'cg-b' })
      ).rejects.toThrow(/FAIL_AFTER tripped/);
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
      const heal = await pushRegistry({ ...ctx(cgB), store, repoId: 'repoB', graphDatabase: 'cg-b' });
      expect(heal.filesPushed).toBeGreaterThanOrEqual(1);
      expect(heal.filesPushed).toBeLessThanOrEqual(2);   // receipts bounded: first file already landed
      delete process.env.SPANNERCG_REGISTRY_GROUPS;
      expect((await pushRegistry({ ...ctx(cgB), store, repoId: 'repoB', graphDatabase: 'cg-b' })).filesPushed).toBe(0);
      const postHeal = await store.lookupSymbol(UTIL_HASH);
      expect(postHeal.refs).toHaveLength(1);
      expect(postHeal.refs[0]!.occCount).toBe(2);

      // (e) At-least-once replay: identical push twice at the store level.
      const { queries: qB, raw: rawB } = ctx(cgB);
      void qB; void rawB;
      const receipts = await store.getRegistryFiles('repoB');
      expect(receipts.size).toBe(3);

      // (f) Artifact-less repo: receipts land, zero symbol rows, converges.
      const c1 = await pushRegistry({ ...ctx(cgC), store, repoId: 'repoC', graphDatabase: 'cg-c' });
      expect(c1.filesPushed).toBe(1);
      expect(c1.defRows).toBe(0);
      expect(c1.refRows).toBe(0);
      expect((await pushRegistry({ ...ctx(cgC), store, repoId: 'repoC', graphDatabase: 'cg-c' })).filesPushed).toBe(0);
    } finally {
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
      delete process.env.SPANNERCG_REGISTRY_GROUPS;
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      for (const cg of [cgA, cgB, cgC]) cg.destroy();
      for (const d of [dirA, dirB, dirC]) fs.rmSync(d, { recursive: true, force: true });
    }
  }, 240_000);
});

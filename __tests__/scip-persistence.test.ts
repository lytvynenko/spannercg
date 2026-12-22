/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry phase 1 (task #24): the overlay persists what it used to discard.
 * Local SQLite only — no Spanner involved. Pins: bound defs land in
 * scip_defs; references to symbols with NO in-corpus definition land in
 * scip_ext_refs (aggregated per file+symbol+kind); internal refs do NOT;
 * re-apply is byte-stable; a deleted file's rows cascade away.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { QueryBuilder } from '../src/db/queries';

beforeAll(async () => { await initGrammars(); await loadAllGrammars(); });

// ---- minimal proto3 writer (same as scip-sync-worker.test.ts) ----------------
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
function rel(symbol: string): number[] { return lenDelim(4, [...str(1, symbol), ...vint(3, 1)]); }
function symInfo(symbol: string, rels: number[][]): number[] { return lenDelim(3, [...str(1, symbol), ...rels.flat()]); }
function doc(relPath: string, parts: number[][]): number[] { return lenDelim(2, [...str(1, relPath), ...parts.flat()]); }

const SYM = {
  greet: 'scip-x npm t 1 `a.ts`/greet().',
  hello: 'scip-x npm t 1 `b.ts`/hello().',
  extLog: 'scip-x npm extlib 2.0 `ext`/log().',      // never defined in-corpus
  extBase: 'scip-x npm extlib 2.0 `ext`/base().',    // external override target
};

describe('SCIP overlay persistence (registry phase 1)', () => {
  it('persists bound defs + aggregated external refs; cascades on delete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scippersist-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), "export function greet(): string {\n  return 'hi';\n}\n");
    fs.writeFileSync(
      path.join(dir, 'b.ts'),
      "import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n"
    );
    const scip = Buffer.from([
      ...doc('a.ts', [occ(0, SYM.greet, 1)]),
      ...doc('b.ts', [
        occ(1, SYM.hello, 1),
        occ(2, SYM.greet),          // internal ref — must NOT become an ext ref
        occ(2, SYM.extLog),         // external, twice on different lines...
        occ(1, SYM.extLog),         // ...aggregates to occ_count 2, first_line = min
        symInfo(SYM.hello, [rel(SYM.extBase)]), // override of an external method
      ]),
    ]);
    const scipPath = path.join(dir, 'index.scip');
    fs.writeFileSync(scipPath, scip);

    const cg = await CodeGraph.init(dir, { index: false });
    try {
      await cg.indexAll({ scipIndexPath: scipPath });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;

      // Defs: each file owns its bound symbol, with the real node id + kind.
      const aDefs = queries.getScipDefsByFile('a.ts');
      expect(aDefs).toHaveLength(1);
      expect(aDefs[0]!.symbolFull).toBe(SYM.greet);
      expect(aDefs[0]!.kind).toBe('function');
      const greetNode = queries.getNodesByFile('a.ts').find((n) => n.name === 'greet')!;
      expect(aDefs[0]!.nodeId).toBe(greetNode.id);
      expect(queries.getScipDefsByFile('b.ts').map((d) => d.symbolFull)).toEqual([SYM.hello]);

      // Ext refs: ONLY symbols with no in-corpus definition, aggregated.
      const bExt = queries.getScipExtRefsByFile('b.ts');
      const logRow = bExt.find((r) => r.symbolFull === SYM.extLog)!;
      expect(logRow.edgeKind).toBe('calls');
      expect(logRow.occCount).toBe(2);
      expect(logRow.firstLine).toBe(2); // SCIP line 1 → 1-based 2
      const baseRow = bExt.find((r) => r.symbolFull === SYM.extBase)!;
      expect(baseRow.edgeKind).toBe('overrides');
      expect(bExt.some((r) => r.symbolFull === SYM.greet)).toBe(false); // internal stayed internal
      expect(queries.getScipExtRefsByFile('a.ts')).toHaveLength(0);

      // Graph oracle: persistence must not perturb the graph itself.
      const stats1 = await cg.getStats();

      // Idempotence: re-applying the same overlay replaces to identical rows.
      await cg.sync({ scipIndexPath: scipPath });
      expect(queries.getScipDefsByFile('a.ts')).toEqual(aDefs);
      expect(queries.getScipExtRefsByFile('b.ts')).toEqual(bExt);
      const stats2 = await cg.getStats();
      expect(stats2.nodeCount).toBe(stats1.nodeCount);
      expect(stats2.edgeCount).toBe(stats1.edgeCount);

      // Delete cascade: removing b.ts removes its rows with the file.
      fs.rmSync(path.join(dir, 'b.ts'));
      await cg.sync({ scipIndexPath: scipPath });
      expect(queries.getScipDefsByFile('b.ts')).toHaveLength(0);
      expect(queries.getScipExtRefsByFile('b.ts')).toHaveLength(0);
      expect(queries.getScipDefsByFile('a.ts')).toHaveLength(1); // untouched
    } finally {
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

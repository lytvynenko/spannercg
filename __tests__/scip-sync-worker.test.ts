/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Omni-gated integration: the full writer loop — index --scip → push →
 * mutate → sync --scip → push — against a REAL local Spanner Omni, verifying
 * what a reader would be served remotely (edge present, compiler-verified,
 * exactly once).
 *
 * Runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000) and
 * the endpoint is reachable; skipped everywhere else, so CI without an Omni
 * container is unaffected. Uses a throwaway database, dropped afterward.
 */

import { it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpanner } from '../src/db/spanner-push';
import type { QueryBuilder } from '../src/db/queries';
import { describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
});

// ---- minimal proto3 writer (same as scip-sync.test.ts) ---------------------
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

describeOmni('sync --scip against local Omni (integration)', () => {
  it('writer loop: index+push, mutate, sync+push — reader sees exactly one fresh scip edge', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-omni-it-'));
    const dbName = `cg-it-scipsync-${process.pid % 10000}`;
    const cfg = omniGraphConfig(dbName);

    const writeScip = (helloLine: number, callLine: number) => {
      const buf = Buffer.from([
        ...doc('a.ts', [occ(0, SYM.greet, 1)]),
        ...doc('b.ts', [occ(helloLine, SYM.hello, 1), occ(callLine, SYM.greet)]),
      ]);
      fs.writeFileSync(path.join(dir, 'index.scip'), buf);
      return path.join(dir, 'index.scip');
    };

    fs.writeFileSync(path.join(dir, 'a.ts'), "export function greet(): string {\n  return 'hi';\n}\n");
    fs.writeFileSync(path.join(dir, 'b.ts'), "import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n");
    const cg = await CodeGraph.init(dir, { index: false });
    let store: SpannerStore | null = null;
    try {
      await cg.indexAll({ scipIndexPath: writeScip(1, 2) });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;

      store = await SpannerStore.create(cfg);
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: true });

      // mutate: shift b.ts by one line; regenerate the corpus like CI would
      fs.writeFileSync(path.join(dir, 'b.ts'), "// v2\nimport { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n");
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(path.join(dir, 'b.ts'), later, later);
      const synced = await cg.sync({ scipIndexPath: writeScip(2, 3) });
      expect(synced.filesModified).toBe(1);
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: false });

      // read back as a remote reader would
      const greet = (await store.getNodesByName('greet')).find((n) => n.filePath === 'a.ts');
      expect(greet).toBeTruthy();
      const incoming = (await store.getIncomingEdges(greet!.id)).filter((e) => e.kind === 'calls');
      expect(incoming).toHaveLength(1);                 // exactly one — no stale twin
      expect(incoming[0]!.provenance).toBe('scip');
      expect(incoming[0]!.line).toBe(4);                // the SHIFTED call site
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

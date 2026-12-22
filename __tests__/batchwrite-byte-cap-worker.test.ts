/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Byte-budgeted BatchWrite, end-to-end (the roslyn 237MB-request fix), against
 * local Omni. Gate: SPANNERCG_OMNI_ENDPOINT (skipped otherwise).
 *
 * The same indexed graph is pushed twice: once with the byte budget starved to
 * its 4KiB floor (every fat group forced into its own request — the
 * many-request path the fix introduces) and once with the default 32MiB
 * budget. Both pushes must produce identical remote graphs — proving the
 * byte-chunking changes request FRAMING only, never content — and the starved
 * push proves fat rows can no longer pile into one oversized request.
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

describeOmni('byte-budgeted batchWrite against local Omni', () => {
  it('a starved byte budget (4KiB floor) and the default budget produce identical graphs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-bytecap-'));
    const dbA = `cg-it-bcap-a-${process.pid % 10000}`;
    const dbB = `cg-it-bcap-b-${process.pid % 10000}`;
    let storeA: SpannerStore | null = null;
    let storeB: SpannerStore | null = null;
    const savedBudget = process.env.SPANNERCG_BATCHWRITE_MAX_BYTES;
    try {
      // Fat-ish rows on purpose: multi-KB doc comments + bodies, so groups
      // carry real bytes and the starved budget actually splits requests.
      for (let i = 0; i < 6; i++) {
        const pad = `word${i} `.repeat(400); // ~2.4KB of docstring
        fs.writeFileSync(path.join(dir, `mod${i}.ts`),
          `/** ${pad} */\nexport function fn${i}(x: number): number {\n  return x + ${i}; // ${pad.slice(0, 800)}\n}\n` +
          `export function call${i}(x: number): number { return fn${i}(x); }\n`);
      }
      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;

      // Push A: starved budget → many tiny requests.
      process.env.SPANNERCG_BATCHWRITE_MAX_BYTES = '10'; // clamps to the 4KiB floor
      storeA = await SpannerStore.create(omniGraphConfig(dbA));
      await pushGraphToSpanner({ raw, queries, store: storeA, projectRoot: dir, full: true });

      // Push B: default budget.
      delete process.env.SPANNERCG_BATCHWRITE_MAX_BYTES;
      storeB = await SpannerStore.create(omniGraphConfig(dbB));
      await pushGraphToSpanner({ raw, queries, store: storeB, projectRoot: dir, full: true });
      cg.destroy();

      const a = await storeA.dumpGraphForVerification();
      const b = await storeB.dumpGraphForVerification();
      expect(a.nodes.length).toBeGreaterThan(0);
      expect(a.nodes).toEqual(b.nodes);
      expect(a.edges).toEqual(b.edges);
    } finally {
      if (savedBudget === undefined) delete process.env.SPANNERCG_BATCHWRITE_MAX_BYTES;
      else process.env.SPANNERCG_BATCHWRITE_MAX_BYTES = savedBudget;
      await storeA?.dropDatabase().catch(() => undefined);
      await storeA?.close().catch(() => undefined);
      await storeB?.dropDatabase().catch(() => undefined);
      await storeB?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});

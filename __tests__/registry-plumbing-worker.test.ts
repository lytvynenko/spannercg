/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry phase 0 plumbing against local Omni (SPANNERCG_OMNI_ENDPOINT):
 * the two narrow read-write-transaction capabilities the §4 protocol needs —
 * casMetadata (the fence key) and stampMetadataAtomic (the guarded stamp).
 * Nothing in the product calls these yet; this suite pins their semantics
 * before phase 3 does.
 */
import { it, expect, beforeAll } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';
import { describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
});

describeOmni('registry plumbing: CAS + guarded stamp (Omni)', () => {
  it('fence CAS and guarded stamp enforce epoch semantics', async () => {
    const cfg = omniGraphConfig(`cg-it-plumb-${process.pid % 10000}`);
    const store = await SpannerStore.create(cfg);
    const FENCE = 'writer_epoch:square/okhttp';
    try {
      // Absent key: a claim-time CAS to epoch 1 succeeds.
      expect(await store.casMetadata(FENCE, '1', (cur) => cur === null || Number(cur) < 1)).toBe(true);
      expect(await store.getMetadata(FENCE)).toBe('1');

      // Monotonic advance 1 → 2 succeeds; a zombie's re-CAS to 2 then fails.
      expect(await store.casMetadata(FENCE, '2', (cur) => Number(cur) < 2)).toBe(true);
      expect(await store.casMetadata(FENCE, '2', (cur) => Number(cur) < 2)).toBe(false);
      expect(await store.getMetadata(FENCE)).toBe('2');

      // Racing CAS calls serialize: exactly one of two epoch-3 claimants wins.
      const races = await Promise.all([
        store.casMetadata(FENCE, '3', (cur) => Number(cur) < 3),
        store.casMetadata(FENCE, '3', (cur) => Number(cur) < 3),
      ]);
      expect(races.filter(Boolean)).toHaveLength(1);
      expect(await store.getMetadata(FENCE)).toBe('3');

      // Guarded stamp under the CURRENT epoch: writes land atomically.
      const ok = await store.stampMetadataAtomic(
        { indexed_commit_sha: 'f3a91c07', agg_graph_stats: '{"nodes":1}' },
        { key: FENCE, expect: (cur) => cur === '3' }
      );
      expect(ok).toBe(true);
      expect(await store.getMetadata('indexed_commit_sha')).toBe('f3a91c07');

      // A finishing ZOMBIE (thinks epoch is 2) must write NOTHING.
      const zombie = await store.stampMetadataAtomic(
        { indexed_commit_sha: 'deadbeef', agg_graph_stats: '{"nodes":999}' },
        { key: FENCE, expect: (cur) => cur === '2' }
      );
      expect(zombie).toBe(false);
      expect(await store.getMetadata('indexed_commit_sha')).toBe('f3a91c07'); // unchanged
      expect(await store.getMetadata('agg_graph_stats')).toBe('{"nodes":1}'); // unchanged

      // Unguarded atomic stamp still works (plain batch upsert semantics).
      expect(await store.stampMetadataAtomic({ indexed_at: '123' })).toBe(true);
      expect(await store.getMetadata('indexed_at')).toBe('123');
    } finally {
      await store.dropDatabase().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  }, 120_000);
});

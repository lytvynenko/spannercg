/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Byte-budgeted BatchWrite chunking (the roslyn 237MB-request fix).
 *
 * Spanner rejects any request over 100MiB; the write path used to chunk by
 * group COUNT alone, so 10,000 ~24KB stored-source rows built one ~237MB
 * request and every roslyn push failed with RESOURCE_EXHAUSTED. These tests
 * pin the shared machinery both BatchWrite helpers now budget with:
 * chunkByBudget (count AND bytes) and withByteMeter (per-group size
 * estimation at construction).
 */

import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import {
  chunkByBudget,
  withByteMeter,
  resolveByteBudget,
  estimateUtf8Bytes,
  isRetryableBatchWriteStatus,
  isRetryableSpannerError,
  jitteredBackoffMs,
  runBatchWriteChunkWithRetry,
  SPANNER_REQUEST_HARD_LIMIT,
  type BatchWriteResponseLike,
  type GroupTargetMeta,
} from '../src/db/batch-budget';

const sized = (sizes: number[]): Array<{ size: number }> => sizes.map((size) => ({ size }));
const bySize = (i: { size: number }): number => i.size;

describe('chunkByBudget', () => {
  it('splits by count when bytes are small (unchanged historical behavior)', () => {
    const chunks = chunkByBudget(sized(Array(25).fill(10)), bySize, 10, 1_000_000);
    expect(chunks.map((c) => c.length)).toEqual([10, 10, 5]);
  });

  it('splits by bytes when the budget trips before the count cap', () => {
    // 6 items of 40 bytes each, budget 100: 2 per chunk (80 + 40 > 100).
    const chunks = chunkByBudget(sized(Array(6).fill(40)), bySize, 1000, 100);
    expect(chunks.map((c) => c.length)).toEqual([2, 2, 2]);
  });

  it('whichever cap trips first closes the chunk', () => {
    // Count cap 3, byte budget 100, sizes alternate 10/80: byte cap closes
    // some chunks, count cap others.
    const chunks = chunkByBudget(sized([10, 80, 10, 10, 10, 10, 80]), bySize, 3, 100);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(3);
      expect(c.reduce((n, i) => n + i.size, 0)).toBeLessThanOrEqual(100);
    }
  });

  it('a single item over the budget travels alone (never dropped, never merged)', () => {
    const chunks = chunkByBudget(sized([10, 500, 10]), bySize, 1000, 100);
    expect(chunks.map((c) => c.map(bySize))).toEqual([[10], [500], [10]]);
  });

  it('preserves order and partitions exactly', () => {
    const items = sized([30, 30, 30, 30, 30, 30, 30]);
    const chunks = chunkByBudget(items, bySize, 4, 100);
    expect(chunks.flat()).toEqual(items); // same objects, same order, nothing lost
  });

  it('empty input yields no chunks', () => {
    expect(chunkByBudget([], bySize, 10, 100)).toEqual([]);
  });

  it('the roslyn shape: 10,000 groups of ~24KB stay under the default budget per request', () => {
    const budget = resolveByteBudget({});
    const chunks = chunkByBudget(sized(Array(10_000).fill(24_000)), bySize, 10_000, budget);
    expect(chunks.length).toBeGreaterThan(1); // the old code sent exactly 1 (237MB)
    for (const c of chunks) {
      expect(c.reduce((n, i) => n + i.size, 0)).toBeLessThanOrEqual(budget);
      expect(c.reduce((n, i) => n + i.size, 0)).toBeLessThan(SPANNER_REQUEST_HARD_LIMIT);
    }
    expect(chunks.flat().length).toBe(10_000);
  });
});

describe('withByteMeter', () => {
  it('meters the JSON size of every method call, then delegates with correct `this`', () => {
    const calls: string[] = [];
    const target = {
      label: 'real',
      upsert(table: string, row: Record<string, unknown>): string {
        calls.push(`${table}:${JSON.stringify(row)}`);
        return this.label; // `this` must be the real target
      },
    };
    let bytes = 0;
    const metered = withByteMeter(target, (n) => { bytes += n; });

    const ret = metered.upsert('nodes', { id: 'n1', body: 'x'.repeat(1000) });
    expect(ret).toBe('real');
    expect(calls).toHaveLength(1);
    expect(bytes).toBeGreaterThan(1000);      // dominated by the payload
    expect(bytes).toBeLessThan(1400);         // + JSON syntax + fixed overhead

    const before = bytes;
    metered.upsert('nodes', { id: 'n2', body: 'y'.repeat(2000) });
    expect(bytes - before).toBeGreaterThan(2000);
  });

  it('non-function properties pass through unmetered', () => {
    let bytes = 0;
    const metered = withByteMeter({ n: 42, f: () => 'ok' }, (b) => { bytes += b; });
    expect(metered.n).toBe(42);
    expect(bytes).toBe(0);
    expect(metered.f()).toBe('ok');
    expect(bytes).toBeGreaterThan(0);
  });

  it('forbids non-idempotent .insert() calls at runtime unless allowInsert is true', () => {
    const raw = {
      insert: (_t: string, _r: unknown) => 'inserted',
      upsert: (_t: string, _r: unknown) => 'upserted',
    };
    const guarded = withByteMeter(raw, () => {});
    expect(() => guarded.insert('unresolved_refs', { ref_id: '1' })).toThrow(
      /Non-idempotent MutationGroup\.insert\('unresolved_refs'\) is forbidden/
    );
    expect(guarded.upsert('unresolved_refs', { ref_id: '1' })).toBe('upserted');

    const explicit = withByteMeter(raw, () => {}, { allowInsert: true });
    expect(explicit.insert('repos', { repo_id: 'r' })).toBe('inserted');
  });

  it('measures multi-byte UTF-8 strings in UTF-8 bytes and Buffers by byteLength', () => {
    // 1000 CJK chars = 1000 UTF-16 code units, 3000 UTF-8 bytes.
    const cjk = '漢'.repeat(1000);
    expect(cjk.length).toBe(1000);
    expect(estimateUtf8Bytes(cjk)).toBeGreaterThanOrEqual(3000);

    // 32-byte SHA-256 Buffer should cost ~36 bytes, not ~120+ bytes from JSON [1,2,3,...].
    const hash = Buffer.alloc(32, 0xab);
    expect(estimateUtf8Bytes(hash)).toBe(36);

    // Shared non-cyclic DAG object references must NOT throw 'circular reference',
    // while true cycles must throw.
    const shared = { payload: 'x'.repeat(200) };
    expect(estimateUtf8Bytes([shared, shared])).toBeGreaterThan(400);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => estimateUtf8Bytes(cyc)).toThrow(/circular reference/);
  });

  it('captures { table, key } metadata for single-row, batched, and deleteRows mutations', () => {
    const metas: GroupTargetMeta[] = [];
    const g = withByteMeter(
      {
        upsert: (_t: string, _r: unknown) => {},
        deleteRows: (_t: string, _k: unknown) => {},
      },
      () => {},
      { onMutation: (m) => metas.push(m) },
    );
    g.upsert('unresolved_refs', { ref_id: 'uuid-123' });
    g.upsert('symbol_defs', [
      { repo_id: 'r1', file_path: 'a.go', symbol_hash: Buffer.from('deadbeef01020304', 'hex') },
      { repo_id: 'r1', file_path: 'a.go', symbol_hash: Buffer.from('cafebabe01020304', 'hex') },
    ]);
    g.deleteRows('nodes', ['fn:abc']);
    expect(metas).toEqual([
      { table: 'unresolved_refs', key: 'uuid-123' },
      { table: 'symbol_defs', key: 'r1:a.go:0xdeadbeef01020304 (+1 more)' },
      { table: 'nodes', key: 'fn:abc' },
    ]);
  });
});

describe('isRetryableBatchWriteStatus & isRetryableSpannerError', () => {
  it('classifies numeric gRPC transient codes and rejects message-size 8 and permanent codes', () => {
    for (const code of [4, 8, 10, 13, 14]) {
      expect(isRetryableBatchWriteStatus(code, 'transient failure')).toBe(true);
    }
    expect(
      isRetryableBatchWriteStatus(8, 'RESOURCE_EXHAUSTED: Received message larger than max (120000000 vs. 104857600)')
    ).toBe(false);
    for (const code of [3, 5, 6, 7, 9, 12, 16]) {
      expect(isRetryableBatchWriteStatus(code, 'permanent failure')).toBe(false);
    }
    expect(isRetryableSpannerError(Object.assign(new Error('group failed (code 14)'), { code: 14 }))).toBe(true);
    expect(isRetryableSpannerError(new Error('read ECONNRESET'))).toBe(true);
    // Coded transport errors (e.g. 2 UNKNOWN wrapping Stream removed / ECONNRESET) must also retry:
    expect(isRetryableSpannerError(Object.assign(new Error('2 UNKNOWN: Stream removed'), { code: 2 }))).toBe(true);
    expect(isRetryableSpannerError(Object.assign(new Error('2 UNKNOWN: read ECONNRESET'), { code: 2 }))).toBe(true);
    expect(isRetryableSpannerError(Object.assign(new Error('Row already exists'), { code: 6 }))).toBe(false);
  });
});

function makeStream(
  events: Array<{ type: 'data'; resp: BatchWriteResponseLike } | { type: 'error'; err: unknown } | { type: 'end' }>,
): NodeJS.ReadableStream {
  const ee = new EventEmitter();
  queueMicrotask(() => {
    for (const ev of events) {
      if (ev.type === 'data') ee.emit('data', ev.resp);
      else if (ev.type === 'error') ee.emit('error', ev.err);
      else ee.emit('end');
    }
  });
  return ee as unknown as NodeJS.ReadableStream;
}

describe('runBatchWriteChunkWithRetry', () => {
  it('retries ONLY uncommitted groups after partial OK acks + stream UNAVAILABLE', async () => {
    const groups = [{ id: 'g0' }, { id: 'g1' }, { id: 'g2' }];
    const targets = new Map(groups.map((g) => [g, [{ table: 'nodes', key: g.id }]]));
    const seenCalls: string[][] = [];
    const beforeCalls: number[] = [];

    await runBatchWriteChunkWithRetry({
      label: 'Spanner',
      chunk: groups,
      maxAttempts: 4,
      backoffMs: () => 1,
      beforeAttempt: async () => { beforeCalls.push(seenCalls.length + 1); },
      getGroupTargets: (g) => targets.get(g),
      openStream: (reqGroups) => {
        seenCalls.push(reqGroups.map((g) => g.id));
        if (seenCalls.length === 1) {
          return makeStream([
            { type: 'data', resp: { indexes: [0, 1], status: { code: 0 } } },
            { type: 'error', err: Object.assign(new Error('UNAVAILABLE: channel closed'), { code: 14 }) },
          ]);
        }
        // On attempt 2, reqGroups has length 1 (`g2` at relative index 0).
        return makeStream([
          { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
          { type: 'end' },
        ]);
      },
    });

    expect(seenCalls).toEqual([['g0', 'g1', 'g2'], ['g2']]);
    expect(beforeCalls).toEqual([1, 2]);
  });

  it('detects missing group acknowledgements on clean stream end and resends only missing groups', async () => {
    const groups = [{ id: 'g0' }, { id: 'g1' }, { id: 'g2' }];
    const seenCalls: string[][] = [];

    await runBatchWriteChunkWithRetry({
      label: 'Spanner',
      chunk: groups,
      maxAttempts: 3,
      backoffMs: () => 1,
      openStream: (reqGroups) => {
        seenCalls.push(reqGroups.map((g) => g.id));
        if (seenCalls.length === 1) {
          // Only g0 and g2 acknowledged before clean end!
          return makeStream([
            { type: 'data', resp: { indexes: [0, 2], status: { code: 0 } } },
            { type: 'end' },
          ]);
        }
        return makeStream([
          { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
          { type: 'end' },
        ]);
      },
    });

    expect(seenCalls).toEqual([['g0', 'g1', 'g2'], ['g1']]);
  });

  it('retries per-group retryable status codes (ABORTED=10, UNAVAILABLE=14) on only failed groups', async () => {
    const groups = [{ id: 'g0' }, { id: 'g1' }];
    const seenCalls: string[][] = [];

    await runBatchWriteChunkWithRetry({
      label: 'registry',
      chunk: groups,
      maxAttempts: 4,
      backoffMs: () => 1,
      openStream: (reqGroups) => {
        seenCalls.push(reqGroups.map((g) => g.id));
        if (seenCalls.length === 1) {
          return makeStream([
            { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
            { type: 'data', resp: { indexes: [1], status: { code: 10, message: 'Transaction was aborted' } } },
            { type: 'end' },
          ]);
        }
        return makeStream([
          { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
          { type: 'end' },
        ]);
      },
    });

    expect(seenCalls).toEqual([['g0', 'g1'], ['g1']]);
  });

  it('fails fast on permanent per-group error with exact {table, key} diagnostics across failed groups', async () => {
    const groups = [{ id: 'g0' }, { id: 'g1' }, { id: 'g2' }];
    const targets = new Map< { id: string }, GroupTargetMeta[]>([
      [groups[0]!, [{ table: 'nodes', key: 'fn:ok' }]],
      [groups[1]!, [{ table: 'unresolved_refs', key: 'uuid-bad-1' }]],
      [groups[2]!, [{ table: 'unresolved_refs', key: 'uuid-bad-2' }]],
    ]);
    let attempts = 0;

    await expect(
      runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk: groups,
        maxAttempts: 4,
        backoffMs: () => 1,
        getGroupTargets: (g) => targets.get(g),
        openStream: () => {
          attempts++;
          return makeStream([
            { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
            { type: 'data', resp: { indexes: [1, 2], status: { code: 9, message: 'Interleaved parent missing' } } },
            { type: 'end' },
          ]);
        },
      })
    ).rejects.toThrow(
      /2 group\(s\) failed; code 9; \[group#1 code=9 table=unresolved_refs, key=uuid-bad-1: Interleaved parent missing\]; \[group#2 code=9 table=unresolved_refs, key=uuid-bad-2/
    );
    expect(attempts).toBe(1);
  });

  it('fails fast on oversized-message RESOURCE_EXHAUSTED (code 8) without retrying', async () => {
    let attempts = 0;
    await expect(
      runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk: [{ id: 'huge' }],
        maxAttempts: 4,
        backoffMs: () => 1,
        openStream: () => {
          attempts++;
          return makeStream([
            {
              type: 'error',
              err: Object.assign(
                new Error('8 RESOURCE_EXHAUSTED: Received message larger than max (110000000 vs. 104857600)'),
                { code: 8 },
              ),
            },
          ]);
        },
      })
    ).rejects.toThrow(/Received message larger than max/);
    expect(attempts).toBe(1);
  });

  it('propagates retryableFailed group diagnostics when maxAttempts is exhausted on a stream error', async () => {
    class CustomBackendError extends Error {
      constructor(message: string, readonly code?: number) {
        super(message);
        this.name = 'CustomBackendError';
      }
    }
    const groups = [{ id: 'g0' }, { id: 'g1' }];
    const targets = new Map(groups.map((g) => [g, [{ table: 'nodes', key: g.id }]]));
    let attempts = 0;

    let caught: unknown;
    try {
      await runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk: groups,
        maxAttempts: 2,
        backoffMs: () => 1,
        getGroupTargets: (g) => targets.get(g),
        wrapStreamError: (e) => {
          const code = (e as { code?: number }).code;
          return new CustomBackendError(e instanceof Error ? e.message : String(e), code);
        },
        openStream: () => {
          attempts++;
          if (attempts === 1) {
            return makeStream([
              { type: 'data', resp: { indexes: [0], status: { code: 0 } } },
              { type: 'data', resp: { indexes: [1], status: { code: 10, message: 'Transaction was aborted' } } },
              { type: 'end' },
            ]);
          }
          // Attempt 2: g1 emits retryable code 10 (or relies on prior attempt) then stream errors out.
          return makeStream([
            { type: 'error', err: Object.assign(new Error('14 UNAVAILABLE: Stream removed'), { code: 14 }) },
          ]);
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(attempts).toBe(2);
    expect(caught).toBeInstanceOf(CustomBackendError);
    expect((caught as Error).message).toMatch(/14 UNAVAILABLE: Stream removed/);
    expect((caught as Error).message).toMatch(
      /1 retryable group failure\(s\) before stream termination: \[group#1 code=10 table=nodes, key=g1: Transaction was aborted\]/
    );

    // Same-attempt case: single attempt emits retryable per-group data failure then stream error.
    await expect(
      runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk: groups,
        maxAttempts: 1,
        backoffMs: () => 1,
        getGroupTargets: (g) => targets.get(g),
        openStream: () =>
          makeStream([
            { type: 'data', resp: { indexes: [0], status: { code: 10, message: 'Aborted mid-stream' } } },
            { type: 'error', err: Object.assign(new Error('13 INTERNAL: RST_STREAM'), { code: 13 }) },
          ]),
      })
    ).rejects.toThrow(
      /13 INTERNAL: RST_STREAM \(1 retryable group failure\(s\) before stream termination: \[group#0 code=10 table=nodes, key=g0: Aborted mid-stream\]\)/
    );
  });
});

describe('resolveByteBudget', () => {
  it('defaults to 4MiB and clamps the env override into [4KiB, 16MiB]', () => {
    expect(resolveByteBudget({})).toBe(4 * 1024 * 1024);
    expect(resolveByteBudget({ SPANNERCG_BATCHWRITE_MAX_BYTES: '1048576' })).toBe(1048576);
    expect(resolveByteBudget({ SPANNERCG_BATCHWRITE_MAX_BYTES: '10' })).toBe(4096);
    expect(resolveByteBudget({ SPANNERCG_BATCHWRITE_MAX_BYTES: String(10 * 1024 * 1024 * 1024) })).toBe(16 * 1024 * 1024);
    expect(resolveByteBudget({ SPANNERCG_BATCHWRITE_MAX_BYTES: 'garbage' })).toBe(4 * 1024 * 1024);
  });
});

describe('jitteredBackoffMs', () => {
  it('applies exponential backoff with ±25% uniform jitter and spreads concurrent callers', () => {
    expect(jitteredBackoffMs(1, 1000, 0.25, () => 0)).toBe(750);
    expect(jitteredBackoffMs(1, 1000, 0.25, () => 0.5)).toBe(1000);
    expect(jitteredBackoffMs(1, 1000, 0.25, () => 1)).toBe(1250);
    expect(jitteredBackoffMs(3, 1000, 0.25, () => 0)).toBe(3000);
    expect(jitteredBackoffMs(3, 1000, 0.25, () => 1)).toBe(5000);

    const samples = Array.from({ length: 32 }, () => jitteredBackoffMs(2, 1000, 0.25));
    for (const ms of samples) {
      expect(ms).toBeGreaterThanOrEqual(1500);
      expect(ms).toBeLessThanOrEqual(2500);
    }
    expect(new Set(samples).size).toBeGreaterThan(3);
  });
});

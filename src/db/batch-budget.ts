/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Byte-budgeted request chunking, idempotency enforcement, and subset-retry
 * execution for batch writes.
 *
 * A batch applies each group on its own and has NO replay protection: a client
 * that lost the answer sends the groups again. Therefore:
 *  - `withByteMeter` forbids `.insert()` on every batch group and records
 *    `{ table, key }` for actionable error reporting.
 *  - `runBatchWriteChunkWithRetry` retries ONLY the groups the Worker did not
 *    acknowledge, and names `{ table, key }` when a group fails for good.
 */

/** Largest single group (bytes). The Durable Object has 128 MB for everything,
 *  the request body and its parsed form included. */
export const SPANNER_REQUEST_HARD_LIMIT = 16 * 1024 * 1024;

export interface GroupTargetMeta {
  table: string;
  key: string;
}

export interface BatchWriteResponseLike {
  indexes?: number[];
  status?: {
    code?: number;
    message?: string;
  };
}

/** Resolve the per-request byte budget from the environment, clamped to
 *  [4KiB, 16MiB]. The low floor is a test hook (a tiny budget forces the
 *  many-request path on a small fixture). */
export function resolveByteBudget(env: NodeJS.ProcessEnv = process.env): number {
  const DEFAULT = 4 * 1024 * 1024;
  const raw = env.SPANNERCG_BATCHWRITE_MAX_BYTES;
  if (!raw) return DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT;
  return Math.min(SPANNER_REQUEST_HARD_LIMIT, Math.max(4096, Math.trunc(n)));
}

/**
 * Split `items` into chunks bounded by BOTH `maxItems` and `maxBytes`
 * (estimated via `sizeOf`). Order-preserving, exact partition. A single item
 * whose size exceeds `maxBytes` becomes its own chunk — the caller decides
 * whether such an item is legal (vs. the hard server limit) BEFORE chunking.
 */
export function chunkByBudget<T>(
  items: readonly T[],
  sizeOf: (item: T) => number,
  maxItems: number,
  maxBytes: number,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && (current.length >= maxItems || currentBytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Estimate serialized UTF-8 byte footprint of a mutation argument.
 * Handles `Buffer` / `Uint8Array` directly by `.byteLength` (rather than
 * `JSON.stringify`'s `[1,2,3,...]` expansion) and measures strings in UTF-8
 * bytes via `Buffer.byteLength(s, 'utf8')` (preventing <=3x UTF-16 undercount
 * on multi-byte Unicode text).
 */
export function estimateUtf8Bytes(val: unknown, seen?: Set<object>): number {
  if (val === null || val === undefined) return 4;
  if (typeof val === 'string') return Buffer.byteLength(val, 'utf8') + 2;
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return 8;
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) return val.byteLength + 4;
  if (typeof val !== 'object') return 8;

  const visited = seen ?? new Set<object>();
  if (visited.has(val)) throw new Error('circular reference');
  visited.add(val);
  try {
    if (Array.isArray(val)) {
      let total = 2;
      for (const item of val) total += estimateUtf8Bytes(item, visited) + 1;
      return total;
    }

    let total = 2;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      total += Buffer.byteLength(k, 'utf8') + 3 + estimateUtf8Bytes(v, visited);
    }
    return total;
  } finally {
    visited.delete(val);
  }
}

function previewKeyValue(v: unknown): string {
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex').slice(0, 16)}`;
  if (typeof v === 'string') return v.length > 80 ? `${v.slice(0, 77)}...` : v;
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v).slice(0, 80);
}

function previewRowKey(row: Record<string, unknown>): string {
  if ('id' in row && 'target' in row && 'kind' in row) {
    return `${previewKeyValue(row.id)}->${previewKeyValue(row.target)}(${previewKeyValue(row.kind)})`;
  }
  if ('id' in row) return previewKeyValue(row.id);
  if ('ref_id' in row) return previewKeyValue(row.ref_id);
  if ('path' in row) return previewKeyValue(row.path);
  if ('key' in row) return previewKeyValue(row.key);
  if ('segment' in row && 'name' in row) {
    return `${previewKeyValue(row.segment)}|${previewKeyValue(row.name)}`;
  }
  if ('repo_id' in row && 'file_path' in row) {
    const base = `${previewKeyValue(row.repo_id)}:${previewKeyValue(row.file_path)}`;
    if ('symbol_hash' in row) {
      const suffix = 'edge_kind' in row ? `:${previewKeyValue(row.edge_kind)}` : '';
      return `${base}:${previewKeyValue(row.symbol_hash)}${suffix}`;
    }
    return base;
  }
  const firstKey = Object.keys(row)[0];
  return firstKey ? `${firstKey}=${previewKeyValue(row[firstKey])}` : '<row>';
}

function extractMutationMeta(method: string, args: unknown[]): GroupTargetMeta | null {
  const table = typeof args[0] === 'string' ? args[0] : '';
  if (!table) return null;
  if (method === 'deleteRows') {
    const keys = Array.isArray(args[1]) ? args[1] : [];
    const first = keys[0];
    const keyStr = Array.isArray(first)
      ? `[${first.map(previewKeyValue).join(',')}]`
      : previewKeyValue(first);
    return { table, key: keys.length > 1 ? `${keyStr} (+${keys.length - 1} more)` : keyStr };
  }
  if (method === 'upsert' || method === 'update' || method === 'replace' || method === 'insert') {
    const rows = args[1];
    if (Array.isArray(rows)) {
      if (rows.length === 0) return { table, key: '<0 rows>' };
      const first = rows[0] as Record<string, unknown>;
      const keyStr = first && typeof first === 'object' ? previewRowKey(first) : '<row>';
      return { table, key: rows.length > 1 ? `${keyStr} (+${rows.length - 1} more)` : keyStr };
    }
    if (rows && typeof rows === 'object') {
      return { table, key: previewRowKey(rows as Record<string, unknown>) };
    }
  }
  return null;
}

/**
 * Wrap a mutation-group builder so every method call:
 *  1. Rejects `.insert()` at runtime (unless `opts.allowInsert` is explicitly
 *     true), enforcing the BatchWrite idempotency invariant in one shared place.
 *  2. Measures UTF-8 byte footprint into `onBytes`.
 *  3. Records `{ table, key }` target metadata via `opts.onMutation` so failed
 *     `BatchWriteResponse` indices report the exact table and row key.
 */
export function withByteMeter<T extends object>(
  target: T,
  onBytes: (bytes: number) => void,
  opts?: { allowInsert?: boolean; onMutation?: (meta: GroupTargetMeta) => void },
): T {
  const PER_CALL_OVERHEAD = 64;
  const UNSERIALIZABLE_FALLBACK = 1024;
  return new Proxy(target, {
    get(t, prop, receiver) {
      const orig = Reflect.get(t, prop, receiver);
      if (typeof orig !== 'function') return orig;
      return (...args: unknown[]) => {
        if (prop === 'insert' && !opts?.allowInsert) {
          const table = typeof args[0] === 'string' ? args[0] : 'unknown';
          throw new Error(
            `Non-idempotent MutationGroup.insert('${table}') is forbidden in a batch write ` +
            '(it has no replay protection); use upsert() with a deterministic key instead.'
          );
        }
        let bytes = PER_CALL_OVERHEAD;
        try {
          bytes += estimateUtf8Bytes(args);
        } catch {
          bytes += UNSERIALIZABLE_FALLBACK;
        }
        onBytes(bytes);
        if (opts?.onMutation && typeof prop === 'string') {
          const meta = extractMutationMeta(prop, args);
          if (meta) opts.onMutation(meta);
        }
        return (orig as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
}

const MESSAGE_SIZE_RE = /message larger than max|Sent message larger|Received message larger|exceeds maximum.*size/i;
const TRANSIENT_TRANSPORT_RE = /UNAVAILABLE|Connection dropped|Stream removed|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|RST_STREAM/i;

export function extractNumericGrpcCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as { grpcCode?: unknown; code?: unknown };
  if (typeof rec.grpcCode === 'number' && Number.isFinite(rec.grpcCode)) return rec.grpcCode;
  if (typeof rec.code === 'number' && Number.isFinite(rec.code)) return rec.code;
  return undefined;
}

/**
 * Classify whether a BatchWrite status or RPC error is transient/retryable:
 *  - Never retry oversized-message errors (will fail deterministically).
 *  - Numeric gRPC codes: 4 (DEADLINE_EXCEEDED), 8 (RESOURCE_EXHAUSTED),
 *    10 (ABORTED), 13 (INTERNAL, e.g. HTTP/2 RST_STREAM), 14 (UNAVAILABLE).
 *  - Transport/stream disconnect messages (`ECONNRESET`, `Connection dropped`,
 *    `Stream removed`, etc.), even when wrapped under `2 UNKNOWN`.
 */
export function isRetryableBatchWriteStatus(code: number | undefined, message: string): boolean {
  if (MESSAGE_SIZE_RE.test(message)) return false;
  const codeRetryable =
    code !== undefined && (code === 4 || code === 8 || code === 10 || code === 13 || code === 14);
  return codeRetryable || TRANSIENT_TRANSPORT_RE.test(message);
}

export function isRetryableSpannerError(err: unknown): boolean {
  const code = extractNumericGrpcCode(err);
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return isRetryableBatchWriteStatus(code, msg);
}

/**
 * Exponential backoff (`baseMs * 2^(attempt - 1)`) with uniform random jitter
 * in `[1 - jitterRatio, 1 + jitterRatio]` (default ±25%) so concurrent chunk
 * workers do not retry in lockstep after a transient spike.
 */
export function jitteredBackoffMs(
  attempt: number,
  baseMs = 1000,
  jitterRatio = 0.25,
  randomFn: () => number = Math.random,
): number {
  const exp = baseMs * 2 ** Math.max(0, attempt - 1);
  const factor = 1 - jitterRatio + randomFn() * (2 * jitterRatio);
  return Math.max(1, Math.round(exp * factor));
}

function formatGroupTargets(targets: readonly GroupTargetMeta[] | undefined): string {
  if (!targets || targets.length === 0) return 'table=unknown, key=unknown';
  const first = targets[0]!;
  const extra = targets.length > 1 ? ` (+${targets.length - 1} mutations)` : '';
  return `table=${first.table}, key=${first.key}${extra}`;
}

/**
 * Execute one request-sized chunk of `MutationGroup`s via `batchWriteAtLeastOnce`
 * with subset-only retries, missing-ack detection, and rich `{table, key}`
 * failure diagnostics.
 */
export async function runBatchWriteChunkWithRetry<G extends object>(opts: {
  label: string;
  chunk: readonly G[];
  maxAttempts: number;
  backoffMs: (attempt: number) => number;
  openStream: (groups: G[]) => NodeJS.ReadableStream;
  /** Runs before every attempt, retries included; throwing stops the push. */
  beforeAttempt?: () => Promise<void>;
  wrapStreamError?: (err: unknown) => Error;
  getGroupTargets?: (group: G) => readonly GroupTargetMeta[] | undefined;
}): Promise<void> {
  const {
    label,
    chunk,
    maxAttempts,
    backoffMs,
    openStream,
    beforeAttempt,
    wrapStreamError,
    getGroupTargets,
  } = opts;
  if (chunk.length === 0) return;

  // Indices into `chunk` not yet acknowledged with status.code === 0.
  let remaining: number[] = chunk.map((_, idx) => idx);
  // Most recent retryable per-group failure observed for any still-uncommitted
  // group across attempts, so exhausting maxAttempts on a stream error or
  // truncated stream never loses earlier per-group retryable diagnostics.
  const latestRetryableByOrigIdx = new Map<number, { origIdx: number; code: number; message: string }>();

  const formatFailedSamples = (
    items: ReadonlyArray<{ origIdx: number; code: number; message: string }>,
  ): string =>
    items
      .slice(0, 3)
      .map((f) => {
        const desc = formatGroupTargets(getGroupTargets?.(chunk[f.origIdx]!));
        return `[group#${f.origIdx} code=${f.code} ${desc}: ${f.message}]`;
      })
      .join('; ');

  for (let attempt = 1; ; attempt++) {
    if (beforeAttempt) await beforeAttempt();
    const attemptOrigIndices = remaining;
    const reqGroups = attemptOrigIndices.map((origIdx) => chunk[origIdx]!);

    const ackedRel = new Set<number>();
    const retryableFailed: Array<{ origIdx: number; code: number; message: string }> = [];
    const permanentFailed: Array<{ origIdx: number; code: number; message: string }> = [];
    let streamErr: unknown = null;

    await new Promise<void>((resolve) => {
      const stream = openStream(reqGroups);
      stream.on('data', (resp: BatchWriteResponseLike) => {
        const code = resp.status?.code ?? 0;
        const msg = resp.status?.message ?? 'unknown';
        if (resp.indexes === undefined) {
          // Compatibility with minimal test streams that omit `indexes`:
          if (code === 0) {
            for (let r = 0; r < reqGroups.length; r++) ackedRel.add(r);
          } else {
            const origIdx = attemptOrigIndices[0]!;
            const entry = { origIdx, code, message: msg };
            if (isRetryableBatchWriteStatus(code, msg)) {
              retryableFailed.push(entry);
              latestRetryableByOrigIdx.set(origIdx, entry);
            } else {
              permanentFailed.push(entry);
            }
          }
          return;
        }
        for (const relIdx of resp.indexes) {
          if (typeof relIdx !== 'number' || relIdx < 0 || relIdx >= attemptOrigIndices.length) continue;
          const origIdx = attemptOrigIndices[relIdx]!;
          if (code === 0) {
            ackedRel.add(relIdx);
          } else if (isRetryableBatchWriteStatus(code, msg)) {
            const entry = { origIdx, code, message: msg };
            retryableFailed.push(entry);
            latestRetryableByOrigIdx.set(origIdx, entry);
          } else {
            permanentFailed.push({ origIdx, code, message: msg });
          }
        }
      });
      stream.on('error', (err) => {
        streamErr = wrapStreamError ? wrapStreamError(err) : err;
        resolve();
      });
      stream.on('end', () => resolve());
    });

    // Drop every group acknowledged with status.code === 0 in this attempt so
    // any retry sends ONLY the uncommitted / unacknowledged subset.
    for (const relIdx of ackedRel) {
      latestRetryableByOrigIdx.delete(attemptOrigIndices[relIdx]!);
    }
    remaining = attemptOrigIndices.filter((_, relIdx) => !ackedRel.has(relIdx));

    if (permanentFailed.length > 0) {
      const first = permanentFailed[0]!;
      const err = new Error(
        `${label} batchWrite group failed (${permanentFailed.length} group(s) failed; ` +
        `code ${first.code}; ${formatFailedSamples(permanentFailed)})`
      ) as Error & { code?: number; grpcCode?: number };
      err.code = first.code;
      err.grpcCode = first.code;
      throw err;
    }

    if (streamErr !== null) {
      if (attempt >= maxAttempts || !isRetryableSpannerError(streamErr)) {
        const pendingRetryable =
          retryableFailed.length > 0
            ? retryableFailed
            : [...latestRetryableByOrigIdx.values()];
        if (pendingRetryable.length > 0) {
          const suffix =
            ` (${pendingRetryable.length} retryable group failure(s) before stream termination: ` +
            `${formatFailedSamples(pendingRetryable)})`;
          if (streamErr instanceof Error) {
            streamErr.message = `${streamErr.message}${suffix}`;
            throw streamErr;
          }
          throw new Error(`${String(streamErr)}${suffix}`);
        }
        throw streamErr;
      }
      await new Promise((r) => setTimeout(r, backoffMs(attempt)));
      continue;
    }

    if (remaining.length === 0) {
      return;
    }

    // Either per-group retryable status codes (e.g. ABORTED=10, UNAVAILABLE=14)
    // or clean stream 'end' with missing group acknowledgements: retry `remaining`.
    if (attempt >= maxAttempts) {
      if (retryableFailed.length > 0) {
        const first = retryableFailed[0]!;
        const err = new Error(
          `${label} batchWrite group failed after ${attempt} attempts (${retryableFailed.length} retryable group(s) remaining; ` +
          `code ${first.code}; ${formatFailedSamples(retryableFailed)})`
        ) as Error & { code?: number; grpcCode?: number };
        err.code = first.code;
        err.grpcCode = first.code;
        throw err;
      }
      const missingSamples = remaining.slice(0, 3).map((origIdx) => {
        const desc = formatGroupTargets(getGroupTargets?.(chunk[origIdx]!));
        return `[group#${origIdx} ${desc}]`;
      });
      const priorRetryable = [...latestRetryableByOrigIdx.values()];
      const priorSuffix =
        priorRetryable.length > 0
          ? `; prior retryable group failure(s): ${formatFailedSamples(priorRetryable)}`
          : '';
      const err = new Error(
        `${label} batchWrite incomplete after ${attempt} attempts: ${remaining.length} of ${chunk.length} ` +
        `group(s) received no acknowledgement (${missingSamples.join('; ')}${priorSuffix})`
      );
      throw err;
    }

    await new Promise((r) => setTimeout(r, backoffMs(attempt)));
  }
}

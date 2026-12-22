/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The shared-graph implementation of the async `GraphStore` driver interface:
 * one repository graph in one SQLite database behind the SpannerCG Worker.
 *
 * Design constraints this file answers to:
 * - Every query is a network round trip, so the traversal-facing methods are
 *   the batched ones (`getNodesByIds`, `getEdgesForNodes`) and callers are
 *   expected to use them per BFS level, never per node.
 * - Ordering contract: `getEdgesForNodes` returns each direction ordered
 *   `(node, kind, …)` — the same kind-first order the local SQLite composite
 *   indexes produce. Traversal dedups parallel edges by "first edge per node
 *   wins", so kind order is behavior, not cosmetics (a synthesized
 *   `calls`/heuristic edge must win over a plain `references` edge).
 *   Within `(node, kind)` the tiebreak is the PK (target, line, col) rather
 *   than insertion rowid — deterministic, and no consumer depends on
 *   within-kind order.
 * - `edges.id` is the source node's id; every edge SELECT aliases
 *   `id AS source` so the row shape the mappers see matches the local one.
 * - Search is answered by {@link SearchShim}, a local FTS5 index over the
 *   graph's nodes. The SQL search below serves only when that is unavailable.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import {
  Node,
  Edge,
  NodeKind,
  EdgeKind,
  Language,
  FileRecord,
  SearchOptions,
  SearchResult,
  GraphStats,
  UnresolvedReference,
} from '../types';
import type { GraphStore } from './driver';
import {
  chunkByBudget,
  resolveByteBudget,
  withByteMeter,
  SPANNER_REQUEST_HARD_LIMIT,
  jitteredBackoffMs,
  runBatchWriteChunkWithRetry,
  type GroupTargetMeta,
} from './batch-budget';
import { SpannerBackendError } from '../errors';
import { isLowValueFile } from './queries';
import { SearchShim, ShimNodeRow } from './search-shim';

/**
 * Spanner caps every index key at 8,192 BYTES (table and secondary index
 * alike), and generated/minified code produces identifiers far past that —
 * observed on intellij-community: a 43,013-byte reference_name landed in
 * idx_unresolved_from_name and killed the entire push. Clamp every indexed
 * string at the row-mapping choke point. Deterministic (pure truncation), so
 * sync and fresh index map to identical remote rows; local SQLite keeps the
 * exact value — only the pathological tail is lost remotely, and no real
 * code identifier is anywhere near the budget.
 */
export function clampIndexedString(s: string, maxBytes = 2000): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = s.slice(0, maxBytes); // UTF-16→UTF-8 is ≥1 byte per code unit, so this only overshoots
  while (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const over = Buffer.byteLength(out, 'utf8') - maxBytes;
    out = out.slice(0, -Math.max(1, Math.ceil(over / 4)));
  }
  // Never end on a lone high surrogate (a slice can split a pair).
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}
import { splitIdentifierSegments } from '../search/identifier-segments';
import { kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import type { SpannerConnectionProfile } from './connection-profile';
import { SpannerDatabase, SpannerMutationGroup } from './spanner-client';

/** Coordinates of one project database. */
export interface SpannerStoreOptions extends SpannerConnectionProfile {
  /** Database id, e.g. `cg-myrepo-1a2b3c4d`. */
  database: string;
}

/**
 * The DDL statements for a SpannerCG project database, read from
 * schema.spanner.sql (which copy-assets ships next to this file in dist/).
 * Statements are `;`-separated with `--` line comments stripped.
 */
export function getSpannerSchemaDDL(): string[] {
  const schemaPath = path.join(__dirname, 'schema.spanner.sql');
  const raw = fs.readFileSync(schemaPath, 'utf8');
  const noComments = raw
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return noComments
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Row shapes coming back from the Worker. */
interface SpannerNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: number | null;
  is_async: number | null;
  is_static: number | null;
  is_abstract: number | null;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  file_seq: number;
  updated_at: number;
}

interface SpannerEdgeRow {
  source: string;
  target: string;
  kind: string;
  line: number | null;
  col: number | null;
  provenance: string | null;
  metadata: string | null;
}

interface SpannerFileRow {
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number | null;
  errors: string | null;
}

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Inline an internal numeric knob (limit, offset) into SQL. Never user strings. */
function intLit(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`non-finite SQL integer: ${n}`);
  return String(Math.trunc(n));
}

function rowToNode(row: SpannerNodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'], // null passes through — matches SQLite's mapper
    isExported: row.is_exported === 1,
    isAsync: row.is_async === 1,
    isStatic: row.is_static === 1,
    isAbstract: row.is_abstract === 1,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

function rowToEdge(row: SpannerEdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: (row.provenance ?? undefined) as Edge['provenance'],
  };
}

function rowToFileRecord(row: SpannerFileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count ?? 0,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
    scipDocHash: (row as { scip_doc_hash?: string | null }).scip_doc_hash ?? undefined,
    extractorVersion: (row as { extractor_version?: string | null }).extractor_version ?? undefined,
  };
}

/** Every column of `nodes` but the derived `name_lower`. */
const NODE_COLS =
  'id, kind, name, qualified_name, file_path, language, start_line, end_line, ' +
  'start_column, end_column, docstring, signature, visibility, is_exported, ' +
  'is_async, is_static, is_abstract, decorators, type_parameters, return_type, ' +
  'file_seq, updated_at';

/** Edge projection: `id` IS the source. */
const EDGE_COLS = 'id AS source, target, kind, line, col, provenance, metadata';

export class SpannerStore implements GraphStore {
  /**
   * Set once a closed-subgraph prefetch has overflowed its size cap, so later
   * requests skip a neighbourhood query whose result would be discarded again.
   * Lives here (per-process, per-database) rather than on the per-request
   * batching wrapper; a push reopens the store and resets it.
   */
  closurePrefetchUnprofitable = false;

  /** Per-process monotonic ordering counter for `unresolved_refs.seq`
   *  (`getUnresolvedRefs` orders by `seq, ref_id` for deterministic tie-breaks). */
  private refSeq = 0;

  /** Project-name tokens down-weighted in search ranking (#720) — in-process
   *  state, mirroring QueryBuilder.setProjectNameTokens. */
  private projectNameTokens: Set<string> = new Set();

  /** Graph stats, cached per process — 4 aggregate scans that answer the same
   *  thing between pushes (the graph is immutable then). Promise-typed so
   *  concurrent callers share one in-flight computation; invalidated by every
   *  write, alongside namesCache. Serving processes never write, so for them
   *  this lasts the process lifetime. */
  private statsCache: Promise<GraphStats> | null = null;

  /**
   * In-memory SQLite FTS5 search index over this graph's nodes — EXACT
   * SQLite search parity (see search-shim.ts). Built once per process from
   * one full-nodes fetch, launched in the background by
   * {@link startSearchShim} (called at attach open so it overlaps session
   * startup); every search-family method awaits it and serves from it.
   * Resolves null when disabled (SPANNERCG_NO_SEARCH_SHIM=1) or the build
   * failed — callers then keep the server-side search path. Dropped on every
   * write, like the other immutable-graph caches.
   */
  private searchShimPromise: Promise<SearchShim | null> | null = null;

  /** Kick off the background shim build (idempotent). */
  startSearchShim(): void {
    if (this.searchShimPromise) return;
    if (process.env.SPANNERCG_NO_SEARCH_SHIM === '1') {
      this.searchShimPromise = Promise.resolve(null);
      return;
    }
    this.searchShimPromise = (async (): Promise<SearchShim | null> => {
      try {
        // No size gate: the shim ALWAYS builds, so exact-parity search holds
        // at every scale. Storage tiers by size instead (SearchShim.build):
        // in-memory under 250k symbols, throwaway temp file beyond — flat
        // ~15-40MB RSS either way at large scale. The only paths that skip
        // the shim are SPANNERCG_NO_SEARCH_SHIM=1 and an FTS5-less runtime.
        const [rows, orderRaw] = await Promise.all([
          this.q<ShimNodeRow>(`SELECT ${NODE_COLS} FROM nodes`),
          this.getMetadata('agg_file_order').catch(() => null),
        ]);
        let fileOrder: string[] | null = null;
        if (orderRaw) {
          try { fileOrder = JSON.parse(orderRaw) as string[]; } catch { fileOrder = null; }
        }
        const shim = SearchShim.build(rows, fileOrder);
        shim.setProjectNameTokens(this.projectNameTokens);
        return shim;
      } catch (e) {
        // No FTS5 in this runtime, or the fetch failed — the SQL search
        // still answers every query, just without exact-parity ranking.
        // LOUD on purpose: at large-graph scale the fallback is drastically
        // slower and ranks differently, so a silent downgrade reads as
        // "spannercg is broken" (measured: it turned sub-second explores
        // into multi-minute ones before anyone knew why).
        console.error(
          '[SpannerCG] Search-index build FAILED — falling back to server-side approximate search ' +
          '(slower; ranking may differ from local indexes). Reason: ' +
          (e instanceof Error ? e.message : String(e))
        );
        return null;
      }
    })();
  }

  /** Await the shim, starting it lazily if attach open didn't. */
  private shimQB(): Promise<SearchShim | null> {
    this.startSearchShim();
    return this.searchShimPromise!;
  }

  /** True when the exact-parity search shim is (or becomes) available.
   *  The memory mirror routes its search family through the shim when so —
   *  still fully local, but byte-identical to SQLite instead of FTS-lite. */
  async hasSearchShim(): Promise<boolean> {
    return (await this.shimQB()) !== null;
  }

  private dropSearchShim(): void {
    const p = this.searchShimPromise;
    this.searchShimPromise = null;
    p?.then((s) => s?.close()).catch(() => undefined);
  }

  /** Distinct symbol names, cached for the fuzzy fallback; invalidated by
   *  every write (storeFileBundles / deleteFiles). */
  private namesCache: string[] | null = null;
  /** In-flight guard so concurrent fuzzy fallbacks share ONE scan (the
   *  distinct-name query is expensive and was measured running 4x/request). */
  private namesCacheInFlight: Promise<string[]> | null = null;

  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
    // Late-bind onto an already-built (or in-flight) search shim, so ranking
    // boosts see the same tokens no matter which finished first.
    this.searchShimPromise?.then((s) => s?.setProjectNameTokens(tokens)).catch(() => undefined);
  }

  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  private constructor(private readonly db: SpannerDatabase) {}

  /** Open a store on an EXISTING project database. */
  static open(opts: SpannerStoreOptions): SpannerStore {
    return new SpannerStore(new SpannerDatabase(opts, opts.database));
  }

  /** Create the project database (with the SpannerCG schema) and open a store on it. */
  static async create(opts: SpannerStoreOptions): Promise<SpannerStore> {
    const store = SpannerStore.open(opts);
    await store.db.create(getSpannerSchemaDDL());
    return store;
  }

  /** Drop the underlying database. The remote analog of `removeDatabaseFiles`. */
  async dropDatabase(): Promise<void> {
    await this.db.delete();
  }

  async close(): Promise<void> {
    this.dropSearchShim();
  }

  /** Longest wait for the next piece of an answer (ms), so no read hangs. */
  private static readonly RPC_TIMEOUT_MS = Number(process.env.SPANNERCG_SPANNER_RPC_TIMEOUT_MS ?? 120_000);

  /** Parse a positive-integer env knob. Number()/Math.max silently turn a
   *  typo ('six', '6x') into NaN, and Array.from({length: NaN}) spawns ZERO
   *  workers — for a concurrency knob that means the loop it gates silently
   *  never runs (adversarial review: a no-op deleteFiles followed by a
   *  fingerprint-overwriting push orphans stale rows permanently). */
  private static envConcurrency(name: string, def: number, max = 32): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(1, Math.trunc(n)));
  }

  private async q<T>(sql: string, params?: Record<string, unknown>): Promise<T[]> {
    try {
      const [rows] = await this.db.run({ sql, params, timeoutMs: SpannerStore.RPC_TIMEOUT_MS });
      return rows as T[];
    } catch (err) {
      throw SpannerStore.asBackendError(err);
    }
  }

  /** Streaming counterpart of q(): rows are delivered to `onBatch` in bounded
   *  batches AS THEY ARRIVE instead of buffering the whole result
   *  set. Peak memory is one batch regardless of result size — the
   *  volume-heavy hydrate reads (a mega-repo pull can be hundreds of thousands
   *  of rows) ride this so they never hold the full result as JS objects,
   *  which was both the hydrate RSS spike and a giant GC-pressure source.
   *  Returns per-read stats for the [hydrate-timing] instrumentation:
   *  row count, time to first row (network+server), and cumulative time spent
   *  inside onBatch (client-side processing). */
  private async streamQ<T>(
    sql: string,
    params: Record<string, unknown> | undefined,
    onBatch: (rows: T[]) => void,
    batchSize = 2000,
    timeoutMs = SpannerStore.RPC_TIMEOUT_MS,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let firstRowMs = -1;
      let procMs = 0;
      let count = 0;
      let failed = false;
      let batch: T[] = [];
      const stream = this.db.runStream({ sql, params, timeoutMs });
      const flush = (): boolean => {
        if (batch.length === 0) return true;
        const p0 = Date.now();
        try {
          onBatch(batch);
        } catch (err) {
          failed = true;
          stream.destroy();
          reject(err);
          return false;
        }
        procMs += Date.now() - p0;
        batch = [];
        return true;
      };
      stream.on('data', (row: T) => {
        if (failed) return;
        if (firstRowMs < 0) firstRowMs = Date.now() - t0;
        count++;
        batch.push(row);
        if (batch.length >= batchSize) flush();
      });
      stream.on('error', (err: Error) => {
        if (failed) return;
        failed = true;
        reject(SpannerStore.asBackendError(err));
      });
      stream.on('end', () => {
        if (failed) return;
        if (!flush()) return;
        resolve({ rows: count, firstRowMs: firstRowMs < 0 ? 0 : firstRowMs, procMs });
      });
    });
  }

  /** Stream node rows matching any of `names` (the hydrate candidates read —
   *  the single biggest pull at mega scale). Batches arrive converted. */
  streamNodesByNames(
    names: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (names.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name IN UNNEST(@names)`,
      { names: [...new Set(names)] },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream all node rows of the given files (hydrate oldNodes read). */
  streamNodesByFilePaths(
    paths: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (paths.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path IN UNNEST(@paths)`,
      { paths },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream node rows by id (hydrate incomingSrc / retryFrom / implNodes). */
  streamNodesByIds(
    ids: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id IN UNNEST(@ids)`,
      { ids: [...new Set(ids)] },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream scip-verified override edges sourced from the given node ids (the
   *  hydrate's final, delta-scoped overrides pull). */
  streamVerifiedOverridesBySourceIds(
    ids: string[],
    onBatch: (edges: Edge[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id IN UNNEST(@ids) AND kind = 'overrides' AND provenance = 'scip'`,
      { ids: [...new Set(ids)] },
      (rows) => onBatch(rows.map(rowToEdge)),
    );
  }

  /** Wrap a client failure in the typed error the MCP layer classifies
   *  as success-shaped guidance. Non-Error throwables pass through stringified. */
  private static asBackendError(err: unknown): SpannerBackendError {
    if (err instanceof SpannerBackendError) return err;
    const code = (err as { code?: number }).code;
    const msg = err instanceof Error ? err.message : String(err);
    return new SpannerBackendError(msg, typeof code === 'number' ? code : undefined);
  }

  // --- node lookups ---

  async getNodeById(id: string): Promise<Node | null> {
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id = @id`,
      { id }
    );
    return rows[0] ? rowToNode(rows[0]) : null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id IN UNNEST(@ids)`,
      { ids: [...new Set(ids)] }
    );
    const byId = new Map<string, Node>();
    for (const row of rows) byId.set(row.id, rowToNode(row));
    // Requested-ids iteration order — the cross-layer contract (see the
    // local QueryBuilder.getNodesByIds); UNNEST returns PK order, which
    // differs from SQLite's row order and from the batching memo's.
    for (const id of ids) {
      if (out.has(id)) continue;
      const n = byId.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  /** All node ids — the memory mirror's bulk-load key set (§7). */
  async getAllNodeIds(): Promise<string[]> {
    const rows = await this.q<{ id: string }>('SELECT id FROM nodes');
    return rows.map((r) => r.id);
  }

  async getNodesByFile(filePath: string): Promise<Node[]> {
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path = @p ORDER BY start_line`,
      { p: filePath }
    );
    return rows.map(rowToNode);
  }

  async getNodesByKind(kind: NodeKind): Promise<Node[]> {
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE kind = @k`,
      { k: kind }
    );
    return rows.map(rowToNode);
  }

  async getNodesByName(name: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByName(name);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name = @n`,
      { n: name }
    );
    return rows.map(rowToNode);
  }

  /** Many exact names in ONE query, grouped by name — the batched form of
   *  repeated `getNodesByName` (the per-token symbol resolution pattern). */
  async getNodesByNames(names: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(names.map((n) => [n, shim.qb.getNodesByName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of names) out.set(n, []);
    if (names.length === 0) return out;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name IN UNNEST(@names)`,
      { names: [...new Set(names)] }
    );
    for (const row of rows) out.get(row.name)?.push(rowToNode(row));
    return out;
  }

  /** Many lowercased names in ONE query, grouped by lowercased name. */
  async getNodesByLowerNames(lowerNames: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(lowerNames.map((n) => [n, shim.qb.getNodesByLowerName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of lowerNames) out.set(n, []);
    if (lowerNames.length === 0) return out;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)`,
      { names: [...new Set(lowerNames)] }
    );
    for (const row of rows) out.get(row.name.toLowerCase())?.push(rowToNode(row));
    return out;
  }

  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByNamePrefix(prefix, limit);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name >= @p AND name < @p || char(1114111) ORDER BY name LIMIT ${intLit(limit)}`,
      { p: prefix }
    );
    return rows.map(rowToNode);
  }

  async getNodesByLowerName(lowerName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByLowerName(lowerName);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name_lower = @n`,
      { n: lowerName }
    );
    return rows.map(rowToNode);
  }

  async getNodesByQualifiedNameExact(qualifiedName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByQualifiedNameExact(qualifiedName);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE qualified_name = @q`,
      { q: qualifiedName }
    );
    return rows.map(rowToNode);
  }

  // --- edge lookups ---

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    let sql = `SELECT ${EDGE_COLS} FROM edges WHERE id = @src`;
    const params: Record<string, unknown> = { src: sourceId };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (provenance) {
      sql += ' AND provenance = @prov';
      params.prov = provenance;
    }
    sql += ' ORDER BY kind, target, line_key, col_key';
    const rows = await this.q<SpannerEdgeRow>(sql, params);
    return rows.map(rowToEdge);
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    let sql = `SELECT ${EDGE_COLS} FROM edges WHERE target = @tgt`;
    const params: Record<string, unknown> = { tgt: targetId };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    sql += ' ORDER BY kind, id, line_key, col_key';
    const rows = await this.q<SpannerEdgeRow>(sql, params);
    return rows.map(rowToEdge);
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const params: Record<string, unknown> = { ids: [...nodeIds] };
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      kindFilter = ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }

    const out: Edge[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      const rows = await this.q<SpannerEdgeRow>(
        `SELECT ${EDGE_COLS} FROM edges WHERE id IN UNNEST(@ids)${kindFilter} ` +
          'ORDER BY id, kind, target, line_key, col_key',
        params
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    if (direction === 'incoming' || direction === 'both') {
      const rows = await this.q<SpannerEdgeRow>(
        `SELECT ${EDGE_COLS} FROM edges WHERE target IN UNNEST(@ids)${kindFilter} ` +
          'ORDER BY target, kind, id, line_key, col_key',
        params
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    return out;
  }

  /**
   * A frontier's edges AND the node record of every neighbour those edges
   * reach, in ONE query per direction.
   *
   * BFS is inherently level-sequential, but each level was costing TWO
   * sequential round trips — fetch the adjacency, wait, then fetch the
   * neighbour nodes the adjacency just revealed. The second hop only exists
   * because the client learns the neighbour ids from the first; joining
   * `edges` to `nodes` server-side removes the dependency and halves the
   * round trips on the critical path. Row order matches `getEdgesForNodes`
   * exactly, so the traverser's kind-first "first edge per node wins"
   * contract is preserved.
   */
  async getEdgesAndNeighbors(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<{ edges: Edge[]; nodes: Map<string, Node> }> {
    const edges: Edge[] = [];
    const nodes = new Map<string, Node>();
    if (nodeIds.length === 0) return { edges, nodes };
    const params: Record<string, unknown> = { ids: [...nodeIds] };
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      kindFilter = ' AND e.kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    // `nodes` and `edges` share column names (`id`, `kind`), so the node side
    // is aliased under an `n_` prefix and un-prefixed before mapping — an
    // unaliased join would silently let one table's `kind` overwrite the
    // other's in the row object.
    const nodeColNames = NODE_COLS.split(',').map((c) => c.trim());
    const nodeCols = nodeColNames.map((c) => `n.${c} AS n_${c}`).join(', ');
    const edgeCols = EDGE_COLS.split(',')
      .map((c) => {
        const t = c.trim();
        return t.startsWith('id ') ? 'e.id AS source' : `e.${t}`; // parent key `id` IS the source
      })
      .join(', ');
    const stripPrefix = (row: Record<string, unknown>): SpannerNodeRow => {
      const out: Record<string, unknown> = {};
      for (const c of nodeColNames) out[c] = row[`n_${c}`];
      return out as unknown as SpannerNodeRow;
    };

    const leg = (dir: 'outgoing' | 'incoming') => {
      const [anchor, join, order] =
        dir === 'outgoing'
          ? ['e.id', 'e.target', 'e.id, e.kind, e.target, e.line_key, e.col_key']
          : ['e.target', 'e.id', 'e.target, e.kind, e.id, e.line_key, e.col_key'];
      // LEFT JOIN: an edge whose endpoint has no node row (a dangling target
      // left by a deletion) must still be returned — `getEdgesForNodes`
      // returns it, and the traverser relies on seeing the edge even when it
      // cannot follow it. An inner join would silently drop those.
      return this.q<Record<string, unknown>>(
        `SELECT ${edgeCols}, ${nodeCols} FROM edges e LEFT JOIN nodes n ON n.id = ${join} ` +
          `WHERE ${anchor} IN UNNEST(@ids)${kindFilter} ORDER BY ${order}`,
        params
      );
    };

    const legs =
      direction === 'both'
        ? await Promise.all([leg('outgoing'), leg('incoming')])
        : [await leg(direction)];
    for (const rows of legs) {
      for (const row of rows) {
        edges.push(rowToEdge(row as unknown as SpannerEdgeRow));
        if (row.n_id == null) continue; // dangling endpoint — edge kept, node absent
        const n = rowToNode(stripPrefix(row));
        if (!nodes.has(n.id)) nodes.set(n.id, n);
      }
    }
    return { edges, nodes };
  }

  async findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    let sql =
      `SELECT ${EDGE_COLS} FROM edges ` +
      'WHERE id IN UNNEST(@ids) AND target IN UNNEST(@ids)';
    const params: Record<string, unknown> = { ids: nodeIds };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    sql += ' ORDER BY id, kind, target, line_key, col_key';
    const rows = await this.q<SpannerEdgeRow>(sql, params);
    return rows.map(rowToEdge);
  }

  // --- search ---

  /**
   * QueryBuilder.searchNodes without FTS5: parse field filters → scored text
   * scan → fuzzy (edit-distance) fallback → exact-name supplement →
   * multi-signal rescoring → hard path:/name: filters. The scoring helpers are
   * the modules the local index uses, so only the raw relevance differs.
   */
  async searchNodes(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.searchNodes(query, options);
    const { limit = 100, offset = 0 } = options;

    const parsed = parseQuery(query);
    const kinds =
      parsed.kinds.length > 0
        ? Array.from(new Set([...(options.kinds ?? []), ...parsed.kinds]))
        : options.kinds;
    const languages =
      parsed.languages.length > 0
        ? Array.from(new Set([...(options.languages ?? []), ...parsed.languages]))
        : options.languages;
    const { pathFilters, nameFilters } = parsed;
    const text = parsed.text;

    let results = text
      ? await this.searchNodesByText(text, { kinds, languages, limit, offset })
      : await this.searchAllByFilters({ kinds, languages, limit: limit * 5 });

    if (results.length === 0 && text.length >= 3) {
      results = await this.searchNodesFuzzy(text, { kinds, languages, limit });
    }

    // Exact-name supplement: relevance ranking can bury short exact-match
    // names under compound names; make sure they are always candidates. ONE
    // query for every term (was one per term).
    if (results.length > 0 && query) {
      const existingIds = new Set(results.map((r) => r.node.id));
      const maxScore = Math.max(...results.map((r) => r.score));
      const terms = query.split(/\s+/).filter((t) => t.length >= 2);
      if (terms.length > 0) {
        const sp: Record<string, unknown> = { names: terms.map((t) => t.toLowerCase()) };
        let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)`;
        if (kinds && kinds.length > 0) {
          sql += ' AND kind IN UNNEST(@kinds)';
          sp.kinds = kinds;
        }
        if (languages && languages.length > 0) {
          sql += ' AND language IN UNNEST(@langs)';
          sp.langs = languages;
        }
        const rows = await this.q<SpannerNodeRow>(sql, sp);
        const perTerm = new Map<string, SpannerNodeRow[]>();
        for (const t of terms) perTerm.set(t.toLowerCase(), []);
        for (const row of rows) perTerm.get(row.name.toLowerCase())?.push(row);
        for (const term of terms) {
          for (const row of (perTerm.get(term.toLowerCase()) ?? []).slice(0, 20)) {
            if (!existingIds.has(row.id)) {
              results.push({ node: rowToNode(row), score: maxScore });
              existingIds.add(row.id);
            }
          }
        }
      }
    }

    // Multi-signal rescoring — identical code and helpers to SQLite.
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      results = results.map((r) => ({
        ...r,
        score:
          r.score +
          kindBonus(r.node.kind) +
          scorePathRelevance(r.node.filePath, scoringQuery, this.projectNameTokens) +
          nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((a, b) => b.score - a.score);
      if (results.length > limit) results = results.slice(0, limit);
    }

    if (pathFilters.length > 0) {
      const lowered = pathFilters.map((p) => p.toLowerCase());
      results = results.filter((r) => {
        const fp = r.node.filePath.toLowerCase();
        return lowered.some((p) => fp.includes(p));
      });
    }
    if (nameFilters.length > 0) {
      const lowered = nameFilters.map((n) => n.toLowerCase());
      results = results.filter((r) => {
        const nm = r.node.name.toLowerCase();
        return lowered.some((n) => nm.includes(n));
      });
    }

    return results;
  }

  /**
   * Score every node by where it contains each term: its name first, then the
   * qualified name, then signature and docstring.
   * ponytail: a full table scan, and SQLite LOWER() folds ASCII only; it runs
   * only when the local search index cannot.
   */
  private async searchNodesByText(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { kinds, languages, limit = 100, offset = 0 } = options;
    // Same sanitization as the FTS5 path (#173: `::` splits qualifiers).
    const terms = query
      .toLowerCase()
      .replace(/::/g, ' ')
      .replace(/['"*():^|&]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0 && !/^(and|or|not|near)$/.test(t));
    if (terms.length === 0) return [];
    const params: Record<string, unknown> = { terms: [...new Set(terms)] };
    let filter = '';
    if (kinds && kinds.length > 0) {
      filter += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      filter += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    const rows = await this.q<SpannerNodeRow & { score: number }>(
      `SELECT * FROM (
         SELECT ${NODE_COLS}, SUM(CASE
           WHEN name_lower = term THEN 20
           WHEN instr(name_lower, term) = 1 THEN 15
           WHEN instr(name_lower, term) > 0 THEN 10
           WHEN instr(LOWER(qualified_name), term) > 0 THEN 5
           WHEN instr(LOWER(COALESCE(signature, '') || ' ' || COALESCE(docstring, '')), term) > 0 THEN 1
           ELSE 0 END) AS score
         FROM nodes, (SELECT value AS term FROM json_each(@terms))
         WHERE TRUE${filter}
         GROUP BY id)
       WHERE score > 0
       ORDER BY score DESC, LENGTH(name), id
       LIMIT ${intLit(Math.max(limit * 5, 100))} OFFSET ${intLit(offset)}`,
      params
    );
    return rows.map((row) => ({ node: rowToNode(row), score: row.score }));
  }

  /** `searchNodes` for many queries, keeping the answers apart. */
  async searchNodesMulti(
    queries: string[],
    options: SearchOptions = {}
  ): Promise<Map<string, SearchResult[]>> {
    return new Map(
      await Promise.all(queries.map(async (qy) => [qy, await this.searchNodes(qy, options)] as const))
    );
  }

  /** Filters-only path (`kind:function` with no text). */
  private async searchAllByFilters(options: {
    kinds?: NodeKind[];
    languages?: Language[];
    limit: number;
  }): Promise<SearchResult[]> {
    const { kinds, languages, limit } = options;
    const params: Record<string, unknown> = {};
    let sql = `SELECT ${NODE_COLS} FROM nodes WHERE 1=1`;
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      sql += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    sql += ` ORDER BY name LIMIT ${intLit(limit)}`;
    const rows = await this.q<SpannerNodeRow>(sql, params);
    return rows.map((row) => ({ node: rowToNode(row), score: 1 }));
  }

  /** Fuzzy fallback: bounded edit distance over the distinct name set. */
  private async searchNodesFuzzy(
    text: string,
    options: { kinds?: NodeKind[]; languages?: Language[]; limit: number }
  ): Promise<SearchResult[]> {
    const { kinds, languages, limit } = options;
    const lowered = text.toLowerCase();
    const maxDist = lowered.length <= 4 ? 1 : 2;

    if (this.namesCache === null) {
      if (!this.namesCacheInFlight) {
        this.namesCacheInFlight = this.q<{ name: string }>('SELECT DISTINCT name FROM nodes')
          .then((rows) => {
            const names = rows.map((r) => r.name);
            this.namesCache = names;
            this.namesCacheInFlight = null;
            return names;
          });
      }
      await this.namesCacheInFlight;
    }
    const allNames = this.namesCache ?? [];
    const candidates: Array<{ name: string; dist: number }> = [];
    for (const name of allNames) {
      const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
      if (dist <= maxDist) candidates.push({ name, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    const capped = candidates.slice(0, Math.max(limit * 2, 50));

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const c of capped) {
      if (results.length >= limit) break;
      const params: Record<string, unknown> = { n: c.name };
      let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name = @n`;
      if (kinds && kinds.length > 0) {
        sql += ' AND kind IN UNNEST(@kinds)';
        params.kinds = kinds;
      }
      if (languages && languages.length > 0) {
        sql += ' AND language IN UNNEST(@langs)';
        params.langs = languages;
      }
      sql += ' LIMIT 5';
      const rows = await this.q<SpannerNodeRow>(sql, params);
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        results.push({ node: rowToNode(row), score: 1 / (1 + c.dist) });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  async findNodesByExactName(names: string[], options: SearchOptions = {}): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.findNodesByExactName(names, options);
    if (names.length === 0) return [];
    const { kinds, languages, limit = 50 } = options;
    const lowered = names.map((n) => n.toLowerCase());

    // ONE query for pass 1 (name -> files) and ONE for pass 2 (name -> nodes),
    // instead of two per name. Same co-location boost, same per-name limits.
    const kindFilter = kinds && kinds.length > 0 ? ' AND kind IN UNNEST(@kinds)' : '';
    const langFilter = languages && languages.length > 0 ? ' AND language IN UNNEST(@langs)' : '';
    const params: Record<string, unknown> = { names: [...new Set(lowered)] };
    if (kinds && kinds.length > 0) params.kinds = kinds;
    if (languages && languages.length > 0) params.langs = languages;

    const fileRows = await this.q<{ name_lower: string; file_path: string }>(
      `SELECT DISTINCT name_lower, file_path FROM nodes
       WHERE name_lower IN UNNEST(@names)${kindFilter}`,
      params
    );
    const nameToFiles = new Map<string, Set<string>>();
    for (const n of lowered) nameToFiles.set(n, new Set());
    for (const r of fileRows) nameToFiles.get(r.name_lower)?.add(r.file_path);
    const distinctiveFiles = new Set<string>();
    for (const [, files] of nameToFiles) {
      if (files.size > 0 && files.size < 10) for (const f of files) distinctiveFiles.add(f);
    }

    const nodeRows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes
       WHERE name_lower IN UNNEST(@names)${kindFilter}${langFilter}`,
      params
    );
    const byName = new Map<string, Node[]>();
    for (const n of lowered) byName.set(n, []);
    for (const row of nodeRows) byName.get(row.name.toLowerCase())?.push(rowToNode(row));

    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const allResults: SearchResult[] = [];
    const seenIds = new Set<string>();
    for (const name of names) {
      const nameResults: SearchResult[] = [];
      for (const node of (byName.get(name.toLowerCase()) ?? []).slice(0, Math.max(perNameLimit * 3, 50))) {
        if (seenIds.has(node.id)) continue;
        nameResults.push({ node, score: 1.0 + (distinctiveFiles.has(node.filePath) ? 20 : 0) });
      }
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seenIds.add(r.node.id);
        allResults.push(r);
      }
    }
    allResults.sort((a, b) => b.score - a.score);
    return allResults.slice(0, limit);
  }

  /** `findNodesByNameSubstring` for many substrings in one round trip. */
  async findNodesByNameSubstringMulti(
    substrings: string[],
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<Map<string, SearchResult[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(substrings.map((sub) => [sub, shim.qb.findNodesByNameSubstring(sub, options)]));
    const out = new Map<string, SearchResult[]>();
    for (const sub of substrings) out.set(sub, []);
    if (substrings.length === 0) return out;
    const { kinds, languages, limit = 30, excludePrefix } = options;
    const params: Record<string, unknown> = { terms: [...new Set(substrings.map((sub) => sub.toLowerCase()))] };
    let filter = '';
    if (kinds && kinds.length > 0) {
      filter += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      filter += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    const rows = await this.q<SpannerNodeRow & { term: string }>(
      `SELECT * FROM (
         SELECT term, ${NODE_COLS}, ROW_NUMBER() OVER (PARTITION BY term ORDER BY LENGTH(name), id) AS rank
         FROM nodes, (SELECT value AS term FROM json_each(@terms))
         WHERE instr(name_lower, term) > ${excludePrefix ? 1 : 0}${filter})
       WHERE rank <= ${intLit(limit)}
       ORDER BY term, rank`,
      params
    );
    const byTerm = new Map<string, SearchResult[]>();
    for (const row of rows) {
      const hits = byTerm.get(row.term) ?? [];
      hits.push({ node: rowToNode(row), score: 1.0 });
      byTerm.set(row.term, hits);
    }
    for (const sub of substrings) out.set(sub, byTerm.get(sub.toLowerCase()) ?? []);
    return out;
  }

  async findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<SearchResult[]> {
    return (await this.findNodesByNameSubstringMulti([substring], options)).get(substring)!;
  }

  // --- files ---

  async getFileByPath(filePath: string): Promise<FileRecord | null> {
    const rows = await this.q<SpannerFileRow>(
      'SELECT * FROM files WHERE path = @p',
      { p: filePath }
    );
    return rows[0] ? rowToFileRecord(rows[0]) : null;
  }

  /** Many file records in one round trip (batched `getFileByPath`). */
  async getFilesByPaths(paths: readonly string[]): Promise<Map<string, FileRecord>> {
    const out = new Map<string, FileRecord>();
    if (paths.length === 0) return out;
    const rows = await this.q<SpannerFileRow>(
      'SELECT * FROM files WHERE path IN UNNEST(@paths)',
      { paths: [...new Set(paths)] }
    );
    for (const r of rows) {
      const rec = rowToFileRecord(r);
      out.set(rec.path, rec);
    }
    return out;
  }

  /**
   * Stored source bodies, batched by path (E3 / task #54). Returns only paths
   * that HAVE a stored non-null body — a missing key means "no stored content"
   * (older push, or a file whose content exceeded the store cap). The
   * SourceProvider layer treats absence as "fall back to disk or as-built".
   */
  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (paths.length === 0) return out;
    // JOIN files and require the stored body's content_hash to EQUAL the
    // current files-row hash. A body left behind by an interrupted or
    // best-effort-skipped push (its hash no longer matches the marker) is
    // filtered out — served as ABSENT, never as the file's current source.
    // So a body is either exactly the indexed source or nothing.
    const rows = await this.q<{ path: string; content: string | null }>(
      `SELECT fc.path AS path, fc.content AS content
         FROM file_contents fc JOIN files f ON f.path = fc.path
        WHERE fc.path IN UNNEST(@paths) AND fc.content_hash = f.content_hash`,
      { paths: [...new Set(paths)] }
    );
    for (const r of rows) {
      if (typeof r.content === 'string') out.set(r.path, r.content);
    }
    return out;
  }

  /**
   * Write stored source bodies for the given files (E3 / task #54). One
   * batched write of single-row upserts, mirroring the slab stages. Rows
   * reference `files` (ON DELETE CASCADE), so they MUST be written AFTER
   * the parent `files` rows exist — callers invoke this only post-slab.
   * content_hash is the file's authoritative raw-text hash (identical to the
   * `files` row); never re-hash here.
   */
  async putFileContents(entries: Array<{ path: string; content: string; contentHash: string }>): Promise<void> {
    if (entries.length === 0) return;
    const groups = entries.map((e) =>
      this.group((g) => g.upsert('file_contents', {
        path: e.path,
        content: e.content,
        content_hash: e.contentHash,
      }))
    );
    await this.batchWrite(groups);
  }

  /** LIMIT-1 probe: does the remote graph carry ANY SCIP coverage? Cheap
   *  input to the #37 downgrade guard — never fetch the files table for it. */
  async scipCoverageExists(): Promise<boolean> {
    const rows = await this.q<{ one: number }>(
      "SELECT 1 AS one FROM files WHERE scip_doc_hash IS NOT NULL AND scip_doc_hash != '' LIMIT 1"
    );
    return rows.length > 0;
  }

  /** LIMIT-1 probe: does the remote graph contain ANY node or unresolved-ref
   *  rows? Distinguishes a genuinely empty database from a crash after
   *  Slab 0 Stage 1 (`nodes`/`unresolved_refs` written, `files` still empty). */
  async hasAnyGraphRows(): Promise<boolean> {
    const nodeRows = await this.q<{ one: number }>('SELECT 1 AS one FROM nodes LIMIT 1');
    if (nodeRows.length > 0) return true;
    const refRows = await this.q<{ one: number }>('SELECT 1 AS one FROM unresolved_refs LIMIT 1');
    return refRows.length > 0;
  }

  /** Return the subset of `filePaths` that currently have at least one `nodes`
   *  row (served by `idx_nodes_file_line`'s `file_path` prefix —
   *  never scans `unresolved_refs`). Used by `pushGraphToSpanner` to avoid
   *  sending brand-new or untouched un-receipted files into `deleteFiles`. */
  async filterPathsWithRemoteNodes(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const CHUNK = 1000;
    const found: string[] = [];
    for (let i = 0; i < filePaths.length; i += CHUNK) {
      const paths = filePaths.slice(i, i + CHUNK);
      const rows = await this.q<{ file_path: string }>(
        'SELECT DISTINCT file_path FROM nodes WHERE file_path IN UNNEST(@paths)',
        { paths }
      );
      for (const r of rows) found.push(r.file_path);
    }
    return found;
  }

  async getAllFiles(): Promise<FileRecord[]> {
    const rows = await this.q<SpannerFileRow>('SELECT * FROM files ORDER BY path');
    return rows.map(rowToFileRecord);
  }

  /**
   * Stateless-writer hydration reads (task #25). Each is one batched query
   * scoped to the sync's changed-file set — never the whole graph.
   */

  /** ALL edges INTO any of `paths` (all kinds except contains), with target
   *  name/kind and source file for the #899 reattach snapshot. Deliberately
   *  does NOT exclude sources inside `paths`: the old `source_file_path NOT IN
   *  UNNEST(@paths)` referenced the key set negatively, which forbade splitting
   *  a large key list into concurrent chunks (a chunk-local NOT IN admits
   *  edges between chunks). The hydrate caller filters cross-file client-side
   *  against the FULL affected set instead — same result, and the query stays
   *  single-positive-IN and therefore chunkable. */
  async getIncomingEdgesForFiles(paths: string[]): Promise<Array<Edge & { targetName: string; targetKind: string; sourceFilePath: string }>> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow & { target_name: string; target_kind: string; source_file_path: string }>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
              tgt.name AS target_name, tgt.kind AS target_kind, e.source_file_path
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       WHERE tgt.file_path IN UNNEST(@paths)
         AND e.kind != 'contains'
       ORDER BY e.id, e.target, e.kind`,
      { paths }
    );
    return rows.map((r) => ({
      ...rowToEdge(r),
      targetName: r.target_name,
      targetKind: r.target_kind,
      sourceFilePath: r.source_file_path,
    }));
  }

  /** All node rows of the given files (the changed set's OLD rows, so the
   *  #899 snapshot/delete path behaves exactly like the stateful writer). */
  async getNodesByFilePaths(paths: string[]): Promise<Node[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path IN UNNEST(@paths) ORDER BY id`,
      { paths }
    );
    return rows.map(rowToNode);
  }

  /** All edges SOURCED from nodes of the given files (bundle-shaped read,
   *  for the stateless writer's pre-push dirty-file re-hydration). */
  async getEdgesBySourceFiles(paths: string[]): Promise<Edge[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM edges e JOIN nodes s ON s.id = e.id
       WHERE s.file_path IN UNNEST(@paths)
       ORDER BY e.id, e.target, e.kind`,
      { paths }
    );
    return rows.map(rowToEdge);
  }

  /** implements/extends edges whose TARGET is named one of `baseNames`,
   *  for the sync-scoped bridge re-synthesis family pull. */
  async getImplementsEdgesByTargetNames(baseNames: string[]): Promise<Edge[]> {
    if (baseNames.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM edges e JOIN nodes t ON t.id = e.target
       WHERE e.kind IN ('implements', 'extends') AND t.name IN UNNEST(@names)
       ORDER BY e.id, e.target`,
      { names: baseNames }
    );
    return rows.map(rowToEdge);
  }

  /** contains edges + contained method nodes for a set of class ids.
   *  Projects the node side through the canonical NODE_COLS — a hand-written
   *  column list here previously named columns the Spanner schema doesn't have
   *  (start_col/doc_comment/parent_id), so the query failed the moment a
   *  changed file defined a supertype with remote implementers. Only the
   *  edge's parent key is aliased (e.id AS source); e.kind is not selected, so
   *  the node's own `kind` comes through unaliased for rowToNode. */
  async getMethodsOfClasses(classIds: string[]): Promise<{ edges: Edge[]; methods: Node[] }> {
    if (classIds.length === 0) return { edges: [], methods: [] };
    const nodeColsN = NODE_COLS.split(', ').map((c) => `n.${c}`).join(', ');
    const rows = await this.q<SpannerNodeRow & { source: string; target: string }>(
      `SELECT e.id AS source, e.target, ${nodeColsN}
       FROM edges e JOIN nodes n ON n.id = e.target
       WHERE e.kind = 'contains' AND e.id IN UNNEST(@ids) AND n.kind = 'method'
       ORDER BY e.id, e.target`,
      { ids: classIds }
    );
    const edges: Edge[] = [];
    const methods: Node[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      edges.push({ source: r.source, target: r.target, kind: 'contains' });
      if (!seen.has(r.id)) {
        seen.add(r.id);
        methods.push(rowToNode(r));
      }
    }
    return { edges, methods };
  }

  /** Failed retry-queue rows whose name_tail is in `tails` (the #1240 pull).
   *  `seq` is selected so a chunked caller can restore the global seq order
   *  after merging per-chunk results. */
  async getFailedRefsByTails(tails: string[]): Promise<Array<Record<string, unknown>>> {
    if (tails.length === 0) return [];
    return await this.q<Record<string, unknown>>(
      `SELECT seq, from_node_id, reference_name, reference_kind, line, col, candidates,
              file_path, language, status, name_tail
       FROM unresolved_refs WHERE status = 'failed' AND name_tail IN UNNEST(@tails)
       ORDER BY seq`,
      { tails }
    );
  }

  /** scip-verified override edges SOURCED from the given node ids — the
   *  hydrate pull, scoped to the nodes the scratch actually holds. (The old
   *  repo-wide variant selected every fact in the graph and relied on the
   *  scratch's FK drop to discard the unattached ones; at mega scale that read
   *  grew with total repo size while a delta sync kept only a sliver.)
   *  Chunkable: single positive IN on the edge key's first column. */
  async getVerifiedOverridesBySourceIds(ids: string[]): Promise<Edge[]> {
    if (ids.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id IN UNNEST(@ids) AND kind = 'overrides' AND provenance = 'scip'
       ORDER BY target, id`,
      { ids: [...new Set(ids)] }
    );
    return rows.map(rowToEdge);
  }

  /** Integration-test / debug helper: the whole remote graph as name-based
   *  tuples, deterministically ordered — the golden-oracle comparison shape
   *  (same as the local dump-graph script). Never used on the serving path. */
  async dumpGraphForVerification(): Promise<{ nodes: string[]; edges: string[] }> {
    const nodeRows = await this.q<{ kind: string; name: string; file_path: string; start_line: number; end_line: number }>(
      'SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name'
    );
    const edgeRows = await this.q<{ src: string; tgt: string; kind: string; line: number | null; prov: string }>(
      `SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt,
              e.kind AS kind, e.line AS line, COALESCE(e.provenance, '') AS prov
       FROM edges e JOIN nodes s ON s.id = e.id JOIN nodes t ON t.id = e.target
       ORDER BY src, tgt, kind, line`
    );
    return {
      nodes: nodeRows.map((r) => JSON.stringify(r)),
      edges: edgeRows.map((r) => JSON.stringify(r)),
    };
  }

  async getAllFilePaths(): Promise<string[]> {
    const rows = await this.q<{ path: string }>('SELECT path FROM files ORDER BY path');
    return rows.map((r) => r.path);
  }

  async getDependentFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT src.file_path AS fp
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       JOIN nodes src ON src.id = e.id
       WHERE tgt.file_path = @p
         AND e.kind != 'contains'
         AND src.file_path != @p`,
      { p: filePath }
    );
    return rows.map((r) => r.fp);
  }

  async getDependencyFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT tgt.file_path AS fp
       FROM edges e
       JOIN nodes src ON src.id = e.id
       JOIN nodes tgt ON tgt.id = e.target
       WHERE src.file_path = @p
         AND e.kind != 'contains'
         AND tgt.file_path != @p`,
      { p: filePath }
    );
    return rows.map((r) => r.fp);
  }

  async getNodeNamesByFiles(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const rows = await this.q<{ name: string }>(
      'SELECT DISTINCT name FROM nodes WHERE file_path IN UNNEST(@paths)',
      { paths: filePaths }
    );
    return rows.map((r) => r.name);
  }

  /** Which files contain a node named one of `lowerNames` (lowercased) —
   *  the INVERTED form of per-file name-set loading. The corroboration check
   *  only ever tests the query's ~16 tokens, so fetching (file, token) pairs
   *  is complete AND bounded by tokens, not by candidate-file count — the
   *  per-file form needed a cap, and the cap re-created a 9,788-RPC ladder
   *  on a query whose tokens define thousands of files. Indexed lookup. */
  async getFilesContainingLowerNames(lowerNames: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (lowerNames.length === 0) return out;
    const rows = await this.q<{ file_path: string; name_lower: string }>(
      'SELECT DISTINCT file_path, name_lower FROM nodes WHERE name_lower IN UNNEST(@names)',
      { names: [...new Set(lowerNames)] }
    );
    for (const r of rows) {
      let set = out.get(r.file_path);
      if (!set) out.set(r.file_path, (set = new Set()));
      set.add(r.name_lower);
    }
    return out;
  }

  /** DISTINCT node names per file for MANY files in one query — the batched
   *  form of the per-file name-set loads (tier corroboration was measured
   *  issuing 92 per-file round trips on one vscode explore). */
  async getNodeNamesGroupedByFile(filePaths: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (const p of filePaths) out.set(p, new Set());
    if (filePaths.length === 0) return out;
    const rows = await this.q<{ file_path: string; name: string }>(
      'SELECT DISTINCT file_path, name FROM nodes WHERE file_path IN UNNEST(@paths)',
      { paths: [...new Set(filePaths)] }
    );
    for (const r of rows) out.get(r.file_path)?.add(r.name);
    return out;
  }

  // --- stats / status / analytics ---

  async getStats(): Promise<GraphStats> {
    if (this.statsCache) return this.statsCache;
    const p = this.readAggregate<GraphStats>('agg_graph_stats')
      .then((hit) => (hit !== undefined ? hit : this.computeStats()));
    // Cache only on success — a transient failure must not pin an error for
    // the life of the process.
    this.statsCache = p;
    p.catch(() => {
      if (this.statsCache === p) this.statsCache = null;
    });
    return p;
  }

  /** Push-time precomputed aggregate from project_metadata; `undefined` when
   *  absent (old pushes) or unreadable — callers fall back to the live
   *  aggregate. One tiny indexed read replaces multi-second scans. */
  private async readAggregate<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.getMetadata(key);
      if (raw === null) return undefined;
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private async computeStats(): Promise<GraphStats> {
    // Four independent aggregate scans — issued together; the by-kind scans
    // also cover the totals, and the whole result is cached (see getStats).
    const [counts, nodeKindRows, edgeKindRows, langRows] = await Promise.all([
      this.q<{ node_count: number; edge_count: number; file_count: number }>(
        `SELECT
          (SELECT COUNT(*) FROM nodes) AS node_count,
          (SELECT COUNT(*) FROM edges) AS edge_count,
          (SELECT COUNT(*) FROM files) AS file_count`
      ).then((r) => r[0]),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM nodes GROUP BY kind'),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM edges GROUP BY kind'),
      this.q<{ language: string; count: number }>('SELECT language, COUNT(*) AS count FROM files GROUP BY language'),
    ]);
    const nodesByKind = {} as Record<NodeKind, number>;
    for (const row of nodeKindRows) nodesByKind[row.kind as NodeKind] = row.count;
    const edgesByKind = {} as Record<EdgeKind, number>;
    for (const row of edgeKindRows) edgesByKind[row.kind as EdgeKind] = row.count;
    const filesByLanguage = {} as Record<Language, number>;
    for (const row of langRows) filesByLanguage[row.language as Language] = row.count;
    return {
      nodeCount: counts?.node_count ?? 0,
      edgeCount: counts?.edge_count ?? 0,
      fileCount: counts?.file_count ?? 0,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0, // meaningless for a network backend
      walSizeBytes: 0,
      lastUpdated: Date.now(),
    };
  }

  async getNodeAndEdgeCount(): Promise<{ nodes: number; edges: number }> {
    const [row] = await this.q<{ nodes: number; edges: number }>(
      'SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges'
    );
    return { nodes: row?.nodes ?? 0, edges: row?.edges ?? 0 };
  }

  async getUnresolvedReferencesCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>('SELECT COUNT(*) AS n FROM unresolved_refs');
    return row?.n ?? 0;
  }

  /** The biggest contributors to the known-gaps backlog — which names the
   *  code keeps referencing without a definition in the graph (libc calls,
   *  vanishing macros, test-framework asserts…). Powers the portal's
   *  "top gaps" row so "why is unresolved so high" is answerable at a
   *  glance. Ties break alphabetically so the list is stable across polls. */
  async getTopUnresolvedRefNames(limit = 10): Promise<Array<{ name: string; count: number }>> {
    const rows = await this.q<{ name: string; n: number }>(
      `SELECT reference_name AS name, COUNT(*) AS n FROM unresolved_refs
       GROUP BY reference_name ORDER BY n DESC, name ASC LIMIT ${intLit(limit)}`
    );
    return rows.map((r) => ({ name: r.name, count: r.n }));
  }

  /** How many DISTINCT names make up the backlog — the "occurrences vs unique
   *  symbols" split. valkey: ~19.8k occurrences across ~1.7k names, because a
   *  handful (ASSERT_EQ, assert…) recur thousands of times. */
  async getUnresolvedDistinctCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>(
      'SELECT COUNT(*) AS n FROM (SELECT DISTINCT reference_name FROM unresolved_refs)'
    );
    return row?.n ?? 0;
  }

  /** Edge count by provenance — the status portal's "compiler-verified %"
   *  differentiator. `scip` = compiler-verified, `tree-sitter` = syntactic,
   *  `heuristic` = a synthesizer's bridge. NULL provenance folds into
   *  `tree-sitter` so the split always sums to the edge total. */
  async getEdgeProvenanceCounts(kinds?: EdgeKind[]): Promise<Array<{ provenance: string; count: number }>> {
    const where = kinds && kinds.length > 0 ? 'WHERE kind IN UNNEST(@kinds)' : '';
    return this.q<{ provenance: string; count: number }>(
      `SELECT COALESCE(provenance, 'tree-sitter') AS provenance, COUNT(*) AS count
       FROM edges ${where} GROUP BY COALESCE(provenance, 'tree-sitter') ORDER BY count DESC`,
      where ? { kinds } : undefined
    );
  }

  /** Most-called node ids (calls-edge fan-in) — feeds the dashboard's
   *  repo-aware "e.g. <popular symbol>" search placeholder. */
  async getTopCallTargets(limit = 20): Promise<Array<{ id: string; count: number }>> {
    return this.q<{ id: string; count: number }>(
      `SELECT target AS id, COUNT(*) AS count FROM edges WHERE kind = 'calls'
       GROUP BY target ORDER BY count DESC LIMIT ${intLit(limit)}`
    );
  }

  async getLastIndexedAt(): Promise<number | null> {
    const [row] = await this.q<{ t: number | null }>('SELECT MAX(indexed_at) AS t FROM files');
    return row?.t ?? null;
  }

  /** Per-process cache for the dominant-file aggregate — a full edges scan
   *  (~390ms of explore wall at 100 PU) whose answer is constant between
   *  pushes. Same lifecycle as statsCache: shared in-flight, cleared on
   *  write, dropped on failure. */
  private dominantCache: Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> | null = null;

  async getDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    if (this.dominantCache) return this.dominantCache;
    const p = this.readAggregate<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null>(
      'agg_dominant_file'
    ).then((hit) => (hit !== undefined ? hit : this.computeDominantFile()));
    this.dominantCache = p;
    p.catch(() => {
      if (this.dominantCache === p) this.dominantCache = null;
    });
    return p;
  }

  private async computeDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    const rows = await this.q<{ file_path: string; edge_count: number }>(
      `SELECT n.file_path AS file_path, COUNT(*) AS edge_count
       FROM edges e
       JOIN nodes n ON e.id = n.id
       JOIN nodes m ON e.target = m.id
       WHERE n.file_path = m.file_path
       GROUP BY n.file_path
       ORDER BY edge_count DESC
       LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0 || filtered[0]!.edge_count < 20) return null;
    return {
      filePath: filtered[0]!.file_path,
      edgeCount: filtered[0]!.edge_count,
      nextEdgeCount: filtered[1]?.edge_count ?? 0,
    };
  }

  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    const rows = await this.q<{ file_path: string; cnt: number }>(
      `SELECT file_path, COUNT(*) AS cnt
       FROM nodes
       WHERE kind = 'route'
       GROUP BY file_path
       ORDER BY cnt DESC
       LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0) return null;
    const totalRoutes = filtered.reduce((sum, r) => sum + r.cnt, 0);
    const top = filtered[0]!;
    if (totalRoutes < 3 || top.cnt < 3) return null;
    if (top.cnt / totalRoutes < 0.3) return null;
    return { filePath: top.file_path, routeCount: top.cnt, totalRoutes };
  }

  async getRoutingManifest(limit = 40): Promise<{
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null> {
    const rows = await this.q<{
      url: string;
      handler: string;
      handler_file: string;
      handler_line: number;
      handler_kind: string;
    }>(
      `SELECT
        r.name AS url,
        h.name AS handler,
        h.file_path AS handler_file,
        h.start_line AS handler_line,
        h.kind AS handler_kind
       FROM nodes r
       JOIN edges e ON e.id = r.id
       JOIN nodes h ON e.target = h.id
       WHERE r.kind = 'route'
         AND e.kind IN ('references', 'calls')
         AND h.kind IN ('function', 'method', 'class')
       ORDER BY r.file_path, r.start_line
       LIMIT ${intLit(limit)}`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.handler_file));
    if (filtered.length < 3) return null;
    const fileCounts = new Map<string, number>();
    for (const r of filtered) {
      fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    }
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }
    return {
      entries: filtered.map((r) => ({
        url: r.url,
        handler: r.handler,
        handlerFile: r.handler_file,
        handlerLine: r.handler_line,
        handlerKind: r.handler_kind,
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: filtered.length,
    };
  }

  // --- metadata / segment vocab ---

  async getMetadata(key: string): Promise<string | null> {
    const rows = await this.q<{ value: string }>(
      'SELECT value FROM project_metadata WHERE key = @k',
      { k: key }
    );
    return rows[0]?.value ?? null;
  }

  async setMetadata(key: string, value: string): Promise<void> {
    const g = new SpannerMutationGroup();
    g.upsert('project_metadata', { key, value, updated_at: Date.now() });
    await this.db.commit(g.mutations);
  }

  /**
   * Compare-and-set a metadata key in ONE read-write transaction (registry
   * design §4.1 step 3 — the per-repo fence key). `allow` decides from the
   * current value (null = absent) whether the write may proceed; returns
   * whether it did. The write is refused, and `allow` asked again, if the value
   * changed since it was read — exactly one of two racing calls can win.
   */
  async casMetadata(
    key: string,
    next: string,
    allow: (current: string | null) => boolean
  ): Promise<boolean> {
    return this.db.runTransactionAsync(async (txn) => {
      const [rows] = await txn.run({
        sql: 'SELECT value FROM project_metadata WHERE key = @k',
        params: { k: key },
      });
      if (!allow((rows[0]?.value as string | undefined) ?? null)) return false;
      txn.upsert('project_metadata', { key, value: next, updated_at: Date.now() });
      await txn.commit();
      return true;
    });
  }

  /**
   * Upsert a batch of metadata entries atomically, optionally guarded by a
   * predicate over another key read IN the same transaction (registry
   * design §4.3 rule 3: stampMetadata must not let a finishing zombie
   * overwrite a newer writer's values). Returns false — writing nothing —
   * when the guard rejects.
   */
  async stampMetadataAtomic(
    entries: Record<string, string>,
    guard?: { key: string; expect: (current: string | null) => boolean }
  ): Promise<boolean> {
    return this.db.runTransactionAsync(async (txn) => {
      if (guard) {
        const [rows] = await txn.run({
          sql: 'SELECT value FROM project_metadata WHERE key = @k',
          params: { k: guard.key },
        });
        if (!guard.expect((rows[0]?.value as string | undefined) ?? null)) return false;
      }
      const now = Date.now();
      txn.upsert(
        'project_metadata',
        Object.entries(entries).map(([key, value]) => ({ key, value, updated_at: now }))
      );
      await txn.commit();
      return true;
    });
  }

  async getSegmentNameCounts(segments: string[]): Promise<Map<string, number>> {
    if (segments.length === 0) return new Map();
    const rows = await this.q<{ segment: string; n: number }>(
      `SELECT segment, COUNT(*) AS n FROM name_segment_vocab
       WHERE segment IN UNNEST(@segs) GROUP BY segment`,
      { segs: segments }
    );
    return new Map(rows.map((r) => [r.segment, r.n]));
  }

  async getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number
  ): Promise<Array<{ name: string; matches: number }>> {
    if (variants.length === 0) return [];
    // Fold variants back to their original word inside SQL, same as SQLite
    // (#1146) — via a join instead of a CASE ladder.
    const rows = await this.q<{ name: string; matches: number }>(
      `SELECT v.name, COUNT(DISTINCT m.word) AS matches
       FROM name_segment_vocab v
       JOIN (SELECT json_extract(value, '$.segment') AS segment, json_extract(value, '$.word') AS word
             FROM json_each(@pairs)) m ON v.segment = m.segment
       GROUP BY v.name
       HAVING matches >= ${intLit(minWords)}
       ORDER BY matches DESC, LENGTH(v.name) ASC
       LIMIT ${intLit(limit)}`,
      { pairs: variants }
    );
    return rows;
  }

  async getNamesForSegment(segment: string, limit: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      `SELECT name FROM name_segment_vocab WHERE segment = @s ORDER BY LENGTH(name) ASC LIMIT ${intLit(limit)}`,
      { s: segment }
    );
    return rows.map((r) => r.name);
  }

  async getDistinctNodeNames(limit: number, offset: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      `SELECT DISTINCT name FROM nodes WHERE kind NOT IN ('file', 'import')
       ORDER BY name LIMIT ${intLit(limit)} OFFSET ${intLit(offset)}`
    );
    return rows.map((r) => r.name);
  }

  // ===========================================================================
  // Write path
  // ===========================================================================

  /**
   * Apply mutation groups via `batchWriteAtLeastOnce`, chunked by group count
   * and UTF-8 byte budget. Groups are deliberately SMALL (single-row) — a group
   * is only the unit of atomicity and retry, and the server batches internally,
   * so tiny groups cost nothing while giving the finest-grained partial-failure
   * reporting. `withByteMeter` enforces at runtime that every group uses only
   * idempotent mutations (no `.insert()`), and `runBatchWriteChunkWithRetry`
   * tracks `BatchWriteResponse.indexes` so retries resend ONLY uncommitted /
   * unacknowledged groups.
   */
  private async batchWrite(groups: SpannerMutationGroup[]): Promise<void> {
    // Single-row groups, batched up to ~10K per request: a BatchWrite request
    // amortizes per-RPC cost across thousands of tiny atomic units. 500 was
    // 20x below the practical per-request budget and made large pushes
    // RPC-bound. Env-tunable for throughput experiments per backend.
    const GROUPS_PER_REQUEST = Number(process.env.SPANNERCG_BATCHWRITE_GROUPS ?? 10000);
    // Transient failures (codes 4/8/10/13/14, excluding message-size 8, plus
    // dropped connections) retry only the uncommitted subset of each chunk.
    const MAX_ATTEMPTS = 4;
    const sendChunk = (chunk: SpannerMutationGroup[]): Promise<void> =>
      runBatchWriteChunkWithRetry({
        label: 'Graph',
        chunk,
        maxAttempts: MAX_ATTEMPTS,
        backoffMs: (attempt) => jitteredBackoffMs(attempt),
        openStream: (reqGroups) => this.db.batchWriteAtLeastOnce(reqGroups),
        wrapStreamError: (e) => SpannerStore.asBackendError(e),
        getGroupTargets: (g) => this.groupTargets.get(g),
      });
    // Concurrent in-flight requests WITHIN this call: groups are independent
    // atomic units using idempotent mutations (`upsert`/`deleteRows`/`update`),
    // so parallel chunks cannot interleave into wrong state — and callers
    // already sequence dependent stages (nodes→edges→files) across separate
    // batchWrite calls. The database applies them one at a time; overlap only
    // hides the network and serialization time.
    const CONCURRENCY = SpannerStore.envConcurrency('SPANNERCG_BATCHWRITE_CONCURRENCY', 4);
    // Requests are bounded by BYTES as well as by group count: count alone says
    // nothing about size once source bodies are stored. A group with no recorded
    // size charges a conservative default.
    const MAX_BYTES = resolveByteBudget();
    const sizeOf = (g: SpannerMutationGroup): number => this.groupBytes.get(g) ?? 1024;
    for (const g of groups) {
      const est = sizeOf(g);
      if (est > SPANNER_REQUEST_HARD_LIMIT * 0.95) {
        throw new Error(
          `A single row group is ~${Math.round(est / 1024 / 1024)}MB, too large for one request. Please report it.`
        );
      }
    }
    const chunks = chunkByBudget(groups, sizeOf, GROUPS_PER_REQUEST, MAX_BYTES);
    let next = 0;
    let firstError: unknown = null;
    const worker = async (): Promise<void> => {
      while (firstError === null) {
        const mine = next++;
        if (mine >= chunks.length) return;
        try {
          await sendChunk(chunks[mine]!);
        } catch (e) {
          if (firstError === null) firstError = e;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length || 1) }, () => worker()));
    if (firstError !== null) throw firstError;
  }

  /** Per-group serialized-size estimates and `{ table, key }` target metadata,
   *  recorded as groups are built. WeakMap so group lifetime is unchanged. */
  private groupBytes = new WeakMap<SpannerMutationGroup, number>();
  private groupTargets = new WeakMap<SpannerMutationGroup, GroupTargetMeta[]>();

  private group(build: (g: SpannerMutationGroup) => void): SpannerMutationGroup {
    const g = new SpannerMutationGroup();
    let bytes = 0;
    const targets: GroupTargetMeta[] = [];
    build(withByteMeter(g, (n) => { bytes += n; }, { onMutation: (m) => targets.push(m) }));
    this.groupBytes.set(g, bytes);
    this.groupTargets.set(g, targets);
    return g;
  }

  private static nodeToRow(node: Node, fileSeq: number): Record<string, unknown> {
    const name = clampIndexedString(node.name);
    return {
      id: node.id,
      kind: node.kind,
      name,
      name_lower: name.toLowerCase(),
      qualified_name: clampIndexedString(node.qualifiedName, 4000),
      file_path: clampIndexedString(node.filePath),
      language: node.language,
      start_line: Math.trunc(node.startLine),
      end_line: Math.trunc(node.endLine),
      start_column: Math.trunc(node.startColumn),
      end_column: Math.trunc(node.endColumn),
      // A row may hold 8 MB.
      docstring: node.docstring ? clampIndexedString(node.docstring, 1_000_000) : null,
      signature: node.signature ? clampIndexedString(node.signature, 1_000_000) : null,
      visibility: node.visibility ?? null,
      is_exported: node.isExported === true,
      is_async: node.isAsync === true,
      is_static: node.isStatic === true,
      is_abstract: node.isAbstract === true,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      type_parameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      return_type: node.returnType ?? null,
      file_seq: fileSeq,
      updated_at: Math.trunc(node.updatedAt ?? Date.now()),
    };
  }

  /**
   * Vocab rows for one node — the (segment → name) pairs prose search looks
   * up. The name must go through the SAME clamp nodeToRow applies: clamping
   * before splitting keeps every vocab row pointing at the name as remotely
   * stored (valkey's valkeymodule.h has a macro-collapsed 21,838-byte
   * "function" name).
   */
  static vocabRowsForNode(node: Pick<Node, 'name' | 'kind'>): Array<{ segment: string; name: string }> {
    if (node.kind === 'file' || node.kind === 'import') return [];
    const name = clampIndexedString(node.name);
    return splitIdentifierSegments(name).map((segment) => ({ segment, name }));
  }

  private static edgeToRow(edge: Edge, sourceFilePath?: string): Record<string, unknown> {
    const sfp = sourceFilePath ?? edge.sourceFilePath;
    if (!sfp) {
      // NOT NULL column: every writer must know the source's file. Bundles
      // pass their own file path; restored fan-in edges carry it from the
      // local join. Failing loudly beats writing a lie.
      throw new Error(`edge ${edge.source}→${edge.target} (${edge.kind}) has no source file path`);
    }
    return {
      id: edge.source,
      target: edge.target,
      kind: edge.kind,
      line_key: Math.trunc(edge.line ?? -1),
      col_key: Math.trunc(edge.column ?? -1),
      line: edge.line == null ? null : Math.trunc(edge.line),
      col: edge.column == null ? null : Math.trunc(edge.column),
      provenance: edge.provenance ?? null,
      metadata: edge.metadata ? JSON.stringify(edge.metadata) : null,
      source_file_path: sfp,
    };
  }

  private static edgeIdentity(edge: Edge): string {
    return `${edge.source}|${edge.target}|${edge.kind}|${edge.line ?? -1}|${edge.column ?? -1}`;
  }

  /**
   * Deterministic 36-char UUIDv8-shaped key for an `unresolved_refs` row.
   * Computed over unclamped `(filePath, fromNodeId, referenceName, referenceKind,
   * line, col, dupOrdinal)` so:
   *  1. Replaying a `MutationGroup` or re-pushing an un-receipted file after
   *     a Stage-1 crash hits the exact same PK via `upsert()` (zero
   *     `ALREADY_EXISTS` and zero duplicate rows).
   *  2. Distinct exact-duplicate unresolved refs within the same file bundle
   *     receive monotonically increasing `dupOrdinal` (`0, 1, ...`), keeping
   *     local SQLite and remote Spanner row counts 1:1 without schema changes.
   */
  static deterministicRefId(ref: UnresolvedReference, dupOrdinal = 0): string {
    const d = createHash('sha256')
      .update(ref.filePath ?? '').update('\0')
      .update(ref.fromNodeId).update('\0')
      .update(ref.referenceName).update('\0')
      .update(ref.referenceKind).update('\0')
      .update(String(Math.trunc(ref.line))).update('\0')
      .update(String(Math.trunc(ref.column))).update('\0')
      .update(String(dupOrdinal))
      .digest();
    // Stamp RFC 9562 version 8 (custom deterministic) + variant 10xx bits.
    d[6] = (d[6]! & 0x0f) | 0x80;
    d[8] = (d[8]! & 0x3f) | 0x80;
    const hex = d.subarray(0, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  private refToRow(ref: UnresolvedReference, dupOrdinal = 0): Record<string, unknown> {
    return {
      ref_id: SpannerStore.deterministicRefId(ref, dupOrdinal),
      seq: this.refSeq++,
      from_node_id: ref.fromNodeId,
      reference_name: clampIndexedString(ref.referenceName),
      reference_kind: ref.referenceKind,
      line: Math.trunc(ref.line),
      col: Math.trunc(ref.column),
      candidates: ref.candidates ? JSON.stringify(ref.candidates) : null,
      file_path: clampIndexedString(ref.filePath ?? ''),
      language: ref.language ?? 'unknown',
      // Preserve retry-queue state when present (stateless writer, task #25):
      // a parked-as-failed ref must round-trip through Spanner with its tail,
      // or the #1240 second-chance retry dies with the local database.
      status: (ref as { status?: string }).status ?? 'pending',
      name_tail: clampIndexedString((ref as { nameTail?: string }).nameTail ?? ''),
    };
  }

  /**
   * Store extraction output for a batch of files — the remote equivalent of
   * per-file `storeFileBundle` transactions, as a THREE-STAGE flush (an edge's
   * source node must exist when the edge is written):
   *   1. node rows + unresolved refs + segment vocab
   *   2. edge rows (only after every stage-1 group landed)
   *   3. `files` rows (only after stage 2) — a crash between stages leaves
   *      orphan rows but no `files` row, so the file re-indexes and
   *      idempotent `upsert` + pre-push cleanup heals everything.
   *
   * A bundle's `edges` are the edges its file OWNS (source node lives in the
   * file). `file_seq` stamps extraction order per file — the remote
   * replacement for rowid ordering.
   */
  async storeFileBundles(
    bundles: Array<{ nodes: Node[]; edges: Edge[]; refs: UnresolvedReference[]; file: FileRecord }>
  ): Promise<void> {
    if (bundles.length === 0) return;
    this.namesCache = null;
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();

    // --- stage 1: nodes + refs + vocab ---
    const stage1: SpannerMutationGroup[] = [];
    const vocabSeen = new Set<string>();
    const refTupleCounts = new Map<string, number>();
    for (const bundle of bundles) {
      bundle.nodes.forEach((node, i) => {
        stage1.push(this.group((g) => g.upsert('nodes', SpannerStore.nodeToRow(node, i))));
        for (const row of SpannerStore.vocabRowsForNode(node)) {
          const key = `${row.segment}|${row.name}`;
          if (vocabSeen.has(key)) continue;
          vocabSeen.add(key);
          stage1.push(this.group((g) => g.upsert('name_segment_vocab', row)));
        }
      });
      for (const ref of bundle.refs) {
        const sig =
          `${ref.filePath ?? ''}\0${ref.fromNodeId}\0${ref.referenceName}\0` +
          `${ref.referenceKind}\0${Math.trunc(ref.line)}\0${Math.trunc(ref.column)}`;
        const dupOrdinal = refTupleCounts.get(sig) ?? 0;
        refTupleCounts.set(sig, dupOrdinal + 1);
        stage1.push(this.group((g) => g.upsert('unresolved_refs', this.refToRow(ref, dupOrdinal))));
      }
    }
    await this.batchWrite(stage1);

    // --- stage 2: edges (dedup on the identity PK first — SQLite's
    // INSERT OR IGNORE via idx_edges_identity, done client-side) ---
    const stage2: SpannerMutationGroup[] = [];
    const seenEdge = new Set<string>();
    for (const bundle of bundles) {
      for (const edge of bundle.edges) {
        const key = SpannerStore.edgeIdentity(edge);
        if (seenEdge.has(key)) continue;
        seenEdge.add(key);
        stage2.push(this.group((g) => g.upsert('edges', SpannerStore.edgeToRow(edge, bundle.file.path))));
      }
    }
    await this.batchWrite(stage2);

    // --- stage 3: files ---
    const stage3 = bundles.map((bundle) =>
      this.group((g) =>
        g.upsert('files', {
          path: bundle.file.path,
          content_hash: bundle.file.contentHash,
          language: bundle.file.language,
          size: Math.trunc(bundle.file.size),
          modified_at: Math.trunc(bundle.file.modifiedAt),
          indexed_at: Math.trunc(bundle.file.indexedAt),
          node_count: Math.trunc(bundle.file.nodeCount ?? bundle.nodes.length),
          errors: bundle.file.errors ? JSON.stringify(bundle.file.errors) : null,
          scip_doc_hash: bundle.file.scipDocHash ?? null,
          extractor_version: bundle.file.extractorVersion ?? null,
        })
      )
    );
    await this.batchWrite(stage3);
  }

  /**
   * Remove files and every row hanging off them — the remote
   * delete-by-file. Outgoing edges cascade with their source nodes; INCOMING cross-file edges into the
   * deleted nodes are collected and deleted explicitly FIRST, so no dangling
   * edge ever points at a missing node. Refs and file rows go by key range.
   */
  async deleteFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    this.namesCache = null;
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();
    // Bounded requests throughout. Per-chunk deletes are idempotent, so a death
    // converges on retry regardless of which subset of chunks completed — a
    // finished chunk's files are simply
    // un-receipted and re-push later; an interrupted chunk's marker rows
    // survive (marker-last below) and re-enter it into toDelete.
    // An incoming edge whose doomed SOURCE lives in another chunk gets an
    // explicit delete here AND dies with its node there: also idempotent.
    const PATH_CHUNK = 500;
    const ID_CHUNK = 5000;

    const chunks: string[][] = [];
    for (let i = 0; i < filePaths.length; i += PATH_CHUNK) {
      chunks.push(filePaths.slice(i, i + PATH_CHUNK));
    }

    const deleteChunk = async (paths: string[]): Promise<void> => {
      const nodeRows = await this.q<{ id: string }>(
        'SELECT id FROM nodes WHERE file_path IN UNNEST(@paths)',
        { paths }
      );
      const nodeIds = nodeRows.map((r) => r.id);
      const deleted = new Set(nodeIds);

      if (nodeIds.length > 0) {
        // Incoming edges into the doomed nodes from SURVIVING sources — the
        // cascade only covers edges whose SOURCE dies. Under concurrent
        // chunks the source may die in a PARALLEL chunk between our read and
        // this delete; deleting an already-cascaded edge row is a legal
        // no-op, so either interleaving converges.
        for (let j = 0; j < nodeIds.length; j += ID_CHUNK) {
          const ids = nodeIds.slice(j, j + ID_CHUNK);
          const incoming = await this.q<{
            id: string;
            target: string;
            kind: string;
            line_key: number;
            col_key: number;
          }>(
            'SELECT id, target, kind, line_key, col_key FROM edges WHERE target IN UNNEST(@ids)',
            { ids }
          );
          const crossFile = incoming.filter((e) => !deleted.has(e.id));
          if (crossFile.length > 0) {
            await this.batchWrite(
              crossFile.map((e) =>
                this.group((g) =>
                  g.deleteRows('edges', [[e.id, e.target, e.kind, e.line_key, e.col_key]])
                )
              )
            );
          }
        }
      }

      // Served directly by `idx_unresolved_file_path` in schema.spanner.sql
      // without scanning all `unresolved_refs` rows or filtering client-side.
      const refIds = (
        await this.q<{ ref_id: string }>(
          'SELECT ref_id FROM unresolved_refs WHERE file_path IN UNNEST(@paths)',
          { paths }
        )
      ).map((r) => r.ref_id);

      // Data rows first, files marker rows in a SEPARATE request afterwards
      // (marker-last). BatchWrite groups commit independently and unordered,
      // so a single request could land a file's marker delete before its
      // node deletes; a kill in that window would leave stale nodes with no
      // files row — the re-diff would then classify the file as fresh
      // (nothing to delete) and the stale nodes would linger forever.
      // Marker-last means a kill always leaves the marker behind, the
      // fingerprint mismatch re-enters the file into toDelete, and this
      // chunk re-runs to convergence. (The historical caveat here — files
      // selected by --force-full carrying marker fingerprints EQUAL to local,
      // unreachable by a plain-push retry — died with the flag: rebuilds are
      // now drop-repo + index, where every delete happens database-wide and
      // the re-index starts from an empty remote.)
      const dataStage: SpannerMutationGroup[] = [
        ...nodeIds.map((id) => this.group((g) => g.deleteRows('nodes', [id]))),
        ...refIds.map((id) => this.group((g) => g.deleteRows('unresolved_refs', [id]))),
      ];
      if (dataStage.length > 0) await this.batchWrite(dataStage);
      await this.batchWrite(paths.map((p) => this.group((g) => g.deleteRows('files', [p]))));
    };
    // Chunks run CONCURRENTLY (bounded pool): they are independent by
    // construction — nodes/refs/files rows partition by file path, so the
    // only rows two chunks can both touch are cross-chunk edges, and those
    // deletes are idempotent (see above).
    const CONCURRENCY = SpannerStore.envConcurrency('SPANNERCG_DELETE_CONCURRENCY', 4);
    // In-flight visibility for migration-scale deletes: persistent per-10%
    // lines as chunks COMPLETE, quiet for ordinary incremental tiers.
    const progressStep = filePaths.length >= 5000 ? Math.max(1, Math.floor(filePaths.length / 10)) : 0;
    let filesDone = 0;
    let nextProgress = progressStep;
    let next = 0;
    let firstError: unknown = null;
    const worker = async (): Promise<void> => {
      while (firstError === null) {
        const mine = next++;
        if (mine >= chunks.length) return;
        try {
          await deleteChunk(chunks[mine]!);
        } catch (e) {
          if (firstError === null) firstError = e;
          return;
        }
        filesDone += chunks[mine]!.length;
        if (progressStep && filesDone >= nextProgress && filesDone < filePaths.length) {
          console.log(`Push: ${filesDone}/${filePaths.length} stale files deleted`);
          while (nextProgress <= filesDone) nextProgress += progressStep;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length || 1) }, () => worker()));
    if (firstError !== null) throw firstError;
  }

  /**
   * Persist resolved edges (the resolution pass's output). Upsert on
   * the identity PK = SQLite's `INSERT OR IGNORE` against
   * idx_edges_identity. Returns how many DISTINCT edges were written.
   */
  async insertEdges(edges: Edge[]): Promise<number> {
    if (edges.length === 0) return 0;
    const groups: SpannerMutationGroup[] = [];
    const seen = new Set<string>();
    for (const edge of edges) {
      const key = SpannerStore.edgeIdentity(edge);
      if (seen.has(key)) continue;
      seen.add(key);
      groups.push(this.group((g) => g.upsert('edges', SpannerStore.edgeToRow(edge))));
    }
    await this.batchWrite(groups);
    return seen.size;
  }

  /** Read unresolved refs in `(seq, ref_id)` order. Pass `afterRefId` alongside
   *  `afterSeq` for exact composite keyset pagination when `seq` ties exist
   *  across multiple writer processes (`refSeq` restarts at 0 per process). */
  async getUnresolvedRefs(
    afterSeq = -1,
    limit = 1000,
    afterRefId?: string
  ): Promise<Array<UnresolvedReference & { refId: string; seq: number }>> {
    const cursorPred =
      afterRefId !== undefined
        ? `(seq > ${intLit(afterSeq)} OR (seq = ${intLit(afterSeq)} AND ref_id > @afterRefId))`
        : `seq > ${intLit(afterSeq)}`;
    const rows = await this.q<{
      ref_id: string;
      seq: number;
      from_node_id: string;
      reference_name: string;
      reference_kind: string;
      line: number;
      col: number;
      candidates: string | null;
      file_path: string;
      language: string;
    }>(
      `SELECT ref_id, seq, from_node_id, reference_name, reference_kind, line, col,
              candidates, file_path, language
       FROM unresolved_refs
       WHERE status = 'pending' AND ${cursorPred}
       ORDER BY seq, ref_id LIMIT ${intLit(limit)}`,
      afterRefId !== undefined ? { afterRefId } : undefined
    );
    return rows.map((r) => ({
      refId: r.ref_id,
      seq: r.seq,
      fromNodeId: r.from_node_id,
      referenceName: r.reference_name,
      referenceKind: r.reference_kind as UnresolvedReference['referenceKind'],
      line: r.line,
      column: r.col,
      candidates: r.candidates ? (JSON.parse(r.candidates) as string[]) : undefined,
      filePath: r.file_path,
      language: r.language as Language,
    }));
  }

  // ===========================================================================
  // Server-side graph queries for the remote-attach serving path
  // ===========================================================================

  /**
   * The nodes within two edges of `ids`, following edges either way, `ids`
   * included: what the client's `both`-direction BFS reaches, in one round trip.
   */
  async gqlNeighborhoodIdsMulti(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.q<{ id: string }>(
      `WITH RECURSIVE walk(id, depth) AS (
         SELECT value, 0 FROM json_each(@ids)
         UNION
         SELECT e.target, w.depth + 1 FROM walk w
           JOIN edges e ON e.id = w.id JOIN nodes n ON n.id = e.target WHERE w.depth < 2
         UNION
         SELECT e.id, w.depth + 1 FROM walk w JOIN edges e ON e.target = w.id WHERE w.depth < 2
       )
       SELECT DISTINCT id FROM walk`,
      { ids }
    );
    return rows.map((r) => r.id);
  }

  /** Graph-wide implementer/extender counts OF the given nodes (as
   *  supertypes) — the definesPolymorphicSupertype probe, batched. */
  async gqlImplementerCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.q<{ node: string; c: number }>(
      `SELECT target AS node, COUNT(*) AS c FROM edges
       WHERE target IN UNNEST(@ids) AND kind IN ('implements','extends')
       GROUP BY target`,
      { ids }
    );
    return new Map(rows.map((r) => [r.node, r.c]));
  }

  /** Delete refs a resolution pass consumed (they resolved into edges). */
  async deleteRefsByIds(refIds: string[]): Promise<void> {
    if (refIds.length === 0) return;
    await this.batchWrite(
      refIds.map((id) => this.group((g) => g.deleteRows('unresolved_refs', [id])))
    );
  }

  /**
   * Park refs a pass attempted but couldn't match, so a later sync can retry
   * them when new symbols appear (#1240). `name_tail` mirrors SQLite: the
   * last segment of the dotted reference name, set at park time.
   */
  async markRefsFailedByIds(refs: Array<{ refId: string; referenceName: string }>): Promise<void> {
    if (refs.length === 0) return;
    await this.batchWrite(
      refs.map(({ refId, referenceName }) =>
        this.group((g) =>
          g.update('unresolved_refs', {
            ref_id: refId,
            status: 'failed',
            name_tail: clampIndexedString(referenceName.split('.').pop() ?? referenceName),
          })
        )
      )
    );
  }
}

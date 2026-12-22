/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Backend-neutral async storage driver interface.
 *
 * `GraphStore` is the seam between the query/serve path (graph traversal,
 * context building, MCP tools, the SpannerCG facade's read APIs) and the
 * storage backend. It is async because network backends (the Cloudflare Worker) are
 * Promise-based end-to-end; the SQLite implementation (`SqliteStore`) wraps
 * the existing synchronous `QueryBuilder` in resolved Promises.
 *
 * Scope (deliberate): this interface covers the READ/serve path plus the
 * metadata/counters the facade's status APIs use. The indexing write path
 * (extraction store, resolution persist) and the resolution engine's inner
 * synchronous lookups stay on backend-specific machinery — on SQLite that is
 * `QueryBuilder` exactly as today; a network backend supplies its own write
 * pipeline and feeds resolution from prefetched/mirrored data (see
 * docs/design/spanner-backend.md §5.3, §7).
 *
 * The interface is DERIVED from `QueryBuilder`: each listed method keeps its
 * exact parameter and return types, with the return wrapped in a Promise.
 * That keeps the two in lockstep by construction — changing a QueryBuilder
 * signature retypes the interface (and every implementation) automatically.
 *
 * Contract notes:
 * - Every method is a self-contained atomic unit. Implementations must not
 *   require callers to compose transactions across calls — and callers must
 *   never assume two awaits see the same snapshot unless the implementation
 *   documents it.
 * - `getEdgesForNodes` is the level-batched traversal fetch: one call per
 *   BFS frontier level (per direction), never one call per node.
 */

import type { QueryBuilder } from './queries';

/**
 * The QueryBuilder methods exposed on the async driver seam.
 * Grouped for readability; the union is what matters.
 */
export type GraphStoreMethodName =
  // node lookups
  | 'getNodeById'
  | 'getNodesByIds'
  | 'getNodesByFile'
  | 'getNodesByKind'
  | 'getNodesByName'
  | 'getNodesByNamePrefix'
  | 'getNodesByLowerName'
  | 'getNodesByQualifiedNameExact'
  // edge lookups
  | 'getOutgoingEdges'
  | 'getIncomingEdges'
  | 'getEdgesForNodes'
  | 'findEdgesBetweenNodes'
  // search
  | 'searchNodes'
  | 'findNodesByExactName'
  | 'findNodesByNameSubstring'
  // files
  | 'getFileByPath'
  | 'getAllFiles'
  | 'getAllFilePaths'
  | 'getDependentFilePaths'
  | 'getDependencyFilePaths'
  | 'getNodeNamesByFiles'
  // stats / status / analytics
  | 'getStats'
  | 'getNodeAndEdgeCount'
  | 'getUnresolvedReferencesCount'
  | 'getLastIndexedAt'
  | 'getDominantFile'
  | 'getTopRouteFile'
  | 'getRoutingManifest'
  // metadata / segment vocab
  | 'getMetadata'
  | 'setMetadata'
  | 'getSegmentNameCounts'
  | 'getSegmentCoOccurrence'
  | 'getNamesForSegment'
  | 'getDistinctNodeNames';

type Asyncify<F> = F extends (...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;

export type GraphStore = {
  [K in GraphStoreMethodName]: Asyncify<QueryBuilder[K]>;
};

/**
 * CANONICAL edge adjacency order: `(kind, other-endpoint, line, col)` with
 * absent line/col sorting first (as -1). Every per-node edge list — SQL
 * `ORDER BY` clauses on both backends, the batching memo, the subgraph
 * replays, the memory mirror — must produce exactly this order: the
 * traverser dedups parallel edges by "first edge per node wins", and
 * explore's caller/file lists render in list order, so ANY divergence here
 * surfaces as cross-backend output drift. Data-derived on purpose: the old
 * insertion-id tie-break differed per backend and even per re-index.
 *
 * NOTE: numeric fields compare numerically — a string-concat key would put
 * line 10 before line 9 and silently disagree with the SQL `ORDER BY`.
 */
export function compareEdgesCanonical(
  a: { kind: string; source: string; target: string; line?: number; column?: number },
  b: { kind: string; source: string; target: string; line?: number; column?: number },
  other: 'target' | 'source'
): number {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  const ao = other === 'target' ? a.target : a.source;
  const bo = other === 'target' ? b.target : b.source;
  if (ao !== bo) return ao < bo ? -1 : 1;
  const al = a.line ?? -1;
  const bl = b.line ?? -1;
  if (al !== bl) return al - bl;
  return (a.column ?? -1) - (b.column ?? -1);
}

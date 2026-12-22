/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * In-memory graph mirror for ATTACH-mode serving
 * (docs/design/spanner-backend.md §7).
 *
 * Why this exists (measured, express/147 files, real Spanner instance, before the Cloudflare port):
 * per-tool round trips are fine for the simple tools (search 89ms, callers
 * 121ms) but `spannercg_explore`'s internals — flow BFS, blast-radius and
 * test-coverage notes, caller-count ranking — make HUNDREDS of sequential
 * per-node store calls, which at network latency turned one explore into
 * 14.7s vs 36ms on SQLite. No agent budget survives that. The mirror loads
 * the graph SHAPE (nodes + edges + files) into RAM once at attach-open —
 * the graph is immutable between pushes, the perfect cache invariant — and
 * serves every traversal-facing read locally; full-text search and the
 * rarely-called analytics stay on the remote store.
 *
 * Size gate: the OOM history in resolution/warmCaches ("loading all nodes
 * into memory caused OOM on large codebases") is the cautionary tale — the
 * mirror only engages when nodes+edges fit the row budget
 * (SPANNERCG_MIRROR_MAX_ROWS, default 500k rows ≈ low hundreds of MB);
 * beyond it, attach mode falls back to direct remote reads (correct, slower).
 *
 * Ordering contract: per-node adjacency lists are pre-sorted `(kind, …)` —
 * the same kind-first order both backends' indexes produce — because
 * traversal dedups parallel edges by "first edge per node wins" (the
 * phase-1 lesson: kind order is behavior, not cosmetics).
 */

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
} from '../types';
import type { GraphStore } from './driver';
import type { SpannerStore } from './spanner-store';
import { kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import { compareEdgesCanonical } from './driver';

/**
 * Default row budget (nodes + edges) for engaging the mirror. Measured cost
 * is ~1.6 KB of JS heap per row (excalidraw: 57,825 rows → 92 MB including
 * the lazy FTS-lite index), so 250k rows ≈ ~400 MB — the §7 budget. Beyond
 * it, attach mode serves straight from Spanner (correct, slower); raise via
 * SPANNERCG_MIRROR_MAX_ROWS on machines with headroom.
 */
const DEFAULT_MAX_ROWS = 250_000;

export class MemoryMirrorStore implements GraphStore {
  private byId = new Map<string, Node>();
  private byFile = new Map<string, Node[]>();
  private byKind = new Map<string, Node[]>();
  private byName = new Map<string, Node[]>();
  private byLowerName = new Map<string, Node[]>();
  private byQualifiedName = new Map<string, Node[]>();
  private edgesBySource = new Map<string, Edge[]>();
  private edgesByTarget = new Map<string, Edge[]>();
  private files: FileRecord[] = [];
  private fileByPath = new Map<string, FileRecord>();
  private edgeCount = 0;
  /** FTS-lite inverted index: token → per-field weighted postings. Built
   *  lazily on the first search call. Tokenization splits on
   *  non-alphanumerics and lowercases — camelCase stays ONE token, matching
   *  both FTS5 unicode61 and Spanner TOKENIZE_FULLTEXT (validated in the
   *  phase-2 spike). */
  private ftsIndex: Map<string, Map<string, number>> | null = null;

  private constructor(private readonly remote: SpannerStore) {}

  /**
   * Try to load the mirror. Returns null when the graph exceeds the row
   * budget — the caller then serves straight from the remote store.
   */
  static async load(remote: SpannerStore): Promise<MemoryMirrorStore | null> {
    const budget = Number(process.env.SPANNERCG_MIRROR_MAX_ROWS ?? DEFAULT_MAX_ROWS);
    const counts = await remote.getNodeAndEdgeCount();
    if (counts.nodes + counts.edges > budget) return null;

    const mirror = new MemoryMirrorStore(remote);
    // Two bulk reads + files. Node/edge lists come back in one round trip
    // each (paged internally by the client).
    const [files, allNodes] = await Promise.all([
      remote.getAllFiles(),
      remote.getNodesByIds(await remote.getAllNodeIds()),
    ]);
    for (const node of allNodes.values()) mirror.indexNode(node);
    const allEdges = await remote.getEdgesForNodes([...allNodes.keys()], 'outgoing');
    for (const edge of allEdges) mirror.indexEdge(edge);
    mirror.finalize(files);
    return mirror;
  }

  private indexNode(node: Node): void {
    this.byId.set(node.id, node);
    const push = (m: Map<string, Node[]>, k: string) => {
      let list = m.get(k);
      if (!list) m.set(k, (list = []));
      list.push(node);
    };
    push(this.byFile, node.filePath);
    push(this.byKind, node.kind);
    push(this.byName, node.name);
    push(this.byLowerName, node.name.toLowerCase());
    push(this.byQualifiedName, node.qualifiedName);
  }

  private indexEdge(edge: Edge): void {
    this.edgeCount++;
    let out = this.edgesBySource.get(edge.source);
    if (!out) this.edgesBySource.set(edge.source, (out = []));
    out.push(edge);
    let inc = this.edgesByTarget.get(edge.target);
    if (!inc) this.edgesByTarget.set(edge.target, (inc = []));
    inc.push(edge);
  }

  private finalize(files: FileRecord[]): void {
    this.files = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const f of this.files) this.fileByPath.set(f.path, f);
    for (const list of this.byFile.values()) {
      list.sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
    }
    // Kind-first adjacency order (see header).
    for (const list of this.edgesBySource.values()) {
      list.sort((a, b) => compareEdgesCanonical(a, b, 'target'));
    }
    for (const list of this.edgesByTarget.values()) {
      list.sort((a, b) => compareEdgesCanonical(a, b, 'source'));
    }
  }

  // --- node lookups (memory) ---

  async getNodeById(id: string): Promise<Node | null> {
    return this.byId.get(id) ?? null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const out = new Map<string, Node>();
    for (const id of ids) {
      const n = this.byId.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  async getNodesByFile(filePath: string): Promise<Node[]> {
    return [...(this.byFile.get(filePath) ?? [])];
  }

  async getNodesByKind(kind: NodeKind): Promise<Node[]> {
    return [...(this.byKind.get(kind) ?? [])];
  }

  async getNodesByName(name: string): Promise<Node[]> {
    if (await this.remote.hasSearchShim()) return this.remote.getNodesByName(name);
    return [...(this.byName.get(name) ?? [])];
  }

  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    if (await this.remote.hasSearchShim()) return this.remote.getNodesByNamePrefix(prefix, limit);
    const out: Node[] = [];
    // Names sorted lazily per call; prefix probes are rare enough that a
    // sorted-name cache isn't worth the invalidation bookkeeping.
    const names = [...this.byName.keys()].filter((n) => n.startsWith(prefix)).sort();
    for (const name of names) {
      for (const node of this.byName.get(name)!) {
        out.push(node);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  async getNodesByLowerName(lowerName: string): Promise<Node[]> {
    if (await this.remote.hasSearchShim()) return this.remote.getNodesByLowerName(lowerName);
    return [...(this.byLowerName.get(lowerName) ?? [])];
  }

  async getNodesByQualifiedNameExact(qualifiedName: string): Promise<Node[]> {
    if (await this.remote.hasSearchShim()) return this.remote.getNodesByQualifiedNameExact(qualifiedName);
    return [...(this.byQualifiedName.get(qualifiedName) ?? [])];
  }

  // --- edge lookups (memory) ---

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    let list = this.edgesBySource.get(sourceId) ?? [];
    if (kinds && kinds.length > 0) {
      const k = new Set(kinds);
      list = list.filter((e) => k.has(e.kind));
    }
    if (provenance) list = list.filter((e) => e.provenance === provenance);
    return [...list];
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    let list = this.edgesByTarget.get(targetId) ?? [];
    if (kinds && kinds.length > 0) {
      const k = new Set(kinds);
      list = list.filter((e) => k.has(e.kind));
    }
    return [...list];
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    const out: Edge[] = [];
    const k = kinds && kinds.length > 0 ? new Set(kinds) : null;
    const ids = [...new Set(nodeIds)].sort(); // match remote ORDER BY id
    if (direction === 'outgoing' || direction === 'both') {
      for (const id of ids) {
        for (const e of this.edgesBySource.get(id) ?? []) {
          if (!k || k.has(e.kind)) out.push(e);
        }
      }
    }
    if (direction === 'incoming' || direction === 'both') {
      for (const id of ids) {
        for (const e of this.edgesByTarget.get(id) ?? []) {
          if (!k || k.has(e.kind)) out.push(e);
        }
      }
    }
    return out;
  }

  async findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Promise<Edge[]> {
    const idSet = new Set(nodeIds);
    const k = kinds && kinds.length > 0 ? new Set(kinds) : null;
    const out: Edge[] = [];
    for (const id of nodeIds) {
      for (const e of this.edgesBySource.get(id) ?? []) {
        if (idSet.has(e.target) && (!k || k.has(e.kind))) out.push(e);
      }
    }
    return out;
  }

  // --- files (memory) ---

  async getFileByPath(filePath: string): Promise<FileRecord | null> {
    return this.fileByPath.get(filePath) ?? null;
  }

  async getAllFiles(): Promise<FileRecord[]> {
    return [...this.files];
  }

  async getAllFilePaths(): Promise<string[]> {
    return this.files.map((f) => f.path);
  }

  async getDependentFilePaths(filePath: string): Promise<string[]> {
    const out = new Set<string>();
    for (const node of this.byFile.get(filePath) ?? []) {
      for (const e of this.edgesByTarget.get(node.id) ?? []) {
        if (e.kind === 'contains') continue;
        const src = this.byId.get(e.source);
        if (src && src.filePath !== filePath) out.add(src.filePath);
      }
    }
    return [...out];
  }

  async getDependencyFilePaths(filePath: string): Promise<string[]> {
    const out = new Set<string>();
    for (const node of this.byFile.get(filePath) ?? []) {
      for (const e of this.edgesBySource.get(node.id) ?? []) {
        if (e.kind === 'contains') continue;
        const tgt = this.byId.get(e.target);
        if (tgt && tgt.filePath !== filePath) out.add(tgt.filePath);
      }
    }
    return [...out];
  }

  async getNodeNamesByFiles(filePaths: string[]): Promise<string[]> {
    const names = new Set<string>();
    for (const fp of filePaths) {
      for (const n of this.byFile.get(fp) ?? []) names.add(n.name);
    }
    return [...names];
  }

  // --- stats (memory) ---

  async getStats(): Promise<GraphStats> {
    const nodesByKind = {} as Record<NodeKind, number>;
    for (const [kind, list] of this.byKind) nodesByKind[kind as NodeKind] = list.length;
    const edgesByKind = {} as Record<EdgeKind, number>;
    for (const list of this.edgesBySource.values()) {
      for (const e of list) edgesByKind[e.kind] = (edgesByKind[e.kind] ?? 0) + 1;
    }
    const filesByLanguage = {} as Record<Language, number>;
    for (const f of this.files) {
      filesByLanguage[f.language] = (filesByLanguage[f.language] ?? 0) + 1;
    }
    return {
      nodeCount: this.byId.size,
      edgeCount: this.edgeCount,
      fileCount: this.files.length,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0,
      walSizeBytes: 0,
      lastUpdated: Date.now(),
    };
  }

  async getNodeAndEdgeCount(): Promise<{ nodes: number; edges: number }> {
    return { nodes: this.byId.size, edges: this.edgeCount };
  }

  async getLastIndexedAt(): Promise<number | null> {
    let max: number | null = null;
    for (const f of this.files) {
      if (max === null || f.indexedAt > max) max = f.indexedAt;
    }
    return max;
  }

  async getDistinctNodeNames(limit: number, offset: number): Promise<string[]> {
    const names = new Set<string>();
    for (const [name, list] of this.byName) {
      if (list.some((n) => n.kind !== 'file' && n.kind !== 'import')) names.add(name);
    }
    return [...names].sort().slice(offset, offset + limit);
  }

  // --- search (in-memory FTS-lite: explore's hot loop must NEVER pay a
  // round trip per call — measured 5.2s/explore with search delegated
  // remotely, ~40ms fully mirrored) ---

  private static tokenize(text: string): string[] {
    return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  }

  private buildFtsIndex(): Map<string, Map<string, number>> {
    if (this.ftsIndex) return this.ftsIndex;
    // Same field weights as both real backends: name 20, qualified 5,
    // signature 2, docstring 1.
    const index = new Map<string, Map<string, number>>();
    const add = (token: string, id: string, w: number) => {
      let postings = index.get(token);
      if (!postings) index.set(token, (postings = new Map()));
      postings.set(id, (postings.get(id) ?? 0) + w);
    };
    for (const node of this.byId.values()) {
      for (const t of MemoryMirrorStore.tokenize(node.name)) add(t, node.id, 20);
      for (const t of MemoryMirrorStore.tokenize(node.qualifiedName)) add(t, node.id, 5);
      if (node.signature) for (const t of MemoryMirrorStore.tokenize(node.signature)) add(t, node.id, 2);
      if (node.docstring) for (const t of MemoryMirrorStore.tokenize(node.docstring)) add(t, node.id, 1);
    }
    this.ftsIndex = index;
    return index;
  }

  private filterByOpts(nodes: Node[], kinds?: NodeKind[], languages?: Language[]): Node[] {
    let out = nodes;
    if (kinds && kinds.length > 0) {
      const k = new Set(kinds);
      out = out.filter((n) => k.has(n.kind));
    }
    if (languages && languages.length > 0) {
      const l = new Set(languages);
      out = out.filter((n) => l.has(n.language));
    }
    return out;
  }

  /** Full port of the searchNodes pipeline over the in-memory index —
   *  same stages and the same shared scoring modules as both backends. */
  async searchNodes(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    // Exact-parity delegation: the shim is just as local as the FTS-lite
    // index but ranks byte-identically to SQLite (see search-shim.ts).
    if (await this.remote.hasSearchShim()) return this.remote.searchNodes(query, options);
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
    const text = parsed.text;

    let results: SearchResult[] = [];
    if (text) {
      // FTS-lite stage with the FTS5 prefix semantics: each query term
      // matches any indexed token it PREFIXES.
      const index = this.buildFtsIndex();
      const terms = text
        .replace(/::/g, ' ')
        .replace(/['"*():^]/g, '')
        .split(/\s+/)
        .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t))
        .map((t) => t.toLowerCase());
      const scores = new Map<string, number>();
      for (const term of terms) {
        for (const [token, postings] of index) {
          if (!token.startsWith(term)) continue;
          for (const [id, w] of postings) scores.set(id, (scores.get(id) ?? 0) + w);
        }
      }
      const ftsLimit = Math.max(limit * 5, 100);
      results = [...scores.entries()]
        .map(([id, score]) => ({ node: this.byId.get(id)!, score }))
        .filter((r) => r.node !== undefined);
      results = this.filterByOpts(results.map((r) => r.node), kinds, languages).map((n) => ({
        node: n,
        score: scores.get(n.id)!,
      }));
      results.sort((a, b) => b.score - a.score);
      results = results.slice(offset, offset + ftsLimit);
    } else {
      results = this.filterByOpts([...this.byId.values()], kinds, languages)
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .slice(0, limit * 5)
        .map((n) => ({ node: n, score: 1 }));
    }

    // LIKE fallback (substring over name/qualifiedName).
    if (results.length === 0 && text.length >= 2) {
      const lowered = text.toLowerCase();
      const hits: SearchResult[] = [];
      for (const node of this.filterByOpts([...this.byId.values()], kinds, languages)) {
        const nl = node.name.toLowerCase();
        const ql = node.qualifiedName.toLowerCase();
        if (!nl.includes(lowered) && !ql.includes(lowered)) continue;
        const score = nl === lowered ? 1.0 : nl.startsWith(lowered) ? 0.9 : nl.includes(lowered) ? 0.8 : 0.7;
        hits.push({ node, score });
      }
      hits.sort((a, b) => b.score - a.score || a.node.name.length - b.node.name.length);
      results = hits.slice(offset, offset + limit);
    }

    // Fuzzy fallback (bounded edit distance over distinct names).
    if (results.length === 0 && text.length >= 3) {
      const lowered = text.toLowerCase();
      const maxDist = lowered.length <= 4 ? 1 : 2;
      const candidates: Array<{ name: string; dist: number }> = [];
      for (const name of this.byName.keys()) {
        const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
        if (dist <= maxDist) candidates.push({ name, dist });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const seen = new Set<string>();
      for (const c of candidates.slice(0, Math.max(limit * 2, 50))) {
        for (const node of this.filterByOpts(this.byName.get(c.name) ?? [], kinds, languages)) {
          if (seen.has(node.id)) continue;
          seen.add(node.id);
          results.push({ node, score: 1 / (1 + c.dist) });
          if (results.length >= limit) break;
        }
        if (results.length >= limit) break;
      }
    }

    // Exact-name supplement.
    if (results.length > 0 && query) {
      const existing = new Set(results.map((r) => r.node.id));
      const maxScore = Math.max(...results.map((r) => r.score));
      for (const term of query.split(/\s+/).filter((t) => t.length >= 2)) {
        for (const node of this.filterByOpts(
          this.byLowerName.get(term.toLowerCase()) ?? [],
          kinds,
          languages
        ).slice(0, 20)) {
          if (existing.has(node.id)) continue;
          existing.add(node.id);
          results.push({ node, score: maxScore });
        }
      }
    }

    // Shared multi-signal rescoring — identical helpers to both backends.
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      const tokens = this.remote.getProjectNameTokens();
      results = results.map((r) => ({
        ...r,
        score:
          r.score +
          kindBonus(r.node.kind) +
          scorePathRelevance(r.node.filePath, scoringQuery, tokens) +
          nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((a, b) => b.score - a.score);
      if (results.length > limit) results = results.slice(0, limit);
    }

    if (parsed.pathFilters.length > 0) {
      const lowered = parsed.pathFilters.map((p) => p.toLowerCase());
      results = results.filter((r) => lowered.some((p) => r.node.filePath.toLowerCase().includes(p)));
    }
    if (parsed.nameFilters.length > 0) {
      const lowered = parsed.nameFilters.map((n) => n.toLowerCase());
      results = results.filter((r) => lowered.some((n) => r.node.name.toLowerCase().includes(n)));
    }
    return results;
  }

  async findNodesByExactName(names: string[], options: SearchOptions = {}): Promise<SearchResult[]> {
    if (await this.remote.hasSearchShim()) return this.remote.findNodesByExactName(names, options);
    if (names.length === 0) return [];
    const { kinds, languages, limit = 50 } = options;
    // Same two-pass co-location boost as both backends.
    const distinctiveFiles = new Set<string>();
    for (const name of names) {
      const files = new Set(
        this.filterByOpts(this.byLowerName.get(name.toLowerCase()) ?? [], kinds).map(
          (n) => n.filePath
        )
      );
      if (files.size > 0 && files.size < 10) for (const f of files) distinctiveFiles.add(f);
    }
    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const out: SearchResult[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const nameResults: SearchResult[] = [];
      for (const node of this.filterByOpts(
        this.byLowerName.get(name.toLowerCase()) ?? [],
        kinds,
        languages
      ).slice(0, Math.max(perNameLimit * 3, 50))) {
        if (seen.has(node.id)) continue;
        nameResults.push({ node, score: 1 + (distinctiveFiles.has(node.filePath) ? 20 : 0) });
      }
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seen.add(r.node.id);
        out.push(r);
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  async findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<SearchResult[]> {
    if (await this.remote.hasSearchShim()) return this.remote.findNodesByNameSubstring(substring, options);
    const { kinds, languages, limit = 30, excludePrefix } = options;
    const sub = substring.toLowerCase();
    const hits: Node[] = [];
    for (const node of this.byId.values()) {
      const nl = node.name.toLowerCase();
      if (!nl.includes(sub)) continue;
      if (excludePrefix && nl.startsWith(sub)) continue;
      hits.push(node);
    }
    return this.filterByOpts(hits, kinds, languages)
      .sort((a, b) => a.name.length - b.name.length)
      .slice(0, limit)
      .map((node) => ({ node, score: 1 }));
  }

  // --- analytics (in-memory ports of the QueryBuilder queries) ---

  async getDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    return this.remote.getDominantFile();
  }
  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    return this.remote.getTopRouteFile();
  }
  getRoutingManifest(limit?: number): ReturnType<SpannerStore['getRoutingManifest']> {
    return this.remote.getRoutingManifest(limit);
  }

  // --- delegated to the remote store (rare, or vocab/metadata-backed) ---

  getUnresolvedReferencesCount(): Promise<number> {
    return this.remote.getUnresolvedReferencesCount();
  }
  getMetadata(key: string): Promise<string | null> {
    return this.remote.getMetadata(key);
  }
  setMetadata(key: string, value: string): Promise<void> {
    return this.remote.setMetadata(key, value);
  }
  getSegmentNameCounts(segments: string[]): Promise<Map<string, number>> {
    return this.remote.getSegmentNameCounts(segments);
  }
  getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number
  ): Promise<Array<{ name: string; matches: number }>> {
    return this.remote.getSegmentCoOccurrence(variants, minWords, limit);
  }
  getNamesForSegment(segment: string, limit: number): Promise<string[]> {
    return this.remote.getNamesForSegment(segment, limit);
  }
}

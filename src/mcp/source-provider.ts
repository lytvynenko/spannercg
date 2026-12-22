/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SourceProvider — the single seam through which the MCP tools obtain file
 * BODIES, so explore / node / file-view work whether or not the repo is
 * checked out locally (E3 / task #54).
 *
 * Before this, every body came from `readFileSync(projectRoot/relPath)`, which
 * silently produced nothing for a repo served from Spanner with no local
 * checkout — and the "verbatim on-disk source below" preamble then lied. The
 * provider resolves a body from the cheapest CORRECT source and reports its
 * freshness so callers can word their output honestly.
 *
 * Resolution (per file, memoised per request):
 *   - local file present AND its bytes match the indexed content hash
 *       → 'fresh', body from disk (free, byte-identical);
 *   - local file present but DRIFTED from the index
 *       → 'drifted', body from the stored as-built content (index-consistent),
 *         falling back to the drifted disk bytes if nothing was stored;
 *   - no local file
 *       → 'as-built', body from the stored content (null if none stored).
 *
 * A single Hybrid implementation degenerates correctly to the pure-local case
 * (no stored content → disk always wins) and the pure-remote case (no disk →
 * stored always), so there is ONE code path and no local/remote branching in
 * the handlers.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { createHash } from 'crypto';
import { validatePathWithinRoot } from '../utils';
import type { FileRecord } from '../types';

export type Freshness = 'fresh' | 'drifted' | 'as-built';

export interface ResolvedSource {
  /** Body text, or null when no source is available from any location. */
  text: string | null;
  /** How `text` relates to the indexed graph — drives honest wording. */
  freshness: Freshness;
  /** true when the body came from local disk and matched the index. */
  fromDisk: boolean;
  /** Whether the indexed line ranges are trustworthy against `text`. FALSE
   *  only when `text` is the DRIFTED local disk copy (its ranges may point at
   *  a different symbol); TRUE for fresh disk and for as-built stored bodies
   *  (their ranges match the index by construction). Callers that slice by
   *  indexed line range must gate on this, not on `freshness`. */
  rangesTrustworthy: boolean;
}

export interface SourceProvider {
  /** Body text for a file, or null when unavailable. Memoised per request. */
  text(relPath: string): Promise<string | null>;
  /** Freshness of the file relative to the indexed graph. */
  freshness(relPath: string): Promise<Freshness>;
  /** Full resolution (text + freshness) in one memoised call. */
  resolve(relPath: string): Promise<ResolvedSource>;
  /** Warm the stored-content cache for a set of paths in one round trip. */
  prefetch(relPaths: string[]): Promise<void>;
}

/** The minimal SpannerCG surface the provider needs — kept narrow so tests
 *  can drive it without a real graph. */
export interface SourceProviderDeps {
  /** Local checkout root, or null when there is none (checkout-free serving). */
  projectRoot: string | null;
  getFile(relPath: string): Promise<FileRecord | null>;
  getStoredContents(paths: string[]): Promise<Map<string, string>>;
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

class HybridSource implements SourceProvider {
  private readonly cache = new Map<string, Promise<ResolvedSource>>();
  private storedWarm: Map<string, string> | null = null;

  constructor(private readonly deps: SourceProviderDeps) {}

  async prefetch(relPaths: string[]): Promise<void> {
    const want = [...new Set(relPaths)];
    if (want.length === 0) return;
    try {
      const got = await this.deps.getStoredContents(want);
      this.storedWarm = this.storedWarm ?? new Map();
      for (const [k, v] of got) this.storedWarm.set(k, v);
    } catch {
      // Optimization only — per-file resolve will fetch on demand.
    }
  }

  private async storedBody(relPath: string): Promise<string | null> {
    const warm = this.storedWarm?.get(relPath);
    if (warm !== undefined) return warm;
    try {
      const got = await this.deps.getStoredContents([relPath]);
      return got.get(relPath) ?? null;
    } catch {
      return null;
    }
  }

  resolve(relPath: string): Promise<ResolvedSource> {
    const hit = this.cache.get(relPath);
    if (hit) return hit;
    const p = this.compute(relPath);
    this.cache.set(relPath, p);
    return p;
  }

  private async compute(relPath: string): Promise<ResolvedSource> {
    const root = this.deps.projectRoot;
    let diskText: string | null = null;
    if (root) {
      // STRICT security chokepoint (#527/#383): no allowSymlinkEscape here. A
      // rejected path (traversal / symlink escape) is REFUSED outright — it
      // must NOT fall through to a stored body, which could carry out-of-root
      // bytes captured at index time.
      const absPath = validatePathWithinRoot(root, relPath);
      if (absPath === null) {
        return { text: null, freshness: 'as-built', fromDisk: false, rangesTrustworthy: true };
      }
      if (existsSync(absPath)) {
        try { diskText = readFileSync(absPath, 'utf-8'); } catch { diskText = null; }
      }
      // No local bytes → serve the as-built stored body (may be null).
      if (diskText === null) {
        return { text: await this.storedBody(relPath), freshness: 'as-built', fromDisk: false, rangesTrustworthy: true };
      }

      const rec = await this.deps.getFile(relPath).catch(() => null);
      // No index record to compare against: trust the local bytes (best effort).
      if (!rec) return { text: diskText, freshness: 'fresh', fromDisk: true, rangesTrustworthy: true };

      // Fast path: size + floored mtime equal ⇒ unchanged (matches the sync
      // fast path in extraction/index.ts), no hash needed.
      let matches = false;
      try {
        const st = statSync(absPath);
        if (st.size === rec.size && Math.floor(st.mtimeMs) === Math.floor(rec.modifiedAt)) matches = true;
      } catch { /* fall through to hash */ }
      if (!matches) matches = sha256(diskText) === rec.contentHash;
      if (matches) return { text: diskText, freshness: 'fresh', fromDisk: true, rangesTrustworthy: true };

      // Drifted: prefer the stored as-built body so the answer stays consistent
      // with the graph (its ranges ARE trustworthy). Only when nothing was
      // stored do we fall back to the drifted disk bytes — whose indexed line
      // ranges are NOT trustworthy.
      const stored = await this.storedBody(relPath);
      return stored !== null
        ? { text: stored, freshness: 'drifted', fromDisk: false, rangesTrustworthy: true }
        : { text: diskText, freshness: 'drifted', fromDisk: false, rangesTrustworthy: false };
    }

    // No local checkout at all → as-built stored body.
    return { text: await this.storedBody(relPath), freshness: 'as-built', fromDisk: false, rangesTrustworthy: true };
  }

  async text(relPath: string): Promise<string | null> {
    return (await this.resolve(relPath)).text;
  }

  async freshness(relPath: string): Promise<Freshness> {
    return (await this.resolve(relPath)).freshness;
  }
}

/** Build a per-request SourceProvider from a SpannerCG-like object. */
export function createSourceProvider(cg: {
  getProjectRoot(): string;
  getFile(relPath: string): Promise<FileRecord | null>;
  getStoredFileContents(paths: string[]): Promise<Map<string, string>>;
}): SourceProvider {
  let root: string | null = null;
  try { root = cg.getProjectRoot(); } catch { root = null; }
  return new HybridSource({
    projectRoot: root,
    getFile: (p) => cg.getFile(p),
    getStoredContents: (p) => cg.getStoredFileContents(p),
  });
}

/** Direct construction from explicit deps — for tests and non-SpannerCG callers. */
export function makeSourceProvider(deps: SourceProviderDeps): SourceProvider {
  return new HybridSource(deps);
}

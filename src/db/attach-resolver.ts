/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Attach-by-name resolution (engineer-attach journey / CUJ J3) — and the
 * writer-side twin.
 *
 * A repo commits NOTHING that identifies a shared resource: only its own
 * identity (a top-level `repoId` in spannercg.json, or its git origin) plus
 * corpus settings. The Worker's URL and token live OFF-repo — env vars or the
 * per-machine config written by `spannercg setup` / `spannercg connect`. The
 * repo's name is looked up in the shared registry (the "phone book") to find
 * its graph database.
 *
 * Resolution precedence for the backend (first hit wins):
 *   1. env pin (`SPANNERCG_URL` + `SPANNERCG_TOKEN` + `SPANNERCG_SPANNER_DATABASE` — an explicit
 *      single-database target for CI/tests, no lookup)
 *   2. repo identity + machine coordinates (env, else
 *      the machine config) → registry lookup → `graph_database`
 *
 * Split sync/async on purpose: `hasAttachIdentity` is pure file reads (safe in
 * the root-walk `isSpannerAttachRoot` path); the registry lookup is network and
 * runs only at open time. Failures return TYPED reasons so callers can give
 * the precise next step ("run spannercg setup" vs "this repo isn't indexed on
 * the shared instance") instead of a generic error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { formatSpannerBackendLabel, resolveConnectionProfile } from './connection-profile';
import { envSpannerBackendConfig, envRegistryBackendConfig, defaultSpannerDatabaseId, type SpannerBackendConfig, type RegistryBackendConfig } from './spanner-config';
import type { RegistryConfig, RegistryRepoRow } from '../registry/registry-store';

/** Literal (not the project-config export) so this module stays import-light —
 *  `directory.ts` calls the sync gate from the root walk, and project-config
 *  transitively pulls the wasm grammar table. Same string, pinned by test. */
const CONFIG_FILENAME = 'spannercg.json';

/** Registry read bound — an unreachable phone book must fail fast, not hang. */
const REGISTRY_LOOKUP_TIMEOUT_MS = 8_000;

// ── repo identity (sync, file reads only) ───────────────────────────────────

/**
 * The repo's committed identity: top-level `repoId` in spannercg.json (the
 * engineer-attach shape), falling back to `registry.repoId` (the writer-side
 * shape already committed by onboarded repos).
 */
export function readCommittedRepoId(projectRoot: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(projectRoot, CONFIG_FILENAME), 'utf-8');
    const parsed = JSON.parse(raw) as { repoId?: unknown; registry?: { repoId?: unknown } };
    if (typeof parsed?.repoId === 'string' && parsed.repoId.trim()) return parsed.repoId.trim();
    const reg = parsed?.registry?.repoId;
    if (typeof reg === 'string' && reg.trim()) return reg.trim();
  } catch { /* absent / unreadable / invalid — no identity from config */ }
  return null;
}

/** `.git/config` read cap — a config is normally <2KB; a multi-MB one is
 *  hostile or broken, and this parser must never chew on it. */
const GIT_CONFIG_MAX_BYTES = 256 * 1024;

/**
 * Derive an `owner/repo` slug from the git origin remote, without spawning
 * git: parse `.git/config` directly. Handles the common URL shapes —
 *   https://github.com/owner/repo.git
 *   git@github.com:owner/repo.git
 *   ssh://git@host/owner/repo
 * A worktree (`.git` is a file) or a missing/originless config yields null;
 * a committed `repoId` covers those cases.
 *
 * Deliberately a LINEAR line scan with a size cap, not a multiline regex:
 * `.git/config` is attacker-influenceable (tarball-distributed repos), and a
 * whitespace-stuffed file made the previous regex quadratic — an
 * event-loop-blocking hang in the sync root walk.
 */
export function gitOriginSlug(projectRoot: string): string | null {
  let raw: string;
  try {
    const gitConfig = path.join(projectRoot, '.git', 'config');
    if (fs.statSync(gitConfig).size > GIT_CONFIG_MAX_BYTES) return null;
    raw = fs.readFileSync(gitConfig, 'utf-8');
  } catch {
    return null;
  }
  let inOrigin = false;
  let url: string | null = null;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) {
      inOrigin = t === '[remote "origin"]';
      continue;
    }
    if (!inOrigin || !t.startsWith('url')) continue;
    const eq = t.indexOf('=');
    if (eq === -1 || !/^url\s*$/.test(t.slice(0, eq))) continue;
    url = t.slice(eq + 1).trim();
    break;
  }
  if (!url) return null;
  // scp-like: git@host:owner/repo(.git) — or URL: scheme://host/owner/repo(.git)
  const pathPart = url.includes('://')
    ? url.replace(/^[a-z+]+:\/\/[^/]+\//i, '')
    : url.replace(/^[^:@]+@[^:]+:/, '');
  if (pathPart === url) return null; // neither shape matched
  const slug = pathPart.replace(/\.git\/?$/, '').replace(/^\/+|\/+$/g, '');
  // Keep the last two segments (host paths can nest, e.g. gitlab groups).
  const segs = slug.split('/').filter(Boolean);
  if (segs.length < 2) return null;
  return segs.slice(-2).join('/');
}

/** The repo's identity from any sync source: committed repoId, else git origin. */
export function attachRepoIdentity(projectRoot: string): string | null {
  return readCommittedRepoId(projectRoot) ?? gitOriginSlug(projectRoot);
}

// ── registry coordinates (sync: env → machine config) ───────────────────────

/** Machine-config read micro-cache: the root walk calls the gate once per
 *  directory level, and re-statting/parsing the same config file per level is
 *  waste. 1s TTL — long enough for a walk, short enough that `spannercg setup`
 *  is visible immediately after. */
let coordsCache: { at: number; env: NodeJS.ProcessEnv; coords: RegistryConfig | null } | null = null;
const COORDS_CACHE_TTL_MS = 1_000;

/**
 * Where the phone book lives, from OFF-repo sources only: `SPANNERCG_URL` +
 * `SPANNERCG_TOKEN` first, then the machine config (`spannercg setup`), with
 * `SPANNERCG_REGISTRY_DATABASE` selecting the registry. Null when neither
 * names a Worker — attach-by-name is
 * then simply not configured on this machine, which is the fail-closed default.
 */
export function resolveRegistryCoords(env: NodeJS.ProcessEnv = process.env): RegistryConfig | null {
  if (coordsCache && coordsCache.env === env && Date.now() - coordsCache.at < COORDS_CACHE_TTL_MS) {
    return coordsCache.coords;
  }
  const resolved = resolveConnectionProfile(env);
  const coords: RegistryConfig | null = !resolved ? null : {
    ...resolved.profile,
    ...(resolved.registryDatabase ? { database: resolved.registryDatabase } : {}),
  };
  coordsCache = { at: Date.now(), env, coords };
  return coords;
}

/**
 * Sync gate for the root walk: could this directory attach by name? True only
 * for an EXPLICIT opt-in — a committed `repoId` in spannercg.json — AND when
 * this machine knows where the registry is. File reads only.
 *
 * Deliberately NOT the git-origin fallback here: deriving identity from any
 * `.git/config` made EVERY cloned repo on a configured machine a spannercg
 * root — daemons appearing (and `.spannercg/` created) in unrelated repos,
 * and a nested clone shadowing its initialized ancestor in the walk. The
 * origin fallback still applies at explicit open time (resolveAttachBackend),
 * where the user has named the directory on purpose.
 */
export function hasAttachIdentity(projectRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (readCommittedRepoId(projectRoot) === null) return false;
  try {
    return resolveRegistryCoords(env) !== null;
  } catch {
    return false;
  }
}

/** Forget the coords micro-cache and attach resolution cache (e.g. when
 *  `~/.config/spannercg/config.json` changes mid-session or in tests). */
export function clearAttachCaches(): void {
  coordsCache = null;
  resolutionCache.clear();
}

/** Test hook alias for {@link clearAttachCaches}. */
export const __clearAttachCachesForTests = clearAttachCaches;

// ── the async resolution (registry lookup) ──────────────────────────────────

export type AttachResolution =
  | { ok: true; source: 'env' | 'registry'; cfg: SpannerBackendConfig; repoId?: string }
  | { ok: false; reason: 'no-identity' | 'no-coords' | 'repo-not-registered' | 'registry-unreachable'; detail: string };

/**
 * Typed carrier for a failed registry-path attach, thrown by the open paths in
 * index.ts. EXPECTED conditions (a repo not yet onboarded, an unreachable
 * phone book) — the MCP layer maps this to success-shaped guidance, never
 * `isError` (the abandonment doctrine); the CLI prints the detail as-is.
 */
export class AttachResolutionError extends Error {
  constructor(
    public readonly reason: Extract<AttachResolution, { ok: false }>['reason'],
    detail: string,
  ) {
    super(detail);
    this.name = 'AttachResolutionError';
  }
}

/** Injectable registry read so the resolver is testable without a Worker. */
export type RegistryLister = (coords: RegistryConfig) => Promise<RegistryRepoRow[]>;

async function defaultListRepos(coords: RegistryConfig): Promise<RegistryRepoRow[]> {
  const { RegistryStore } = await import('../registry/registry-store');
  const store = RegistryStore.open(coords);
  try {
    return await store.listRepos();
  } finally {
    await store.close().catch(() => undefined);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`registry lookup timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Registry-path resolution cache, keyed by project root. Without it, an
 * UN-onboarded repo pays a fresh network lookup (up to the 8s timeout) on
 * every MCP request — the engine retries the default open per tools/call, and
 * a stall that long per call teaches agents the same abandonment an isError
 * would. Failures are cached briefly (the repo may be onboarded any minute);
 * successes a bit longer (the DB name for a repo is stable between pushes).
 */
const resolutionCache = new Map<string, { at: number; res: AttachResolution }>();
const RESOLUTION_FAIL_TTL_MS = 60_000;
const RESOLUTION_OK_TTL_MS = 5 * 60_000;

/**
 * Resolve the backend a repo should attach to. An env pin
 * (`SPANNERCG_SPANNER_DATABASE`) short-circuits — the explicit
 * CI/test target. Otherwise: identity + coords → registry → the repo's
 * `graph_database`.
 *
 * Matching is EXACT repo_id (then case-insensitive when unambiguous) — never
 * fuzzy: auto-attach must not guess. A cross-repo query can afford "did you
 * mean"; attaching the wrong graph to a workspace cannot.
 */
export async function resolveAttachBackend(
  projectRoot: string,
  deps: { env?: NodeJS.ProcessEnv; listRepos?: RegistryLister } = {},
): Promise<AttachResolution> {
  const env = deps.env ?? process.env;

  const block = envSpannerBackendConfig(env);
  if (block) return { ok: true, source: 'env', cfg: block };

  const cached = resolutionCache.get(projectRoot);
  if (cached && Date.now() - cached.at < (cached.res.ok ? RESOLUTION_OK_TTL_MS : RESOLUTION_FAIL_TTL_MS)) {
    return cached.res;
  }

  const remember = (res: AttachResolution): AttachResolution => {
    resolutionCache.set(projectRoot, { at: Date.now(), res });
    return res;
  };

  const repoId = attachRepoIdentity(projectRoot);
  if (!repoId) {
    return remember({
      ok: false, reason: 'no-identity',
      detail: `${projectRoot} has no committed repoId (spannercg.json) and no git origin to derive one from.`,
    });
  }
  const coords = resolveRegistryCoords(env);
  if (!coords) {
    return remember({
      ok: false, reason: 'no-coords',
      detail: 'No shared instance is configured on this machine — run `spannercg connect` (or set SPANNERCG_URL and SPANNERCG_TOKEN).',
    });
  }

  let rows: RegistryRepoRow[];
  const instanceLabel = formatSpannerBackendLabel(coords);
  try {
    rows = await withTimeout((deps.listRepos ?? defaultListRepos)(coords), REGISTRY_LOOKUP_TIMEOUT_MS);
  } catch (err) {
    return remember({
      ok: false, reason: 'registry-unreachable',
      detail: `Could not reach the shared instance (${instanceLabel}) to look up "${repoId}": ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const exact = rows.find((r) => r.repo_id === repoId);
  const ci = exact ? [exact] : rows.filter((r) => r.repo_id.toLowerCase() === repoId.toLowerCase());
  const hit = exact ?? (ci.length === 1 ? ci[0] : undefined);
  if (!hit) {
    return remember({
      ok: false, reason: 'repo-not-registered',
      detail: `"${repoId}" is not indexed on the shared instance (${instanceLabel}). ` +
        `A platform writer onboards it with \`spannercg index\`; until then use your local tools here.`,
    });
  }

  return remember({
    ok: true, source: 'registry', repoId: hit.repo_id,
    cfg: {
      url: coords.url,
    token: coords.token,
      database: hit.graph_database,
    },
  });
}

// ── the writer-side resolution (index / sync / push) ────────────────────────

export interface WriterTarget {
  /** Coordinates of the graph database this writer publishes to. */
  cfg: SpannerBackendConfig;
  /** The repo's registry identity — env `SPANNERCG_REGISTRY_REPO_ID`, else
   *  the committed `repoId`. Null only under an env pin with no identity
   *  anywhere (single-database mode: no registry stage). Deliberately NOT
   *  the git-origin fallback: publishing is an explicit opt-in (the bind
   *  step writes the repoId), while reads may guess by origin. */
  repoId: string | null;
  source: 'env' | 'machine';
}

/**
 * Sync writer-target resolution — no network. Gates and labels the write
 * path (`hasSpannerBackend`, backend lines, error messages). Under source
 * 'machine' the database is the DERIVED default (`cg-<repoId>`);
 * resolveWriterTarget upgrades it to the registry's recorded name.
 */
export function resolveWriterTargetSync(projectRoot: string, env: NodeJS.ProcessEnv = process.env): WriterTarget | null {
  const repoId = env.SPANNERCG_REGISTRY_REPO_ID ?? readCommittedRepoId(projectRoot);
  const pin = envSpannerBackendConfig(env);
  if (pin) return { cfg: pin, repoId, source: 'env' };
  const coords = resolveRegistryCoords(env);
  if (!coords || !repoId) return null;
  return {
    cfg: {
      url: coords.url,
    token: coords.token,
      database: defaultSpannerDatabaseId(repoId),
    },
    repoId,
    source: 'machine',
  };
}

/**
 * Full writer-target resolution: like the sync form, but under machine
 * coordinates the graph database name is looked up in the registry (the repo
 * may have been onboarded under a different derivation). An unreachable
 * phone book keeps the derived default — the push itself will surface
 * connectivity with its own actionable error.
 */
export async function resolveWriterTarget(
  projectRoot: string,
  deps: { env?: NodeJS.ProcessEnv; listRepos?: RegistryLister } = {},
): Promise<WriterTarget | null> {
  const env = deps.env ?? process.env;
  const sync = resolveWriterTargetSync(projectRoot, env);
  if (!sync || sync.source === 'env') return sync;
  const coords = resolveRegistryCoords(env);
  if (coords) {
    try {
      const rows = await withTimeout((deps.listRepos ?? defaultListRepos)(coords), REGISTRY_LOOKUP_TIMEOUT_MS);
      const hit = rows.find((r) => r.repo_id === sync.repoId);
      if (hit) return { ...sync, cfg: { ...sync.cfg, database: hit.graph_database } };
    } catch { /* unreachable — keep the derived default */ }
  }
  return sync;
}

/**
 * The registry target for the write path's claim/ledger stage: env pin
 * (`SPANNERCG_REGISTRY_REPO_ID`), else machine
 * coordinates + the repo identity. Null when either half is missing — the push
 * then runs its plain single-database branch with no registry stage.
 */
export function resolveRegistryTarget(projectRoot: string, env: NodeJS.ProcessEnv = process.env): RegistryBackendConfig | null {
  const pin = envRegistryBackendConfig(env);
  if (pin) return pin;
  const coords = resolveRegistryCoords(env);
  const repoId = env.SPANNERCG_REGISTRY_REPO_ID ?? readCommittedRepoId(projectRoot);
  if (!coords || !repoId) return null;
  return {
    url: coords.url,
    token: coords.token,
    ...(coords.database ? { database: coords.database } : {}),
    repoId,
  };
}

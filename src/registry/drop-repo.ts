/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * drop-repo — CUJ P6, and the rebuild path's first half (drop, then re-index).
 *
 * Deletes an indexed codebase from the shared instance: the repo's registry
 * rows (children first, concurrently, repos row LAST — marker-last, so a
 * killed drop re-runs to convergence), then the graph database wholesale,
 * then any LEGACY spanner/registry blocks in spannercg.json (repoId and the
 * census-curated `exclude` corpus policy is deliberately PRESERVED so a
 * re-index uses the same corpus).
 *
 * Split as plan (reads) / execute (writes) so the CLI can show exactly what
 * dies and gate on a typed confirmation, and so tests drive both halves
 * directly. The live-writer refusal is enforced in execute as well — defense
 * in depth, not just prompt-layer politeness.
 */

import { RegistryStore } from './registry-store';
import { SpannerStore } from '../db/spanner-store';
import type { SpannerBackendConfig } from '../db/spanner-config';
import { removeConfigKeys } from '../project-config';

/** A live job's heartbeat older than this is a dead writer (matches the
 *  takeover window / portal's wedge threshold). */
export const DROP_HEARTBEAT_STALE_SEC = 90;

/** Matches the job ledger's own terminal set (job-ledger.ts claim logic). */
const TERMINAL_STATES = new Set(['DONE', 'FAILED', 'ABANDONED']);

export interface DropPlan {
  repoId: string;
  /** Registry row present? A partially-dropped repo may already lack it. */
  repoRowExists: boolean;
  /** Where the graph lives — registry's pointer when present, else the local
   *  config's database (covers the killed-mid-drop re-run). */
  graphDatabase: string | null;
  headSha: string | null;
  counts: { files: number; defs: number; refs: number; jobs: number };
  /** Non-terminal job with a FRESH heartbeat → refuse to drop. */
  liveWriter: { jobId: string; state: string; heartbeatAgeSec: number } | null;
}

export async function planDropRepo(
  reg: RegistryStore,
  repoId: string,
  opts?: { localGraphDatabase?: string | null; nowMs?: number }
): Promise<DropPlan> {
  const row = await reg.getRepo(repoId);
  const counts = await reg.countRepoData(repoId);
  let liveWriter: DropPlan['liveWriter'] = null;
  const jobs = await reg.listRecentJobs(repoId, 1);
  const latest = jobs[0];
  if (latest && !TERMINAL_STATES.has(latest.state)) {
    const hbMs = latest.heartbeat_at ? Date.parse(latest.heartbeat_at) : NaN;
    const ageSec = Number.isFinite(hbMs) ? Math.round(((opts?.nowMs ?? Date.now()) - hbMs) / 1000) : Infinity;
    if (ageSec <= DROP_HEARTBEAT_STALE_SEC) {
      liveWriter = { jobId: latest.job_id, state: latest.state, heartbeatAgeSec: ageSec };
    }
  }
  return {
    repoId,
    repoRowExists: row !== null,
    graphDatabase: row?.graph_database ?? opts?.localGraphDatabase ?? null,
    headSha: row?.head_sha ?? null,
    counts,
    liveWriter,
  };
}

export interface DropResult {
  registry: { refs: number; defs: number; files: number; jobs: number } | null; // null = no row (already purged)
  graphDatabase: 'dropped' | 'not-found' | 'skipped';
  unboundKeys: string[];
}

export async function executeDropRepo(deps: {
  reg: RegistryStore;
  /** Opens the graph store for the plan's database; injected so tests fake it. */
  openGraph: (database: string) => Promise<SpannerStore>;
  plan: DropPlan;
  /** Repo root whose spannercg.json binding should be removed; null skips. */
  unbindRoot: string | null;
  onProgress?: (step: string, detail: string) => void;
}): Promise<DropResult> {
  const { reg, plan, onProgress } = deps;
  if (plan.liveWriter) {
    throw new Error(
      `Refusing to drop "${plan.repoId}": an indexing run is active (job ${plan.liveWriter.jobId}, ` +
      `state ${plan.liveWriter.state}, heartbeat ${plan.liveWriter.heartbeatAgeSec}s ago) in another process or machine. ` +
      `Wait for it to finish — a crashed run's heartbeat expires on its own within ~${DROP_HEARTBEAT_STALE_SEC}s.`
    );
  }

  // 1 · Registry rows — children first, concurrent, repos row last.
  let registry: DropResult['registry'] = null;
  if (plan.repoRowExists || plan.counts.files + plan.counts.defs + plan.counts.refs + plan.counts.jobs > 0) {
    registry = await reg.purgeRepo(plan.repoId, (table, n) =>
      onProgress?.('registry', `${table}: ${n.toLocaleString('en-US')} rows deleted`)
    );
    onProgress?.('registry', 'repo record removed');
  } else {
    onProgress?.('registry', 'no registry rows (already purged)');
  }

  // 2 · Graph database — wholesale. NOT_FOUND is a normal branch (a killed
  //     earlier drop, or a repo that never finished its first push).
  let graphDatabase: DropResult['graphDatabase'] = 'skipped';
  if (plan.graphDatabase) {
    const store = await deps.openGraph(plan.graphDatabase);
    try {
      await store.dropDatabase();
      graphDatabase = 'dropped';
      onProgress?.('graph', `database ${plan.graphDatabase} dropped`);
    } catch (err) {
      const code = (err as { grpcCode?: number; code?: number }).grpcCode ?? (err as { code?: number }).code;
      if (code === 5) {
        graphDatabase = 'not-found';
        onProgress?.('graph', `database ${plan.graphDatabase} already gone`);
      } else {
        throw err;
      }
    } finally {
      await store.close().catch(() => undefined);
    }
  }

  // 3 · Legacy unbind — stale spanner/registry blocks only; repoId/excludes survive.
  const unboundKeys = deps.unbindRoot ? removeConfigKeys(deps.unbindRoot, ['spanner', 'registry']) : [];
  if (unboundKeys.length > 0) onProgress?.('local', `removed ${unboundKeys.join(' + ')} from spannercg.json (corpus settings kept)`);

  return { registry, graphDatabase, unboundKeys };
}

/** Convenience for the CLI: SpannerStore.open bound to a backend config with
 *  the database swapped per plan. */
export function graphOpener(cfg: SpannerBackendConfig): (database: string) => Promise<SpannerStore> {
  return async (database: string) => SpannerStore.open({ ...cfg, database });
}

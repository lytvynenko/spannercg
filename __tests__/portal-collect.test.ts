/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal collector — `buildPortalData` assembles a snapshot from injected reads
 * with no Spanner client, so the whole thing is testable with fakes. Covers the
 * status derivation, the instance rollup, the compiler-verified split, and the
 * graceful-degrade path when a repo's graph DB is unreachable.
 */
import { describe, it, expect } from 'vitest';
import { buildPortalData, type PortalSources, type GraphSample } from '../src/portal/collect';
import type { RegistryRepoRow, RegistryJobRow } from '../src/registry/registry-store';
import type { GraphStats } from '../src/types';

const NOW = Date.parse('2026-08-21T12:00:00.000Z');
const HOUR = 3600_000;

function repoRow(over: Partial<RegistryRepoRow> = {}): RegistryRepoRow {
  return {
    repo_id: 'acme/app',
    git_remote: 'git@github.com:acme/app.git',
    default_branch: 'main',
    graph_database: 'cg-acme-app',
    languages: ['typescript', 'python'],
    head_sha: 'abcdef1234567890deadbeef',
    extractor_version: '25',
    artifact_policy: 'scip',
    writer_epoch: 1,
    active_job_id: null,
    updated_at: '2026-08-21T11:00:00.000Z',
    ...over,
  };
}

function job(over: Partial<RegistryJobRow> = {}): RegistryJobRow {
  return {
    job_id: 'job-1', epoch: 1, kind: 'index', target_sha: 'abcdef1234567890',
    corpus_hash: null, state: 'DONE', stage_detail: null, artifact_uri: 'gs://x',
    error_stage: null, error_message: null, worker: 'w1',
    heartbeat_at: null, created_at: '2026-08-21T11:00:00.000Z',
    finished_at: '2026-08-21T11:04:00.000Z', ...over,
  };
}

function stats(over: Partial<GraphStats> = {}): GraphStats {
  return {
    nodeCount: 1000, edgeCount: 3000, fileCount: 200,
    nodesByKind: { function: 400, class: 100 } as GraphStats['nodesByKind'],
    edgesByKind: { calls: 2000, references: 900, contains: 100 } as GraphStats['edgesByKind'],
    filesByLanguage: { typescript: 150, python: 50 } as GraphStats['filesByLanguage'],
    dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: NOW, ...over,
  };
}

function sample(over: Partial<GraphSample> = {}): GraphSample {
  return {
    stats: stats(),
    unresolvedRefs: 100,
    unresolvedDistinct: 12,
    topUnresolvedRefs: [
      { name: 'ASSERT_EQ', count: 60 },
      { name: 'strcmp', count: 40 },
    ],
    // Scoped to calls (2000) + references (900) = 2900, per the sampler.
    edgesByProvenance: [
      { provenance: 'scip', count: 1800 },
      { provenance: 'tree-sitter', count: 900 },
      { provenance: 'heuristic', count: 200 },
    ],
    dominantFile: { path: 'src/app.ts', edgeCount: 420 },
    indexedAtMs: NOW - HOUR,
    schemaVersion: 25,
    ...over,
  };
}

function sources(over: Partial<PortalSources> = {}): PortalSources {
  return {
    instance: { label: 'cg.acme.workers.dev', registryDatabase: 'codegraph-registry' },
    nowMs: NOW,
    listRepos: async () => [repoRow()],
    listRecentJobs: async () => [job()],
    getJobEvents: async () => [],
    sampleGraph: async () => sample(),
    ...over,
  };
}

describe('buildPortalData', () => {
  it('assembles a healthy repo with real scale + compiler-verified split', async () => {
    const data = await buildPortalData(sources());
    expect(data.repos).toHaveLength(1);
    const r = data.repos[0]!;
    expect(r.status).toBe('healthy');
    expect(r.scale.nodes).toBe(1000);
    expect(r.scale.edges).toBe(3000);
    expect(r.scale.edgesPerNode).toBe(3);
    // SCIP-covered = 1800 scip / 2900 scoped (calls+references) = 62.1% —
    // derived from the SAME scoped provenance rows the ratio bar renders,
    // so the bar's green share always equals this number.
    expect(r.quality.compilerVerifiedPct).toBe(62.1);
    // resolved = all non-`contains` edges (calls 2000 + references 900 = 2900)
    // vs 100 unresolved → 2900/3000 = 96.7%. The OLD calc counted only the 900
    // references and ignored the 2000 resolved calls (would read 90%).
    expect(r.quality.refResolutionPct).toBe(96.7);
    // occurrences vs unique symbols surface both
    expect(r.quality.unresolvedRefs).toBe(100);
    expect(r.quality.unresolvedDistinct).toBe(12);
    // top gaps pass through largest-first
    expect(r.quality.topUnresolvedRefs).toEqual([
      { name: 'ASSERT_EQ', count: 60 },
      { name: 'strcmp', count: 40 },
    ]);
    expect(r.shape.nodesByKind[0]).toEqual({ kind: 'function', count: 400 });
    expect(r.shape.dominantFile).toEqual({ path: 'src/app.ts', edgeCount: 420 });
    expect(r.freshness.headShaShort).toBe('abcdef12');
    expect(r.identity.languages).toEqual(['typescript', 'python']);
  });

  it('rolls the instance summary up from the repos', async () => {
    const data = await buildPortalData(sources({
      listRepos: async () => [repoRow({ repo_id: 'a' }), repoRow({ repo_id: 'b' })],
    }));
    expect(data.instance.repoCount).toBe(2);
    expect(data.instance.totalNodes).toBe(2000);
    expect(data.instance.totalEdges).toBe(6000);
    expect(data.instance.reposByStatus.healthy).toBe(2);
    expect(data.instance.label).toBe('cg.acme.workers.dev');
  });

  it('degrades gracefully when a repo graph DB is unreachable', async () => {
    const data = await buildPortalData(sources({ sampleGraph: async () => null }));
    const r = data.repos[0]!;
    // Still healthy (committed job), but scale/quality are zero/null, not a crash.
    expect(r.status).toBe('healthy');
    expect(r.scale.nodes).toBe(0);
    expect(r.quality.compilerVerifiedPct).toBeNull();
    expect(r.quality.refResolutionPct).toBeNull();
    expect(r.quality.topUnresolvedRefs).toEqual([]);
    expect(r.quality.unresolvedDistinct).toBeNull();
    expect(r.shape.nodesByKind).toEqual([]);
  });

  it('derives every status from the latest job + heartbeat', async () => {
    const cases: Array<[Partial<RegistryJobRow>, string]> = [
      [{ state: 'FAILED', error_stage: 'PUSH_GRAPH', error_message: 'boom', finished_at: '2026-08-21T11:04:00.000Z' }, 'failed'],
      [{ state: 'PENDING', finished_at: null, heartbeat_at: '2026-08-21T11:59:50.000Z' }, 'indexing'], // 10s ago
      [{ state: 'PUSH_GRAPH', finished_at: null, heartbeat_at: '2026-08-21T11:55:00.000Z' }, 'wedged'], // 5m ago > 90s
      [{ state: 'DONE', finished_at: '2026-07-01T00:00:00.000Z' }, 'stale'], // >14d old
    ];
    for (const [over, expected] of cases) {
      const data = await buildPortalData(sources({ listRecentJobs: async () => [job(over)] }));
      expect(data.repos[0]!.status, JSON.stringify(over)).toBe(expected);
    }
  });

  it('marks a repo with no completed job as never-indexed', async () => {
    const data = await buildPortalData(sources({ listRecentJobs: async () => [] }));
    expect(data.repos[0]!.status).toBe('never');
    expect(data.repos[0]!.freshness.indexedAtMs).toBeNull();
  });

  it('hydrates the active job timeline and tolerates an events failure', async () => {
    const withEvents = await buildPortalData(sources({
      listRecentJobs: async () => [job({ state: 'PUSH_GRAPH', finished_at: null, heartbeat_at: '2026-08-21T11:59:50.000Z' })],
      getJobEvents: async () => [
        { seq: 1, at_time: '2026-08-21T11:58:00.000Z', from_state: null, to_state: 'PENDING', detail: null },
        { seq: 2, at_time: '2026-08-21T11:59:00.000Z', from_state: 'PENDING', to_state: 'PUSH_GRAPH', detail: 'slab 1/3' },
      ],
    }));
    expect(withEvents.repos[0]!.jobs[0]!.timeline?.map((t) => t.toState)).toEqual(['PENDING', 'PUSH_GRAPH']);

    const eventsThrow = await buildPortalData(sources({
      getJobEvents: async () => { throw new Error('registry blip'); },
    }));
    expect(eventsThrow.repos[0]!.status).toBe('healthy'); // did not crash
  });
});

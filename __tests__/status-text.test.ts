/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Terminal instance-status views (`spannercg status` default + `--repo`) —
 * renderers over PortalData, fixture-driven through the same injectable
 * collector the portal tests use (no Spanner, no network).
 */
import { describe, it, expect } from 'vitest';
import { buildPortalData, type PortalSources, type GraphSample } from '../src/portal/collect';
import { renderInstanceStatus, renderRepoDetail, matchRepo, instanceStatusJson } from '../src/portal/text-status';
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
    topUnresolvedRefs: [],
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
    listRepos: async () => [repoRow(), repoRow({ repo_id: 'acme/valkey', graph_database: 'cg-valkey', languages: ['c'] })],
    listRecentJobs: async () => [job()],
    getJobEvents: async () => [],
    sampleGraph: async () => sample(),
    ...over,
  };
}

describe('renderInstanceStatus', () => {
  it('lists every repo with its vitals, plus instance totals', async () => {
    const data = await buildPortalData(sources());
    const out = renderInstanceStatus(data);
    expect(out).toContain('Instance:  cg.acme.workers.dev');
    expect(out).toContain('Catalog:   codegraph-registry');
    expect(out).not.toContain('Registry:'); // internal vocabulary, not user-facing
    // Both repos as table rows with counts.
    expect(out).toContain('acme/app');
    expect(out).toContain('acme/valkey');
    expect(out).toContain('1,000'); // nodes
    expect(out).toContain('3,000'); // edges
    // Instance totals roll up both repos.
    expect(out).toContain('2,000 nodes · 6,000 edges · 400 files');
    // Column headers present.
    for (const h of ['REPO', 'STATUS', 'FILES', 'NODES', 'EDGES', 'VERIFIED', 'BUILT', 'COMMIT', 'LANGUAGES']) {
      expect(out).toContain(h);
    }
    // One streamlined Explore block: repo detail, portal, terminal Q&A —
    // with a REAL repo name substituted (largest repo when no cwd match).
    expect(out).toContain('Explore:');
    expect(out).toContain('spannercg status --repo acme/');
    expect(out).toContain('spannercg status --dashboard');
    expect(out).toContain('code search & call-graph exploration');
    expect(out).toContain('--repo acme/'); // no <name> placeholder when repos exist
  });

  it('substitutes the caller-supplied example repo into the Explore commands', async () => {
    const data = await buildPortalData(sources());
    const out = renderInstanceStatus(data, { exampleRepo: 'acme/valkey' });
    expect(out).toContain('spannercg status --repo acme/valkey');
    expect(out).toContain('spannercg explore "<symbols>" --repo acme/valkey');
  });

  it('appends the local-directory bridge note when given', async () => {
    const data = await buildPortalData(sources());
    const out = renderInstanceStatus(data, { localNote: 'This directory is "acme/app" — its row is above.' });
    expect(out).toContain('This directory is "acme/app"');
  });

  it('renders an empty instance with onboarding guidance, not a bare table', async () => {
    const data = await buildPortalData(sources({ listRepos: async () => [] }));
    const out = renderInstanceStatus(data);
    expect(out).toContain('No repos are indexed on this instance yet');
    expect(out).toContain('spannercg index');
  });

  it('survives an unreachable graph db (sample null) without throwing', async () => {
    const data = await buildPortalData(sources({ sampleGraph: async () => null }));
    const out = renderInstanceStatus(data);
    expect(out).toContain('acme/app'); // row still present
  });
});

describe('matchRepo', () => {
  it('matches exact id, tail segment, and unique substring — case-insensitively', async () => {
    const { repos } = await buildPortalData(sources());
    expect(matchRepo(repos, 'acme/app')).toMatchObject({ ok: true });
    const tail = matchRepo(repos, 'VALKEY');
    expect(tail).toMatchObject({ ok: true });
    if (tail.ok) expect(tail.repo.identity.repoId).toBe('acme/valkey');
    const sub = matchRepo(repos, 'valk');
    expect(sub).toMatchObject({ ok: true });
  });

  it('reports ambiguous with the candidate list, unknown with all names', async () => {
    const { repos } = await buildPortalData(sources());
    const amb = matchRepo(repos, 'acme'); // substring of both
    expect(amb).toMatchObject({ ok: false, reason: 'ambiguous' });
    if (!amb.ok) expect(amb.names).toEqual(['acme/app', 'acme/valkey']);
    const unk = matchRepo(repos, 'nope');
    expect(unk).toMatchObject({ ok: false, reason: 'unknown' });
    if (!unk.ok) expect(unk.names).toContain('acme/app');
  });
});

describe('renderRepoDetail', () => {
  it('shows identity, scale, quality, and recent runs', async () => {
    const data = await buildPortalData(sources());
    const m = matchRepo(data.repos, 'app');
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    const out = renderRepoDetail(m.repo, data);
    expect(out).toContain('acme/app');
    expect(out).toContain('cg.acme.workers.dev');
    expect(out).toContain('Graph database:   cg-acme-app');
    expect(out).toContain('Files:   200');
    expect(out).toContain('Nodes:   1,000');
    expect(out).toContain('Compiler-verified relationships:');
    expect(out).toContain('Recent runs:');
    expect(out).toContain('index');
  });
});

describe('instanceStatusJson', () => {
  it('emits a compact machine-readable snapshot', async () => {
    const data = await buildPortalData(sources());
    const j = instanceStatusJson(data, '9.9.9') as {
      scope: string; version: string;
      instance: { repoCount: number; totalNodes: number };
      repos: Array<{ repoId: string; nodes: number; graphDatabase: string }>;
    };
    expect(j.scope).toBe('instance');
    expect(j.version).toBe('9.9.9');
    expect(j.instance.repoCount).toBe(2);
    expect(j.instance.totalNodes).toBe(2000);
    expect(j.repos.map((r) => r.repoId).sort()).toEqual(['acme/app', 'acme/valkey']);
    expect(j.repos[0]!.graphDatabase).toBeTruthy();
  });
});

/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal renderer — pure `PortalData` -> HTML. Asserts the SpannerCG brand and
 * plain-language copy are present, the numbers render, untrusted repo strings
 * are HTML-escaped (no XSS via repo id / file path), and live mode injects the
 * self-refresh poller.
 */
import { describe, it, expect } from 'vitest';
import { renderPortal } from '../src/portal/render';
import { buildPortalData, type PortalSources, type GraphSample } from '../src/portal/collect';
import type { RegistryRepoRow, RegistryJobRow, RegistryJobEventRow } from '../src/registry/registry-store';
import type { GraphStats } from '../src/types';
import type { PortalData } from '../src/portal/types';

const NOW = Date.parse('2026-08-21T12:00:00.000Z');

async function makeData(over: { repoId?: string; dominantPath?: string; events?: RegistryJobEventRow[] } = {}): Promise<PortalData> {
  const row: RegistryRepoRow = {
    repo_id: over.repoId ?? 'acme/app', git_remote: null, default_branch: 'main',
    graph_database: 'cg-acme-app', languages: ['typescript'], head_sha: 'abcdef1234',
    extractor_version: '25', artifact_policy: 'scip', writer_epoch: 1,
    active_job_id: null, updated_at: '2026-08-21T11:00:00.000Z',
  };
  const j: RegistryJobRow = {
    job_id: 'j1', epoch: 1, kind: 'index', target_sha: 'abcdef12', corpus_hash: null,
    state: 'DONE', stage_detail: null, artifact_uri: null, error_stage: null,
    error_message: null, worker: 'w1', heartbeat_at: null,
    created_at: '2026-08-21T11:00:00.000Z', finished_at: '2026-08-21T11:03:00.000Z',
  };
  const graphStats: GraphStats = {
    nodeCount: 12345, edgeCount: 30000, fileCount: 678,
    nodesByKind: { function: 5000 } as GraphStats['nodesByKind'],
    edgesByKind: { calls: 20000, references: 9000 } as GraphStats['edgesByKind'],
    filesByLanguage: { typescript: 678 } as GraphStats['filesByLanguage'],
    dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: NOW,
  };
  const sample: GraphSample = {
    stats: graphStats, unresolvedRefs: 100, unresolvedDistinct: 12,
    topUnresolvedRefs: [{ name: 'ASSERT_EQ', count: 60 }, { name: 'strcmp', count: 40 }],
    // Scoped to calls (20000) + references (9000) = 29000, per the sampler.
    edgesByProvenance: [{ provenance: 'scip', count: 21000 }, { provenance: 'tree-sitter', count: 8000 }],
    dominantFile: over.dominantPath ? { path: over.dominantPath, edgeCount: 999 } : null,
    indexedAtMs: NOW - 3600_000, schemaVersion: 25,
  };
  const src: PortalSources = {
    instance: { label: 'cg.acme.workers.dev', registryDatabase: 'codegraph-registry' },
    nowMs: NOW,
    listRepos: async () => [row],
    listRecentJobs: async () => [j],
    getJobEvents: async () => over.events ?? [],
    sampleGraph: async () => sample,
  };
  return buildPortalData(src);
}

describe('renderPortal', () => {
  it('renders the SpannerCG brand, plain-language copy, and the numbers', async () => {
    const html = renderPortal(await makeData());
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Spanner<b>CG</b>');
    expect(html).toContain('remote codebase knowledge');
    expect(html).toContain('SCIP-covered relationships');
    // The old metric LABEL stays gone (the bar legend/tip may use the phrase in prose).
    expect(html).not.toContain('>compiler-verified<');
    // The ratio bar explains itself: instant hover tip + persistent legend.
    expect(html).toContain('class="prov-wrap tip tip-d"');
    expect(html).toContain('prov-legend');
    expect(html).toContain('syntax-matched');
    expect(html).toContain('data-tip="Of the call and reference relationships'); // metric hover tip
    expect(html).toContain('acme/app');
    expect(html).toContain('Healthy');
    expect(html).toContain('12,345'); // grouped node count
    expect(html).toContain('72.4%'); // 21000 scip / 29000 scoped provenance total = 72.4%
    expect(html).toContain('cg.acme.workers.dev');
    // unresolved-references row: count folds open into the top contributors,
    // with a styled hover tip (data-tip, not native title) on the label
    expect(html).toContain('Unresolved references');
    expect(html).toContain('class="detail-k tip" data-tip="References to names');
    expect(html).not.toContain('info-tip" title='); // native ~1s title tooltip is gone
    expect(html).toContain('.tip:hover::after'); // instant CSS tip
    expect(html).toMatch(/<details class="gaps"><summary>100<\/summary>/);
    expect(html).toContain('12 distinct names · top 2 by occurrences'); // occurrences vs unique
    expect(html).toContain('ASSERT_EQ');
    expect(html).toContain('×60');
    expect(html).not.toContain('Known gaps');
    // the run strip carries an absolute timestamp (finished_at 11:03)
    expect(html).toContain('finished 2026-08-21 11:03 UTC');
  });

  it('explains the two upload stages and dates the run', async () => {
    const events: RegistryJobEventRow[] = [
      { seq: 1, at_time: '2026-08-21T11:00:00.000Z', from_state: null, to_state: 'PENDING', detail: null },
      { seq: 2, at_time: '2026-08-21T11:01:00.000Z', from_state: 'PENDING', to_state: 'PUSH_GRAPH', detail: null },
      { seq: 3, at_time: '2026-08-21T11:02:00.000Z', from_state: 'PUSH_GRAPH', to_state: 'PUSH_REGISTRY', detail: null },
      { seq: 4, at_time: '2026-08-21T11:03:00.000Z', from_state: 'PUSH_REGISTRY', to_state: 'DONE', detail: null },
    ];
    const html = renderPortal(await makeData({ events }));
    // the two middle stages carry an explanatory tip; PENDING/DONE do not
    expect(html).toContain('tip tip-c" data-tip="Uploads the code graph');
    expect(html).toContain('tip tip-c" data-tip="Registers the repo in the shared registry');
    // PENDING/DONE render as plain chips — no tooltip, exactly
    expect(html).toContain('<span class="step step-done">PENDING</span>');
    expect(html).toContain('<span class="step step-done">DONE</span>');
    expect(html).toContain('finished 2026-08-21 11:03 UTC');
  });

  it('HTML-escapes untrusted repo + path strings (no XSS)', async () => {
    const html = renderPortal(await makeData({
      repoId: '<script>alert(1)</script>',
      dominantPath: '"><img src=x onerror=alert(2)>',
    }));
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img src=x onerror');
  });

  it('injects the self-refresh poller only in live mode', async () => {
    const data = await makeData();
    const live = renderPortal(data, { live: true });
    const stat = renderPortal(data);
    expect(live).toContain("fetch('/api/state.json'");
    expect(live).toContain('· live');
    expect(stat).not.toContain('/api/state.json');
  });

  it('shows the explore search bar only on a live, search-capable page', async () => {
    const data = await makeData();
    const live = renderPortal(data, { live: true, search: true });
    expect(live).toContain('id="xq"'); // the query input (markup, not the always-present CSS)
    expect(live).toContain('<option value="acme/app">');
    expect(live).toContain("fetch('/api/search?repo=");
    expect(live).toContain("fetch('/api/suggest?repo="); // autocomplete wiring
    expect(live).toContain("fetch('/api/file?repo=");    // full-file viewer wiring
    expect(live).toContain("fetch('/api/graph?repo=");   // graph tab wiring
    expect(live).toContain('id="xmore"');
    expect(live).toContain('id="xmodal"');
    expect(live).toContain('id="xtg"');  // Graph tab
    expect(live).toContain('id="xgw"');  // graph canvas
    expect(live).toContain('id="xgmenu"'); // right-click expansion menu
    // zoomable canvas: fit-by-default plus buttons and pinch support
    expect(live).toContain('id="xzi"');
    expect(live).toContain('id="xzf"');
    expect(live).toContain('viewBox');
    expect(live).toContain("addEventListener('wheel'");
    // The bar sits BELOW the instance metadata bar, and the placeholder is
    // generic until /api/hint fills in a repo-specific example. (class="…"
    // anchors match markup only — bare names would hit the stylesheet.)
    expect(live.indexOf('class="inst-bar"')).toBeGreaterThan(0);
    expect(live.indexOf('class="inst-bar"')).toBeLessThan(live.indexOf('id="xf" class="explore-bar"'));
    expect(live).toContain('placeholder="Search a symbol…"');
    expect(live).not.toContain('dictFind');
    expect(live).toContain("fetch('/api/hint?repo=");
    // static snapshot: no server to answer /api/search
    expect(renderPortal(data)).not.toContain('id="xq"');
    // live but the server wired no runner
    expect(renderPortal(data, { live: true, search: false })).not.toContain('id="xq"');
  });

  it('always renders the light palette (no dark-mode blocks)', async () => {
    const html = renderPortal(await makeData());
    expect(html).not.toContain('prefers-color-scheme');
    expect(html).not.toContain('data-theme="dark"');
    expect(html).toContain('--bg:#f6f7f9'); // the light palette, unconditionally
  });

  it('shows an empty-state when the instance has no repos', async () => {
    const empty: PortalData = {
      instance: {
        label: 'cg.acme.workers.dev', registryDatabase: 'codegraph-registry',
        edition: null, processingUnits: null, repoCount: 0, totalNodes: 0,
        totalEdges: 0, totalFiles: 0, totalIndexedBytes: 0,
        reposByStatus: { indexing: 0, healthy: 0, stale: 0, failed: 0, never: 0, wedged: 0 },
      },
      repos: [], generatedAtMs: NOW,
    };
    const html = renderPortal(empty);
    expect(html).toContain('No repositories indexed on this instance yet');
    expect(html).toContain('spannercg index');
  });
});

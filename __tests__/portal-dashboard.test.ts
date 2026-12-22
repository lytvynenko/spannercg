/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Live dashboard server — routes, JSON API, the shared-snapshot cache, and a
 * clean shutdown. Uses an ephemeral port (0) and a fake collector, so no
 * Spanner and no fixed port.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { startDashboard, type DashboardHandle } from '../src/portal/dashboard';
import type { PortalData, RepoSummary } from '../src/portal/types';

const NOW = Date.parse('2026-08-21T12:00:00.000Z');

function fixture(): PortalData {
  return {
    instance: {
      label: 'cg.acme.workers.dev', registryDatabase: 'codegraph-registry',
      edition: null, processingUnits: null, repoCount: 0, totalNodes: 0,
      totalEdges: 0, totalFiles: 0, totalIndexedBytes: 0,
      reposByStatus: { indexing: 0, healthy: 0, stale: 0, failed: 0, never: 0, wedged: 0 },
    },
    repos: [], generatedAtMs: NOW,
  };
}

describe('startDashboard', () => {
  let handle: DashboardHandle | null = null;
  afterEach(async () => { if (handle) await handle.close(); handle = null; });

  it('serves the live HTML page at / and JSON at /api/state.json', async () => {
    handle = await startDashboard({ port: 0, collect: async () => fixture() });
    const page = await fetch(handle.url);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('Spanner<b>CG</b>');
    expect(html).toContain("fetch('/api/state.json'"); // live poller present

    const api = await fetch(handle.url + 'api/state.json');
    expect(api.status).toBe(200);
    expect(api.headers.get('content-type')).toContain('application/json');
    const data = await api.json();
    expect(data.generatedAtMs).toBe(NOW);
    expect(data.instance.label).toBe('cg.acme.workers.dev');
  });

  it('404s unknown paths', async () => {
    handle = await startDashboard({ port: 0, collect: async () => fixture() });
    const res = await fetch(handle.url + 'nope');
    expect(res.status).toBe(404);
  });

  it('shares one collection across rapid requests (snapshot cache)', async () => {
    let calls = 0;
    handle = await startDashboard({
      port: 0, cacheMs: 10_000, collect: async () => { calls++; return fixture(); },
    });
    await Promise.all([
      fetch(handle.url),
      fetch(handle.url + 'api/state.json'),
      fetch(handle.url),
    ]);
    expect(calls).toBe(1);
  });

  it('re-collects after the cache window elapses', async () => {
    let calls = 0;
    let clock = 1000;
    handle = await startDashboard({
      port: 0, cacheMs: 100, now: () => clock, collect: async () => { calls++; return fixture(); },
    });
    await fetch(handle.url + 'api/state.json');
    clock += 500; // past the 100ms window
    await fetch(handle.url + 'api/state.json');
    expect(calls).toBe(2);
  });

  it('returns 503 with a plain message when collection fails', async () => {
    handle = await startDashboard({
      port: 0, collect: async () => { throw new Error('Spanner unreachable'); },
    });
    const res = await fetch(handle.url);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Spanner unreachable');
  });
});

function repoFixture(repoId = 'valkey'): RepoSummary {
  return {
    identity: {
      repoId, gitRemote: null, defaultBranch: 'main', graphDatabase: `cg-${repoId}`,
      languages: ['c'], artifactPolicy: 'scip', extractorVersion: '25',
    },
    freshness: {
      headShaShort: 'abcdef12', headShaFull: 'abcdef1234', indexedAtMs: NOW,
      ageLabel: 'just now', schemaVersion: 25, activeHeartbeatAgeSec: null,
    },
    scale: { nodes: 10, edges: 20, files: 3, indexedBytes: 0, approxLoc: null, edgesPerNode: 2, filesByLanguage: [] },
    quality: {
      scipCoveragePct: null, scipCoveredFiles: null, edgesByProvenance: [],
      compilerVerifiedPct: null, refResolutionPct: null, unresolvedRefs: null,
      unresolvedDistinct: null, topUnresolvedRefs: [], languageCoverage: [],
    },
    shape: { nodesByKind: [], edgesByKind: [], dominantFile: null },
    scope: { indexedTree: [], excludePatterns: [], includePatterns: [], builtinExclusions: [] },
    jobs: [], status: 'healthy',
  };
}

function fixtureWithRepo(): PortalData {
  const data = fixture();
  return { ...data, repos: [repoFixture()], instance: { ...data.instance, repoCount: 1 } };
}

const emptyResult = {
  symbol: 'dictFind', kinds: ['function'], definitions: [], files: [],
  totalFiles: 0, totalOccurrences: 0, offset: 0, sourceUnavailable: false,
};

describe('GET /api/search + /api/suggest', () => {
  let handle: DashboardHandle | null = null;
  afterEach(async () => { if (handle) await handle.close(); handle = null; });

  type Search = NonNullable<Parameters<typeof startDashboard>[0]['search']>;
  type Suggest = NonNullable<Parameters<typeof startDashboard>[0]['suggest']>;
  const start = (search?: Search, suggest?: Suggest) =>
    startDashboard({ port: 0, collect: async () => fixtureWithRepo(), search, suggest });

  it('search runs the injected runner with the repo GRAPH DATABASE; the page shows the bar', async () => {
    const seen: string[] = [];
    handle = await start(async (db, q, offset) => { seen.push(`${db}:${q}:${offset}`); return emptyResult; });
    const res = await fetch(handle.url + 'api/search?repo=valkey&q=dictFind');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(emptyResult);

    // pagination: offset passes through (clamped to a sane integer)
    await fetch(handle.url + 'api/search?repo=valkey&q=dictFind&offset=10');
    await fetch(handle.url + 'api/search?repo=valkey&q=dictFind&offset=junk');
    expect(seen).toEqual(['cg-valkey:dictFind:0', 'cg-valkey:dictFind:10', 'cg-valkey:dictFind:0']);

    const html = await (await fetch(handle.url)).text();
    expect(html).toContain('id="xq"'); // markup, not the always-present CSS rules
    expect(html).toContain('id="xmore"');  // pagination button
    expect(html).toContain('id="xmodal"'); // file-viewer modal
    expect(html).toContain('<option value="valkey">');
  });

  it('file view runs the injected runner; 400s a missing path; 501s when absent', async () => {
    const calls: string[] = [];
    handle = await startDashboard({
      port: 0, collect: async () => fixtureWithRepo(),
      fileView: async (db, path, symbol) => {
        calls.push(`${db}:${path}:${symbol}`);
        return { path, content: 'int dictFind;', matchLines: [1], truncated: false };
      },
    });
    const res = await fetch(handle.url + 'api/file?repo=valkey&path=' + encodeURIComponent('src/dict.c') + '&q=dictFind');
    expect(res.status).toBe(200);
    expect((await res.json()).content).toBe('int dictFind;');
    expect(calls).toEqual(['cg-valkey:src/dict.c:dictFind']);
    expect((await fetch(handle.url + 'api/file?repo=valkey&path=&q=x')).status).toBe(400);
    expect((await fetch(handle.url + 'api/file?repo=nope&path=x&q=x')).status).toBe(400);
    await handle.close();

    handle = await start(async () => emptyResult); // no fileView wired
    expect((await fetch(handle.url + 'api/file?repo=valkey&path=x&q=x')).status).toBe(501);
  });

  it('501s when no runner is configured, and the page hides the search bar', async () => {
    handle = await start(undefined, undefined);
    expect((await fetch(handle.url + 'api/search?repo=valkey&q=x')).status).toBe(501);
    expect((await fetch(handle.url + 'api/suggest?repo=valkey&q=x')).status).toBe(501);
    const html = await (await fetch(handle.url)).text();
    expect(html).not.toContain('id="xq"');
  });

  it('400s an unknown repo and an empty query', async () => {
    handle = await start(async () => emptyResult);
    expect((await fetch(handle.url + 'api/search?repo=nope&q=x')).status).toBe(400);
    expect((await fetch(handle.url + 'api/search?repo=valkey&q=')).status).toBe(400);
  });

  it('429s the seventh concurrent search', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    handle = await start(async () => { await gate; return emptyResult; });
    const inflight = Array.from({ length: 6 }, (_, i) => fetch(handle!.url + `api/search?repo=valkey&q=q${i}`));
    await new Promise((r) => setTimeout(r, 50)); // let all six enter the runner
    const seventh = await fetch(handle.url + 'api/search?repo=valkey&q=seven');
    expect(seventh.status).toBe(429);
    release();
    for (const res of await Promise.all(inflight)) expect(res.status).toBe(200);
  });

  it('graph dispatches q vs id to the runner; 400s neither; 501s when absent', async () => {
    const calls: unknown[] = [];
    handle = await startDashboard({
      port: 0, collect: async () => fixtureWithRepo(),
      graph: async (db, req) => { calls.push([db, req]); return { error: 'fake' }; },
    });
    await fetch(handle.url + 'api/graph?repo=valkey&q=dictFind');
    await fetch(handle.url + 'api/graph?repo=valkey&id=node-123');
    expect(calls).toEqual([
      ['cg-valkey', { symbol: 'dictFind' }],
      ['cg-valkey', { nodeId: 'node-123' }],
    ]);
    expect((await fetch(handle.url + 'api/graph?repo=valkey')).status).toBe(400);
    expect((await fetch(handle.url + 'api/graph?repo=nope&q=x')).status).toBe(400);
    await handle.close();

    handle = await start(async () => emptyResult); // no graph runner wired
    expect((await fetch(handle.url + 'api/graph?repo=valkey&q=x')).status).toBe(501);
  });

  it('hint answers the repo graph database; failures fold to symbol:null; 501 when absent', async () => {
    handle = await startDashboard({
      port: 0, collect: async () => fixtureWithRepo(),
      hint: async (db) => (db === 'cg-valkey' ? { symbol: 'lookupCommand' } : { symbol: null }),
    });
    const ok = await fetch(handle.url + 'api/hint?repo=valkey');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ symbol: 'lookupCommand' });
    expect((await fetch(handle.url + 'api/hint?repo=nope')).status).toBe(400);
    await handle.close();

    handle = await start(async () => emptyResult); // no hint wired
    expect((await fetch(handle.url + 'api/hint?repo=valkey')).status).toBe(501);
  });

  it('suggest returns items, and folds a runner failure into an empty list', async () => {
    handle = await start(undefined, async (db, prefix) => {
      if (prefix === 'boom') throw new Error('spanner blip');
      return [{ name: 'dictFind', kinds: ['function'], count: 2 }];
    });
    const ok = await fetch(handle.url + 'api/suggest?repo=valkey&q=dictF');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ items: [{ name: 'dictFind', kinds: ['function'], count: 2 }] });

    const fail = await fetch(handle.url + 'api/suggest?repo=valkey&q=boom');
    expect(fail.status).toBe(200);
    expect(await fail.json()).toEqual({ items: [] });
  });
});

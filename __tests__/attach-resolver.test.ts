/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engineer-attach resolution (CUJ J3) — the repo commits only its identity
 * (repoId / git origin); coordinates live off-repo (env or machine config);
 * the graph database comes from a registry lookup. Covers identity sources,
 * coordinate precedence, the sync root-walk gate, and every typed failure of
 * the async resolver — all with fakes, no Spanner.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  readCommittedRepoId,
  gitOriginSlug,
  attachRepoIdentity,
  resolveRegistryCoords,
  hasAttachIdentity,
  resolveAttachBackend,
  __clearAttachCachesForTests,
} from '../src/db/attach-resolver';
import { isSpannerAttachRoot } from '../src/directory';
import type { RegistryRepoRow } from '../src/registry/registry-store';

const ENV_KEYS = [
  'SPANNERCG_URL', 'SPANNERCG_TOKEN', 'SPANNERCG_REGISTRY_DATABASE', 'SPANNERCG_SPANNER_DATABASE',
  'XDG_CONFIG_HOME', 'APPDATA',
];

let dir: string;
let configHome: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-'));
  configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xdg-'));
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  // Point the machine config at an isolated temp dir on every platform.
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.APPDATA = configHome;
  __clearAttachCachesForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(configHome, { recursive: true, force: true });
});

function writeMachineConfig(cfg: object): void {
  const d = path.join(configHome, 'spannercg');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(cfg));
  __clearAttachCachesForTests(); // the coords/result caches must see the new file
}

function writeRepoConfig(cfg: object): void {
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify(cfg));
  __clearAttachCachesForTests();
}

function writeGitOrigin(url: string): void {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
}

const row = (repoId: string, db: string): RegistryRepoRow => ({
  repo_id: repoId, git_remote: null, default_branch: 'main', graph_database: db,
  languages: ['go'], head_sha: 'abc', extractor_version: '25', artifact_policy: 'none',
  writer_epoch: 1, active_job_id: null, updated_at: '2026-08-21T00:00:00Z',
});

describe('repo identity', () => {
  it('reads a top-level repoId (the engineer-attach shape)', () => {
    writeRepoConfig({ repoId: 'acme/app', exclude: ['vendor/**'] });
    expect(readCommittedRepoId(dir)).toBe('acme/app');
  });

  it('falls back to registry.repoId (the writer-side shape)', () => {
    writeRepoConfig({ registry: { repoId: 'acme/writer', instance: 'i' } });
    expect(readCommittedRepoId(dir)).toBe('acme/writer');
  });

  it('derives owner/repo from https, scp-like, and ssh git origins', () => {
    for (const [url, want] of [
      ['https://github.com/acme/payments.git', 'acme/payments'],
      ['git@github.com:acme/payments.git', 'acme/payments'],
      ['ssh://git@gitlab.corp/platform/payments', 'platform/payments'],
      ['https://gitlab.corp/group/subgroup/payments.git', 'subgroup/payments'], // last two segments
    ] as const) {
      writeGitOrigin(url);
      expect(gitOriginSlug(dir), url).toBe(want);
    }
  });

  it('yields no identity for a bare dir, and committed repoId beats git origin', () => {
    expect(attachRepoIdentity(dir)).toBeNull();
    writeGitOrigin('https://github.com/from/origin.git');
    writeRepoConfig({ repoId: 'from/config' });
    expect(attachRepoIdentity(dir)).toBe('from/config');
  });
});

describe('registry coordinates (env → machine config)', () => {
  it('returns null when nothing names a Worker (fail-closed)', () => {
    expect(resolveRegistryCoords()).toBeNull();
  });

  it('reads the machine config, and env replaces it as a whole', () => {
    writeMachineConfig({ url: 'https://i1.example', token: 't1', registryDatabase: 'reg1' });
    expect(resolveRegistryCoords()).toEqual({ url: 'https://i1.example', token: 't1', database: 'reg1' });

    process.env.SPANNERCG_URL = 'http://localhost:9999';
    process.env.SPANNERCG_TOKEN = 't-env';
    process.env.SPANNERCG_REGISTRY_DATABASE = 'reg-env';
    __clearAttachCachesForTests(); // coords micro-cache would mask the env change
    expect(resolveRegistryCoords()).toEqual({ url: 'http://localhost:9999', token: 't-env', database: 'reg-env' });
  });
});

describe('hasAttachIdentity + isSpannerAttachRoot (sync gate)', () => {
  it('true only when BOTH a COMMITTED repoId and coordinates exist', () => {
    expect(hasAttachIdentity(dir)).toBe(false);           // neither
    writeRepoConfig({ repoId: 'acme/app' });
    expect(hasAttachIdentity(dir)).toBe(false);           // identity, no coords
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    expect(hasAttachIdentity(dir)).toBe(true);            // both
  });

  it('a git origin alone does NOT gate the walk — explicit opt-in only', () => {
    // Without this, every cloned repo on a configured machine became a
    // spannercg root: daemons + .spannercg/ in unrelated repos, and nested
    // clones shadowing their initialized ancestor.
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    writeGitOrigin('https://github.com/acme/app.git');
    expect(hasAttachIdentity(dir)).toBe(false);
    expect(isSpannerAttachRoot(dir)).toBe(false);
    // The origin still works as identity at explicit open time.
    expect(attachRepoIdentity(dir)).toBe('acme/app');
  });

  it('a whitespace-stuffed .git/config cannot wedge the gate (ReDoS guard)', () => {
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    // 4MB of newlines inside the origin section — the old regex went quadratic.
    fs.writeFileSync(path.join(dir, '.git', 'config'),
      '[remote "origin"]\n' + '\n'.repeat(4 * 1024 * 1024) + '\turl = x\n');
    const t0 = Date.now();
    expect(gitOriginSlug(dir)).toBeNull(); // over the size cap → no identity
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('isSpannerAttachRoot: identity gate only — a legacy spanner block no longer counts', () => {
    writeRepoConfig({ spanner: { instance: 'i', database: 'd' } });
    expect(isSpannerAttachRoot(dir)).toBe(false);         // coordinates in the repo are dead
    writeRepoConfig({ repoId: 'acme/app' });
    expect(isSpannerAttachRoot(dir)).toBe(false);         // no coords on this machine
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    expect(isSpannerAttachRoot(dir)).toBe(true);          // engineer-attach shape
  });
});

/** Test wrapper: the production result cache (60s fail TTL) would replay the
 *  first answer when only the injected lister changes — clear per call. */
async function resolveFresh(...args: Parameters<typeof resolveAttachBackend>) {
  __clearAttachCachesForTests();
  return resolveAttachBackend(...args);
}

describe('resolveAttachBackend', () => {
  it('short-circuits on the env pin; a committed spanner block is ignored', async () => {
    // A legacy committed block must NOT resolve — coordinates live off-repo.
    writeRepoConfig({ spanner: { instance: 'i', database: 'd', endpoint: 'localhost:15000' } });
    const dead = await resolveFresh(dir, { listRepos: async () => { throw new Error('must not be called'); } });
    expect(dead).toMatchObject({ ok: false, reason: 'no-identity' });
    process.env.SPANNERCG_URL = 'https://i.example';
    process.env.SPANNERCG_TOKEN = 't';
    process.env.SPANNERCG_SPANNER_DATABASE = 'd';
    const res = await resolveFresh(dir, { listRepos: async () => { throw new Error('must not be called'); } });
    expect(res).toMatchObject({ ok: true, source: 'env', cfg: { url: 'https://i.example', database: 'd' } });
  });

  it('resolves repoId → registry → graph_database', async () => {
    writeRepoConfig({ repoId: 'acme/app' });
    writeMachineConfig({ url: 'https://i1.example', token: 't1', registryDatabase: 'reg' });
    const res = await resolveFresh(dir, {
      listRepos: async (coords) => {
        expect(coords).toMatchObject({ url: 'https://i1.example', token: 't1', database: 'reg' });
        return [row('other/repo', 'cg-other'), row('acme/app', 'cg-acme-app')];
      },
    });
    expect(res).toMatchObject({
      ok: true, source: 'registry', repoId: 'acme/app',
      cfg: { url: 'https://i1.example', token: 't1', database: 'cg-acme-app' },
    });
  });

  it('matches case-insensitively only when unambiguous, never fuzzy', async () => {
    writeRepoConfig({ repoId: 'ACME/App' });
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    const ci = await resolveFresh(dir, { listRepos: async () => [row('acme/app', 'cg-a')] });
    expect(ci).toMatchObject({ ok: true, repoId: 'acme/app' });
    // Two case-variants → ambiguous → not registered (no guessing on attach).
    const ambiguous = await resolveFresh(dir, {
      listRepos: async () => [row('acme/app', 'cg-a'), row('Acme/App', 'cg-b')],
    });
    expect(ambiguous).toMatchObject({ ok: false, reason: 'repo-not-registered' });
    // A suffix match is NOT attachment-worthy either.
    writeRepoConfig({ repoId: 'app' });
    const suffix = await resolveFresh(dir, { listRepos: async () => [row('acme/app', 'cg-a')] });
    expect(suffix).toMatchObject({ ok: false, reason: 'repo-not-registered' });
  });

  it('returns each typed failure with actionable detail', async () => {
    // no identity
    let res = await resolveFresh(dir, { listRepos: async () => [] });
    expect(res).toMatchObject({ ok: false, reason: 'no-identity' });
    // identity, no coords
    writeRepoConfig({ repoId: 'acme/app' });
    res = await resolveFresh(dir, { listRepos: async () => [] });
    expect(res).toMatchObject({ ok: false, reason: 'no-coords' });
    if (!res.ok) expect(res.detail).toContain('spannercg connect');
    // coords, repo not in the phone book
    writeMachineConfig({ url: 'https://i1.example', token: 't1' });
    res = await resolveFresh(dir, { listRepos: async () => [row('other/repo', 'cg-o')] });
    expect(res).toMatchObject({ ok: false, reason: 'repo-not-registered' });
    // registry read blows up
    res = await resolveFresh(dir, { listRepos: async () => { throw new Error('ECONNREFUSED'); } });
    expect(res).toMatchObject({ ok: false, reason: 'registry-unreachable' });
    if (!res.ok) expect(res.detail).toContain('acme/app');
  });
});

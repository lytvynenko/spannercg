/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Cross-repo MCP routing over a REAL Spanner endpoint (Omni) — E3 / task #54.
 * Gate: SPANNERCG_OMNI_ENDPOINT=host:port (skipped otherwise).
 *
 * Machine-config-only model: each repo commits ONLY `{ repoId }` — cloud
 * coordinates never live in the repo. The writer phase pins them per push via
 * env (SPANNERCG_SPANNER_* names the graph database, SPANNERCG_REGISTRY_*
 * records the repo in the shared registry); the reader phase gets coordinates
 * OFF-repo (here: an explicit RepoRouter over the registry).
 *
 * Two repos on one instance; a ToolHandler bound to a RepoRouter must:
 *  - answer spannercg_explore with `repo: "<other>"` from the OTHER repo's
 *    graph, including its stored source bodies (no checkout of that repo);
 *  - keep the local (no-`repo`) path working;
 *  - list both repos;
 *  - self-heal an unknown `repo` with a success-shaped list (never isError).
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SpannerStore } from '../src/db/spanner-store';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import CodeGraph from '../src/index';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const RUN = Date.now().toString(36);
const REG_DB = `cg-xrmcp-reg-${RUN}`;
const A = { gdb: `cg-xrmcp-a-${RUN}`, repoId: 'acme/service-a' };
const B = { gdb: `cg-xrmcp-b-${RUN}`, repoId: 'acme/library-b' };
const B_BODY = "  return u + '?retry=1';";

/** Env keys that carry cloud coordinates (or point at the machine config) —
 *  saved + stripped in beforeAll so every phase sees ONLY what this test
 *  provides, restored in afterAll. */
const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_PROJECT', 'SPANNERCG_SPANNER_INSTANCE',
  'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_ENDPOINT', 'SPANNERCG_REGISTRY_PROJECT',
  'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE', 'SPANNERCG_REGISTRY_ENDPOINT',
  'SPANNERCG_REGISTRY_REPO_ID', 'XDG_CONFIG_HOME', 'APPDATA',
];

let dirA: string;

/** Writer env — the CI-writer signature: graph target pinned to this repo's
 *  database, registry stage pointed at the shared REG_DB. With no local
 *  .spannercg/, `index` defaults to the ephemeral stateless writer (push is
 *  the deliverable; nothing persists locally). */
function writerEnv(gdb: string, repoId: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1',
    SPANNERCG_STORE_SOURCE: '1',
    SPANNERCG_SPANNER_BACKEND: 'omni',
    SPANNERCG_SPANNER_DATABASE: gdb,
    SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
    SPANNERCG_REGISTRY_DATABASE: REG_DB,
    SPANNERCG_REGISTRY_REPO_ID: repoId,
  } as NodeJS.ProcessEnv;
}

/** Local env — NO cloud coordinates anywhere (process.env is stripped and the
 *  config home is an empty hermetic dir), so `index` builds the local
 *  .spannercg/ workbench only: no ephemeral default, no push. */
function localEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1',
  } as NodeJS.ProcessEnv;
}

function makeRepo(gdb: string, repoId: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrmcp-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  // The committed config carries ONLY the repo's identity — never coordinates.
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId }));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  try {
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dir, env: writerEnv(gdb, repoId), stdio: 'pipe' });
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    throw new Error(`writer index failed for ${repoId}:\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`);
  }
  return dir;
}

describeOmni('cross-repo MCP routing over Omni', () => {
  let handler: ToolHandler;
  let localCg: CodeGraph;
  let configHome: string;
  const saved: Record<string, string | undefined> = {};
  const dirs: string[] = [];

  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    // Hermetic config home with NO config.json: machine coordinates resolve to
    // nothing, so the only cloud coordinates any phase sees are the writer
    // env pins above.
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrmcp-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    __clearAttachCachesForTests();

    const dirB = makeRepo(B.gdb, B.repoId, {
      'builder.ts': `export function buildRequest(url: string): string {\n  return retryHook(url);\n}\nexport function retryHook(u: string): string {\n${B_BODY}\n}\n`,
    });
    dirA = makeRepo(A.gdb, A.repoId, {
      'main.ts': `export function handleOrder(id: string): string {\n  return id.toUpperCase();\n}\n`,
    });
    // service-a doubles as the LOCAL project: build its .spannercg/ workbench
    // with no coordinates in the env (purely local, no push).
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dirA, env: localEnv(), stdio: 'pipe' });
    dirs.push(dirA, dirB);
    localCg = await CodeGraph.open(dirA); // local = service-a
    handler = new ToolHandler(localCg);
    handler.setRepoRouter(new RepoRouter({ backend: 'omni', instance: 'default', gcpProjectId: 'default', database: REG_DB, endpoint: OMNI_ENDPOINT, repoId: '' }));
  }, 180_000);

  afterAll(async () => {
    if (!localCg) return;
    try { localCg?.destroy(); } catch { /* ignore */ }
    for (const [gdb] of [[A.gdb], [B.gdb], [REG_DB]] as const) {
      const st = SpannerStore.open(omniGraphConfig(gdb));
      await st.dropDatabase().catch(() => undefined);
      await st.close().catch(() => undefined);
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    if (configHome) fs.rmSync(configHome, { recursive: true, force: true });
  }, 60_000);

  const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n');

  it('explore repo:"library-b" returns library-b\'s flow + stored body (service-a is local)', async () => {
    const r = await handler.execute('spannercg_explore', { query: 'buildRequest retryHook', repo: 'library-b' });
    const out = text(r);
    expect(r.isError).not.toBe(true);
    expect(out).toContain('buildRequest');
    expect(out).toContain('retryHook');
    expect(out).toContain("u + '?retry=1'"); // stored body, no checkout of library-b
  }, 60_000);

  it('the local path (no repo) still answers about service-a', async () => {
    const r = await handler.execute('spannercg_node', { symbol: 'handleOrder', includeCode: true });
    const out = text(r);
    expect(out).toContain('handleOrder');
    expect(out).toContain('toUpperCase');
  });

  it('spannercg_list_repos lists both repos', async () => {
    const r = await handler.execute('spannercg_list_repos', {});
    const out = text(r);
    expect(out).toContain('acme/service-a');
    expect(out).toContain('acme/library-b');
  });

  it('an unknown repo self-heals with a success-shaped list (never isError)', async () => {
    const r = await handler.execute('spannercg_explore', { query: 'x', repo: 'nonesuch' });
    expect(r.isError).not.toBe(true);
    expect(text(r)).toContain('acme/library-b');
  });

  it('a unique short name resolves (library-b via "library-b")', async () => {
    const r = await handler.execute('spannercg_search', { query: 'buildRequest', repo: 'library-b' });
    expect(text(r)).toContain('buildRequest');
  });
});

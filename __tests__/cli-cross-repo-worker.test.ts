/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Cross-repo `--repo` over a REAL Spanner endpoint (Omni), driven through the
 * built CLI — the end-to-end proof for the read commands that gained `--repo`.
 * Gate: SPANNERCG_OMNI_ENDPOINT=host:port (skipped otherwise).
 *
 * Two repos on one instance. From service-a's checkout — and from a BARE
 * directory with no checkout at all (registry coords in env) — every read
 * command run with `--repo library-b` must answer from library-b's graph,
 * including its STORED source bodies (library-b is never checked out here). The
 * local (no-`--repo`) path must keep answering about service-a.
 *
 * The ToolHandler-level routing is covered by cross-repo-mcp-omni.test.ts; this
 * file pins that the CLI surface threads `--repo` through to the same machinery.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SpannerStore } from '../src/db/spanner-store';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const RUN = Date.now().toString(36);
const REG_DB = `cg-xrcli-reg-${RUN}`;
const A = { gdb: `cg-xrcli-a-${RUN}`, repoId: 'acme/service-a' };
const B = { gdb: `cg-xrcli-b-${RUN}`, repoId: 'acme/library-b' };
const B_BODY = "  return u + '?retry=1';";

let dirA = '';
let bareDir = '';
const dirs: string[] = [];

const CLI_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  SPANNERCG_NO_DAEMON: '1',
  SPANNERCG_NO_WATCHDOG: '1',
  SPANNERCG_WASM_RELAUNCHED: '1',
};
// Hermetic: the dev machine may carry its own machine config / env — scrub,
// then supply the READ-phase Layer 1 profile + registryDatabase (no
// SPANNERCG_SPANNER_DATABASE pin here so per-repo graph databases resolve
// through the registry).
for (const k of Object.keys(CLI_ENV)) {
  if (k.startsWith('SPANNERCG_REGISTRY_') || k.startsWith('SPANNERCG_SPANNER_')) delete CLI_ENV[k];
}
CLI_ENV.SPANNERCG_SPANNER_BACKEND = 'omni';
CLI_ENV.SPANNERCG_SPANNER_ENDPOINT = OMNI_ENDPOINT;
CLI_ENV.SPANNERCG_REGISTRY_DATABASE = REG_DB;

function makeRepo(gdb: string, repoId: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrcli-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  // Identity only — coordinates ride the writer child's env (the env-pin
  // ephemeral CI default); the push's registry row maps repoId → gdb.
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId }));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  execFileSync(process.execPath, [CLI, 'index', '--store-source'], {
    cwd: dir,
    env: {
      ...CLI_ENV,
      SPANNERCG_SPANNER_BACKEND: 'omni',
      SPANNERCG_SPANNER_DATABASE: gdb,
      SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
      SPANNERCG_REGISTRY_REPO_ID: repoId,
    },
    stdio: 'pipe',
  });
  return dir;
}

/** Run the CLI and return stdout; on non-zero exit, throw with stderr attached
 *  so a routing failure is legible instead of a bare "command failed". */
function cli(cwd: string, args: string[], extraEnv?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(process.execPath, [CLI, ...args], {
      cwd, encoding: 'utf-8', env: { ...CLI_ENV, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number };
    throw new Error(`spannercg ${args.join(' ')} exited ${e.status}\nstdout:\n${e.stdout}\nstderr:\n${e.stderr}`);
  }
}

describeOmni('cross-repo --repo over Omni (CLI)', () => {
  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    const dirB = makeRepo(B.gdb, B.repoId, {
      'builder.ts':
        `export function buildRequest(url: string): string {\n  return retryHook(url);\n}\n` +
        `export function retryHook(u: string): string {\n${B_BODY}\n}\n`,
      'builder.test.ts':
        `import { buildRequest } from './builder';\n` +
        `export function checks() { return buildRequest('u'); }\n`,
    });
    dirA = makeRepo(A.gdb, A.repoId, {
      'main.ts': `export function handleOrder(id: string): string {\n  return id.toUpperCase();\n}\n`,
    });
    // service-a also needs a LOCAL index for the no---repo test: a
    // coordinate-free run (Spanner/registry env stripped AND machine config
    // isolated to an empty scratch home — otherwise the child falls through to
    // this machine's real setup config) builds .spannercg/ without touching
    // any instance — the env-pinned onboarding above was ephemeral.
    const localEnv = { ...CLI_ENV };
    for (const k of Object.keys(localEnv)) {
      if (k.startsWith('SPANNERCG_REGISTRY_') || k.startsWith('SPANNERCG_SPANNER_')) delete localEnv[k];
    }
    const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrcli-home-'));
    dirs.push(scratchHome);
    localEnv.XDG_CONFIG_HOME = scratchHome;
    localEnv.APPDATA = scratchHome;
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dirA, env: localEnv, stdio: 'pipe' });
    bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrcli-bare-')); // no checkout, no spannercg.json
    dirs.push(dirA, dirB, bareDir);
  }, 180_000);

  afterAll(async () => {
    if (!dirA) return;
    for (const gdb of [A.gdb, B.gdb, REG_DB]) {
      const st = SpannerStore.open(omniGraphConfig(gdb));
      await st.dropDatabase().catch(() => undefined);
      await st.close().catch(() => undefined);
    }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }, 60_000);

  it('query --repo library-b finds library-b symbols (from service-a checkout)', () => {
    expect(cli(dirA, ['query', 'buildRequest', '--repo', 'library-b'])).toContain('buildRequest');
  }, 60_000);

  it('node --repo library-b returns the STORED body (library-b never checked out)', () => {
    const out = cli(dirA, ['node', 'retryHook', '--repo', 'library-b']);
    expect(out).toContain('retryHook');
    expect(out).toContain("u + '?retry=1'");
  }, 60_000);

  it('callers --repo library-b finds the caller of retryHook', () => {
    expect(cli(dirA, ['callers', 'retryHook', '--repo', 'library-b'])).toContain('buildRequest');
  }, 60_000);

  it('callees --repo library-b finds what buildRequest calls', () => {
    expect(cli(dirA, ['callees', 'buildRequest', '--repo', 'library-b'])).toContain('retryHook');
  }, 60_000);

  it('impact --repo library-b reports buildRequest as a dependent of retryHook', () => {
    expect(cli(dirA, ['impact', 'retryHook', '--repo', 'library-b'])).toContain('buildRequest');
  }, 60_000);

  it('files --repo library-b lists library-b files', () => {
    expect(cli(dirA, ['files', '--repo', 'library-b'])).toContain('builder.ts');
  }, 60_000);

  it('affected --repo library-b traces the test that depends on builder.ts', () => {
    expect(cli(dirA, ['affected', 'builder.ts', '--repo', 'library-b'])).toContain('builder.test.ts');
  }, 60_000);

  it('the local path (no --repo) still answers about service-a', () => {
    expect(cli(dirA, ['node', 'handleOrder'])).toContain('handleOrder');
  }, 60_000);

  it('an unknown --repo name lists the servable repos and exits non-zero', () => {
    let msg = '';
    try { cli(dirA, ['query', 'x', '--repo', 'nonesuch']); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('acme/library-b');
  }, 60_000);

  it('--repo works with NO local checkout — registry coords from env only', () => {
    const [host, port] = OMNI_ENDPOINT.split(':');
    const out = cli(bareDir, ['query', 'buildRequest', '--repo', 'library-b'], {
      SPANNERCG_SPANNER_BACKEND: 'omni',
      SPANNERCG_SPANNER_ENDPOINT: `${host}:${port ?? 15000}`,
      SPANNERCG_REGISTRY_DATABASE: REG_DB,
    });
    expect(out).toContain('buildRequest');
  }, 60_000);
});

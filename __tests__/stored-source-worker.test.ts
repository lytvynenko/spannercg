/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Stored source bodies over a REAL Spanner endpoint (Omni) — E3 / task #54.
 * Gate: SPANNERCG_OMNI_ENDPOINT=host:port (skipped otherwise).
 *
 * Proves the checkout-free serving contract that motivated the whole feature:
 * an index push stores each file's raw body, and a consumer with the graph
 * database but NO local source files reads full bodies back — byte-identical,
 * and only for files that HAVE a stored body. This is the regression guard for
 * the "explore/node show code with no checkout" acceptance criterion.
 *
 * Config model: the committed spannercg.json carries ONLY the repo's identity
 * ({ repoId }) — never a cloud coordinate. The writer CLI gets its graph
 * target and registry identity via SPANNERCG_SPANNER_* / SPANNERCG_REGISTRY_*
 * env pins in the child env; the reader resolves per-repo through the shared
 * registry (repoId → graph database) with registry coordinates from env.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SpannerStore } from '../src/db/spanner-store';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const RUN = Date.now().toString(36);
const GRAPH_DB = `cg-storesrc-${RUN}`;
const REG_DB = `cg-storesrcreg-${RUN}`;
const REPO = `acme/storesrc-${RUN}`;
const cfg = omniGraphConfig(GRAPH_DB);

const LIB = `export function fetchUser(id: string): string {\n  return decorate(id);\n}\nexport function decorate(s: string): string {\n  return validate(s) + '!';\n}\nexport function validate(s: string): string {\n  return s.trim();\n}\n`;

/** Every env knob the machine-config model reads — saved, scrubbed for the
 *  suite (so the dev machine's real config can't leak in), restored after. */
const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_PROJECT', 'SPANNERCG_SPANNER_INSTANCE',
  'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_REGISTRY_PROJECT', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE',
  'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_REGISTRY_REPO_ID', 'XDG_CONFIG_HOME', 'APPDATA',
] as const;

let dir: string;
let xdgHome: string;
const saved: Record<string, string | undefined> = {};

describeOmni('stored source bodies over Omni', () => {
  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);

    // Isolate coordinate resolution: scrub env pins, point the machine config
    // at an empty home. In-process resolution and spawned children both see
    // ONLY what this test provides.
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-storesrc-xdg-'));
    process.env.XDG_CONFIG_HOME = xdgHome;
    process.env.APPDATA = xdgHome;
    __clearAttachCachesForTests();

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-storesrc-'));
    fs.writeFileSync(path.join(dir, 'lib.ts'), LIB);
    // The committed file carries ONLY identity — no spanner/registry blocks.
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('init', '-q'); git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

    // Writer: CI-pinned. Graph target from SPANNERCG_SPANNER_*, registry
    // stage from SPANNERCG_REGISTRY_* — the push records repoId → GRAPH_DB in
    // the registry. Opt in to storing source bodies via --store-source.
    try {
      execFileSync(process.execPath, [CLI, 'index', '--quiet', '--store-source'], {
        cwd: dir,
        env: {
          ...process.env,
          SPANNERCG_NO_WATCHDOG: '1',
          SPANNERCG_WASM_RELAUNCHED: '1',
          SPANNERCG_TELEMETRY: '0',
          SPANNER_DISABLE_BUILTIN_METRICS: 'true',
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: GRAPH_DB,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
          SPANNERCG_REGISTRY_DATABASE: REG_DB,
          SPANNERCG_REGISTRY_REPO_ID: REPO,
        } as NodeJS.ProcessEnv,
        stdio: 'pipe',
      });
    } catch (err) {
      const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
      throw new Error(`writer index failed: ${e.message}\n--- stdout ---\n${e.stdout}\n--- stderr ---\n${e.stderr}`);
    }

    // Reader phases resolve per-repo THROUGH THE REGISTRY: Layer 1 profile +
    // registryDatabase in process env, and deliberately NO
    // SPANNERCG_SPANNER_DATABASE pin — the graph database name must come from
    // the registry row the writer's push recorded.
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = OMNI_ENDPOINT;
    process.env.SPANNERCG_REGISTRY_DATABASE = REG_DB;
    __clearAttachCachesForTests();
  }, 120_000);

  afterAll(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
    if (!dir) return;
    for (const db of [GRAPH_DB, REG_DB]) {
      const st = SpannerStore.open(omniGraphConfig(db));
      await st.dropDatabase().catch(() => undefined);
      await st.close().catch(() => undefined);
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (xdgHome) fs.rmSync(xdgHome, { recursive: true, force: true });
  }, 60_000);

  it('the committed spannercg.json still carries only identity — coordinates never touch the repo', () => {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'spannercg.json'), 'utf8')) as Record<string, unknown>;
    expect(parsed.repoId).toBe(REPO);
    // No spanner/registry blocks, no coordinate keys — before OR after index.
    expect(Object.keys(parsed).sort()).toEqual(['repoId']);
  });

  it('index stores each file body byte-identically', async () => {
    const store = SpannerStore.open(cfg);
    try {
      const got = await store.getFileContents(['lib.ts']);
      expect(got.get('lib.ts')).toBe(LIB);
    } finally {
      await store.close();
    }
  });

  it('getFileContents returns only files that HAVE a stored body', async () => {
    const store = SpannerStore.open(cfg);
    try {
      const got = await store.getFileContents(['lib.ts', 'does-not-exist.ts']);
      expect([...got.keys()]).toEqual(['lib.ts']);
    } finally {
      await store.close();
    }
  });

  it('a consumer with the graph DB but NO local checkout reads full bodies', async () => {
    // Fresh scratch dir committing ONLY the repo's identity — no source files
    // on disk, no coordinates. The registry lookup finds the graph database.
    const reader = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-storesrc-reader-'));
    fs.writeFileSync(path.join(reader, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    __clearAttachCachesForTests();
    try {
      const { default: CodeGraph } = await import('../src/index');
      const cg = await CodeGraph.openForQueries(reader);
      try {
        expect(cg.isAttached()).toBe(true);
        const { createSourceProvider } = await import('../src/mcp/source-provider');
        const src = createSourceProvider(cg);
        const body = await src.text('lib.ts');
        expect(body).toBe(LIB);                                   // full body, no checkout
        expect(await src.freshness('lib.ts')).toBe('as-built');   // no local file to compare
      } finally {
        cg.destroy();
      }
    } finally {
      fs.rmSync(reader, { recursive: true, force: true });
    }
  }, 60_000);

  it('default index (without opt-in) stores symbols only — file_contents remains empty', async () => {
    const defaultDb = `cg-storesrc-def-${RUN}`;
    const defaultRepo = `acme/storesrc-def-${RUN}`;
    const defDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-storesrc-def-'));
    try {
      fs.writeFileSync(path.join(defDir, 'lib.ts'), LIB);
      fs.writeFileSync(path.join(defDir, 'spannercg.json'), JSON.stringify({ repoId: defaultRepo }));
      const git = (...a: string[]) => execFileSync('git', a, { cwd: defDir, stdio: 'pipe' });
      git('init', '-q'); git('add', '-A');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

      execFileSync(process.execPath, [CLI, 'index', '--quiet'], {
        cwd: defDir,
        env: {
          ...process.env,
          SPANNERCG_NO_WATCHDOG: '1',
          SPANNERCG_WASM_RELAUNCHED: '1',
          SPANNERCG_TELEMETRY: '0',
          SPANNER_DISABLE_BUILTIN_METRICS: 'true',
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: defaultDb,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
          SPANNERCG_REGISTRY_DATABASE: REG_DB,
          SPANNERCG_REGISTRY_REPO_ID: defaultRepo,
        } as NodeJS.ProcessEnv,
        stdio: 'pipe',
      });

      const store = SpannerStore.open(omniGraphConfig(defaultDb));
      try {
        const got = await store.getFileContents(['lib.ts']);
        expect(got.size).toBe(0);
        expect(await store.getMetadata('store_source')).toBe('0');
        expect((await store.getNodesByName('fetchUser')).length).toBe(1);
      } finally {
        await store.dropDatabase().catch(() => undefined);
        await store.close().catch(() => undefined);
      }
    } finally {
      fs.rmSync(defDir, { recursive: true, force: true });
    }
  }, 60_000);
});

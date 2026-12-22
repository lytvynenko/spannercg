/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Nightly chaos soak (plan phase 4): seeded random crash points, N rounds,
 * convergence oracle after every round — zero tolerated failures. Skipped
 * unless SPANNERCG_CHAOS_RUNS is set (it is slow by design):
 *   SPANNERCG_CHAOS_RUNS=25 SPANNERCG_OMNI_ENDPOINT=localhost:15000 \
 *     npx vitest run __tests__/registry-chaos-omni.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { RegistryStore } from '../src/registry/registry-store';
import { SpannerStore } from '../src/db/spanner-store';
import { OMNI_ENDPOINT, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const RUNS = Number(process.env.SPANNERCG_CHAOS_RUNS ?? 0);
const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const TTL_MS = 4_000;
const POINTS = ['after-claim', 'after-plan', 'graph-slab:1', 'graph-slab:2', 'between-pushes', 'registry-request:1', 'before-commit'];

// Deterministic PRNG (mulberry32) — the seed is printed so any failing
// sequence replays exactly.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let dir: string; let graphDb: string; let regDb: string;
const REPO = 'acme/chaos';

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Cloud coordinates live OFF-repo (machine-config-only model): the
    // committed spannercg.json carries only { repoId }; children get the
    // graph target and the registry stage pinned via env.
    SPANNERCG_SPANNER_BACKEND: 'omni',
    SPANNERCG_SPANNER_DATABASE: graphDb,
    SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
    SPANNERCG_REGISTRY_DATABASE: regDb,
    SPANNERCG_REGISTRY_REPO_ID: REPO,
    SPANNERCG_JOB_TTL_MS: String(TTL_MS), SPANNERCG_PUSH_FILE_SLAB: '1',
    SPANNERCG_REGISTRY_GROUPS: '1', SPANNERCG_NO_WATCHDOG: '1',
    SPANNERCG_PPID_POLL_MS: '0', SPANNERCG_WASM_RELAUNCHED: '1', ...extra,
  };
}

// Rounds drive `sync` — the daily writer. It rides the same push/claim/
// fence/heal machinery (and the same SPANNERCG_TEST_* crash seams) as
// `index`, but is not subject to the #58 onboarding gate, which refuses
// `index` outright once the repo is DONE. `index` appears only in the
// fixture's first build below.
function run(extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'sync'], { cwd: dir, env: env(extra) });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

beforeAll(async (ctx) => {
  if (RUNS <= 0) return;
  await requireOrSkipOmni(ctx);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-chaos-'));
  const suffix = process.pid % 10000;
  graphDb = `cg-it-chaos-${suffix}`;
  regDb = `cg-it-chaosreg-${suffix}`;
  for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, `c${i}.ts`), `export function g${i}(): number {\n  return ${i};\n}\n`);
  // Identity-only committed config — coordinates ride the env pins in env().
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  // Pre-create .spannercg/ (the CLI's own self-bootstrap call): with the
  // SPANNERCG_SPANNER_* pin set and no .spannercg/ yet, `index` defaults to
  // --ephemeral — this soak is about the persistent local-workbench writer.
  const boot = await CodeGraph.init(dir, { index: false });
  boot.destroy();
  execFileSync(process.execPath, [CLI, 'index'], { cwd: dir, env: env() });
}, 180_000);

afterAll(async () => {
  if (!dir) return;
  for (const [Store, db] of [[RegistryStore, regDb], [SpannerStore, graphDb]] as const) {
    const st = (Store as typeof RegistryStore).open(omniGraphConfig(db));
    await st.dropDatabase().catch(() => undefined);
    await st.close().catch(() => undefined);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe.runIf(RUNS > 0)('chaos soak: random crash points, always converges', () => {
  it(`survives ${RUNS} seeded rounds`, async () => {
    const seed = Number(process.env.SPANNERCG_CHAOS_SEED ?? Math.floor(Math.random() * 2 ** 31));
    console.log(`chaos seed: ${seed} (replay with SPANNERCG_CHAOS_SEED=${seed})`);
    const rand = rng(seed);
    for (let round = 0; round < RUNS; round++) {
      const victim = Math.floor(rand() * 4);
      fs.appendFileSync(path.join(dir, `c${victim}.ts`), `// r${round}\n`);
      const point = POINTS[Math.floor(rand() * POINTS.length)]!;
      const crashed = await run({ SPANNERCG_TEST_CRASH_AT: point });
      // 43 = injected crash; 0 = the point wasn't reached (e.g. empty diff
      // stage) or claim refused (soft-warn) — both legal.
      expect([0, 43], `round ${round} point ${point}:\n${crashed.out}`).toContain(crashed.code);
      await new Promise((r) => setTimeout(r, TTL_MS + 1_200)); // let any claim go stale
      const heal = await run();
      expect(heal.code, `round ${round} heal:\n${heal.out}`).toBe(0);
      const again = await run();
      expect(again.code).toBe(0);
      expect(again.out).toMatch(/already up to date|pushed 0|unchanged\)/);
    }
  }, RUNS * 60_000);
});

/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry phase 3: the FUSED job lifecycle end-to-end — cg.pushToSpanner
 * with both spanner + registry configured runs as a claimed, fenced,
 * heartbeated job: graph push → registry push → guarded commit point →
 * DONE with head_sha advanced. Also pins the live-job exclusion the CLI
 * surface relies on (#36 case 3).
 */
import { it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { RegistryStore } from '../src/registry/registry-store';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
});

describeOmni('fused job lifecycle (claimed pushes) against local Omni', () => {
  it('pushToSpanner runs as a job: DONE, head_sha, receipts; live job excludes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-joblife-'));
    const suffix = process.pid % 10000;
    const graphDb = `cg-it-life-${suffix}`;
    const regDb = `cg-it-lifereg-${suffix}`;
    const REPO = 'acme/lifecycle';
    fs.writeFileSync(path.join(dir, 'a.ts'), "export function alpha(): number {\n  return 1;\n}\n");
    // The committed spannercg.json carries ONLY the repo's identity — cloud
    // coordinates never live in the repo (machine-config-only model).
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim();

    // Coordinates come from the env pins (the raw CI/test mode): the graph
    // target short-circuits pushToSpanner to exactly graphDb, and the
    // registry pin (Layer 1 + repoId) activates the claim/ledger stage
    // against regDb.
    const pins: Record<string, string> = {
      SPANNERCG_SPANNER_BACKEND: 'omni',
      SPANNERCG_SPANNER_DATABASE: graphDb,
      SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
      SPANNERCG_REGISTRY_DATABASE: regDb,
      SPANNERCG_REGISTRY_REPO_ID: REPO,
    };
    const savedEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(pins)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
    __clearAttachCachesForTests();

    process.env.SPANNERCG_JOB_TTL_MS = '5000';
    const cg = await CodeGraph.init(dir, { index: false });
    let reg: RegistryStore | null = null;
    try {
      await cg.indexAll();
      const first = await cg.pushToSpanner();
      expect(first.filesPushed).toBe(1);
      // The fused push must SURFACE its registry stage (task #42: it ran
      // silently — the result was discarded, and at IntelliJ scale the CLI
      // showed a 7-minute unexplained gap). The CLI's "Registry: ..." line
      // renders from this field.
      expect(first.registry).toBeTruthy();
      expect(first.registry!.filesPushed).toBe(1);

      reg = RegistryStore.open(omniRegistryCoords(regDb));
      const q = (reg as unknown as { q<T>(s: string, p?: object): Promise<T[]> }).q.bind(reg);
      const repoRow = (await q<{ head_sha: string; active_job_id: string | null }>(
        'SELECT head_sha, active_job_id FROM repos WHERE repo_id = @r', { r: REPO }
      ))[0]!;
      expect(repoRow.head_sha).toBe(head);
      expect(repoRow.active_job_id).toBeNull();
      const jobs = await q<{ state: string; kind: string }>(
        'SELECT state, kind FROM index_jobs WHERE repo_id = @r', { r: REPO }
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.state).toBe('DONE');
      const receipts = await q<{ n: number }>('SELECT COUNT(*) AS n FROM registry_files WHERE repo_id = @r', { r: REPO });
      expect(Number(receipts[0]!.n)).toBe(1);
      const fence = await q<{ value: string }>('SELECT 1 AS value', {});
      void fence;

      // Convergent second run: another DONE job, zero files moved — and the
      // registry stage reports its no-op too.
      const second = await cg.pushToSpanner();
      expect(second.filesPushed).toBe(0);
      expect(second.registry).toMatchObject({ filesPushed: 0, filesRemoved: 0 });

      // Live-job exclusion (#36 case 3): hold a fresh claim, then push.
      const ledger = new (JobLedger as unknown as new (s: RegistryStore, ttl: number) => JobLedger)(reg, 60_000);
      const blocker = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: head, artifactCarried: true });
      expect(blocker.claimed).toBe(true);
      await expect(cg.pushToSpanner()).rejects.toThrow(/already running/);
      // Release and verify the world still converges.
      await ledger.fail((blocker as { handle: import('../src/registry/job-ledger').JobHandle }).handle, { stage: 'PUSH_GRAPH', message: 'released by test' });
      const third = await cg.pushToSpanner();
      expect(third.filesPushed).toBe(0);

      // F16 at the CLI layer: an amended HEAD is NOT a descendant of
      // head_sha → refuse. The rollback path is now drop + re-index (#58):
      // the FULL ritual — registry purge AND graph database drop. A partial
      // rollback (registry purged, graph kept) is exactly the half-state the
      // graph-side writer fence rejects ("superseded at claim time"), so the
      // rebuild pushes through a fresh instance against a fresh database,
      // as a new `spannercg index` process would.
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--amend', '-m', 'rewritten');
      await expect(cg.pushToSpanner()).rejects.toThrow(/not a descendant/);
      const { planDropRepo, executeDropRepo } = await import('../src/registry/drop-repo');
      const { SpannerStore } = await import('../src/db/spanner-store');
      const plan = await planDropRepo(reg, REPO);
      await executeDropRepo({
        reg,
        openGraph: async (database) => SpannerStore.open(omniGraphConfig(database)),
        createGraph: async (database) => SpannerStore.create(omniGraphConfig(database)),
        plan,
        unbindRoot: null,
      });
      const cg2 = await CodeGraph.open(dir);
      try {
        const rolled = await cg2.pushToSpanner();
        expect(rolled.filesPushed).toBe(1); // fresh remote: full re-push
        expect(rolled.registry).toMatchObject({ filesPushed: 1 });
      } finally {
        cg2.destroy();
      }
    } finally {
      delete process.env.SPANNERCG_JOB_TTL_MS;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      __clearAttachCachesForTests();
      const cleanup = RegistryStore.open(omniRegistryCoords(regDb));
      await cleanup.dropDatabase().catch(() => undefined);
      await cleanup.close().catch(() => undefined);
      await reg?.close().catch(() => undefined);
      const { SpannerStore } = await import('../src/db/spanner-store');
      const g = SpannerStore.open(omniGraphConfig(graphDb));
      await g.dropDatabase().catch(() => undefined);
      await g.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

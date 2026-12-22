/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry phase 3: the job ledger against local Omni — claim semantics,
 * takeover with planned-heal capture, predicated self-fencing, the guarded
 * commit point, and artifact-policy self-configuration. TTL compressed to
 * seconds via SPANNERCG_JOB_TTL_MS so takeover is testable in-suite.
 */
import { it, expect, beforeAll } from 'vitest';
import { RegistryStore } from '../src/registry/registry-store';
import { JobLedger, HeartbeatRunner, newJobId } from '../src/registry/job-ledger';
import { describeOmni, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeOmni('job ledger against local Omni', () => {
  it('claim, exclusion, adoption, takeover+heal, fencing, commit point, artifact policy', async () => {
    const cfg = omniRegistryCoords(`cg-it-ledger-${process.pid % 10000}`);
    const store = await RegistryStore.create(cfg);
    const TTL = 5_000; // compressed
    const ledger = new (JobLedger as unknown as new (s: RegistryStore, ttl: number) => JobLedger)(store, TTL);
    const REPO = 'square/okhttp';
    try {
      await store.ensureRepo(REPO, { graphDatabase: 'cg-okhttp' });

      // (a) First claim wins; epoch 1; heartbeat set at claim (F14 shape).
      const id1 = newJobId();
      const c1 = await ledger.claim({ repoId: REPO, jobId: id1, kind: 'index', targetSha: 'sha-1', artifactCarried: true });
      expect(c1.claimed).toBe(true);
      const h1 = (c1 as { handle: { epoch: number } }).handle;
      expect(h1.epoch).toBe(1);

      // (b) A second claimant with a DIFFERENT id is refused while fresh.
      const c2 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: 'sha-1', artifactCarried: true });
      expect(c2).toEqual({ claimed: false, reason: 'writer-active' });

      // (c) Adoption: re-claiming with the SAME pre-generated id is
      // recognized as one's own ambiguous commit (§4.1 step 2a).
      const c3 = await ledger.claim({ repoId: REPO, jobId: id1, kind: 'index', targetSha: 'sha-1', artifactCarried: true });
      expect(c3.claimed).toBe(true);
      expect((c3 as { adopted: boolean }).adopted).toBe(true);

      // (d) The owner works: plan persisted, then PUSH_GRAPH.
      const fullH1 = (c1 as { handle: import('../src/registry/job-ledger').JobHandle }).handle;
      expect(await ledger.persistPlannedFiles(fullH1, ['x.ts', 'y.ts'])).toBe(true);
      expect(await ledger.transition(fullH1, 'PENDING', 'PUSH_GRAPH', 'planned 2')).toBe(true);

      // (e) Heartbeats go stale (no runner) → a new claimant takes over,
      // ABANDONs the old job, and receives its planned files for healing.
      await sleep(TTL + 1_500);
      const id2 = newJobId();
      const c4 = await ledger.claim({ repoId: REPO, jobId: id2, kind: 'index', targetSha: 'sha-2', artifactCarried: true });
      expect(c4.claimed).toBe(true);
      const h2 = (c4 as { handle: import('../src/registry/job-ledger').JobHandle }).handle;
      expect(h2.epoch).toBe(2);
      expect((c4 as { plannedHeal: string[] }).plannedHeal.sort()).toEqual(['x.ts', 'y.ts']);

      // (f) The ZOMBIE self-fences: every predicated write bounces.
      expect(await ledger.heartbeat(fullH1)).toBe(false);
      expect(await ledger.transition(fullH1, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(false);
      expect(await ledger.commitPoint(fullH1, { targetSha: 'sha-1', artifactCarried: true })).toBe(false);

      // (g) The successor proceeds to a guarded commit point; the FIRST
      // artifact-carrying DONE self-configures artifact_policy → 'required'.
      expect(await ledger.transition(h2, 'PENDING', 'PUSH_GRAPH')).toBe(true);
      expect(await ledger.transition(h2, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(true);
      expect(await ledger.commitPoint(h2, { targetSha: 'sha-2', artifactCarried: true })).toBe(true);
      const repoRow = (await (store as unknown as { q<T>(s: string, p?: object): Promise<T[]> })
        .q<{ head_sha: string; artifact_policy: string; active_job_id: string | null }>(
          'SELECT head_sha, artifact_policy, active_job_id FROM repos WHERE repo_id = @r', { r: REPO }
        ))[0]!;
      expect(repoRow.head_sha).toBe('sha-2');
      expect(repoRow.artifact_policy).toBe('required');
      expect(repoRow.active_job_id).toBeNull();

      // (h) Task #37, registry side: the policy now REFUSES artifact-less jobs.
      const c5 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: 'sha-3', artifactCarried: false });
      expect(c5).toEqual({ claimed: false, reason: 'artifact-required' });

      // (i) A fresh artifact-carrying claim works; FAILED persists forensics
      // and frees the repo immediately (terminal jobs never block claims).
      const c6 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true });
      expect(c6.claimed).toBe(true);
      const h3 = (c6 as { handle: import('../src/registry/job-ledger').JobHandle }).handle;
      expect(await ledger.fail(h3, { stage: 'PUSH_GRAPH', message: 'boom\nstack...', logUri: 'file:///tmp/x.log' })).toBe(true);
      const jobRow = (await (store as unknown as { q<T>(s: string, p?: object): Promise<T[]> })
        .q<{ state: string; error_stage: string; error_message: string }>(
          'SELECT state, error_stage, error_message FROM index_jobs WHERE repo_id = @r AND job_id = @j',
          { r: REPO, j: h3.jobId }
        ))[0]!;
      expect(jobRow.state).toBe('FAILED');
      expect(jobRow.error_stage).toBe('PUSH_GRAPH');
      expect(jobRow.error_message).toContain('boom');
      const c7 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true });
      expect(c7.claimed).toBe(true); // FAILED never blocks

      // (j) HeartbeatRunner keeps a live job claimable-proof and assertLive
      // trips once its beats start bouncing (fenced).
      const h4 = (c7 as { handle: import('../src/registry/job-ledger').JobHandle }).handle;
      const runner = new HeartbeatRunner(ledger, h4);
      runner.start();
      await sleep(1_600); // > one interval (TTL/6 ≈ 833ms)
      const c8 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true });
      expect(c8).toEqual({ claimed: false, reason: 'writer-active' }); // runner kept it fresh
      expect(() => runner.assertLive()).not.toThrow();
      runner.stop();
      expect(await ledger.fail(h4, { stage: 'PUSH_GRAPH', message: 'cleanup' })).toBe(true);
    } finally {
      await store.dropDatabase().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  }, 120_000);
});

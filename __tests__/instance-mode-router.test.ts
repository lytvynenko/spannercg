/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Instance mode (CUJ-C / task #62): a daemon started with NO local project must
 * still bind the cross-repo router from the machine config / env, so `repo`-
 * targeted queries work for an engineer who has NOT checked out any repo.
 *
 * Regression: the engine's doInitialize returned early when
 * findNearestCodeGraphRoot found no `.spannercg/`, so configureRepoRouter was
 * never called and every `repo` query answered "isn't bound to a shared
 * instance" — even though `spannercg setup` had written the instance and the
 * in-process path resolved it fine.
 *
 * No backend needed: a dead local endpoint makes the (now-bound) router fail at
 * the REGISTRY level ("can't reach…") instead of the NULL-router level
 * ("isn't bound…"). The distinction between those two messages IS the fix.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCPEngine } from '../src/mcp/engine';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';

const ENV_KEYS = [
  'SPANNERCG_URL', 'SPANNERCG_TOKEN',
  'SPANNERCG_REGISTRY_DATABASE',
] as const;

describe('instance-mode cross-repo router (task #62)', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // A dead local URL, so a registry read fails fast.
    process.env.SPANNERCG_TOKEN = 'unit';
    process.env.SPANNERCG_URL = 'http://127.0.0.1:1'; // nothing listening → fast fail
    process.env.SPANNERCG_REGISTRY_DATABASE = 'codegraph-registry';
    __clearAttachCachesForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
  });

  it('binds the router with NO local .spannercg/, so `repo` queries are not "not bound"', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-instmode-')); // empty: no .spannercg/
    const engine = new MCPEngine();
    try {
      await engine.ensureInitialized(dir);
      const handler = engine.getToolHandler();
      const res = await handler.execute('spannercg_explore', { query: 'x', repo: 'valkey' });
      const text = res.content[0]?.text ?? '';

      // THE fix: the router is bound, so we never see the null-router message…
      expect(text).not.toContain("isn't bound to a shared instance");
      // …instead the bound router fails at the registry (dead endpoint).
      expect(text).toMatch(/reach the shared instance|registry is unavailable/i);
      // And it stays success-shaped guidance, never a hard error.
      expect(res.isError).toBeFalsy();
    } finally {
      engine.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

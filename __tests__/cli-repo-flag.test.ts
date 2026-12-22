/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `--repo <name>` on the read commands (query/callers/callees/impact/files/
 * node/affected): because the graph lives in Spanner, every read command can
 * target a repo indexed on the shared instance with no local checkout, exactly
 * like the MCP tools' `repo` argument.
 *
 * Hermetic half (this file): no Spanner needed. It pins two contracts for EVERY
 * read command:
 *   1. `--help` advertises `--repo` (so the affordance is discoverable), and
 *   2. with NO shared instance configured, `--repo X` fails fast with the
 *      "No shared instance is configured" guidance and a non-zero exit — which
 *      only happens if the flag is actually threaded through to the shared
 *      resolver in that command.
 *
 * The true cross-repo routing (a `--repo` query answered from another repo's
 * graph, no checkout) is proven end-to-end over a real endpoint in
 * cli-cross-repo-worker.test.ts.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

/** Every read command that gained `--repo`, with a minimal arg vector. */
const READ_COMMANDS: Array<{ name: string; args: string[] }> = [
  { name: 'query', args: ['query', 'FooBar'] },
  { name: 'callers', args: ['callers', 'FooBar'] },
  { name: 'callees', args: ['callees', 'FooBar'] },
  { name: 'impact', args: ['impact', 'FooBar'] },
  { name: 'files', args: ['files'] },
  { name: 'node', args: ['node', 'FooBar'] },
  { name: 'affected', args: ['affected', 'src/a.ts'] },
];

/**
 * Run the built CLI capturing stdout/stderr/exit without throwing on non-zero.
 * The env is scrubbed of every registry/spanner coordinate and pointed at an
 * empty XDG_CONFIG_HOME so NO shared instance resolves — the deterministic
 * "unconfigured" state the assertions rely on.
 */
function runIsolated(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SPANNERCG_NO_DAEMON: '1',
    SPANNERCG_WASM_RELAUNCHED: '1',
    XDG_CONFIG_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'cg-repoflag-cfg-')),
    HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'cg-repoflag-home-')),
  };
  for (const k of Object.keys(env)) {
    if (k.startsWith('SPANNERCG_REGISTRY_') || k.startsWith('SPANNERCG_SPANNER_')) delete env[k];
  }
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: e.status ?? 1,
      stdout: e.stdout?.toString() ?? '',
      stderr: e.stderr?.toString() ?? '',
    };
  }
}

describe('read commands advertise --repo in --help', () => {
  for (const { name } of READ_COMMANDS) {
    it(`${name} --help lists --repo`, () => {
      const out = execFileSync(process.execPath, [BIN, name, '--help'], {
        encoding: 'utf-8',
        env: { ...process.env, SPANNERCG_WASM_RELAUNCHED: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      expect(out).toContain('--repo');
      // The one-liner names the shared instance so the intent is obvious.
      expect(out.toLowerCase()).toContain('shared instance');
    });
  }
});

describe('--repo with no shared instance configured fails with actionable guidance', () => {
  for (const { name, args } of READ_COMMANDS) {
    it(`${name} --repo <name> → "No shared instance is configured" + non-zero exit`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-repoflag-'));
      try {
        const res = runIsolated([...args, '--repo', 'intellij'], dir);
        expect(res.status).not.toBe(0);
        // The guidance is the same across commands (shared helper for most,
        // node prints its own equivalent) — assert the common, load-bearing
        // phrase and the fix it points at.
        const all = res.stdout + res.stderr;
        expect(all).toContain('No shared instance is configured');
        expect(all).toContain('spannercg setup');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

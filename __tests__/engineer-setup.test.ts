/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** `spannercg setup` / `connect` with every effect faked. */

import { describe, expect, it } from 'vitest';
import {
  ENGINEER_CANCEL,
  probeRemedy,
  runEngineerSetup,
  type EngineerPrompter,
  type EngineerSetupDeps,
  type ProbeResult,
} from '../src/setup/engineer';
import type { GlobalSpannerConfig } from '../src/setup/global-config';
import type { RegistryConfig } from '../src/registry/registry-store';

const URL_A = 'https://a.example';
const URL_B = 'https://b.example';

/** Runs the flow with scripted answers; records what it said, probed and saved. */
async function run(answers: Array<string | boolean | symbol>, over: Partial<EngineerSetupDeps> = {}) {
  const log: string[] = [];
  const written: GlobalSpannerConfig[] = [];
  const probed: RegistryConfig[] = [];
  const next = () => {
    if (answers.length === 0) throw new Error(`no answer left; last: ${log.at(-1)}`);
    return answers.shift()!;
  };
  const prompt: EngineerPrompter = {
    intro: (m) => log.push(m),
    outro: (m) => log.push(m),
    info: (m) => log.push(m),
    error: (m) => log.push(`error: ${m}`),
    text: async (o) => (log.push(`text: ${o.message}`), next() as string),
    password: async (o) => (log.push(`password: ${o.message}`), next() as string),
    confirm: async (o) => (log.push(`confirm: ${o.message}`), next() as boolean),
    task: async (_s, work) => work(),
  };
  const result = await runEngineerSetup({
    mode: 'connect',
    prompt,
    readConfig: () => ({}),
    writeConfig: (c) => (written.push(c), '/fake/config.json'),
    probe: async (c) => (probed.push(c), { ok: true, repoCount: 3 }),
    ...over,
  });
  expect(answers).toEqual([]);
  return { result, log: log.join('\n'), written, probed };
}

describe('runEngineerSetup', () => {
  it('fresh machine: asks, checks, saves, and never prints the token', async () => {
    let installed = false;
    const r = await run([`${URL_A}/`, 'tok', 'reg', true], { installAgents: async () => { installed = true; } });
    expect(r.result.status).toBe('complete');
    expect(r.probed).toEqual([{ url: URL_A, token: 'tok', database: 'reg' }]);
    expect(r.written).toEqual([{ url: URL_A, token: 'tok', registryDatabase: 'reg' }]);
    expect(r.log).toContain('password: Read token');
    expect(r.log).not.toContain('tok\n');
    expect(installed).toBe(true);
  });

  it('asks setup for the write token', async () => {
    expect((await run([URL_A, 'tok', ''], { mode: 'setup' })).log).toContain('password: Write token');
  });

  it('asks again after a bad URL or an empty token', async () => {
    const r = await run(['http://a.example', URL_A, ' ', 'tok', 'reg']);
    expect(r.log).toMatch(/error: .*use https/);
    expect(r.log).toContain('error: A token is required.');
    expect(r.result.status).toBe('complete');
  });

  const saved = { url: URL_A, token: 'saved', registryDatabase: 'reg' };

  it('already configured: confirms, then checks the saved settings again', async () => {
    const r = await run([false], { readConfig: () => saved });
    expect(r.log).toContain('Already configured: a.example.');
    expect(r.probed).toEqual([{ url: URL_A, token: 'saved', database: 'reg' }]);
  });

  it('--reconfigure skips the confirmation and asks for everything', async () => {
    const r = await run([URL_B, 'new', 'reg2'], { readConfig: () => saved, reconfigure: true });
    expect(r.written).toEqual([{ url: URL_B, token: 'new', registryDatabase: 'reg2' }]);
  });

  it('never sends the saved token to another URL', async () => {
    const r = await run([], { readConfig: () => saved, url: URL_B, nonInteractive: true });
    expect(r.result.status).toBe('missing-input');
    expect(r.probed).toEqual([]);
    expect(r.log).toContain('SPANNERCG_TOKEN');
  });

  it('runs without questions given a URL and a token', async () => {
    const r = await run([], { url: URL_A, token: 'tok', nonInteractive: true });
    expect(r.result.status).toBe('complete');
    expect(r.probed[0]!.database).toBeTruthy();
  });

  it('says what is missing when it cannot ask', async () => {
    const r = await run([], { nonInteractive: true });
    expect(r.result.status).toBe('missing-input');
    expect(r.log).toContain('--url');
  });

  it('saves nothing when the check fails', async () => {
    const r = await run([URL_A, 'tok', 'reg'], { probe: async () => ({ ok: false, code: 'UNAUTHENTICATED', message: 'x' }) });
    expect(r.result.status).toBe('probe-failed');
    expect(r.written).toEqual([]);
    expect(r.log).toContain('rejected the token');
  });

  it.each([[[ENGINEER_CANCEL]], [[URL_A, ENGINEER_CANCEL]], [[URL_A, 'tok', ENGINEER_CANCEL]]])(
    'saves nothing when cancelled (%#)',
    async (answers) => {
      const r = await run([...answers]);
      expect(r.result.status).toBe('cancelled');
      expect(r.written).toEqual([]);
    }
  );
});

describe('probeRemedy', () => {
  it.each([
    ['UNAUTHENTICATED', 'rejected the token'],
    ['PERMISSION_DENIED', 'needs the write token'],
    ['NOT_FOUND', 'no registry database "reg"'],
    ['UNAVAILABLE', 'Could not reach a.example'],
    ['UNKNOWN', 'boom'],
  ] as const)('%s → "%s"', (code, expected) => {
    const failure: Extract<ProbeResult, { ok: false }> = { ok: false, code, message: 'boom' };
    expect(probeRemedy(failure, { url: URL_A, token: 't', database: 'reg' })).toContain(expected);
  });
});

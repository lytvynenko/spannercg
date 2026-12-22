/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatSpannerBackendLabel, parseWorkerUrl, resolveConnectionProfile } from '../src/db/connection-profile';
import { globalConfigPath, writeGlobalConfig } from '../src/setup/global-config';

describe('parseWorkerUrl', () => {
  it.each([
    ['https://cg.example.workers.dev', 'https://cg.example.workers.dev'],
    [' https://CG.example.workers.dev/ ', 'https://cg.example.workers.dev'],
    ['http://localhost:8787', 'http://localhost:8787'],
    ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787'],
    ['http://[::1]:8787', 'http://[::1]:8787'],
  ])('accepts %s', (raw, origin) => expect(parseWorkerUrl(raw)).toBe(origin));

  it.each([
    ['cg.example.workers.dev', /Invalid Worker URL/],
    ['http://cg.example.workers.dev', /use https/],
    ['http://127.0.0.1.example.com', /use https/],
    ['ftp://localhost', /use https/],
    ['https://cg.example/v1', /only the origin/],
    ['https://cg.example/?a=1', /only the origin/],
    ['https://user:pw@cg.example', /only the origin/],
  ])('rejects %s', (raw, message) => expect(() => parseWorkerUrl(raw)).toThrow(message));
});

describe('resolveConnectionProfile', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-profile-'));
    env = { XDG_CONFIG_HOME: dir, APPDATA: dir };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = { url: 'https://file.example', token: 'file-token', registryDatabase: 'file-reg' };

  it('is null when nothing is configured', () => {
    expect(resolveConnectionProfile(env)).toBeNull();
  });

  it('reads the machine config; the registry name alone can come from env', () => {
    writeGlobalConfig(file, env);
    const profile = { url: file.url, token: file.token };
    expect(resolveConnectionProfile(env)).toEqual({ profile, source: 'file', registryDatabase: 'file-reg' });
    env.SPANNERCG_REGISTRY_DATABASE = 'env-reg';
    expect(resolveConnectionProfile(env)).toEqual({ profile, source: 'file', registryDatabase: 'env-reg' });
  });

  it('never mixes env and file, so a saved token cannot go to another URL', () => {
    writeGlobalConfig(file, env);
    env.SPANNERCG_URL = 'https://env.example';
    expect(() => resolveConnectionProfile(env)).toThrow(/without SPANNERCG_TOKEN/);
    env.SPANNERCG_TOKEN = 'env-token';
    expect(resolveConnectionProfile(env)).toEqual({
      profile: { url: 'https://env.example', token: 'env-token' },
      source: 'env',
    });
    delete env.SPANNERCG_URL;
    expect(() => resolveConnectionProfile(env)).toThrow(/without SPANNERCG_URL/);
  });

  it('names the file when it is incomplete', () => {
    writeGlobalConfig({ url: file.url }, env);
    expect(() => resolveConnectionProfile(env)).toThrow(globalConfigPath(env));
  });

  it('rejects a token no header can carry, without repeating it', () => {
    env.SPANNERCG_URL = file.url;
    env.SPANNERCG_TOKEN = 'sec\nret';
    const message = (() => {
      try { resolveConnectionProfile(env); } catch (err) { return (err as Error).message; }
      return '';
    })();
    expect(message).toContain('token contains');
    expect(message).not.toContain('ret');
  });
});

it('labels an instance by its host', () => {
  expect(formatSpannerBackendLabel({ url: 'https://cg.example.workers.dev' })).toBe('cg.example.workers.dev');
  expect(formatSpannerBackendLabel(null)).toBe('unknown instance');
});

/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Global convenience config — path resolution across platforms, read/write
 * round-trip, and env-over-file precedence.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  globalConfigDir,
  globalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
} from '../src/setup/global-config';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe('global config', () => {
  it('resolves the config dir from XDG / APPDATA', () => {
    if (process.platform === 'win32') {
      expect(globalConfigDir({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' } as NodeJS.ProcessEnv))
        .toBe(path.join('C:\\Users\\me\\AppData\\Roaming', 'spannercg'));
    } else {
      expect(globalConfigDir({ XDG_CONFIG_HOME: '/x/cfg' } as NodeJS.ProcessEnv)).toBe('/x/cfg/spannercg');
      // Falls back to ~/.config when XDG unset.
      expect(globalConfigDir({} as NodeJS.ProcessEnv)).toBe(path.join(os.homedir(), '.config', 'spannercg'));
    }
  });

  it('round-trips write → read, merging over an existing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gcfg-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv;

    const p = writeGlobalConfig({ url: 'https://a.example', token: 't1' }, env);
    expect(p).toBe(globalConfigPath(env));
    expect(readGlobalConfig(env)).toEqual({ url: 'https://a.example', token: 't1' });

    // A second write merges (keeps the URL, updates the token, adds the registry).
    writeGlobalConfig({ token: 't2', registryDatabase: 'reg' }, env);
    expect(readGlobalConfig(env)).toEqual({ url: 'https://a.example', token: 't2', registryDatabase: 'reg' });
  });

  it('missing/corrupt file reads as empty, never throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gcfg-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv;
    expect(readGlobalConfig(env)).toEqual({}); // absent
    fs.mkdirSync(globalConfigDir(env), { recursive: true });
    fs.writeFileSync(globalConfigPath(env), '{ not json');
    expect(readGlobalConfig(env)).toEqual({}); // corrupt
  });

  it.skipIf(process.platform === 'win32')('holds the token, so only its owner can read it, even over a looser old file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-gcfg-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv;
    fs.mkdirSync(globalConfigDir(env), { recursive: true });
    fs.writeFileSync(globalConfigPath(env), '{}', { mode: 0o644 });
    writeGlobalConfig({ url: 'https://a.example', token: 't1' }, env);
    expect(fs.statSync(globalConfigPath(env)).mode & 0o777).toBe(0o600);
  });

  it('canary detects mutation/deletion of a watched config file, writes a .hermeticity-<ISO>.bak backup, and restores it byte-for-byte (R4-1c/e, R4-3)', async () => {
    const {
      resolveRealUserConfigPath,
      takeConfigCanarySnapshot,
      verifyAndRestoreConfigCanary,
    } = await import('./helpers/vitest-global-setup');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-canary-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // R4-3b: resolveRealUserConfigPath delegates to globalConfigPath(env), honoring custom XDG_CONFIG_HOME:
    expect(resolveRealUserConfigPath({ XDG_CONFIG_HOME: dir, APPDATA: dir })).toBe(
      path.join(dir, 'spannercg', 'config.json')
    );

    const watchedFile = path.join(dir, 'config.json');
    const originalContent = '{\n  "url": "https://a.example",\n  "token": "t"\n}\n';
    fs.writeFileSync(watchedFile, originalContent, { mode: 0o640 });

    const snap = takeConfigCanarySnapshot(watchedFile);
    expect(snap.existed).toBe(true);

    // 1. Unchanged file passes cleanly:
    expect(() => verifyAndRestoreConfigCanary(snap)).not.toThrow();

    // 2. Mutated file writes <config>.hermeticity-<ISO>.bak, includes both sha256s + backup path in error, and restores original content:
    const mutatedContent = '{"url":"http://localhost:1","token":"t2"}\n';
    const ts1 = '2026-11-05T23-15-00.000Z';
    fs.writeFileSync(watchedFile, mutatedContent);
    const expectedBackup1 = `${watchedFile}.hermeticity-${ts1}.bak`;
    let err1: Error | null = null;
    try {
      verifyAndRestoreConfigCanary(snap, ts1);
    } catch (e) {
      err1 = e as Error;
    }
    expect(err1).not.toBeNull();
    expect(err1!.message).toContain('[HERMETICITY VIOLATION]');
    expect(err1!.message).toContain(`before sha256=${snap.sha256}`);
    expect(err1!.message).toContain(`backup=${expectedBackup1}`);
    expect(fs.readFileSync(expectedBackup1, 'utf8')).toBe(mutatedContent);
    expect(fs.readFileSync(watchedFile, 'utf8')).toBe(originalContent);

    // 3. Deleted file throws HERMETICITY VIOLATION and restores original content:
    fs.rmSync(watchedFile);
    expect(() => verifyAndRestoreConfigCanary(snap, '2026-11-05T23-16-00.000Z')).toThrow(
      /HERMETICITY VIOLATION.*backup=none/
    );
    expect(fs.readFileSync(watchedFile, 'utf8')).toBe(originalContent);

    // 4. Non-existent file created during run saves backup, removes stray file, and throws HERMETICITY VIOLATION:
    const absentFile = path.join(dir, 'absent-config.json');
    const absentSnap = takeConfigCanarySnapshot(absentFile);
    expect(absentSnap.existed).toBe(false);
    const ts2 = '2026-11-05T23-17-00.000Z';
    const expectedBackup2 = `${absentFile}.hermeticity-${ts2}.bak`;
    fs.writeFileSync(absentFile, '{"stray":true}\n');
    expect(() => verifyAndRestoreConfigCanary(absentSnap, ts2)).toThrow(
      new RegExp(`HERMETICITY VIOLATION.*before sha256=null, after sha256=[0-9a-f]{64}.*backup=`)
    );
    expect(fs.existsSync(absentFile)).toBe(false);
    expect(fs.readFileSync(expectedBackup2, 'utf8')).toBe('{"stray":true}\n');
  });
});

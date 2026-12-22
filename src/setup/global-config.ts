/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Global (machine-level) spannercg configuration: which Worker this machine
 * talks to, and the token for it.
 *
 * Repos commit neither: a committed `spannercg.json` carries only the repo's
 * name (`repoId`) and corpus settings. Losing this file costs nothing durable —
 * re-run `spannercg setup` / `spannercg connect`.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface GlobalSpannerConfig {
  /** Origin of the SpannerCG Worker. */
  url?: string;
  /** Read or write token for it. The file is readable by its owner only. */
  token?: string;
  /** The shared registry database name (design default when absent). */
  registryDatabase?: string;
}

/** Resolve the config directory: `%APPDATA%\spannercg` on Windows, else
 *  `$XDG_CONFIG_HOME/spannercg` (default `~/.config/spannercg`). */
export function globalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'spannercg');
  }
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'spannercg');
}

export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(globalConfigDir(env), 'config.json');
}

/** Read the on-disk default (no env overlay). Returns {} when absent/corrupt —
 *  a missing convenience cache is never an error, though corrupt JSON emits a warning. */
export function readGlobalConfig(env: NodeJS.ProcessEnv = process.env): GlobalSpannerConfig {
  const cfgPath = globalConfigPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const c = parsed as Record<string, unknown>;
      return {
        url: typeof c.url === 'string' ? c.url : undefined,
        token: typeof c.token === 'string' ? c.token : undefined,
        registryDatabase: typeof c.registryDatabase === 'string' ? c.registryDatabase : undefined,
      };
    }
    process.stderr.write(`[spannercg] Warning: ignoring malformed config file at ${cfgPath} (expected a JSON object).\n`);
  } catch {
    process.stderr.write(`[spannercg] Warning: ignoring corrupt JSON in ${cfgPath}.\n`);
  }
  return {};
}

/** Persist the config, creating its dir. Merges over the existing file, so a
 *  field another version wrote survives. */
export function writeGlobalConfig(next: GlobalSpannerConfig, env: NodeJS.ProcessEnv = process.env): string {
  const dir = globalConfigDir(env);
  fs.mkdirSync(dir, { recursive: true });
  // Merge over the RAW file (not the allowlisted read) so a field a future
  // version adds survives a round-trip through an older binary.
  let rawExisting: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(globalConfigPath(env), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rawExisting = parsed as Record<string, unknown>;
  } catch { /* absent or corrupt — start fresh */ }

  const merged = { ...rawExisting, ...next };
  // Drop undefined so the file stays clean.
  const clean = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
  const p = globalConfigPath(env);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}

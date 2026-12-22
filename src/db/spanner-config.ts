/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Where a repo's shared graph lives.
 *
 * Coordinates NEVER live in the repo. The committed `spannercg.json` carries
 * the repo's IDENTITY (`repoId`) and corpus settings (`exclude`) — no URL and
 * no token. Those come from, in order:
 *
 *   1. env (`SPANNERCG_URL` + `SPANNERCG_TOKEN`) — CI writers and tests;
 *   2. the machine config `spannercg setup` / `spannercg connect` writes
 *      (setup/global-config.ts).
 *
 * Where a repo's GRAPH database lives is recorded in the shared registry
 * (`ensureRepo` at push time) and looked up by repoId — see
 * attach-resolver.ts for both the reader and writer resolution.
 */

import * as fs from 'fs';
import * as path from 'path';
import { PROJECT_CONFIG_FILENAME } from '../project-config';
import { resolveConnectionProfile, type SpannerConnectionProfile } from './connection-profile';

export interface SpannerBackendConfig extends SpannerConnectionProfile {
  /** Database id for this repo's graph. */
  database: string;
}

/**
 * The env-pinned backend: URL and token from env AND `SPANNERCG_SPANNER_DATABASE`
 * set names a single database outright, with no registry lookup — the raw
 * CI/test mode. Null otherwise.
 */
export function envSpannerBackendConfig(env: NodeJS.ProcessEnv = process.env): SpannerBackendConfig | null {
  const resolved = resolveConnectionProfile(env);
  const database = env.SPANNERCG_SPANNER_DATABASE?.trim();
  if (!resolved || resolved.source !== 'env' || !database) return null;
  return { ...resolved.profile, database };
}

/**
 * Write (or replace) the top-level `repoId` in `<root>/spannercg.json`,
 * preserving every other key (corpus settings survive). Creates the file
 * when absent. This is the ONLY thing the bind step commits — the repo's
 * name in the shared registry, never a coordinate.
 */
export function writeRepoId(projectRoot: string, repoId: string): string {
  const file = path.join(projectRoot, PROJECT_CONFIG_FILENAME);
  let parsed: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const existing = JSON.parse(raw) as unknown;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      parsed = existing as Record<string, unknown>;
    }
  } catch {
    /* absent or unreadable — start fresh */
  }
  parsed.repoId = repoId;
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n');
  return file;
}

/**
 * Read the committed `storeSource` boolean from `<root>/spannercg.json`, or
 * `undefined` when absent / non-boolean / unreadable.
 */
export function readCommittedStoreSource(projectRoot: string): boolean | undefined {
  try {
    const raw = fs.readFileSync(path.join(projectRoot, PROJECT_CONFIG_FILENAME), 'utf-8');
    const parsed = JSON.parse(raw) as { storeSource?: unknown };
    if (typeof parsed?.storeSource === 'boolean') return parsed.storeSource;
  } catch {
    /* absent or unreadable */
  }
  return undefined;
}

/**
 * Write (or replace) the top-level `storeSource` boolean in `<root>/spannercg.json`,
 * preserving every other key. Creates the file when absent.
 */
export function writeStoreSource(projectRoot: string, storeSource: boolean): string {
  const file = path.join(projectRoot, PROJECT_CONFIG_FILENAME);
  let parsed: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const existing = JSON.parse(raw) as unknown;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      parsed = existing as Record<string, unknown>;
    }
  } catch {
    /* absent or unreadable — start fresh */
  }
  parsed.storeSource = storeSource;
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n');
  return file;
}

/**
 * Resolve whether to store verbatim source code in the shared graph (`file_contents`).
 * Precedence:
 *   1. Explicit option (`--store-source` / `--no-store-source` or programmatic `opts.storeSource`)
 *   2. `SPANNERCG_STORE_SOURCE` env var (`'1'` / `'true'` → true, `'0'` / `'false'` → false)
 *   3. `storeSource` boolean in `<projectRoot>/spannercg.json`
 *   4. Default: `false` (opt-in)
 */
export function shouldStoreSource(
  projectRoot: string,
  explicitOpt?: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (explicitOpt !== undefined) return explicitOpt;
  const rawEnv = env.SPANNERCG_STORE_SOURCE?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true') return true;
  if (rawEnv === '0' || rawEnv === 'false') return false;
  const committed = readCommittedStoreSource(projectRoot);
  if (committed !== undefined) return committed;
  return false;
}

/**
 * Default database id for a repo: `cg-<repoId>`, lowercased, illegal
 * characters (including the `/` of an owner/repo slug) folded to `-`,
 * trimmed to the Worker's 64-char limit. (Ids must start with a
 * letter — the `cg-` prefix guarantees it.) Used for FIRST onboarding;
 * after that the registry row's `graph_database` is authoritative.
 */
export function defaultSpannerDatabaseId(repoId: string): string {
  const base = repoId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `cg-${base}`.slice(0, 64).replace(/-+$/, '');
}

/** Registry coordinates + repo identity for the write path. */
export interface RegistryBackendConfig extends SpannerConnectionProfile {
  database?: string;
  repoId: string;
}

/**
 * The env-pinned registry target (URL and token from env +
 * `SPANNERCG_REGISTRY_REPO_ID`, with optional `SPANNERCG_REGISTRY_DATABASE`):
 * the raw CI/test mode for the registry stage. Null otherwise. (The normal
 * path builds this from resolveRegistryCoords + the committed repoId — see
 * attach-resolver.ts.)
 */
export function envRegistryBackendConfig(env: NodeJS.ProcessEnv = process.env): RegistryBackendConfig | null {
  const resolved = resolveConnectionProfile(env);
  const repoId = env.SPANNERCG_REGISTRY_REPO_ID?.trim();
  if (!resolved || resolved.source !== 'env' || !repoId) return null;
  return {
    ...resolved.profile,
    ...(resolved.registryDatabase ? { database: resolved.registryDatabase } : {}),
    repoId,
  };
}

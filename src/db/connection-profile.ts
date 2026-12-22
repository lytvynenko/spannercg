/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Where the shared codebase knowledge lives: the URL of the SpannerCG Worker
 * and a bearer token for it. Both come from the environment or both come from
 * the machine config, never one from each: a token must not reach a host it
 * was not issued for.
 */

import { globalConfigPath, readGlobalConfig } from '../setup/global-config';

export interface SpannerConnectionProfile {
  /** Origin of the Worker, without a trailing slash. */
  readonly url: string;
  /** Read or write token. Never print it. */
  readonly token: string;
}

export interface ResolvedConnectionProfile {
  readonly profile: SpannerConnectionProfile;
  readonly source: 'env' | 'file';
  readonly registryDatabase?: string;
}

export class SpannerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpannerConfigError';
  }
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

/** Validate a Worker URL. Plain http would send the token in the clear, so it
 *  is accepted for this machine only (`npm run dev` in `worker/`). */
export function parseWorkerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SpannerConfigError(
      `Invalid Worker URL "${raw}": expected something like https://spannercg.example.workers.dev.`
    );
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) {
    throw new SpannerConfigError(`Invalid Worker URL "${url.origin}": use https:// (http:// works for localhost only).`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new SpannerConfigError(`Invalid Worker URL: give only the origin, "${url.origin}".`);
  }
  return url.origin;
}

function toProfile(url: string, token: string): SpannerConnectionProfile {
  // Anything else would be rejected by fetch with an error that quotes it.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new SpannerConfigError('The Worker token contains spaces or characters a header cannot carry.');
  }
  return { url: parseWorkerUrl(url), token };
}

/**
 * Resolve this machine's connection: `SPANNERCG_URL` + `SPANNERCG_TOKEN`, else
 * the machine config `spannercg setup` / `spannercg connect` writes.
 * `SPANNERCG_REGISTRY_DATABASE` overrides the configured registry database.
 */
export function resolveConnectionProfile(
  env: NodeJS.ProcessEnv = process.env
): ResolvedConnectionProfile | null {
  const envUrl = env.SPANNERCG_URL?.trim();
  const envToken = env.SPANNERCG_TOKEN?.trim();
  const envRegistryDb = env.SPANNERCG_REGISTRY_DATABASE?.trim();

  if (envUrl || envToken) {
    if (!envUrl || !envToken) {
      throw new SpannerConfigError(
        `${envUrl ? 'SPANNERCG_URL' : 'SPANNERCG_TOKEN'} is set without ${envUrl ? 'SPANNERCG_TOKEN' : 'SPANNERCG_URL'}. Set both, or neither to use the machine config.`
      );
    }
    return {
      profile: toProfile(envUrl, envToken),
      source: 'env',
      ...(envRegistryDb ? { registryDatabase: envRegistryDb } : {}),
    };
  }

  const cfg = readGlobalConfig(env);
  const url = cfg.url?.trim();
  const token = cfg.token?.trim();
  if (!url && !token) return null;
  if (!url || !token) {
    throw new SpannerConfigError(
      `Incomplete config in ${globalConfigPath(env)}: "${url ? 'token' : 'url'}" is missing. Run \`spannercg setup --reconfigure\`.`
    );
  }
  const registryDatabase = envRegistryDb || cfg.registryDatabase?.trim();
  return {
    profile: toProfile(url, token),
    source: 'file',
    ...(registryDatabase ? { registryDatabase } : {}),
  };
}

/** Human-readable name of the shared instance: the Worker's host. */
export function formatSpannerBackendLabel(cfg: { url: string } | null | undefined): string {
  if (!cfg) return 'unknown instance';
  try {
    return new URL(cfg.url).host;
  } catch {
    return cfg.url;
  }
}

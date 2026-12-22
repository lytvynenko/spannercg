/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Shared test helper for local Spanner Omni integration suites (`*-omni.test.ts`).
 *
 * Rules:
 *   1. When `SPANNERCG_OMNI_ENDPOINT` and `SPANNERCG_OMNI_REQUIRED` are both
 *      unset (e.g. a fast local `npx vitest run` without a running container),
 *      `describeOmni` skips the suite cleanly via `describe.skip`.
 *   2. When `SPANNERCG_OMNI_REQUIRED=1` (CI / pre-submit) or `SPANNERCG_OMNI_ENDPOINT`
 *      is set, `requireOrSkipOmni()` runs `/grpc.health.v1.Health/Check` in
 *      `beforeAll` and FAILS HARD if the local Omni container is unreachable or
 *      not `SERVING` — eliminating silent `if (!up) return` false-green tests.
 */

import { describe } from 'vitest';
import {
  DEFAULT_OMNI_ENDPOINT,
  parseOmniEndpoint,
  type SpannerConnectionProfile,
} from '../../src/db/connection-profile';
import { ensureProfileHealthy } from '../../src/db/spanner-client';
import type { SpannerBackendConfig, RegistryBackendConfig } from '../../src/db/spanner-config';
import type { RegistryConfig } from '../../src/registry/registry-store';

export const OMNI_ENDPOINT = parseOmniEndpoint(
  process.env.SPANNERCG_OMNI_ENDPOINT?.trim() || DEFAULT_OMNI_ENDPOINT
).normalized;
export const OMNI_REQUIRED = process.env.SPANNERCG_OMNI_REQUIRED === '1';
export const OMNI_ENABLED = Boolean(process.env.SPANNERCG_OMNI_ENDPOINT?.trim() || OMNI_REQUIRED);

export const describeOmni = describe.runIf(OMNI_ENABLED);

export function resolveTestOmniEndpoint(override?: string): string {
  const raw = override?.trim() || OMNI_ENDPOINT;
  return parseOmniEndpoint(raw).normalized;
}

export function omniProfile(
  endpoint?: string
): Extract<SpannerConnectionProfile, { backend: 'omni' }> {
  return {
    backend: 'omni',
    endpoint: resolveTestOmniEndpoint(endpoint),
    project: 'default',
    instance: 'default',
  };
}

export function omniGraphConfig(database: string, endpoint?: string): SpannerBackendConfig {
  const p = omniProfile(endpoint);
  return {
    backend: 'omni',
    gcpProjectId: p.project,
    instance: p.instance,
    database,
    endpoint: p.endpoint,
  };
}

export function omniRegistryCoords(database?: string, endpoint?: string): RegistryConfig {
  const p = omniProfile(endpoint);
  return {
    backend: 'omni',
    gcpProjectId: p.project,
    instance: p.instance,
    ...(database ? { database } : {}),
    endpoint: p.endpoint,
  };
}

export function omniRegistryConfig(
  database: string,
  repoId: string,
  endpoint?: string
): RegistryBackendConfig {
  const p = omniProfile(endpoint);
  return {
    backend: 'omni',
    gcpProjectId: p.project,
    instance: p.instance,
    database,
    endpoint: p.endpoint,
    repoId,
  };
}

/**
 * Verify that the local Spanner Omni endpoint is reachable and `SERVING` via
 * `/grpc.health.v1.Health/Check`. Throws hard in `beforeAll` / `it` if unreachable.
 */
export async function requireOmni(
  ctxOrTimeout?: unknown,
  timeoutMs = 5_000
): Promise<string> {
  const effectiveTimeout = typeof ctxOrTimeout === 'number' ? ctxOrTimeout : timeoutMs;
  const profile = omniProfile();
  await ensureProfileHealthy(profile, { timeoutMs: effectiveTimeout });
  return profile.endpoint;
}

export const requireOrSkipOmni = requireOmni;

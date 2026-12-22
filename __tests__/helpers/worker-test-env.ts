/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Coordinates of the local Worker the integration suites (`*-worker.test.ts`)
 * run against. vitest-global-setup.ts starts it, with in-memory databases.
 */
import { SpannerDatabase } from '../../src/db/spanner-client';
import type { SpannerConnectionProfile } from '../../src/db/connection-profile';
import type { RegistryBackendConfig, SpannerBackendConfig } from '../../src/db/spanner-config';
import type { RegistryConfig } from '../../src/registry/registry-store';

export const WORKER_URL = process.env.SPANNERCG_TEST_WORKER_URL!;
/** From worker/.dev.vars.test. */
export const WRITE_TOKEN = 'test-write-token';
export const READ_TOKEN = 'test-read-token';

export function workerProfile(url = WORKER_URL): SpannerConnectionProfile {
  return { url, token: WRITE_TOKEN };
}

export function workerGraphConfig(database: string): SpannerBackendConfig {
  return { ...workerProfile(), database };
}

export function workerRegistryCoords(database?: string): RegistryConfig {
  return { ...workerProfile(), ...(database ? { database } : {}) };
}

export function workerRegistryConfig(database: string, repoId: string): RegistryBackendConfig {
  return { ...workerProfile(), database, repoId };
}

/** Raw access to one database, for checks and out-of-band damage. */
export function workerDatabase(name: string): SpannerDatabase {
  return new SpannerDatabase(workerProfile(), name);
}

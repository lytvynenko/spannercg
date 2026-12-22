/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` and `spannercg connect` — point THIS MACHINE at the team's
 * SpannerCG Worker: ask for its URL and a token, check they really work, and
 * save them in the machine config. From then on, any repo that commits just its
 * `repoId` (or has a matching git origin) attaches automatically.
 *
 * `setup` is for whoever deployed the Worker: it takes the write token and
 * creates the registry database. `connect` is for everyone else and changes
 * nothing on the Worker.
 *
 *  - IDEMPOTENT: a machine that is already configured is confirmed, not re-asked.
 *  - The check exercises the REAL read path (registry listRepos), so green
 *    means the exact thing `serve` will do works.
 *  - A token is only ever sent to the URL it was entered for.
 *
 * All effects are injected so tests drive the whole flow with fakes.
 */

import type { GlobalSpannerConfig } from './global-config';
import { REGISTRY_DEFAULT_DATABASE, RegistryStore, type RegistryConfig } from '../registry/registry-store';
import { formatSpannerBackendLabel, parseWorkerUrl } from '../db/connection-profile';

export const ENGINEER_CANCEL = Symbol('engineer-setup-cancel');

/** Minimal prompt surface (clack-shaped; tests script it). */
export interface EngineerPrompter {
  intro(msg: string): void;
  outro(msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  text(opts: { message: string; initialValue?: string; placeholder?: string }): Promise<string | symbol>;
  /** Like `text`, without echoing what is typed. */
  password(opts: { message: string }): Promise<string | symbol>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}

export type ProbeResult =
  | { ok: true; repoCount: number }
  | { ok: false; code: 'UNAUTHENTICATED' | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'UNKNOWN'; message: string };

export interface EngineerSetupDeps {
  mode: 'setup' | 'connect';
  prompt: EngineerPrompter;
  readConfig(): GlobalSpannerConfig;
  writeConfig(next: GlobalSpannerConfig): string;
  /** Checks the coordinates — real impls: probeRegistry, bootstrapRegistry. */
  probe(coords: RegistryConfig): Promise<ProbeResult>;
  /** Post-setup agent install ("add the MCP server to your coding agents"). */
  installAgents?: () => Promise<void>;
  /** Force re-asking even when a config already resolves (`--reconfigure`). */
  reconfigure?: boolean;
  url?: string;
  /** From SPANNERCG_TOKEN; there is no flag, so it never lands in shell history. */
  token?: string;
  registryDatabase?: string;
  nonInteractive?: boolean;
}

export type EngineerSetupStatus = 'complete' | 'cancelled' | 'missing-input' | 'probe-failed';

export interface EngineerSetupResult {
  status: EngineerSetupStatus;
  config?: GlobalSpannerConfig;
}

/** Map a probe failure to the one next step that fixes it. */
export function probeRemedy(r: Extract<ProbeResult, { ok: false }>, coords: RegistryConfig): string {
  const host = formatSpannerBackendLabel(coords);
  switch (r.code) {
    case 'UNAUTHENTICATED':
      return `${host} rejected the token. Check it was copied whole, or ask whoever deployed the Worker for the current one.`;
    case 'PERMISSION_DENIED':
      return `${host} accepted the token for reading only. \`spannercg setup\` needs the write token; to read the shared graphs, run \`spannercg connect\`.`;
    case 'NOT_FOUND':
      return `${host} has no registry database "${coords.database ?? REGISTRY_DEFAULT_DATABASE}" yet. ` +
        'Whoever holds the write token creates it with `spannercg setup`.';
    case 'UNAVAILABLE':
      return `Could not reach ${host}. Check the URL and your network.`;
    default:
      return `The check failed: ${r.message}`;
  }
}

const PROBE_CODES = {
  16: 'UNAUTHENTICATED',
  7: 'PERMISSION_DENIED',
  5: 'NOT_FOUND',
  14: 'UNAVAILABLE',
  4: 'UNAVAILABLE',
} as const;

async function probeWith(work: () => Promise<RegistryStore>, timeoutMs: number): Promise<ProbeResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 14 })), timeoutMs);
    });
    const rows = await Promise.race([work().then((store) => store.listRepos()), timeout]);
    return { ok: true, repoCount: rows.length };
  } catch (err) {
    const code = (err as { code?: number }).code;
    return {
      ok: false,
      code: PROBE_CODES[code as keyof typeof PROBE_CODES] ?? 'UNKNOWN',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** One bounded registry read — exactly what attach/serve will do. */
export function probeRegistry(coords: RegistryConfig, timeoutMs = 10_000): Promise<ProbeResult> {
  return probeWith(async () => RegistryStore.open(coords), timeoutMs);
}

/** Create the registry when it is missing, prove the token can write, then read. */
export function bootstrapRegistry(coords: RegistryConfig, timeoutMs = 30_000): Promise<ProbeResult> {
  return probeWith(async () => {
    const store = await RegistryStore.openOrCreate(coords);
    await store.assertWritable();
    return store;
  }, timeoutMs);
}

export async function runEngineerSetup(deps: EngineerSetupDeps): Promise<EngineerSetupResult> {
  const { prompt, mode } = deps;
  prompt.intro(mode === 'setup'
    ? 'Set up your team’s remote codebase knowledge'
    : 'Connect this machine to your team’s remote codebase knowledge');

  const existing = deps.readConfig();
  let url = deps.url?.trim() || existing.url;
  let registryDatabase = deps.registryDatabase?.trim() || existing.registryDatabase;

  // 1 · Already configured: confirm instead of asking again.
  let ask = !deps.nonInteractive && !deps.url?.trim();
  if (ask && existing.url && existing.token && !deps.reconfigure) {
    prompt.info(`Already configured: ${formatSpannerBackendLabel({ url: existing.url })}.`);
    const re = await prompt.confirm({ message: 'Change these settings?', initialValue: false });
    if (typeof re === 'symbol') return { status: 'cancelled' };
    ask = re;
  }

  // 2 · Coordinates. Re-ask on a bad answer rather than losing what was typed.
  while (ask) {
    const answer = await prompt.text({
      message: 'Worker URL',
      initialValue: url ?? '',
      placeholder: 'https://spannercg.example.workers.dev',
    });
    if (typeof answer === 'symbol') return { status: 'cancelled' };
    try {
      url = parseWorkerUrl(answer);
      break;
    } catch (err) {
      prompt.error((err as Error).message);
    }
  }
  if (!url) {
    prompt.error('No Worker URL. Pass --url (or run this in a terminal to be asked).');
    return { status: 'missing-input' };
  }
  url = parseWorkerUrl(url);

  let token = deps.token?.trim() || (!ask && url === existing.url ? existing.token : undefined);
  while (!token && !deps.nonInteractive) {
    const answer = await prompt.password({ message: mode === 'setup' ? 'Write token' : 'Read token' });
    if (typeof answer === 'symbol') return { status: 'cancelled' };
    token = answer.trim();
    if (!token) prompt.error('A token is required.');
  }
  if (!token) {
    prompt.error('No token. Set SPANNERCG_TOKEN for this command (or run it in a terminal to be asked).');
    return { status: 'missing-input' };
  }

  if (ask) {
    const answer = await prompt.text({
      message: 'Registry database name',
      initialValue: registryDatabase ?? REGISTRY_DEFAULT_DATABASE,
    });
    if (typeof answer === 'symbol') return { status: 'cancelled' };
    registryDatabase = answer.trim() || REGISTRY_DEFAULT_DATABASE;
  }

  // 3 · Check them for real before saving anything.
  const coords: RegistryConfig = { url, token, database: registryDatabase ?? REGISTRY_DEFAULT_DATABASE };
  const probe = await prompt.task('Checking access to the remote codebase knowledge…', () => deps.probe(coords));
  if (!probe.ok) {
    prompt.error(probeRemedy(probe, coords));
    return { status: 'probe-failed' };
  }
  prompt.info(`Connected — ${probe.repoCount} ${probe.repoCount === 1 ? 'repository is' : 'repositories are'} served from this instance.`);

  // 4 · Persist.
  const config: GlobalSpannerConfig = { url, token, registryDatabase };
  const file = deps.writeConfig(config);
  prompt.info(`Saved to ${file} (readable by you only). Repos that commit a "repoId" now attach automatically.`);

  // 5 · Agent install.
  if (deps.installAgents && !deps.nonInteractive) {
    const doInstall = await prompt.confirm({
      message: 'Add the spannercg server to your coding agents now?',
      initialValue: true,
    });
    if (doInstall === true) await deps.installAgents();
  }

  prompt.outro('Done — open any onboarded repo in your agent and just ask.');
  return { status: 'complete', config };
}

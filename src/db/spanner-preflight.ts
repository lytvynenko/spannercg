/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** Plain-language explanations for failures of the shared graph's Worker. */

import { formatSpannerBackendLabel } from './connection-profile';

function codeOf(err: unknown): number | undefined {
  const e = err as { grpcCode?: number; code?: number } | undefined;
  return e?.grpcCode ?? e?.code;
}

/** The fix for a token problem, or null when the error isn't one. */
export function authErrorHint(err: unknown): string | null {
  switch (codeOf(err)) {
    case 16:
      return 'The Worker rejected this machine\'s token. Run `spannercg connect --reconfigure` (or check SPANNERCG_TOKEN), then retry.';
    case 7:
      return 'This machine\'s token can only read. Publishing needs the write token: run `spannercg setup --reconfigure` (or check SPANNERCG_TOKEN), then retry.';
    default:
      return null;
  }
}

export function classifySpannerError(err: unknown, cfg: { url: string; database?: string }): string {
  const hint = authErrorHint(err);
  if (hint) return hint;
  const host = formatSpannerBackendLabel(cfg);
  switch (codeOf(err)) {
    case 4:
      return `${host} stopped responding mid-write. Nothing was corrupted — this update did not land, and the next run picks up where this one left off.`;
    case 5:
      return `Database "${cfg.database ?? 'default'}" does not exist on ${host}. Run \`spannercg index\` to create it.`;
    case 14:
      return `Could not reach ${host}. Check your network, then retry.`;
    default:
      return err instanceof Error ? err.message : String(err);
  }
}

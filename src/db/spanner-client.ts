/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Client for the SpannerCG Worker (`worker/`), which serves one SQLite
 * database per Durable Object over HTTP.
 *
 * It keeps the shape of the Spanner client the stores were written against:
 * named `@params`, `IN UNNEST(@list)`, mutation groups, numeric gRPC status
 * codes on errors. This file is the only one that knows the wire format.
 *
 * Transactions are optimistic. A transaction remembers every query it ran and
 * the rows it saw; the Worker re-runs those queries at commit and refuses with
 * ABORTED if any answer changed, and the transaction function starts over.
 */

import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { CodeGraphPackageVersion } from '../mcp/version';
import { jitteredBackoffMs } from './batch-budget';
import { formatSpannerBackendLabel, type SpannerConnectionProfile } from './connection-profile';

export const SPANNERCG_USER_AGENT = `spannercg/${CodeGraphPackageVersion}`;

/** Written in place of a value, it becomes the server's time as ISO text. */
export const COMMIT_TIMESTAMP = 'spanner.commit_timestamp()';

const Code = { UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, PERMISSION_DENIED: 7, ABORTED: 10, UNAVAILABLE: 14, UNAUTHENTICATED: 16 } as const;

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 4;
const MAX_TXN_ATTEMPTS = 10;

/** A failed request, with the gRPC status code the stores branch on. */
export class SpannerRequestError extends Error {
  constructor(readonly code: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SpannerRequestError';
  }
}

export type Row = Record<string, unknown>;
type WireValue = string | number | null | { $b64: string } | { $now: true };
type WireMutation =
  | { op: 'insert' | 'update' | 'upsert'; table: string; rows: Array<Record<string, WireValue>> }
  | { op: 'delete'; table: string; keys: WireValue[][] };

export interface SpannerQuery {
  sql: string;
  params?: Record<string, unknown>;
  /** Longest wait for the next piece of the answer. */
  timeoutMs?: number;
}

function toWire(value: unknown): WireValue {
  if (value === null || value === undefined) return null;
  if (value === COMMIT_TIMESTAMP) return { $now: true };
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return { $b64: Buffer.from(value).toString('base64') };
  return JSON.stringify(value);
}

/** Named parameters → SQLite's numbered ones. A list travels as one JSON
 *  parameter, which keeps queries clear of SQLite's 100-parameter limit. */
export function bindQuery(sql: string, params: Record<string, unknown> = {}): { sql: string; params: WireValue[] } {
  const names: string[] = [];
  const text = sql
    .replace(/\bUNNEST\((@\w+)\)/g, '(SELECT value FROM json_each($1))')
    .replace(/@(\w+)/g, (_, name: string) => {
      if (!(name in params)) throw new Error(`Missing query parameter @${name}`);
      if (!names.includes(name)) names.push(name);
      return `?${names.indexOf(name) + 1}`;
    });
  return { sql: text, params: names.map((n) => toWire(params[n])) };
}

/** Buffered writes that apply together or not at all. */
export class SpannerMutationGroup {
  readonly mutations: WireMutation[] = [];

  insert(table: string, rows: Row | Row[]): void {
    this.write('insert', table, rows);
  }
  update(table: string, rows: Row | Row[]): void {
    this.write('update', table, rows);
  }
  upsert(table: string, rows: Row | Row[]): void {
    this.write('upsert', table, rows);
  }
  deleteRows(table: string, keys: Array<string | Array<string | number | Buffer>>): void {
    this.mutations.push({ op: 'delete', table, keys: keys.map((k) => (Array.isArray(k) ? k : [k]).map(toWire)) });
  }

  private write(op: 'insert' | 'update' | 'upsert', table: string, rows: Row | Row[]): void {
    this.mutations.push({
      op,
      table,
      rows: (Array.isArray(rows) ? rows : [rows]).map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toWire(v)]))
      ),
    });
  }
}

export class SpannerRwTransaction extends SpannerMutationGroup {
  private readonly reads: Array<{ sql: string; params: WireValue[]; rows: unknown[][] }> = [];
  /** Server clock at the latest read, in ms. */
  now = 0;

  constructor(private readonly db: SpannerDatabase) {
    super();
  }

  async run(query: SpannerQuery): Promise<[Row[]]> {
    const bound = bindQuery(query.sql, query.params);
    const answer = await this.db.fetchRows(bound, query.timeoutMs);
    this.now = answer.now;
    this.reads.push({ ...bound, rows: answer.rows });
    return [toObjects(answer.columns, answer.rows)];
  }

  async commit(): Promise<void> {
    await this.db.commit(this.mutations, this.reads);
  }
}

function toObjects(columns: string[], rows: unknown[][]): Row[] {
  return rows.map((row) => {
    const out: Row = {};
    for (let i = 0; i < columns.length; i++) out[columns[i]!] = row[i];
    return out;
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const codeOf = (err: unknown): number | undefined => (err as { code?: number }).code;

/** One database on the Worker. Holds no connection, so there is nothing to close. */
export class SpannerDatabase {
  constructor(
    private readonly profile: SpannerConnectionProfile,
    private readonly name: string
  ) {}

  async run(query: SpannerQuery): Promise<[Row[]]> {
    const { columns, rows } = await this.fetchRows(bindQuery(query.sql, query.params), query.timeoutMs);
    return [toObjects(columns, rows)];
  }

  /** Rows as they arrive, for results too large to hold. */
  runStream(query: SpannerQuery): Readable {
    const parts = this.stream(bindQuery(query.sql, query.params), query.timeoutMs);
    return Readable.from(
      (async function* () {
        let columns: string[] = [];
        for await (const part of parts) {
          if (Array.isArray(part)) yield* toObjects(columns, part);
          else columns = part.columns;
        }
      })()
    );
  }

  /** Whole answer, asked again when the connection or the object drops. */
  async fetchRows(
    query: { sql: string; params: WireValue[] },
    timeoutMs?: number
  ): Promise<{ columns: string[]; now: number; rows: unknown[][] }> {
    return retryUnavailable(async () => {
      let head = { columns: [] as string[], now: 0 };
      const rows: unknown[][] = [];
      for await (const part of this.stream(query, timeoutMs)) {
        if (Array.isArray(part)) for (const row of part) rows.push(row);
        else head = part;
      }
      return { ...head, rows };
    });
  }

  /** Apply groups independently of each other; emits `{indexes, status}`. */
  batchWriteAtLeastOnce(groups: SpannerMutationGroup[]): Readable {
    const send = async (): Promise<Array<{ indexes: number[]; status: { code: number; message?: string } }>> => {
      const body = { groups: groups.map((g) => g.mutations) };
      return ((await this.send('POST', 'batch', body)) as { results: [] }).results;
    };
    return Readable.from((async function* () { yield* await send(); })());
  }

  async runTransactionAsync<T>(fn: (txn: SpannerRwTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn(new SpannerRwTransaction(this));
      } catch (err) {
        if (codeOf(err) !== Code.ABORTED || attempt >= MAX_TXN_ATTEMPTS) throw err;
        await sleep(jitteredBackoffMs(attempt, 25, 0.5));
      }
    }
  }

  /** Apply the mutations if `reads` still hold. Safe to send again: the Worker
   *  applies one id once. */
  async commit(
    mutations: WireMutation[],
    reads: Array<{ sql: string; params: WireValue[]; rows: unknown[][] }> = []
  ): Promise<void> {
    const body = { id: randomUUID(), reads, mutations };
    await retryUnavailable(() => this.send('POST', 'commit', body));
  }

  async create(ddl: string[]): Promise<void> {
    await this.send('POST', 'create', { ddl });
  }

  async delete(): Promise<void> {
    await this.send('DELETE', '');
  }

  private async send(method: string, action: string, body?: unknown): Promise<unknown> {
    const timeoutMs = Number(process.env.SPANNERCG_WRITE_DEADLINE_MS) || DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await this.request(method, action, body, signal);
      return await res.json();
    } catch (err) {
      throw this.asRequestError(err, signal, timeoutMs);
    }
  }

  /** `{columns, now}` first, then arrays of rows. Throws unless the answer
   *  ends with the Worker's `done` line. */
  private async *stream(
    query: { sql: string; params: WireValue[] },
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): AsyncGenerator<{ columns: string[]; now: number } | unknown[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.request('POST', 'query', query, controller.signal);
      const decoder = new TextDecoder();
      let pending = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        timer.refresh();
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          const part = JSON.parse(line) as
            | unknown[][]
            | { columns: string[]; now: number }
            | { done: true }
            | { error: { code: number; message: string } };
          if (Array.isArray(part) || 'columns' in part) yield part;
          else if ('done' in part) return;
          else throw new SpannerRequestError(part.error.code, part.error.message);
          timer.refresh(); // the consumer's own time does not count
        }
      }
      throw new SpannerRequestError(Code.UNAVAILABLE, 'The answer was cut off');
    } catch (err) {
      throw this.asRequestError(err, controller.signal, timeoutMs);
    } finally {
      clearTimeout(timer);
      controller.abort(); // a consumer that stops early must not leave the download running
    }
  }

  private async request(method: string, action: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const path = `/v1/db/${encodeURIComponent(this.name)}${action && `/${action}`}`;
    const res = await fetch(this.profile.url + path, {
      method,
      headers: {
        authorization: `Bearer ${this.profile.token}`,
        'content-type': 'application/json',
        'user-agent': SPANNERCG_USER_AGENT,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', // the token is for this host only
      signal,
    });
    if (res.ok) return res;
    const text = await res.text();
    try {
      const { error } = JSON.parse(text) as { error: { code: number; message: string } };
      throw new SpannerRequestError(error.code, error.message);
    } catch (err) {
      if (err instanceof SpannerRequestError) throw err;
    }
    // Not the Worker's own answer: Cloudflare's edge, a login page, another site.
    const code =
      res.status === 429 || res.status >= 500 ? Code.UNAVAILABLE
        : res.status === 401 ? Code.UNAUTHENTICATED
          : res.status === 403 ? Code.PERMISSION_DENIED
            : res.status === 413 ? Code.INVALID_ARGUMENT
              : Code.UNKNOWN;
    throw new SpannerRequestError(code, `${this.label} answered HTTP ${res.status}, not as a SpannerCG Worker`);
  }

  private asRequestError(err: unknown, signal: AbortSignal, timeoutMs: number): Error {
    if (err instanceof SpannerRequestError) return err;
    if (signal.aborted) {
      return new SpannerRequestError(Code.DEADLINE_EXCEEDED, `${this.label} did not answer within ${timeoutMs}ms`);
    }
    // fetch hides the reason ("fetch failed") in `cause`.
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    const reason = cause?.code || cause?.message || (err instanceof Error ? err.message : String(err));
    return new SpannerRequestError(Code.UNAVAILABLE, `Could not reach ${this.label}: ${reason}`, { cause: err });
  }

  private get label(): string {
    return formatSpannerBackendLabel(this.profile);
  }
}

async function retryUnavailable<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (codeOf(err) !== Code.UNAVAILABLE || attempt >= MAX_ATTEMPTS) throw err;
      await sleep(jitteredBackoffMs(attempt, 200));
    }
  }
}

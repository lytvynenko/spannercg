/**
 * SpannerCG's shared store on Cloudflare: one SQLite-backed Durable Object per
 * database (one per repository graph, plus one for the registry), behind a
 * token-checked HTTP API.
 *
 *   POST   /v1/db/:name/create   { ddl: string[] }
 *   POST   /v1/db/:name/query    { sql, params }           -> NDJSON stream
 *   POST   /v1/db/:name/batch    { groups: Mutation[][] }  -> one status per group
 *   POST   /v1/db/:name/commit   { id, reads, mutations }  -> all or nothing
 *   DELETE /v1/db/:name
 *
 * Errors carry the numeric gRPC-style codes the client already classifies.
 */
import { DurableObject, env, exports } from 'cloudflare:workers';

const Code = {
  INVALID_ARGUMENT: 3,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  ABORTED: 10,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
} as const;

const HTTP_STATUS: Record<number, number> = {
  [Code.INVALID_ARGUMENT]: 400,
  [Code.NOT_FOUND]: 404,
  [Code.ALREADY_EXISTS]: 409,
  [Code.PERMISSION_DENIED]: 403,
  [Code.ABORTED]: 409,
  [Code.UNIMPLEMENTED]: 404,
  [Code.INTERNAL]: 500,
  [Code.UNAVAILABLE]: 503,
  [Code.UNAUTHENTICATED]: 401,
};

class StoreError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** `$b64` is a BLOB, `$now` the server's clock as ISO text. */
type WireValue = string | number | null | { $b64: string } | { $now: true };
type WireRow = Record<string, WireValue>;
type SqlValue = string | number | null | ArrayBuffer;

type Mutation =
  | { op: 'insert' | 'update' | 'upsert'; table: string; rows: WireRow[] }
  | { op: 'delete'; table: string; keys: WireValue[][] };

interface Read {
  sql: string;
  params: WireValue[];
}

function fail(code: number, message: string): Response {
  return Response.json({ error: { code, message } }, { status: HTTP_STATUS[code] ?? 500 });
}

function errorResponse(err: unknown): Response {
  return fail(codeOf(err), messageOf(err));
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A missing parent row reads as NOT_FOUND. Everything else SQLite reports is
 *  deterministic, so it must not be a code the client retries. */
function codeOf(err: unknown): number {
  if (err instanceof StoreError) return err.code;
  const message = messageOf(err);
  if (/UNIQUE constraint failed/i.test(message)) return Code.ALREADY_EXISTS;
  if (/FOREIGN KEY constraint failed/i.test(message)) return Code.NOT_FOUND;
  return Code.INVALID_ARGUMENT;
}

/** Queries come from read-token holders, so they must be a single SELECT. */
function assertReadOnly(sql: string): void {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql) || /;|\b(INSERT|UPDATE|DELETE|REPLACE)\b|\bpragma_/i.test(sql)) {
    throw new StoreError(Code.PERMISSION_DENIED, 'Only a single SELECT statement may be queried');
  }
}

function toBase64(buffer: ArrayBuffer): string {
  return new Uint8Array(buffer).toBase64();
}

function toSql(value: WireValue | undefined, now: number): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') return value;
  if ('$now' in value) return new Date(now).toISOString();
  return Uint8Array.fromBase64(value.$b64).buffer;
}

const rowToWire = (row: SqlStorageValue[]): Array<string | number | null> =>
  row.map((v) => (v instanceof ArrayBuffer ? toBase64(v) : v));

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

/** Commit ids remembered for replays, which arrive within seconds. */
const RECENT_COMMITS = 200;

/** Bytes of NDJSON buffered before a chunk goes out. */
const CHUNK_CHARS = 256 * 1024;

/** Bytes of answers one object may hold ready at a time, out of its 128 MB. */
const MAX_HELD_BYTES = 32 * 1024 * 1024;

export class GraphDatabase extends DurableObject {
  private readonly sql = this.ctx.storage.sql;
  private readonly tables = new Map<string, { columns: Set<string>; pk: string[] }>();
  /** Counts changes, so a streaming answer notices one that came in between. */
  private version = 0;
  private heldBytes = 0;

  override async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split('/')[4] ?? '';
    try {
      if (action === 'create') return this.create(await request.json());
      if (this.ctx.storage.kv.get('created') !== true) {
        throw new StoreError(Code.NOT_FOUND, 'Database not found');
      }
      if (action === 'query') return this.query(await request.json());
      if (action === 'batch') return this.batch(await request.json());
      if (action === 'commit') return this.commit(await request.json());
      this.version++;
      this.tables.clear();
      await this.ctx.storage.deleteAll();
      return Response.json({});
    } catch (err) {
      return errorResponse(err);
    }
  }

  private create({ ddl }: { ddl: string[] }): Response {
    this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get('created') === true) {
        throw new StoreError(Code.ALREADY_EXISTS, 'Database already exists');
      }
      for (const statement of ddl) this.sql.exec(statement);
      this.ctx.storage.kv.put('created', true);
    });
    return Response.json({});
  }

  /**
   * First line `{columns, now}`, then arrays of rows, then `{done: true}` or
   * `{error}`. The last line is what tells the client nothing was cut off.
   *
   * SQLite would mix rows from before and after a write into an answer that is
   * read piece by piece, so the answer is read at once, as far as memory allows.
   * Past that, a write ends it in UNAVAILABLE and the client asks again.
   */
  private query({ sql, params }: Read): Response {
    assertReadOnly(sql);
    const now = Date.now();
    const cursor = this.sql.exec(sql, ...params.map((p) => toSql(p, now)));
    const rows = cursor.raw();
    const encoder = new TextEncoder();
    const { version } = this;
    let head = `${JSON.stringify({ columns: cursor.columnNames, now })}\n`;
    let ended = false;
    const nextChunk = (): Uint8Array => {
      const batch: string[] = [];
      let size = 0;
      let last = '';
      try {
        if (version !== this.version) throw new StoreError(Code.UNAVAILABLE, 'The data changed while it was being read');
        while (size < CHUNK_CHARS) {
          const next = rows.next();
          if (next.done) {
            last = '{"done":true}\n';
            break;
          }
          const row = JSON.stringify(rowToWire(next.value));
          batch.push(row);
          size += row.length;
        }
      } catch (err) {
        last = `${JSON.stringify({ error: { code: codeOf(err), message: messageOf(err) } })}\n`;
      }
      const lines = batch.length > 0 ? `[${batch.join(',')}]\n` : '';
      const chunk = encoder.encode(head + lines + last);
      head = '';
      ended = last !== '';
      return chunk;
    };
    const held: Uint8Array[] = [];
    while (!ended && this.heldBytes < MAX_HELD_BYTES) {
      const chunk = nextChunk();
      held.push(chunk);
      this.heldBytes += chunk.byteLength;
    }
    const takeHeld = (): Uint8Array | undefined => {
      const chunk = held.shift();
      this.heldBytes -= chunk?.byteLength ?? 0;
      return chunk;
    };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(takeHeld() ?? nextChunk());
        if (ended && held.length === 0) controller.close();
      },
      cancel() {
        while (takeHeld());
      },
    });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
  }

  /** Each group commits or fails on its own; one bad group never blocks the rest. */
  private batch({ groups }: { groups: Mutation[][] }): Response {
    const now = Date.now();
    const committed: number[] = [];
    const results: Array<{ indexes: number[]; status: { code: number; message?: string } }> = [];
    groups.forEach((group, index) => {
      try {
        this.ctx.storage.transactionSync(() => this.apply(group, now));
        committed.push(index);
      } catch (err) {
        results.push({ indexes: [index], status: { code: codeOf(err), message: messageOf(err) } });
      }
    });
    if (committed.length > 0) results.push({ indexes: committed, status: { code: 0 } });
    return Response.json({ results });
  }

  /**
   * Optimistic transaction: the client sends every query it read together with
   * the rows it saw. If any of them would answer differently now, nothing is
   * written and the client starts over. `id` names the commit, so a client that
   * lost the answer can send it again without applying it twice.
   */
  private commit({ id, reads, mutations }: {
    id: string;
    reads: Array<Read & { rows: unknown[][] }>;
    mutations: Mutation[];
  }): Response {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      const recent = kv.get<string[]>('commits') ?? [];
      if (recent.includes(id)) return;
      for (const read of reads) {
        assertReadOnly(read.sql);
        const rows = [...this.sql.exec(read.sql, ...read.params.map((p) => toSql(p, now))).raw()];
        if (JSON.stringify(rows.map(rowToWire)) !== JSON.stringify(read.rows)) {
          throw new StoreError(Code.ABORTED, 'Transaction aborted: a row it read has changed');
        }
      }
      this.apply(mutations, now);
      kv.put('commits', [...recent, id].slice(-RECENT_COMMITS));
    });
    return Response.json({});
  }

  private apply(mutations: Mutation[], now: number): void {
    this.version++;
    for (const mutation of mutations) {
      const { columns, pk } = this.table(mutation.table);
      const table = quote(mutation.table);
      if (mutation.op === 'delete') {
        const where = pk.map((c) => `${quote(c)} = ?`).join(' AND ');
        for (const key of mutation.keys) {
          if (key.length !== pk.length) {
            throw new StoreError(Code.INVALID_ARGUMENT, `${mutation.table} keys have ${pk.length} parts`);
          }
          this.sql.exec(`DELETE FROM ${table} WHERE ${where}`, ...key.map((v) => toSql(v, now)));
        }
        continue;
      }
      for (const row of mutation.rows) {
        const names = Object.keys(row);
        const unknown = names.find((n) => !columns.has(n));
        if (unknown !== undefined) {
          throw new StoreError(Code.INVALID_ARGUMENT, `Column not found: ${mutation.table}.${unknown}`);
        }
        const values = names.map((n) => toSql(row[n], now));
        const rest = names.filter((n) => !pk.includes(n));
        if (mutation.op === 'update') {
          if (pk.some((c) => row[c] === undefined)) {
            throw new StoreError(Code.INVALID_ARGUMENT, `${mutation.table} update needs its full key`);
          }
          // Assigning the key to itself keeps the statement valid when a row
          // carries nothing but its key.
          const set = (rest.length > 0 ? rest : pk).map((n) => `${quote(n)} = ?${names.indexOf(n) + 1}`);
          const where = pk.map((n) => `${quote(n)} = ?${names.indexOf(n) + 1}`).join(' AND ');
          const { rowsWritten } = this.sql.exec(`UPDATE ${table} SET ${set.join(', ')} WHERE ${where}`, ...values);
          if (rowsWritten === 0) throw new StoreError(Code.NOT_FOUND, `Row not found in ${mutation.table}`);
          continue;
        }
        // Never INSERT OR REPLACE: that deletes the old row first, which would
        // cascade to its children.
        const conflict = rest.length > 0
          ? `DO UPDATE SET ${rest.map((n) => `${quote(n)} = excluded.${quote(n)}`).join(', ')}`
          : 'DO NOTHING';
        const tail = mutation.op === 'upsert' ? ` ON CONFLICT (${pk.map(quote).join(', ')}) ${conflict}` : '';
        this.sql.exec(
          `INSERT INTO ${table} (${names.map(quote).join(', ')}) VALUES (${names.map(() => '?').join(', ')})${tail}`,
          ...values,
        );
      }
    }
  }

  private table(name: string): { columns: Set<string>; pk: string[] } {
    let info = this.tables.get(name);
    if (!info) {
      const rows = this.sql
        .exec<{ name: string; pk: number }>('SELECT name, pk FROM pragma_table_info(?)', name)
        .toArray();
      if (rows.length === 0) throw new StoreError(Code.NOT_FOUND, `Table not found: ${name}`);
      info = {
        columns: new Set(rows.map((r) => r.name)),
        pk: rows.filter((r) => r.pk > 0).sort((a, b) => a.pk - b.pk).map((r) => r.name),
      };
      this.tables.set(name, info);
    }
    return info;
  }
}

async function sameToken(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const digest = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await digest(given), await digest(expected));
}

async function authorize(request: Request, needsWrite: boolean): Promise<void> {
  const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (await sameToken(token, env.SPANNERCG_WRITE_TOKEN)) return;
  if (!(await sameToken(token, env.SPANNERCG_READ_TOKEN))) {
    throw new StoreError(Code.UNAUTHENTICATED, 'Missing or wrong token');
  }
  if (needsWrite) throw new StoreError(Code.PERMISSION_DENIED, 'This token can only read');
}

const ROUTES: Record<string, { write: boolean }> = {
  'POST query': { write: false },
  'POST create': { write: true },
  'POST batch': { write: true },
  'POST commit': { write: true },
  'DELETE ': { write: true },
};

export default {
  async fetch(request) {
    try {
      const match = /^\/v1\/db\/([a-z][a-z0-9_-]{0,63})(?:\/([a-z]+))?$/.exec(new URL(request.url).pathname);
      const route = match && ROUTES[`${request.method} ${match[2] ?? ''}`];
      await authorize(request, route?.write ?? false);
      if (!match?.[1] || !route) throw new StoreError(Code.UNIMPLEMENTED, 'No such endpoint');
      try {
        return await exports.GraphDatabase.getByName(match[1]).fetch(request);
      } catch (err) {
        // The object restarted, moved or is overloaded: worth another try.
        console.error(err);
        throw new StoreError(Code.UNAVAILABLE, `Database unavailable: ${messageOf(err)}`);
      }
    } catch (err) {
      return errorResponse(err);
    }
  },
} satisfies ExportedHandler;

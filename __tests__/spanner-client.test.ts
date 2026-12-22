/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** How the client behaves when the Worker misbehaves, against a scripted HTTP
 *  server. What the real Worker does is in worker-api-worker.test.ts. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { COMMIT_TIMESTAMP, SpannerDatabase, SpannerMutationGroup, bindQuery } from '../src/db/spanner-client';

type Handler = (req: { url: string; body: any; headers: http.IncomingHttpHeaders }, res: http.ServerResponse) => void;

let server: http.Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  vi.unstubAllEnvs();
});

/** Answers the nth request with the nth handler; the last one repeats. */
async function scripted(...handlers: Handler[]): Promise<{ db: SpannerDatabase; requests: Array<Parameters<Handler>[0]> }> {
  const requests: Array<Parameters<Handler>[0]> = [];
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const seen = { url: req.url!, body: raw && JSON.parse(raw), headers: req.headers };
      requests.push(seen);
      handlers[Math.min(requests.length, handlers.length) - 1]!(seen, res);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db: new SpannerDatabase({ url, token: 'tok' }, 'cg-x'), requests };
}

const fail = (status: number, code: number): Handler => (_req, res) =>
  res.writeHead(status).end(JSON.stringify({ error: { code, message: `code ${code}` } }));
const lines = (...parts: unknown[]): Handler => (_req, res) =>
  res.end(parts.map((p) => JSON.stringify(p) + '\n').join(''));
const ok: Handler = (_req, res) => res.end('{}');
const head = { columns: ['n'], now: 5 };

describe('bindQuery', () => {
  it('numbers named parameters once each and sends a list as one JSON parameter', () => {
    expect(bindQuery('SELECT 1 WHERE a = @a AND b IN UNNEST(@ids) AND c = @a', { a: true, ids: ['x', 'y'], unused: 1 })).toEqual({
      sql: 'SELECT 1 WHERE a = ?1 AND b IN (SELECT value FROM json_each(?2)) AND c = ?1',
      params: [1, '["x","y"]'],
    });
  });
  it('refuses a missing parameter', () => {
    expect(() => bindQuery('SELECT @a', {})).toThrow('@a');
  });
});

describe('SpannerMutationGroup', () => {
  it('puts bytes, server time, booleans and missing values into wire form', () => {
    const g = new SpannerMutationGroup();
    g.upsert('t', { b: Buffer.from([1, 2]), at: COMMIT_TIMESTAMP, ok: false, gone: undefined });
    g.deleteRows('t', ['a', ['b', Buffer.from([3])]]);
    expect(g.mutations).toEqual([
      { op: 'upsert', table: 't', rows: [{ b: { $b64: 'AQI=' }, at: { $now: true }, ok: 0, gone: null }] },
      { op: 'delete', table: 't', keys: [['a'], ['b', { $b64: 'Aw==' }]] },
    ]);
  });
});

describe('SpannerDatabase', () => {
  it('sends the token as a bearer header and turns rows into objects', async () => {
    const { db, requests } = await scripted(lines(head, [[1], [2]], [[3]], { done: true }));
    expect(await db.run({ sql: 'SELECT n' })).toEqual([[{ n: 1 }, { n: 2 }, { n: 3 }]]);
    expect(requests[0]!.url).toBe('/v1/db/cg-x/query');
    expect(requests[0]!.headers.authorization).toBe('Bearer tok');
  });

  it('asks again when an answer is cut off, never returning part of it', async () => {
    const { db, requests } = await scripted(lines(head, [[1]]), lines(head, [[1], [2]], { done: true }));
    expect((await db.run({ sql: 'SELECT n' }))[0]).toHaveLength(2);
    expect(requests).toHaveLength(2);
  });

  it('raises an error that arrives in the middle of an answer', async () => {
    const { db } = await scripted(lines(head, [[1]], { error: { code: 3, message: 'bad row' } }));
    await expect(db.run({ sql: 'SELECT n' })).rejects.toMatchObject({ code: 3, message: 'bad row' });
  });

  it('sends a commit again under the same id', async () => {
    const { db, requests } = await scripted(fail(503, 14), ok);
    await db.commit([]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.body.id).toBe(requests[0]!.body.id);
  });

  it('starts a transaction over when its reads are stale, under a new id', async () => {
    const answer = lines(head, [[1]], { done: true });
    const { db, requests } = await scripted(answer, fail(409, 10), answer, ok);
    let runs = 0;
    await db.runTransactionAsync(async (txn) => {
      runs++;
      await txn.run({ sql: 'SELECT n' });
      await txn.commit();
    });
    expect(runs).toBe(2);
    expect(requests[1]!.body.reads).toEqual([{ sql: 'SELECT n', params: [], rows: [[1]] }]);
    expect(requests[3]!.body.id).not.toBe(requests[1]!.body.id);
  });

  it('does not retry a rejected token', async () => {
    const { db, requests } = await scripted(fail(401, 16));
    await expect(db.run({ sql: 'SELECT n' })).rejects.toMatchObject({ code: 16 });
    expect(requests).toHaveLength(1);
  });

  it('never follows a redirect with the token', async () => {
    const { db, requests } = await scripted((_req, res) => res.writeHead(302, { location: '/elsewhere' }).end());
    await expect(db.run({ sql: 'SELECT n' })).rejects.toThrow(/not as a SpannerCG Worker/);
    expect(requests).toHaveLength(1);
  });

  it('gives up on a silent Worker', async () => {
    const { db } = await scripted(() => {});
    await expect(db.run({ sql: 'SELECT n', timeoutMs: 100 })).rejects.toMatchObject({ code: 4 });
    vi.stubEnv('SPANNERCG_WRITE_DEADLINE_MS', '100');
    await expect(db.commit([])).rejects.toMatchObject({ code: 4 });
  });

  it('says why a Worker cannot be reached', async () => {
    const db = new SpannerDatabase({ url: 'http://127.0.0.1:1', token: 'tok' }, 'cg-x');
    await expect(db.run({ sql: 'SELECT n' })).rejects.toMatchObject({ code: 14, message: expect.stringMatching(/127\.0\.0\.1:1: .+/) });
  });
});

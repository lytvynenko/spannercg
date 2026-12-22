/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** The Worker's own contract: tokens, isolation of batch groups, and commits
 *  that are all-or-nothing, conditional on their reads, and applied once. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { READ_TOKEN, WORKER_URL, WRITE_TOKEN, workerDatabase } from './helpers/worker-test-env';

const NAME = `api-${randomUUID()}`;

async function call(action: string, body?: unknown, opts: { method?: string; token?: string | null; name?: string } = {}) {
  const token = opts.token === undefined ? WRITE_TOKEN : opts.token;
  const res = await fetch(`${WORKER_URL}/v1/db/${opts.name ?? NAME}${action && `/${action}`}`, {
    method: opts.method ?? 'POST',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, code: /"code":(\d+)/.exec(text)?.[1] };
}
const rows = async (sql: string) => (await workerDatabase(NAME).run({ sql }))[0];
const upsert = (id: string, n: string) => ({ op: 'upsert', table: 'p', rows: [{ id, n }] });

describe('Worker API', () => {
  beforeAll(async () => {
    await workerDatabase(NAME).create([
      'CREATE TABLE p (id TEXT PRIMARY KEY, n TEXT, b BLOB, at TEXT) WITHOUT ROWID',
      'CREATE TABLE c (id TEXT NOT NULL REFERENCES p(id) ON DELETE CASCADE, k INTEGER NOT NULL, PRIMARY KEY (id, k)) WITHOUT ROWID',
    ]);
  });
  afterAll(() => workerDatabase(NAME).delete().catch(() => undefined));

  it.each([['none', null], ['wrong', 'nope'], ['a prefix of a real one', WRITE_TOKEN.slice(0, -1)], ['empty', '']])(
    'refuses every route without a valid token (%s)',
    async (_label, token) => {
      for (const [action, method] of [['query', 'POST'], ['batch', 'POST'], ['commit', 'POST'], ['create', 'POST'], ['', 'DELETE']]) {
        expect(await call(action!, {}, { token, method })).toMatchObject({ status: 401, code: '16' });
      }
    }
  );

  it('lets the read token query and nothing else', async () => {
    expect((await call('query', { sql: 'SELECT 1', params: [] }, { token: READ_TOKEN })).status).toBe(200);
    for (const [action, method] of [['batch', 'POST'], ['commit', 'POST'], ['create', 'POST'], ['', 'DELETE']]) {
      expect(await call(action!, {}, { token: READ_TOKEN, method })).toMatchObject({ status: 403, code: '7' });
    }
  });

  it.each([
    'DELETE FROM p',
    'WITH x AS (SELECT 1) DELETE FROM p',
    'SELECT 1; DELETE FROM p',
    'PRAGMA table_list',
    'DROP TABLE p',
    "ATTACH 'x' AS y",
    'SELECT * FROM pragma_optimize(65538)',
  ])('a query cannot do anything but read: %s', async (sql) => {
    await call('batch', { groups: [[upsert('keep', 'x')]] });
    const res = await call('query', { sql, params: [] }, { token: READ_TOKEN });
    expect(res.text).not.toContain('"done"');
    expect(await rows("SELECT id FROM p WHERE id = 'keep'")).toHaveLength(1);
  });

  it('answers NOT_FOUND for a database nobody created, and does not create it', async () => {
    const name = `missing-${randomUUID()}`;
    for (let i = 0; i < 2; i++) {
      expect(await call('query', { sql: 'SELECT 1', params: [] }, { name })).toMatchObject({ status: 404, code: '5' });
    }
  });

  it('creates a database whole or not at all, and only once', async () => {
    const name = `ddl-${randomUUID()}`;
    expect((await call('create', { ddl: ['CREATE TABLE x (a TEXT)', 'CREATE GARBAGE'] }, { name })).code).toBe('3');
    expect((await call('query', { sql: 'SELECT 1', params: [] }, { name })).code).toBe('5');
    expect((await call('create', { ddl: ['CREATE TABLE x (a TEXT)'] }, { name })).status).toBe(200);
    expect((await call('create', { ddl: [] }, { name })).code).toBe('6');
    expect((await call('', undefined, { name, method: 'DELETE' })).status).toBe(200);
    expect((await call('query', { sql: 'SELECT 1', params: [] }, { name })).code).toBe('5');
  });

  it('applies the good groups of a batch and reports the bad ones', async () => {
    const res = await call('batch', {
      groups: [
        [upsert('g1', 'x')],
        [upsert('g2', 'x'), { op: 'upsert', table: 'c', rows: [{ id: 'no-parent', k: 1 }] }],
        [{ op: 'upsert', table: 'p', rows: [{ id: 'g3', nope: 1 }] }],
        [upsert('g4', 'x')],
      ],
    });
    const codes = (JSON.parse(res.text) as { results: Array<{ indexes: number[]; status: { code: number } }> }).results
      .flatMap((r) => r.indexes.map((i) => [i, r.status.code]));
    expect(Object.fromEntries(codes)).toEqual({ 0: 0, 1: 5, 2: 3, 3: 0 });
    expect(await rows("SELECT id FROM p WHERE id LIKE 'g_' ORDER BY id")).toEqual([{ id: 'g1' }, { id: 'g4' }]);
  });

  it('an upsert keeps the children of the row it overwrites; a delete takes them along', async () => {
    const child = { op: 'upsert', table: 'c', rows: [{ id: 'parent', k: 1 }] };
    await call('batch', { groups: [[upsert('parent', 'x'), child], [upsert('parent', 'y')]] });
    expect(await rows("SELECT k FROM c WHERE id = 'parent'")).toHaveLength(1);
    await call('batch', { groups: [[{ op: 'delete', table: 'p', keys: [['parent']] }]] });
    expect(await rows("SELECT k FROM c WHERE id = 'parent'")).toHaveLength(0);
  });

  it('refuses a commit whose reads no longer hold, and applies none of it', async () => {
    await call('batch', { groups: [[upsert('r', 'new')]] });
    const read = { sql: 'SELECT n FROM p WHERE id = ?1', params: ['r'] };
    const commit = (seen: string) =>
      call('commit', { id: randomUUID(), reads: [{ ...read, rows: [[seen]] }], mutations: [upsert('r', 'mine')] });
    expect((await commit('old')).code).toBe('10');
    expect(await rows("SELECT n FROM p WHERE id = 'r'")).toEqual([{ n: 'new' }]);
    expect((await commit('new')).status).toBe(200);
    expect(await rows("SELECT n FROM p WHERE id = 'r'")).toEqual([{ n: 'mine' }]);
  });

  it('applies a commit once however often it is sent', async () => {
    const body = { id: randomUUID(), reads: [], mutations: [{ op: 'insert', table: 'p', rows: [{ id: 'once', n: 'a' }] }] };
    expect((await call('commit', body)).status).toBe(200);
    expect((await call('commit', body)).status).toBe(200);
    expect((await call('commit', { ...body, id: randomUUID() })).code).toBe('6');
  });

  describe('a long answer while another client writes', () => {
    const write = (n: string) => {
      const all = Array.from({ length: 10_000 }, (_, i) => ({ id: `long-${i}`, n: n.repeat(300) }));
      return call('batch', { groups: [[{ op: 'upsert', table: 'p', rows: all }]] });
    };
    /** Raw answers, so that the client's retries hide nothing. */
    async function readWhileWriting(sql: string) {
      await write('0');
      const [answers] = await Promise.all([
        Promise.all([0, 1, 2].map(() => call('query', { sql, params: [] }))),
        (async () => { for (const n of ['1', '2', '3']) await write(n); })(),
      ]);
      return answers.map(({ text }) => {
        const lines = text.trimEnd().split('\n').map((l) => JSON.parse(l) as unknown);
        const seen = lines.filter(Array.isArray).flat() as string[][];
        return { count: seen.length, versions: new Set(seen.map((r) => r[1])).size, end: lines.at(-1) };
      });
    }

    it('is complete and from one moment', async () => {
      for (const a of await readWhileWriting("SELECT id, n FROM p WHERE id LIKE 'long-%'")) {
        expect(a).toEqual({ count: 10_000, versions: 1, end: { done: true } });
      }
    });

    it('is refused, never mixed, when it is too long to hold in memory', async () => {
      const answers = await readWhileWriting(
        "SELECT id, substr(n, 1, 1), printf('%.*c', 8000, 'x') FROM p WHERE id LIKE 'long-%'"
      );
      for (const a of answers) {
        expect(a.versions).toBeLessThanOrEqual(1);
        if (a.count < 10_000) expect(a.end).toMatchObject({ error: { code: 14 } });
      }
      expect(answers.some((a) => a.count < 10_000)).toBe(true);
    });
  });

  it('only one of two transactions that read the same row wins each round', async () => {
    await call('batch', { groups: [[upsert('counter', '0')]] });
    await Promise.all(
      Array.from({ length: 5 }, () =>
        workerDatabase(NAME).runTransactionAsync(async (txn) => {
          const [[row]] = await txn.run({ sql: "SELECT n FROM p WHERE id = 'counter'" });
          txn.update('p', { id: 'counter', n: String(Number(row!.n) + 1) });
          await txn.commit();
        })
      )
    );
    expect(await rows("SELECT n FROM p WHERE id = 'counter'")).toEqual([{ n: '5' }]);
  });
});

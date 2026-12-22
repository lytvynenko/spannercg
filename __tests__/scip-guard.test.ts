/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Run-level SCIP downgrade guard + recovery tests (no Worker required):
 *   1. Unit tests for `assertScipRunPolicy`, `isScipGuardError`,
 *      `getUncoveredFiles`, and `deleteResolverEdgesFromFiles`.
 *   2. Real `CodeGraph` lifecycle tests:
 *      - Stale-stamp regression: `indexAll({ scipIndexPath })` -> plain `sync()`
 *        refuses push with `ScipGuardError` even though unchanged files still
 *        carry local `scip_doc_hash` stamps.
 *      - No-op plain `sync()` preserves `scip_corpus_hash`.
 *      - Golden oracle: same-artifact recovery after SCIP-less sync invalidates
 *        `scip_corpus_hash`, restores the stamp, purges wrong heuristic edges,
 *        preserves `imports`, and matches a fresh `index --scip` byte-for-byte.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { getCodeGraphDir } from '../src/directory';
import { FileLock } from '../src/utils';
import {
  ScipGuardError,
  isScipGuardError,
  assertScipRunPolicy,
} from '../src/db/scip-guard';
import { validateScipInputs } from '../src/extraction/scip-adapter';
import type { QueryBuilder } from '../src/db/queries';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

// ---- minimal SCIP proto3 writer (mirrors scip-sync.test.ts) ----------------
function varint(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[] | Buffer): number[] {
  const bytes = Array.isArray(payload) ? payload : [...payload];
  return [...field(num, 2), ...varint(bytes.length), ...bytes];
}
function str(num: number, s: string): number[] { return lenDelim(num, Buffer.from(s, 'utf8')); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occurrence(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [
    ...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]),
    ...str(2, symbol),
    ...(roles ? vint(3, roles) : []),
  ]);
}
function document(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}
function scipIndex(docs: number[][]): Buffer { return Buffer.from(docs.flat()); }

function dumpGraph(cg: CodeGraph): { nodes: string[]; edges: string[] } {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  const nodes = (
    raw.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>
  ).map((r) => JSON.stringify(r));
  const edges = (
    raw.prepare(
      "SELECT s.file_path || ':' || s.qualified_name AS src, t.file_path || ':' || t.qualified_name AS tgt, e.kind, e.line, COALESCE(e.col, -1) AS col, COALESCE(e.provenance, '') AS prov " +
      'FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target ' +
      'ORDER BY src, tgt, e.kind, e.line, col, prov'
    ).all() as Array<Record<string, unknown>>
  ).map((r) => JSON.stringify(r));
  return { nodes, edges };
}

function touchFuture(filePath: string, offsetMs = 2000): void {
  const t = new Date(Date.now() + offsetMs);
  fs.utimesSync(filePath, t, t);
}

// =============================================================================
// 1. Unit tests for assertScipRunPolicy / isScipGuardError / batch purge
// =============================================================================
describe('scip-guard unit rules', () => {
  it('assertScipRunPolicy enforces run-level policy and fails open on probe errors', async () => {
    // (1) scipSupplied=true short-circuits without probing remote
    const probeSupplied = vi.fn(async () => true);
    await expect(
      assertScipRunPolicy({ scipCoverageExists: probeSupplied }, { scipSupplied: true, acknowledged: false })
    ).resolves.toBeUndefined();
    expect(probeSupplied).not.toHaveBeenCalled();

    // (2) acknowledged=true (--no-scip-guard) short-circuits without probing remote
    const probeAcked = vi.fn(async () => true);
    await expect(
      assertScipRunPolicy({ scipCoverageExists: probeAcked }, { scipSupplied: false, acknowledged: true })
    ).resolves.toBeUndefined();
    expect(probeAcked).not.toHaveBeenCalled();

    // (3) remoteCovered=true with neither supplied nor acknowledged throws ScipGuardError
    let caught: unknown;
    try {
      await assertScipRunPolicy({ scipCoverageExists: async () => true }, { scipSupplied: false, acknowledged: false });
    } catch (err) {
      caught = err;
    }
    expect(isScipGuardError(caught)).toBe(true);
    const err = caught as ScipGuardError;
    expect(err.name).toBe('ScipGuardError');
    expect(err.message).toMatch(/--scip/);
    expect(err.message).toMatch(/--no-scip-guard/);

    // (4) remoteCovered=false allows the run
    await expect(
      assertScipRunPolicy({ scipCoverageExists: async () => false }, { scipSupplied: false, acknowledged: false })
    ).resolves.toBeUndefined();

    // (5) probe error fails open (e.g. brand-new DB)
    await expect(
      assertScipRunPolicy(
        { scipCoverageExists: async () => { throw new Error('NOT_FOUND'); } },
        { scipSupplied: false, acknowledged: false }
      )
    ).resolves.toBeUndefined();
  });

  it('isScipGuardError recognizes instances and cross-boundary Error names only', () => {
    expect(isScipGuardError(new ScipGuardError('refused'))).toBe(true);
    const foreign = new Error('refused');
    foreign.name = 'ScipGuardError';
    expect(isScipGuardError(foreign)).toBe(true);
    expect(isScipGuardError(new Error('transient network error'))).toBe(false);
    expect(isScipGuardError(null)).toBe(false);
    expect(isScipGuardError('ScipGuardError')).toBe(false);
  });

  it('deleteResolverEdgesFromFiles removes only resolver edges in listed files and preserves all other edge classes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-purge-unit-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;

    const mkFile = (p: string) =>
      q.upsertFile({
        path: p,
        contentHash: `h-${p}`,
        language: 'typescript',
        size: 10,
        modifiedAt: 0,
        indexedAt: 0,
        nodeCount: 2,
      });
    mkFile('target1.ts');
    mkFile('target2.ts');
    mkFile('other.ts');
    q.setFileScipDocHash('other.ts', 'stamped');
    expect(q.getUncoveredFiles([])).toEqual([]);
    expect(q.getUncoveredFiles(['target1.ts', 'target2.ts', 'other.ts']).sort()).toEqual(['target1.ts', 'target2.ts']);

    const now = Date.now();
    const mkNode = (id: string, filePath: string, name: string, kind: 'file' | 'function' = 'function') => ({
      id,
      kind,
      name,
      qualifiedName: `${filePath}:${name}`,
      filePath,
      language: 'typescript' as const,
      startLine: 1,
      endLine: 5,
      startColumn: 0,
      endColumn: 1,
      isExported: true,
      updatedAt: now,
    });
    q.insertNodes([
      mkNode('n-t1-file', 'target1.ts', 'target1.ts', 'file'),
      mkNode('n-t1-fn', 'target1.ts', 'fn1'),
      mkNode('n-t2-fn', 'target2.ts', 'fn2'),
      mkNode('n-other-fn', 'other.ts', 'otherFn'),
      mkNode('n-callee', 'other.ts', 'callee'),
    ]);

    q.insertEdges([
      // MUST BE DELETED: resolver edges sourced in target1.ts and target2.ts
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 2, column: 2, metadata: { resolvedBy: 'exact-match', refName: 'callee' } },
      { source: 'n-t2-fn', target: 'n-callee', kind: 'references', line: 3, column: 4, metadata: { resolvedBy: 'qualified-name', refName: 'callee' } },

      // MUST SURVIVE in target1.ts: structural contains/exports, import-resolver imports, scip, synthesized, null-metadata
      { source: 'n-t1-file', target: 'n-t1-fn', kind: 'contains', line: 1, metadata: { resolvedBy: 'exact-match' } },
      { source: 'n-t1-file', target: 'n-callee', kind: 'imports', line: 1, column: 0, metadata: { resolvedBy: 'import', refName: 'callee' } },
      { source: 'n-t1-file', target: 'n-t1-fn', kind: 'exports', line: 1, metadata: { resolvedBy: 'exact-match' } },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 4, provenance: 'scip', metadata: { resolvedBy: 'scip-overlay', refName: 'callee' } },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 5, metadata: { resolvedBy: 'exact-match', synthesizedBy: 'interface-impl' } },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 6, provenance: 'heuristic', metadata: { synthesizedBy: 'callback' } },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 7 },

      // MUST SURVIVE in unlisted other.ts: resolver edge + scip edge
      { source: 'n-other-fn', target: 'n-callee', kind: 'calls', line: 2, column: 2, metadata: { resolvedBy: 'exact-match', refName: 'callee' } },
      { source: 'n-other-fn', target: 'n-callee', kind: 'calls', line: 3, provenance: 'scip', metadata: { resolvedBy: 'scip-overlay', refName: 'callee' } },
    ]);

    expect(q.deleteResolverEdgesFromFiles([])).toBe(0);
    expect(q.deleteResolverEdgesFromFiles(['target1.ts', 'target2.ts'])).toBe(2);

    const remaining = (
      raw.prepare(
        "SELECT source, target, kind, line, COALESCE(provenance, '') AS prov FROM edges ORDER BY source, kind, line"
      ).all() as Array<{ source: string; target: string; kind: string; line: number; prov: string }>
    );
    expect(remaining).toEqual([
      { source: 'n-other-fn', target: 'n-callee', kind: 'calls', line: 2, prov: '' },
      { source: 'n-other-fn', target: 'n-callee', kind: 'calls', line: 3, prov: 'scip' },
      { source: 'n-t1-file', target: 'n-t1-fn', kind: 'contains', line: 1, prov: '' },
      { source: 'n-t1-file', target: 'n-t1-fn', kind: 'exports', line: 1, prov: '' },
      { source: 'n-t1-file', target: 'n-callee', kind: 'imports', line: 1, prov: '' },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 4, prov: 'scip' },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 5, prov: '' },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 6, prov: 'heuristic' },
      { source: 'n-t1-fn', target: 'n-callee', kind: 'calls', line: 7, prov: '' },
    ]);
  });

  it('validateScipInputs rejects missing paths, empty dirs, and unreadable files while accepting nested .scip dirs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-validate-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const missing = path.join(root, 'does-not-exist.scip');
    expect(() => validateScipInputs(missing)).toThrow(/no such file or directory/);
    expect(() => validateScipInputs([])).toThrow(/at least one \.scip/);

    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir);
    expect(() => validateScipInputs(emptyDir)).toThrow(/no \.scip files found/);

    const nonScipDir = path.join(root, 'only-txt');
    fs.mkdirSync(nonScipDir);
    fs.writeFileSync(path.join(nonScipDir, 'README.txt'), 'not scip');
    expect(() => validateScipInputs(nonScipDir)).toThrow(/no \.scip files found/);

    const nestedDir = path.join(root, 'targetroot');
    fs.mkdirSync(path.join(nestedDir, 'sub'), { recursive: true });
    const nestedScip = path.join(nestedDir, 'sub', 'index.scip');
    fs.writeFileSync(nestedScip, Buffer.from([0x0a, 0x00]));

    expect(validateScipInputs(nestedDir)).toEqual([nestedScip]);
    expect(validateScipInputs(nestedScip)).toEqual([nestedScip]);
    // Multi-input: one valid artifact + one empty targetroot must still fail.
    expect(() => validateScipInputs([nestedScip, emptyDir])).toThrow(/no \.scip files found/);

    // 0-byte artifacts (build died after creating the file) carry no SCIP data:
    // rejected as a direct input and as a dir holding only empty .scip files,
    // but tolerated next to a non-empty sibling inside one targetroot.
    const zeroByte = path.join(root, 'truncated.scip');
    fs.writeFileSync(zeroByte, Buffer.alloc(0));
    expect(() => validateScipInputs(zeroByte)).toThrow(/no SCIP data/);
    const zeroDir = path.join(root, 'zero-only');
    fs.mkdirSync(zeroDir);
    fs.writeFileSync(path.join(zeroDir, 'a.scip'), Buffer.alloc(0));
    expect(() => validateScipInputs(zeroDir)).toThrow(/no SCIP data/);
    fs.writeFileSync(path.join(nestedDir, 'empty-module.scip'), Buffer.alloc(0));
    expect(validateScipInputs(nestedDir)).toHaveLength(2);

    // Unreadable file check (skip under root, where chmod 000 remains readable).
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = path.join(root, 'unreadable.scip');
      fs.writeFileSync(unreadable, Buffer.from([0x0a, 0x00]));
      fs.chmodSync(unreadable, 0o000);
      try {
        expect(() => validateScipInputs(unreadable)).toThrow(/cannot read/);
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    }
  });
});

// =============================================================================
// 2. Real lifecycle & golden-oracle recovery tests
// =============================================================================
describe('scip-guard real lifecycle', () => {
  const SYM = {
    greet: 'scip-x npm t 1 `a.ts`/greet().',
    hello: 'scip-x npm t 1 `b.ts`/hello().',
  };
  const A_V1 = `export function greet(): string {\n  return 'hi';\n}\n`;
  const A_V2 = `export function greet(): string {\n  return 'hi!';\n}\n`;
  const B_V1 = `import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n`;

  function writeScip(dir: string): string {
    const p = path.join(dir, 'index.scip');
    fs.writeFileSync(
      p,
      scipIndex([
        document('a.ts', [occurrence(0, SYM.greet, 1)]),
        document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.greet)]),
      ])
    );
    return p;
  }

  it('tracks run-level SCIP flag across indexAll/sync even with stale local stamps, and keeps corpus hash on no-op sync', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-guard-run-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'a.ts'), A_V1);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
    const scip = writeScip(dir);

    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scip });

    const internal = cg as unknown as {
      runCarriedScip: boolean;
      queries: QueryBuilder;
      spannerStore: { scipCoverageExists(): Promise<boolean> } | null;
    };
    expect(internal.runCarriedScip).toBe(true);

    // No-op plain sync preserves scip_corpus_hash, yet clears runCarriedScip
    // so a SCIP-less sync still refuses to publish over a SCIP-covered remote.
    const initialCorpusHash = internal.queries.getMetadata('scip_corpus_hash');
    expect(initialCorpusHash).toBeTruthy();
    await cg.sync();
    expect(internal.queries.getMetadata('scip_corpus_hash')).toBe(initialCorpusHash);
    expect(internal.runCarriedScip).toBe(false);

    // Edit a.ts and run plain sync(): b.ts STILL holds its stale scip_doc_hash,
    // yet pushToSpanner MUST refuse with ScipGuardError under the run-level rule.
    fs.writeFileSync(path.join(dir, 'a.ts'), A_V2);
    touchFuture(path.join(dir, 'a.ts'), 2000);
    await cg.sync();
    expect(internal.runCarriedScip).toBe(false);
    expect(internal.queries.getUncoveredFiles(['a.ts', 'b.ts'])).toEqual(['a.ts']); // b.ts still stamped

    const savedEnv = {
      SPANNERCG_URL: process.env.SPANNERCG_URL,
      SPANNERCG_SPANNER_DATABASE: process.env.SPANNERCG_SPANNER_DATABASE,
      SPANNERCG_TOKEN: process.env.SPANNERCG_TOKEN,
    };
    process.env.SPANNERCG_URL = 'http://127.0.0.1:1';
    process.env.SPANNERCG_SPANNER_DATABASE = 'cg-unit-mock';
    process.env.SPANNERCG_TOKEN = 'unit';
    internal.spannerStore = { scipCoverageExists: async () => true };
    try {
      await expect(cg.pushToSpanner()).rejects.toThrow(ScipGuardError);
    } finally {
      internal.spannerStore = null;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Re-running with --scip sets runCarriedScip back to true
    await cg.sync({ scipIndexPath: scip });
    expect(internal.runCarriedScip).toBe(true);
    expect(internal.queries.getUncoveredFiles(['a.ts', 'b.ts'])).toEqual([]);
  }, 30_000);

  it('golden oracle: same-artifact recovery after SCIP-less sync restores stamp AND purges stale heuristic edges', async () => {
    // Ambiguous symbol fixture: both `alpha.ts` and `zeta.ts` define `run()`.
    // Without SCIP, the heuristic name-matcher resolves an unqualified `run()`
    // call in `caller.ts` to `alpha.ts:run` (WRONG target; provenance=''),
    // whereas the SCIP artifact resolves it to `zeta.ts:run` (provenance='scip').
    // `caller.ts` also has an `imports` edge to `alpha.ts` so the golden oracle
    // verifies `deleteResolverEdgesFromFiles` preserves `imports` edges.
    const ALPHA_SRC = 'export const tag = 1;\nexport function run(): void {}\n';
    const ZETA_SRC = 'export function run(): void {}\n';
    const CALLER_V1 = [
      "import { tag } from './alpha';",
      'export function drive(): number {',
      '  run();',
      '  return tag;',
      '}',
      '',
    ].join('\n');
    // Edit caller.ts AFTER the call site so the SAME SCIP artifact still matches.
    const CALLER_V2 = CALLER_V1 + '// trailing comment edit\n';
    const SYMS = {
      zetaRun: 'scip-x npm t 1 `zeta.ts`/run().',
      drive: 'scip-x npm t 1 `caller.ts`/drive().',
    };
    const buildScip = (targetDir: string): string => {
      const buf = scipIndex([
        document('zeta.ts', [occurrence(0, SYMS.zetaRun, 1)]),
        document('caller.ts', [occurrence(1, SYMS.drive, 1), occurrence(2, SYMS.zetaRun)]),
      ]);
      const p = path.join(targetDir, 'index.scip');
      fs.writeFileSync(p, buf);
      return p;
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-oracle-'));
    const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-oracle-ref-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(refDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(dir, 'alpha.ts'), ALPHA_SRC);
    fs.writeFileSync(path.join(dir, 'zeta.ts'), ZETA_SRC);
    fs.writeFileSync(path.join(dir, 'caller.ts'), CALLER_V1);
    const scip = buildScip(dir);

    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scip });

    // Edit caller.ts and run plain sync() without --scip
    fs.writeFileSync(path.join(dir, 'caller.ts'), CALLER_V2);
    touchFuture(path.join(dir, 'caller.ts'), 2000);
    await cg.sync();

    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    // Corpus hash must have been invalidated so the same artifact re-applies
    expect(q.getMetadata('scip_corpus_hash')).toBe('');
    expect(q.getUncoveredFiles(['caller.ts', 'zeta.ts'])).toEqual(['caller.ts']);

    // Confirm the heuristic resolver demonstrably picked the WRONG target
    // (alpha.ts:run, provenance='') before recovery.
    const degradedCalls = dumpGraph(cg).edges
      .map((e) => JSON.parse(e) as { src: string; tgt: string; kind: string; prov: string })
      .filter((e) => e.src.startsWith('caller.ts:') && e.kind === 'calls');
    expect(degradedCalls).toHaveLength(1);
    expect(degradedCalls[0]!.prov).toBe('');
    expect(degradedCalls[0]!.tgt).toMatch(/^alpha\.ts:/);

    // Remedy with the EXACT SAME artifact: must re-apply overlay, restore
    // caller.ts's stamp, purge the wrong alpha.ts:run heuristic edge, and keep imports.
    await cg.sync({ scipIndexPath: scip });
    expect(q.getUncoveredFiles(['caller.ts', 'zeta.ts'])).toEqual([]);
    const recoveredEdges = dumpGraph(cg).edges.map(
      (e) => JSON.parse(e) as { src: string; tgt: string; kind: string; prov: string }
    );
    const recoveredCalls = recoveredEdges.filter(
      (e) => e.src.startsWith('caller.ts:') && e.kind === 'calls'
    );
    expect(recoveredCalls).toHaveLength(1);
    expect(recoveredCalls[0]!.prov).toBe('scip');
    expect(recoveredCalls[0]!.tgt).toMatch(/^zeta\.ts:/);
    expect(recoveredEdges.some((e) => e.src.startsWith('caller.ts:') && e.kind === 'imports')).toBe(true);

    // Golden oracle: byte-for-byte equal to a fresh `index --scip` of the same tree
    fs.writeFileSync(path.join(refDir, 'alpha.ts'), ALPHA_SRC);
    fs.writeFileSync(path.join(refDir, 'zeta.ts'), ZETA_SRC);
    fs.writeFileSync(path.join(refDir, 'caller.ts'), CALLER_V2);
    const refScip = buildScip(refDir);
    const refCg = await CodeGraph.init(refDir, { index: false });
    cleanups.push(() => refCg.destroy());
    await refCg.indexAll({ scipIndexPath: refScip });

    expect(dumpGraph(cg)).toEqual(dumpGraph(refCg));
  }, 30_000);

  it('does not vouch for SCIP when sync() or indexAll() is skipped due to file-lock contention', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-lock-race-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'a.ts'), A_V1);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
    const scip = writeScip(dir);

    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scip });

    const internal = cg as unknown as {
      runCarriedScip: boolean;
      spannerStore: { scipCoverageExists(): Promise<boolean> } | null;
    };
    expect(internal.runCarriedScip).toBe(true);

    const holder = new FileLock(path.join(getCodeGraphDir(dir), 'spannercg.lock'));
    holder.acquire();
    const savedEnv = {
      SPANNERCG_URL: process.env.SPANNERCG_URL,
      SPANNERCG_SPANNER_DATABASE: process.env.SPANNERCG_SPANNER_DATABASE,
      SPANNERCG_TOKEN: process.env.SPANNERCG_TOKEN,
    };
    try {
      // Lock-skipped sync({ scipIndexPath }) must reset runCarriedScip to false
      // even though --scip was passed and the prior indexAll carried SCIP.
      const skippedSync = await cg.sync({ scipIndexPath: scip });
      expect(skippedSync.filesChecked).toBe(0);
      expect(internal.runCarriedScip).toBe(false);

      // Pushing after a lock-skipped --scip run must be refused by the guard.
      process.env.SPANNERCG_URL = 'http://127.0.0.1:1';
      process.env.SPANNERCG_SPANNER_DATABASE = 'cg-unit-mock';
      process.env.SPANNERCG_TOKEN = 'unit';
      internal.spannerStore = { scipCoverageExists: async () => true };
      await expect(cg.pushToSpanner()).rejects.toThrow(ScipGuardError);

      // Same fail-safe guarantee on lock-skipped indexAll({ scipIndexPath }).
      const skippedIndex = await cg.indexAll({ scipIndexPath: scip });
      expect(skippedIndex.success).toBe(false);
      expect(internal.runCarriedScip).toBe(false);
    } finally {
      holder.release();
      internal.spannerStore = null;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 30_000);

  it('rejects empty --scip dirs and missing artifacts on 0-change sync/indexAll without vouching for SCIP', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-empty-input-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'a.ts'), A_V1);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
    const scip = writeScip(dir);
    const emptyDir = path.join(dir, 'empty-targetroot');
    fs.mkdirSync(emptyDir);

    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scip });

    const internal = cg as unknown as {
      runCarriedScip: boolean;
      spannerStore: { scipCoverageExists(): Promise<boolean> } | null;
    };
    expect(internal.runCarriedScip).toBe(true);

    // 0-file-change sync with an empty targetroot dir must reject and clear runCarriedScip.
    await expect(cg.sync({ scipIndexPath: emptyDir })).rejects.toThrow(/no \.scip files found/);
    expect(internal.runCarriedScip).toBe(false);

    // Restore runCarriedScip, then verify missing path on 0-change sync also rejects and clears it.
    await cg.sync({ scipIndexPath: scip });
    expect(internal.runCarriedScip).toBe(true);
    await expect(cg.sync({ scipIndexPath: path.join(dir, 'missing.scip') })).rejects.toThrow(/no such file or directory/);
    expect(internal.runCarriedScip).toBe(false);

    // Pushing after a rejected --scip sync must be refused by the guard.
    const savedEnv = {
      SPANNERCG_URL: process.env.SPANNERCG_URL,
      SPANNERCG_SPANNER_DATABASE: process.env.SPANNERCG_SPANNER_DATABASE,
      SPANNERCG_TOKEN: process.env.SPANNERCG_TOKEN,
    };
    process.env.SPANNERCG_URL = 'http://127.0.0.1:1';
    process.env.SPANNERCG_SPANNER_DATABASE = 'cg-unit-mock';
    process.env.SPANNERCG_TOKEN = 'unit';
    internal.spannerStore = { scipCoverageExists: async () => true };
    try {
      await expect(cg.pushToSpanner()).rejects.toThrow(ScipGuardError);
    } finally {
      internal.spannerStore = null;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Same guarantee on indexAll({ scipIndexPath: emptyDir }).
    await expect(cg.indexAll({ scipIndexPath: emptyDir })).rejects.toThrow(/no \.scip files found/);
    expect(internal.runCarriedScip).toBe(false);
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Corpus-memo invariant: `scip_corpus_hash == H` must imply every current
  // file's SCIP edges reflect H — a no-op `sync --scip H` vouches on it.
  // ---------------------------------------------------------------------------
  const AMBIG = {
    alpha: 'export const tag = 1;\nexport function run(): void {}\n',
    zeta: 'export function run(): void {}\n',
    caller: ["import { tag } from './alpha';", 'export function drive(): number {', '  run();', '  return tag;', '}', ''].join('\n'),
  };
  function writeAmbiguousFixture(dir: string): string {
    fs.writeFileSync(path.join(dir, 'alpha.ts'), AMBIG.alpha);
    fs.writeFileSync(path.join(dir, 'zeta.ts'), AMBIG.zeta);
    fs.writeFileSync(path.join(dir, 'caller.ts'), AMBIG.caller);
    const p = path.join(dir, 'index.scip');
    fs.writeFileSync(p, scipIndex([
      document('zeta.ts', [occurrence(0, 'scip-x npm t 1 `zeta.ts`/run().', 1)]),
      document('caller.ts', [occurrence(1, 'scip-x npm t 1 `caller.ts`/drive().', 1), occurrence(2, 'scip-x npm t 1 `zeta.ts`/run().')]),
    ]));
    return p;
  }
  function editCaller(dir: string, suffix: string): void {
    const f = path.join(dir, 'caller.ts');
    fs.writeFileSync(f, AMBIG.caller + suffix);
    touchFuture(f, 2000);
  }
  function callerCalls(cg: CodeGraph): Array<{ tgt: string; prov: string }> {
    return dumpGraph(cg).edges
      .map((e) => JSON.parse(e) as { src: string; tgt: string; kind: string; prov: string })
      .filter((e) => e.src.startsWith('caller.ts:') && e.kind === 'calls')
      .map((e) => ({ tgt: e.tgt.split(':')[0]!, prov: e.prov }));
  }
  async function expectPushRefused(cg: CodeGraph): Promise<void> {
    const internal = cg as unknown as { spannerStore: { scipCoverageExists(): Promise<boolean> } | null };
    const keys = ['SPANNERCG_URL', 'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_TOKEN'] as const;
    const saved = keys.map((k) => process.env[k]);
    process.env.SPANNERCG_URL = 'http://127.0.0.1:1';
    process.env.SPANNERCG_SPANNER_DATABASE = 'cg-unit-mock';
    process.env.SPANNERCG_TOKEN = 'unit';
    internal.spannerStore = { scipCoverageExists: async () => true };
    try {
      await expect(cg.pushToSpanner()).rejects.toThrow(ScipGuardError);
    } finally {
      internal.spannerStore = null;
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
  }

  it('an interrupted `sync --scip` drops the corpus stamp first, so a same-artifact retry re-applies the overlay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-interrupt-'));
    const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-interrupt-ref-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(refDir, { recursive: true, force: true }));
    const scip = writeAmbiguousFixture(dir);
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scip });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const internal = cg as unknown as { runCarriedScip: boolean };

    // Ctrl-C / CI cancel right as the overlay starts: caller.ts is already
    // re-extracted, its SCIP edges gone, its refs pending.
    editCaller(dir, '// edit\n');
    await expect(cg.sync({
      scipIndexPath: scip,
      onProgress: (p) => { if (p.phase === 'applying-scip') throw new Error('simulated interrupt'); },
    })).rejects.toThrow('simulated interrupt');
    expect(q.getMetadata('scip_corpus_hash')).toBe('');
    expect(internal.runCarriedScip).toBe(false);

    // Retry with the SAME artifact and no further source change: must not
    // skip the overlay (the orphan sweep would otherwise name-match the
    // pending refs to the WRONG `run()` and the push would vouch for it).
    await cg.sync({ scipIndexPath: scip });
    expect(internal.runCarriedScip).toBe(true);
    expect(q.getUncoveredFiles(['caller.ts', 'zeta.ts'])).toEqual([]);
    expect(callerCalls(cg)).toEqual([{ tgt: 'zeta.ts', prov: 'scip' }]);

    const refScip = writeAmbiguousFixture(refDir);
    editCaller(refDir, '// edit\n');
    const refCg = await CodeGraph.init(refDir, { index: false });
    cleanups.push(() => refCg.destroy());
    await refCg.indexAll({ scipIndexPath: refScip });
    expect(dumpGraph(cg)).toEqual(dumpGraph(refCg));
  }, 30_000);

  it('a plain indexAll() over a SCIP-built graph drops the corpus stamp, so `sync --scip` with the same artifact re-applies', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-reindex-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scip = writeAmbiguousFixture(dir);
    const first = await CodeGraph.init(dir, { index: false });
    await first.indexAll({ scipIndexPath: scip });
    first.destroy();

    const cg = await CodeGraph.open(dir);
    cleanups.push(() => cg.destroy());
    const q = (cg as unknown as { queries: QueryBuilder }).queries;

    // (a) library re-index after an edit: caller.ts re-extracted heuristically.
    editCaller(dir, '// edit\n');
    await cg.indexAll();
    expect(q.getMetadata('scip_corpus_hash')).toBe('');
    await cg.sync({ scipIndexPath: scip });
    expect(q.getUncoveredFiles(['caller.ts', 'zeta.ts'])).toEqual([]);
    expect(callerCalls(cg)).toEqual([{ tgt: 'zeta.ts', prov: 'scip' }]);

    // (b) clear() + indexAll(): every SCIP edge is gone.
    cg.clear();
    expect(q.getMetadata('scip_corpus_hash')).toBe('');
    await cg.indexAll();
    expect(q.getMetadata('scip_corpus_hash')).toBe('');
    await cg.sync({ scipIndexPath: scip });
    expect(q.getUncoveredFiles(['caller.ts', 'zeta.ts'])).toEqual([]);
    expect(callerCalls(cg)).toEqual([{ tgt: 'zeta.ts', prov: 'scip' }]);
  }, 30_000);

  it('does not vouch at push time when another local writer re-extracted files after the `--scip` run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scip-xwriter-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scip = writeAmbiguousFixture(dir);
    const first = await CodeGraph.init(dir, { index: false });
    await first.indexAll({ scipIndexPath: scip });
    first.destroy();

    const cli = await CodeGraph.open(dir);     // `spannercg sync --scip` process
    const watcher = await CodeGraph.open(dir); // MCP daemon watcher / git-hook `sync --quiet`
    cleanups.push(() => cli.destroy());
    cleanups.push(() => watcher.destroy());
    await cli.sync({ scipIndexPath: scip });
    expect((cli as unknown as { runCarriedScip: boolean }).runCarriedScip).toBe(true);

    editCaller(dir, '// edit\n');
    await watcher.sync(); // re-extracts caller.ts heuristically, clears the memo
    await expectPushRefused(cli);
  }, 30_000);
});

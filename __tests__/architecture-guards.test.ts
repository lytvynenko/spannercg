/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function rel(filePath: string): string {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
}

describe('architecture guards (§5.2.4)', () => {
  const srcFiles = walkTsFiles(SRC_DIR);

  it('package-lock.json contains node_modules/@vitest/coverage-v8 and zero internal airlock-proxy/uplink.goog URLs', () => {
    const lockContent = fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf-8');
    expect(lockContent).toContain('"node_modules/@vitest/coverage-v8"');
    expect(lockContent).not.toMatch(/airlock-proxy|uplink\.goog/);
    expect(lockContent).not.toMatch(/\/-\/@/);
  });

  it('nothing depends on Google Cloud any more', () => {
    const files = [...srcFiles.map(rel), 'package.json', 'package-lock.json', 'README.md', 'using-spannercg.md', 'repo-management.md'];
    const gone = /@google-cloud\/|gcloud\b|googleapis\.com|spannercg-omni|SPANNERCG_SPANNER_(?:PROJECT|INSTANCE|ENDPOINT|BACKEND)\b/;
    expect(files.filter((f) => gone.test(fs.readFileSync(path.join(ROOT_DIR, f), 'utf-8')))).toEqual([]);
  });

  it('BatchWrite store files never call non-idempotent MutationGroup.insert()', () => {
    const stripComments = (src: string): string =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    const graphStoreCode = stripComments(fs.readFileSync(path.join(SRC_DIR, 'db', 'spanner-store.ts'), 'utf-8'));
    expect(graphStoreCode).not.toMatch(/\.insert\s*\(/);

    const regStoreCode = stripComments(fs.readFileSync(path.join(SRC_DIR, 'registry', 'registry-store.ts'), 'utf-8'));
    // ensureRepo's transaction may insert: it has just read that the row is missing.
    expect(regStoreCode.match(/\.insert\s*\([^)]*/g)).toEqual([expect.stringContaining("'repos'")]);
  });
});

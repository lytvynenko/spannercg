#!/usr/bin/env node
/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Synchronize the version from root `package.json` into all agent plugin
 * manifests and `plugin/LICENSE`.
 *
 * Usage:
 *   node scripts/sync-plugin-version.mjs          # update files in place
 *   node scripts/sync-plugin-version.mjs --check  # exit 1 if anything is out of sync
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

if (!version || typeof version !== 'string') {
  console.error('Error: missing "version" in package.json');
  process.exit(1);
}

const JSON_MANIFESTS_WITH_VERSION = [
  'plugin/plugin.json',
  'plugin/.antigravity-plugin/plugin.json',
  'plugin/.claude-plugin/plugin.json',
  'plugin/.codex-plugin/plugin.json',
  'plugin/gemini-extension.json',
];

const dirty = [];

function updateFile(relPath, transform) {
  const fullPath = path.join(ROOT, relPath);
  const before = fs.readFileSync(fullPath, 'utf8');
  const after = transform(before);
  if (after !== before) {
    dirty.push(relPath);
    if (!checkOnly) {
      fs.writeFileSync(fullPath, after, 'utf8');
    }
  }
}

for (const relPath of JSON_MANIFESTS_WITH_VERSION) {
  updateFile(relPath, (raw) => {
    const data = JSON.parse(raw);
    data.version = version;
    return JSON.stringify(data, null, 2) + '\n';
  });
}

const rootLicense = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
updateFile('plugin/LICENSE', () => rootLicense);

if (checkOnly) {
  if (dirty.length > 0) {
    console.error(`Plugin files out of sync with package.json (${pkg.name}@${version}):`);
    for (const f of dirty) console.error(`  - ${f}`);
    console.error('Run `npm run sync:plugin-version` to update them.');
    process.exit(1);
  }
  console.log(`All plugin files match ${pkg.name}@${version}.`);
} else if (dirty.length > 0) {
  console.log(`Synced plugin files to ${pkg.name}@${version}:`);
  for (const f of dirty) console.log(`  - ${f}`);
} else {
  console.log(`All plugin files already match ${pkg.name}@${version}.`);
}

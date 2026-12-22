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
import { NPM_SPEC } from '../src/upgrade';
import {
  SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS_NO_ROOT_INDEX,
} from '../src/mcp/server-instructions';

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function readJson(relPath: string): Record<string, any> {
  const full = path.join(ROOT, relPath);
  expect(fs.existsSync(full), `Missing expected JSON file: ${relPath}`).toBe(true);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

function readText(relPath: string): string {
  const full = path.join(ROOT, relPath);
  expect(fs.existsSync(full), `Missing expected file: ${relPath}`).toBe(true);
  return fs.readFileSync(full, 'utf8');
}

function parseSkillFrontmatter(raw: string): Record<string, string> {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  expect(match, 'SKILL.md must begin with YAML frontmatter').not.toBeNull();
  const fm: Record<string, string> = {};
  const lines = match![1].split(/\r?\n/);
  let currentKey: string | null = null;
  for (const line of lines) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv && !line.startsWith(' ')) {
      currentKey = kv[1];
      const val = kv[2].trim();
      fm[currentKey] = val === '>-' || val === '>' || val === '|' ? '' : val.replace(/^["']|["']$/g, '');
    } else if (currentKey && /^\s+/.test(line)) {
      fm[currentKey] = `${fm[currentKey]} ${line.trim()}`.trim();
    }
  }
  return fm;
}

describe('agent plugin manifests and assets (plugin/)', () => {
  const pkg = readJson('package.json');
  const expectedVersion: string = pkg.version;
  const expectedPkgRef = NPM_SPEC;

  it('keeps all plugin manifest versions synchronized with package.json', () => {
    const manifests = [
      'plugin/plugin.json',
      'plugin/.antigravity-plugin/plugin.json',
      'plugin/.claude-plugin/plugin.json',
      'plugin/.codex-plugin/plugin.json',
      'plugin/gemini-extension.json',
    ];
    for (const rel of manifests) {
      const data = readJson(rel);
      expect(data.name, `${rel}: name`).toBe('spannercg');
      expect(data.version, `${rel}: version must match package.json`).toBe(expectedVersion);
      expect(typeof data.description, `${rel}: description`).toBe('string');
      expect(data.description.length, `${rel}: description length`).toBeGreaterThan(20);
    }
  });

  it('launches this repo, never a registry package of the same name, across all MCP configs', () => {
    const mcpSpecs: Array<{ file: string; getServer: (d: Record<string, any>) => any; expectType?: string }> = [
      { file: 'plugin/mcp.json', getServer: (d) => d.mcpServers?.spannercg, expectType: 'stdio' },
      { file: 'plugin/mcp_config.json', getServer: (d) => d.mcpServers?.spannercg },
      { file: 'plugin/.claude-plugin/plugin.json', getServer: (d) => d.mcpServers?.spannercg },
      { file: 'plugin/.codex-plugin/.mcp.json', getServer: (d) => d.mcpServers?.spannercg },
      { file: 'plugin/gemini-extension.json', getServer: (d) => d.mcpServers?.spannercg },
    ];

    for (const { file, getServer, expectType } of mcpSpecs) {
      const server = getServer(readJson(file));
      expect(server, `${file}: missing mcpServers.spannercg`).toBeDefined();
      expect(server.command, `${file}: command`).toBe('npx');
      expect(server.args, `${file}: args`).toEqual(['-y', '--allow-git=root', expectedPkgRef, 'serve', '--mcp']);
      if (expectType) {
        expect(server.type, `${file}: type`).toBe(expectType);
      }
      if (server.env) {
        expect(server.env.PLUGIN_ROOT).toBeUndefined();
        expect(server.env.PLUGIN_DATA).toBeUndefined();
      }
    }
  });

  it('conforms to Agent Plugins 1.0.0 plugin.schema.json and mcp.schema.json', () => {
    const allowedManifestKeys = new Set([
      '$schema',
      'name',
      'version',
      'description',
      'author',
      'homepage',
      'repository',
      'license',
      'keywords',
      'extensions',
    ]);
    const manifest = readJson('plugin/plugin.json');
    expect(manifest.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
    for (const key of Object.keys(manifest)) {
      expect(allowedManifestKeys.has(key), `Unexpected key in plugin/plugin.json: ${key}`).toBe(true);
    }

    const mcp = readJson('plugin/mcp.json');
    expect(mcp.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    expect(Object.keys(mcp).sort()).toEqual(['$schema', 'mcpServers']);
    const allowedStdioKeys = new Set(['type', 'command', 'args', 'env', 'cwd']);
    for (const key of Object.keys(mcp.mcpServers.spannercg)) {
      expect(allowedStdioKeys.has(key), `Unexpected stdio key in plugin/mcp.json: ${key}`).toBe(true);
    }
  });

  it('conforms to Antigravity v1 plugin schema and validator requirements', () => {
    const allowedAgyKeys = new Set([
      '$schema',
      'name',
      'displayName',
      'description',
      'version',
      'disabled',
      'logo',
      'suggestedPrompts',
      'skills',
      'author',
      'homepage',
      'repository',
      'license',
      'keywords',
      'extensions',
    ]);
    const agy = readJson('plugin/.antigravity-plugin/plugin.json');
    expect(agy.$schema).toBe('https://antigravity.google/schemas/v1/plugin.json');
    expect(agy.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(agy.displayName).not.toMatch(/^(Antigravity|Gemini|Claude|Cursor)\b/i);
    for (const key of Object.keys(agy)) {
      expect(allowedAgyKeys.has(key), `Unexpected key in .antigravity-plugin/plugin.json: ${key}`).toBe(true);
    }
    expect(Array.isArray(agy.suggestedPrompts)).toBe(true);
    expect(agy.suggestedPrompts.length).toBeGreaterThanOrEqual(1);
    expect(agy.suggestedPrompts.length).toBeLessThanOrEqual(3);
    for (const prompt of agy.suggestedPrompts) {
      expect(typeof prompt === 'string' && prompt.trim().length > 0).toBe(true);
    }

    // Logo must exist as a relative path inside plugin/ and be valid SVG/image
    expect(agy.logo).toBe('assets/logo.svg');
    const logoPath = path.join(PLUGIN_DIR, agy.logo);
    expect(fs.existsSync(logoPath)).toBe(true);
    const svg = fs.readFileSync(logoPath, 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');

    // Components must live at plugin/, never inside plugin/.antigravity-plugin/
    const agyEntries = fs.readdirSync(path.join(PLUGIN_DIR, '.antigravity-plugin'));
    expect(agyEntries).toEqual(['plugin.json']);

    // Antigravity mcp_config.json omits `type` and marks spannercg_explore eager
    const agyMcp = readJson('plugin/mcp_config.json');
    expect(agyMcp.mcpServers.spannercg.type).toBeUndefined();
    expect(agyMcp.mcpServers.spannercg.tools?.spannercg_explore?.eager).toBe(true);
  });

  it('provides valid self-hosted Claude and Codex marketplace catalogs pointing to ./plugin', () => {
    const claudeMp = readJson('.claude-plugin/marketplace.json');
    expect(claudeMp.name).toBe('spannercg');
    expect(claudeMp.plugins).toHaveLength(1);
    expect(claudeMp.plugins[0].name).toBe('spannercg');
    expect(claudeMp.plugins[0].source).toBe('./plugin');
    // Avoid duplicate version warning when plugin/.claude-plugin/plugin.json declares version
    expect(claudeMp.plugins[0].version).toBeUndefined();

    const codexMp = readJson('.agents/plugins/marketplace.json');
    expect(codexMp.name).toBe('spannercg');
    expect(codexMp.plugins).toHaveLength(1);
    expect(codexMp.plugins[0].name).toBe('spannercg');
    expect(codexMp.plugins[0].source).toEqual({ source: 'local', path: './plugin' });
    expect(codexMp.plugins[0].policy).toEqual({
      installation: 'AVAILABLE',
      authentication: 'ON_INSTALL',
    });
  });

  it('ships valid skills, rules, context file, README, and matching MIT LICENSE', () => {
    const skillsDir = path.join(PLUGIN_DIR, 'skills');
    const skillFolders = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(skillFolders).toEqual(['spannercg', 'spannercg-setup']);

    for (const folder of skillFolders) {
      expect(folder).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      const fm = parseSkillFrontmatter(readText(`plugin/skills/${folder}/SKILL.md`));
      expect(fm.name).toBe(folder);
      expect(fm.description.length).toBeGreaterThanOrEqual(20);
      expect(fm.description.length).toBeLessThanOrEqual(1024);
    }

    // Setup skill references the package
    expect(readText('plugin/skills/spannercg-setup/SKILL.md')).toContain(expectedPkgRef);

    // Always-on Antigravity rule & Gemini context file stay conditional and concise
    for (const ctxFile of ['plugin/rules/AGENTS.md', 'plugin/SPANNERCG.md']) {
      const content = readText(ctxFile);
      expect(content).toContain('spannercg_explore');
      expect(content).toContain('spannercg.json');
      expect(content.length).toBeLessThan(1500);
    }

    // Pre-install README >= 40 words (Anthropic directory requirement)
    const readmeWords = readText('plugin/README.md').trim().split(/\s+/).length;
    expect(readmeWords).toBeGreaterThanOrEqual(40);
    expect(readText('plugin/README.md')).toContain(expectedPkgRef);

    // plugin/LICENSE matches root LICENSE verbatim
    expect(readText('plugin/LICENSE')).toBe(readText('LICENSE'));
  });

  it('avoids colliding multi-agent files inside plugin/', () => {
    // Claude MCP config lives inline in plugin/.claude-plugin/plugin.json so
    // Antigravity does not warn on an unused plugin/.mcp.json.
    expect(fs.existsSync(path.join(PLUGIN_DIR, '.mcp.json'))).toBe(false);
    // hooks/hooks.json has incompatible schemas across Claude, Codex, and Gemini.
    expect(fs.existsSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'))).toBe(false);
  });

  it('keeps MCP SERVER_INSTRUCTIONS safely under Claude Code’s 4,096-character limit', () => {
    // Leave >= 496 chars of headroom for servedReposNote() and update notices.
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(3600);
    expect(SERVER_INSTRUCTIONS_NO_ROOT_INDEX.length).toBeLessThanOrEqual(1600);
    // Core tool guidance appears within the first 512 chars (Codex recommendation).
    const lead = SERVER_INSTRUCTIONS.slice(0, 512);
    expect(lead).toContain('spannercg_explore');
    expect(lead).toContain('spannercg.json');
  });
});

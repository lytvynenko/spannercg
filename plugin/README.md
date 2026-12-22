# SpannerCG Plugin

**One shared code graph for your whole team, served from Cloudflare.**

This plugin connects your AI coding agent (Antigravity, Claude Code, Codex, or any [Agent Plugins](https://agent-plugins.org)–compatible client) to SpannerCG over MCP. Ask how a feature works, trace call paths across functions and dynamic dispatch, or check blast radius before editing — in one call, for repositories you cloned and repositories you never checked out.

## What's included

- **MCP server (`spannercg`):** launches `github:lytvynenko/spannercg` (`serve --mcp`) via `npx`, exposing `spannercg_explore` and `spannercg_list_repos`.
- **Skills:**
  - `spannercg` — teaches the agent and subagents when to query the code graph vs. built-in tools.
  - `spannercg-setup` — walks you through one-time connection setup to your team's Worker.
- **Rules / context:** lightweight, conditional guidance (`rules/AGENTS.md` for Antigravity, `SPANNERCG.md` for Gemini CLI) that stays quiet in non-onboarded repositories.

## Prerequisites

- **Node.js** `22.16+` (or `24+`).
- The URL and read token of your team's SpannerCG Worker.

## Installation

### Antigravity

```bash
agy plugin install https://github.com/lytvynenko/spannercg/plugin
```

### Claude Code

```bash
claude plugin marketplace add lytvynenko/spannercg
claude plugin install spannercg@spannercg
```

To avoid first-use approval prompts in Claude Code, allow the plugin's MCP tools (`mcp__plugin_spannercg_spannercg__*`) in your Claude settings.

### Codex

```bash
codex plugin marketplace add lytvynenko/spannercg
codex plugin add spannercg@spannercg
```

## One-time setup

After installing the plugin, ask your agent to **"Set up SpannerCG"** (or invoke `/spannercg-setup` in Antigravity or `/spannercg:spannercg-setup` in Claude Code). It will connect this machine to your team's Worker.

You can also run setup directly from your terminal (recommended in sandboxed environments like Codex):

```bash
npx -y --allow-git=root github:lytvynenko/spannercg connect
```

SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no agent restart is required after connecting.

## Example prompts

- *"How does a payment request reach the database?"*
- *"What depends on `OrderService.reserve`, and what breaks if I change it?"*
- *"Which repositories are indexed on our SpannerCG instance?"*
- *"In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"*

## Documentation & License

- Full documentation: [lytvynenko/spannercg](https://github.com/lytvynenko/spannercg)
- Licensed under the [MIT License](LICENSE).

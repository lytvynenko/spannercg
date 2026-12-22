---
name: spannercg-setup
description: >-
  Walk the user through one-time SpannerCG setup for this machine: check Node.js,
  connect to the team's SpannerCG Worker on Cloudflare, and verify the live
  connection via `spannercg_list_repos`. Use whenever
  a SpannerCG tool reports the machine is not configured or connected, or when
  the user asks to set up, connect, or reconfigure SpannerCG.
license: MIT
---

# SpannerCG one-time setup

Guide the user through connecting this machine to their SpannerCG Worker. Run the steps in order and stop if a prerequisite is missing.

## Step 1 — Check Node.js

```bash
node --version
```

SpannerCG requires Node.js `>= 22.16.0` (or `>= 24.0.0`). If the version is older or `node` is missing, tell the user to upgrade (for example with `nvm install --lts` or `brew upgrade node`) and stop until it is available.

## Step 2 — Collect the connection details

Ask the user for the **Worker URL** (for example `https://spannercg.example.workers.dev`) if they have not given it. Do not guess it. If their team has no Worker yet, point them to "Onboard repos as the platform team" in the SpannerCG README and stop.

They also need a **read token**, from whoever deployed the Worker. **Never ask the user to paste the token into this chat**, and never put it in a command yourself: it is a password.

## Step 3 — Connect

Give the user this command to run in their own terminal. It asks for the token without showing it:

```bash
npx -y --allow-git=root github:lytvynenko/spannercg connect
```

If their platform team uses a registry database other than the default `codegraph-registry`, they enter that name when asked.

`connect` checks the URL and token against the Worker, then writes `~/.config/spannercg/config.json`, readable by the user only. If it fails:

- **"rejected the token"**: the token was copied incompletely or has been replaced. Ask the platform team for the current one.
- **"no registry database"**: the platform team has not run `spannercg setup` yet, or uses another registry name.
- **"Could not reach"**: check the URL and the network.

## Step 4 — Verify live reload

Call `spannercg_list_repos` now. The SpannerCG MCP server watches `~/.config/spannercg/config.json` and reloads automatically on the next tool call — **no agent restart is needed**. Report the connected repositories (or note that the instance is connected and ready for repos to be indexed).

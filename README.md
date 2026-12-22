# SpannerCG

**One shared code graph for your whole team, served from Cloudflare.** The platform team indexes each repo once and publishes its graph to one Cloudflare Worker. Every engineer's AI agent then reads that same graph: no local indexing, no per-repo setup. Ask how something works and get the exact source, the call paths, and the blast radius in one call, for repos you cloned and repos you never did.

> This is a fork of [cloudspannerecosystem/spannercg](https://github.com/cloudspannerecosystem/spannercg) that stores the graphs in Cloudflare Durable Objects instead of Google Cloud Spanner. The product name, the `spannercg` command and the `SPANNERCG_` variables are unchanged. It is not affiliated with or supported by Google. See [How it works on Cloudflare](#how-it-works-on-cloudflare).

<img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard-repo-details.png" alt="SpannerCG dashboard showing every repo on the shared instance, with one repo's details expanded" width="900" />

## Table of contents

- [The two roles](#the-two-roles)
- [Get started](#get-started)
  - [Install as an agent plugin (recommended for engineers)](#install-as-an-agent-plugin-recommended-for-engineers)
  - [Install the CLI (platform team and other coding agents)](#install-the-cli-platform-team-and-other-coding-agents)
  - [Connect as an individual engineer](#connect-as-an-individual-engineer)
  - [Onboard repos as the platform team](#onboard-repos-as-the-platform-team)
  - [Configure your agents](#configure-your-agents)
  - [Run it on your own machine](#run-it-on-your-own-machine)
- [How it works on Cloudflare](#how-it-works-on-cloudflare)
- [Documentation](#documentation)
- [Language support](#language-support)
- [License](#license)

## The two roles

SpannerCG serves one shared code graph to a whole team. Which commands you run depends on which side of that graph you're on:

| | Platform team: runs the graph | Individual engineer: uses the graph |
|---|---|---|
| **Goal** | Onboard repos and keep their graphs fresh on the shared instance. | Get accurate answers in your agent about any onboarded repo. |
| **One-time setup** | Deploy the Worker, then `spannercg setup`. | Install the SpannerCG plugin (or run `spannercg connect`) with the Worker URL and the read token. |
| **Per repo** | `census`, then `index` to publish; `sync` to keep fresh. | Nothing. Open the repo; your agent attaches automatically. |
| **Indexing** | Yes, with a SCIP artifact for compiler-verified references. | Never. Reads the published graph. |
| **What's committed** | A small `spannercg.json`: the repo ID and exclude patterns, never a URL or token. | Nothing. You clone what the platform team set up. |
| **Main commands** | `setup`, `census`, `index`, `sync`, `repos`, `status --dashboard`, `drop-repo` | `connect`, then `repos` to browse. Your agent does the rest. |

## Get started

Every step is one command plus what you should see. SpannerCG runs on Node.js 22.16 or later.

### Install as an agent plugin (recommended for engineers)

If your platform team already runs a shared SpannerCG instance, install SpannerCG directly as a plugin in **Antigravity**, **Claude Code**, or **Codex**:

- **Antigravity:**

  ```bash
  agy plugin install https://github.com/lytvynenko/spannercg/plugin
  ```

- **Claude Code:**

  ```bash
  claude plugin marketplace add lytvynenko/spannercg
  claude plugin install spannercg@spannercg
  ```

- **Codex:**

  ```bash
  codex plugin marketplace add lytvynenko/spannercg
  codex plugin add spannercg@spannercg
  ```

After installing, open your agent and ask it to **"Set up SpannerCG"** (or invoke `/spannercg-setup` in Antigravity or `/spannercg:spannercg-setup` in Claude Code) for a guided setup. It has you run `npx -y --allow-git=root github:lytvynenko/spannercg connect` once in your own terminal, so the token never enters the chat. SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no restart required.

For Claude Code tool permissions and team-wide automatic repo setup, see [Use SpannerCG with your AI agent](using-spannercg.md#install-as-an-agent-plugin-recommended).

**Using other coding agents, or onboarding repos as the platform team?** Use the CLI installation below instead.

### Install the CLI (platform team and other coding agents)

Platform teams onboarding repositories (`setup`, `census`, `index`, `sync`) — as well as engineers using other coding agents — should install the CLI globally:

1. Check your Node.js version:

   ```bash
   node --version
   ```

   If the version is below 22.16, install Node.js LTS:

   ```bash
   nvm install --lts && nvm use --lts
   ```

   With Homebrew, run `brew install node` (or `brew upgrade node`) instead.

2. Install the CLI:

   ```bash
   npm i -g --allow-git=root github:lytvynenko/spannercg
   ```

   npm 12 installs from git only with `--allow-git=root`; it applies to this one package, not to its dependencies.

3. Confirm that it resolves:

   ```bash
   spannercg --version
   ```

### Connect as an individual engineer

Your platform team has onboarded the repos. Your whole setup is one command.

1. Connect this machine. Get the Worker URL and the read token from your platform team:

   ```bash
   spannercg connect
   ```

   It asks for the URL, the token (not shown as you type) and the registry database name, checks them against the Worker, and saves them to `~/.config/spannercg/config.json`, readable by you only. The output ends similar to the following:

   ```
   ●  Connected — 12 repositories are served from this instance.
   ●  Saved to ~/.config/spannercg/config.json (readable by you only). Repos that commit a "repoId" now attach automatically.
   │
   ◆  Add the spannercg server to your coding agents now?
   │  Yes
   │
   └  Done — open any onboarded repo in your agent and just ask.
   ```

2. Open an onboarded repo in your coding agent's workspace (Claude Code, Cursor, and others), and ask:

   > "How does a payment request reach the database?"

   The answer quotes the relevant source, the call paths between the symbols, and what depends on them. In a repo that isn't onboarded, the agent falls back to its built-in tools.

3. Ask about repos you haven't cloned. List what the instance serves:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spannercg.example.workers.dev:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   Name any of them in your question:

   > "In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"

   You get the same kind of answer, for a repo you never checked out. If your agent uses its generic tools instead, say "use spannercg" once.

**Note:** That's the whole engineer setup. For agent configuration details, questions across repos, code search in the dashboard, and troubleshooting, see the detailed guide: [Use SpannerCG with your AI agent](using-spannercg.md).

### Onboard repos as the platform team

1. Deploy the Worker once, to your own Cloudflare account. You need Node.js 22.19 or later for this step and, for anything but small repos, the [Workers Paid plan](#cost-and-limits):

   ```bash
   git clone https://github.com/lytvynenko/spannercg && cd spannercg/worker
   npm ci
   npx cf auth login

   umask 077
   printf 'SPANNERCG_READ_TOKEN=%s\nSPANNERCG_WRITE_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env.production.local
   npx cf deploy --secrets-file .env.production.local
   ```

   The deploy prints the Worker's URL. Move both tokens from `.env.production.local` to your password manager, then delete the file. Give engineers the read token only; whoever holds the write token can change or delete every graph.

   Then connect this machine and create the registry database. Paste the write token when asked:

   ```bash
   spannercg setup --url https://spannercg.example.workers.dev
   ```

   The output is similar to the following:

   ```
   ┌  Set up your team’s remote codebase knowledge
   │
   ◆  Write token
   │  ▪▪▪▪▪▪▪▪▪▪▪▪
   │
   ●  Connected — 0 repositories are served from this instance.
   ●  Saved to ~/.config/spannercg/config.json (readable by you only). Repos that commit a "repoId" now attach automatically.
   │
   └  Done — open any onboarded repo in your agent and just ask.
   ```

2. Scope the corpus before you index. `census` classifies the repo's files and excludes the test fixtures that would degrade answer accuracy:

   ```bash
   cd your-project
   spannercg census
   ```

   The output is similar to the following:

   ```
   Backend: spannercg.example.workers.dev   (machine config from setup)
   Census — ~/code/payments-service
     1,482 indexable files · 1,210 code · 214 fixtures · 58 generated

     language        files            SCIP
     java              861  ████████░░░░  → scip-java
     python            621  █████░░░░░░░  → scip-python

   Recommended excludes (written to spannercg.json)
     **/__fixtures__/           −214   test fixtures — snippet/data files that poison name resolution

   To be indexed — 1,268 files across these directories (top 3)
     src                                    1,102
     scripts                                  108
     tools                                     58

   ✓ Added 1 exclude pattern to spannercg.json
   ```

3. Build the graph and publish it. Use [SCIP](https://github.com/scip-code/scip) indexes from your CI build; they make symbol references compiler-exact. Pass one `--scip` per compiler toolchain:

   ```bash
   spannercg index --scip ci-artifacts/scip-java.scip --scip ci-artifacts/scip-python.scip
   ```

   The output is similar to the following:

   ```
   ℹ Backend: spannercg.example.workers.dev   (machine config from setup)
   ◆  Publish this repo's codebase knowledge as "acme/payments-service" (database cg-acme-payments-service)?
   │  Yes
   │
   ●  Bound — repoId written to spannercg.json (commit it; corpus settings kept, no cloud coordinates stored)
   ℹ Corpus: excludes from spannercg.json (**/__fixtures__/)
   ┌  Building codebase knowledge
   │
   ◆  Indexed 1,268 files
   │
   ●  18,450 symbols, 61,204 relationships in 24s
   │
   ◆  Remote codebase knowledge: updated 1,268 files (0 unchanged) in 41s
   │
   ◆  Symbol catalog: recorded 1,268 files (0 unchanged) in 6s
   │
   └  Done
   ```

   **Note:** `spannercg index` also works without `--scip`; symbol references then resolve by best-effort name matching until you add an artifact. To produce the artifacts, see [SCIP build recipes](docs/examples/scip-build-recipes/README.md).

4. Commit the repo ID that `index` wrote. The committed ID is how engineers get access: when they ask questions in a clone, their coding agent reads it to find the repo's knowledge on the shared instance. The file carries only the repo's name and your corpus settings, never a URL, token, or database name:

   ```bash
   git add spannercg.json && git commit -m "spannercg: onboard to shared graph"
   ```

   Repeat `census` and `index` for each repo. They all share the one instance, and engineers reach any of them by name.

5. Keep it fresh. After changes merge, sync transfers only the changed files:

   ```bash
   spannercg sync
   ```

   The output is similar to the following:

   ```
   ┌  Syncing codebase knowledge
   │
   ◆  Synced 3 changed files
   │
   ●  3 modified — 41 symbols updated in 1.2s
   │
   └  Done
   ```

6. See the instance. List what's indexed:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spannercg.example.workers.dev:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   To watch it live instead, start the dashboard:

   ```bash
   spannercg status --dashboard
   ```

   The output is `SpannerCG status dashboard is live at http://127.0.0.1:7317/`. The page refreshes itself:

   <img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard.png" alt="SpannerCG status dashboard" width="880" />

7. Remove a repo when its graph is no longer needed:

   ```bash
   spannercg drop-repo acme/payments-service
   ```

   The command shows what it will delete and asks you to type the repo ID to confirm. Pass `--yes` in scripts. The output is similar to the following:

   ```
   ┌  Deleting the remote codebase knowledge for "acme/payments-service"
   │
   ◇  This deletes ────────────────────────────────────────────────╮
   │                                                               │
   │  graph database   cg-acme-payments-service                    │
   │  registry rows    1,268 files · 18,450 defs · 61,204 refs     │
   │  last indexed     6787b7c5fb4b                                │
   │  local spannercg.json keeps its repoId and excludes —         │
   │  a re-index reuses them                                       │
   │                                                               │
   │  Attached readers lose access until the repo is re-indexed.   │
   │                                                               │
   ├───────────────────────────────────────────────────────────────╯
   │
   ●  registry: repo record removed
   │
   ●  graph: database cg-acme-payments-service dropped
   │
   ◆  Kept your corpus settings (1 exclude pattern) — a re-index will use them.
   │
   └  Re-index anytime:  spannercg index
   ```

**Note:** These six steps cover one repo's happy path. For syncing from CI, dropping and re-adding repos, monitoring, and troubleshooting, see the detailed guide: [Manage repos on the shared instance](repo-management.md).

### Configure your agents

`spannercg connect` offers this step at the end. To run it separately:

```bash
spannercg install
```

The installer lists the detected agents — Claude Code, Cursor, Codex CLI, opencode, Hermes Agent, Gemini CLI, Antigravity, and Kiro — and marks each one configured. Restart your agent session afterward; agents read MCP configuration at session start.

To confirm that it works, ask your agent a "how does X work?" question and check that it calls `spannercg_explore`. One call should answer it.

To remove the server from every agent it was installed into:

```bash
spannercg uninstall
```

Project graphs and your machine configuration are left untouched. To remove the CLI itself, run `npm uninstall -g spannercg-cloudflare`.

### Run it on your own machine

The Worker runs locally without a Cloudflare account. Its data stays in `worker/.cloudflare/`:

```bash
cd worker
npm ci
cp .dev.vars.example .dev.vars   # then fill in two tokens of your choice
npm run dev
```

In another terminal, run `spannercg setup --reconfigure` with the URL it printed and your write token. Plain `http` is accepted for this machine only; every other URL must be `https`.

## How it works on Cloudflare

One Worker ([`worker/src/index.ts`](worker/src/index.ts)) checks the token and passes each request to a [SQLite-backed Durable Object](https://developers.cloudflare.com/durable-objects/): one object per repo graph, plus one for the registry that lists them. The CLI, the MCP server and the dashboard are the only clients, and they talk to it over HTTPS.

| Google Cloud version | This fork |
|---|---|
| Spanner instance | One Worker |
| Spanner database per repo | One Durable Object per repo |
| Google sign-in and IAM roles | A read token and a write token, stored as Worker secrets |
| Google Cloud CLI, Terraform, Spanner Omni | `cf deploy`; `cf dev` for local use |

Queries accept a single `SELECT`, whichever token is used. A write that depends on something the client read is refused if that has changed since, and the client starts again.

**Tokens are shared, not personal.** Anyone with the read token can read every indexed repo, including its source when you index with `--store-source`. To revoke access, set a new value with `npx cf workers secrets update` and hand it out again. For per-person sign-in, put the Worker behind your own access control.

### Cost and limits

- A repo's graph can be up to 10 GB (1 GB on the Free plan). One stored value can be up to 2 MB, so the source of a larger file isn't stored.
- Durable Objects bill for rows written, and each index entry counts as a row. The Free plan allows 100,000 rows a day, which a single medium-sized repo exceeds on its first index. The Paid plan includes 50 million a month. See [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
- Each repo's object lives in one place and handles one request at a time, so many engineers querying the same repo at once share its capacity.

## Documentation

The quick start above covers the main path. The guides cover the rest:

- [Manage repos on the shared instance](repo-management.md): onboarding many repos, syncing from CI, dropping and re-adding a repo, the live dashboard, and troubleshooting. For the platform team.
- [Use SpannerCG with your AI agent](using-spannercg.md): agent configuration, questions across repos, code search in the dashboard, and troubleshooting. For every engineer.
- [SCIP build recipes](docs/examples/scip-build-recipes/README.md): how to build compiler-exact index artifacts in CI for each language.

## Language support

Every supported language gets the same treatment: full structural extraction and cross-file resolution into one graph, with no per-language setup.

TypeScript · JavaScript · ArkTS · Python · Go · Rust · Java · C# · VB.NET · PHP · Ruby · C · C++ · CUDA · Objective-C · Metal · Swift · Kotlin · Scala · Dart · Lua · Luau · R · Nix · Erlang · CFML · COBOL · Solidity · Terraform/OpenTofu · Svelte · Vue · Astro · Liquid · Pascal/Delphi

Compiler-verified accuracy through `--scip` is available for TypeScript/JavaScript, Python, Java, Kotlin, C#, Go, Rust, Ruby, and C/C++. Every other language indexes with best-effort reference resolution.

Multi-language repos index into one graph across all their languages. Pass a separate SCIP artifact per language, such as `spannercg index --scip scip-java.scip --scip scip-python.scip`, so each language gets compiler-verified accuracy.

## License

Licensed under the [MIT License](LICENSE).

SpannerCG is based on and derived from [CodeGraph](https://github.com/colbymchenry/codegraph) by Colby Mchenry, originally released under the MIT License. Both copyright notices are preserved in [LICENSE](LICENSE).

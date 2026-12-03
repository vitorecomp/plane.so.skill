<div align="center">

<img src="docs/assets/logo.svg" alt="" width="88" height="88">

# plane-so-skill

**Run your AI coding agents off a Plane board.**

Agents take the next ready work item, claim it without stepping on each other, ship the change,<br>
and report back on the work item, where your team already looks.

[![npm](https://img.shields.io/npm/v/plane-so-skill?color=4f7cff&label=npm)](https://www.npmjs.com/package/plane-so-skill)
[![CI](https://github.com/vitorecomp/plane.so.skill/actions/workflows/ci.yml/badge.svg)](https://github.com/vitorecomp/plane.so.skill/actions/workflows/ci.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-8b5cf6)](package.json)
[![node](https://img.shields.io/badge/node-%E2%89%A520%20%C2%B7%20bun-4f7cff)](#install)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757)](#install)
[![license](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)

[Quick start](#quick-start) · [Implement a project](#implement-a-whole-project-with-plane-work) · [The agent loop](#the-agent-loop) · [Plan a project](#plan-a-project-in-one-command) · [Run a fleet](#run-a-fleet-of-agents) · [Full CLI](#the-whole-plane-api-in-your-terminal) · [FAQ](#faq)

<br>

<img src="docs/assets/demo.svg" alt="A coding agent takes the next Plane work item, finishes it with a pull request link, then skips a blocked work item and takes the next one" width="860">

</div>

## Why

Coding agents are good at one task and bad at the questions around it: *which task is next, is anyone
else on it, and where do I say I'm done?* Your team already answers those in [Plane](https://plane.so).
plane-so-skill lets agents answer them the same way.

| | |
| :--- | :--- |
| 🗂️ **The board is the plan** | Agents work from work items you can see, reorder and edit. No hidden task list in a chat. |
| 🛠️ **One command per project** | `/plane-work ENG` downloads the ready work items and implements them one by one: branch, change, tests, done on Plane. |
| 🔒 **No double work** | Claims are race-safe: when agents ask for work at the same moment, each work item goes to exactly one of them and the rest move on to the next. |
| 🧭 **Order is respected** | Plane dependencies (`blocked_by`) hold work back until its blockers are done; parents wait for their children. |
| 💬 **People stay in the loop** | Every claim, progress note and result is a comment on the work item, with the pull request linked. |
| 🧱 **Plans become work items** | `agent plan` turns a JSON plan into work items with dependencies in one batch request, and re-runs never duplicate. |
| 🪶 **Nothing to install** | One ESM file, zero dependencies. Run it with `npx` or `bunx`, as a Claude Code plugin, or as a skill folder for any agent. |

## Quick start

**1. Point it at your workspace.** Create a token in Plane (Profile settings, Personal access tokens):

```bash
export PLANE_API_KEY=plane_api_...                # or put it in a chmod 600 .env
export PLANE_WORKSPACE_SLUG=acme                  # from https://app.plane.so/acme/
# export PLANE_API_URL=https://plane.example.com  # self-hosted Plane only
```

**2. Look at the board.**

```bash
npx -y plane-so-skill whoami
npx -y plane-so-skill agent status ENG
```

**3. Hand it to your agent.** In Claude Code:

```text
/plugin marketplace add vitorecomp/plane.so.skill
/plugin install plane-so@plane-so-skill
```

Then type `/plane-so:plane-work ENG`, or ask *"implement the ready work items in ENG"*. Claude downloads
the tasks, then claims, implements, verifies and reports each one until none is ready. Any other agent that
runs shell commands (Codex, Cursor, Gemini CLI, your own scripts) uses the same commands through
`npx -y plane-so-skill`, or loads [`skills/plane`](skills/plane) and [`skills/plane-work`](skills/plane-work)
as skills.

## How it works

```mermaid
flowchart LR
  people["People, or a planning agent"] -- "work items + dependencies" --> board[("Plane project")]
  board -- "agent next --claim" --> agent["Coding agent"]
  agent -- "agent log" --> board
  agent -- "agent done --link PR" --> board
  agent -. "agent release (blocked)" .-> board
```

## Implement a whole project with plane-work

The [`plane-work`](skills/plane-work/SKILL.md) skill turns a project's ready work items into commits.
First it downloads them:

```console
$ plane-so-skill agent pull ENG
#  ID      PRIORITY  BLOCKED BY  NAME
1  ENG-44  high                  Rate-limit the export endpoint
2  ENG-51  medium                Add the tokens table
3  ENG-52  urgent    ENG-51      Token endpoints
4  ENG-47  low                   Tidy up the settings page
[ok] wrote 4 brief(s) and an index to .plane/ENG/README.md
```

Each work item becomes a Markdown brief in `.plane/ENG/`: description, acceptance checklist, people's
comments, labels, dates and blockers. The briefs come in work order (`ENG-51` before the urgent `ENG-52`
it blocks), and the folder keeps itself out of git. The agent reads them all, so each change fits the
ones after it. Then, for each work item, it:

1. claims the next ready one with `agent next --claim`, re-checked live;
2. branches from your current branch, or from the unmerged branch of a blocker it just finished;
3. implements it, posting milestones to the work item;
4. runs the checks the brief names (or the project's tests, linters and type checks);
5. commits and marks it done with a summary, or hands it back with the reason.

It stops when nothing is ready, or when two work items in a row fail for the same reason (a broken build
should not empty your backlog). At the end it lists every work item it took, with the result and branch.

```text
/plane-so:plane-work ENG --label agent --max 5     # scope it, cap it
/plane-so:plane-work ENG --cycle "Sprint 3" --pr   # push and open a pull request per work item
/plane-so:plane-work ENG --parallel 3              # three plane-worker subagents in worktrees
/plane-so:plane-work ENG --review "In Review"      # finish in a review state, not Done
```

## The agent loop

The commands `plane-work` runs, for your own scripts and other agents:

```bash
# 1. Take the best ready work item: unstarted, unblocked, unassigned or yours; by priority, due date, age.
#    It is claimed, moved to a started state, assigned, and printed with its description and comments.
plane-so-skill agent next ENG --label agent --claim --agent claude-1

# 2. Report progress where people look.
plane-so-skill agent log ENG-42 --agent claude-1 --text "Root cause found; writing the e2e test."

# 3. Finish: attach the pull request, move to a completed state (or --state "In Review"), comment a summary.
plane-so-skill agent done ENG-42 --agent claude-1 --text "Redirect keeps ?next=; e2e test added." \
  --link https://github.com/acme/web/pull/318

# Stuck? Hand it back: it moves to backlog (out of the queue), labeled, with the reason on record.
plane-so-skill agent release ENG-42 --agent claude-1 --label blocked --text "Needs the staging OAuth secret."
```

`agent next` exits with code **3** when nothing is ready, so a plain shell loop knows when to stop:

```bash
while plane-so-skill agent next ENG --label agent --claim --agent bot-1 > task.md; do
  my-agent --task task.md    # ends each work item with `agent done` or `agent release`
done
```

<details>
<summary><b>How claims stay race-free without a lock server</b></summary>
<br>

Plane has no compare-and-swap, so a claim is a small protocol on top of comments:

1. The agent reads the work item's claim markers. If another agent holds it, it backs off (exit code 3).
2. It posts a claim comment tagged with `external_source: plane-so-skill` and a random nonce.
3. It reads the markers again, waits two seconds and reads them once more (a rival claim can commit late).
   The first claim after the latest `done` or `release` wins. A loser withdraws its comment, and
   `agent next --claim` moves on to the next work item.
4. The winner moves the work item to a started state and assigns it. If any step fails, the claim comment
   is withdrawn, so a crash never leaves a work item locked.

Markers are ordinary comments (*"🤖 claude-1 is working on this."*), so the whole history shows in Plane.
`agent claim ENG-42 --force` takes over a claim left behind by a crashed agent.

</details>

<details>
<summary><b>Which work items count as ready</b></summary>
<br>

Work items in an `unstarted` state (change it with `--state-group` or `--ready-state`) that are not drafts,
not the parent of an open work item, not blocked by an open dependency, and unassigned or assigned to the
token's user (`--mine` and `--any` change that). `--label`, `--cycle` and `--module` narrow the queue. The
best one comes first: urgent before high, then the earliest due date, then the oldest.

</details>

## Plan a project in one command

Write a plan, or have your agent write one from a goal:

```json
{
  "id": "auth-v2",
  "parent": { "name": "Auth v2", "description": "Replace cookie sessions with short-lived tokens." },
  "labels": ["agent"],
  "cycle": "Sprint 3",
  "items": [
    { "key": "schema", "name": "Add the tokens table", "priority": "high", "description": "..." },
    { "key": "api", "name": "Token endpoints", "depends_on": ["schema"], "description": "..." },
    { "key": "docs", "name": "Document the token flow", "depends_on": ["api"], "description": "..." }
  ]
}
```

```console
$ plane-so-skill agent plan ENG --file auth-v2.json
plan auth-v2 in ENG under ENG-50: 3 new, 0 existing
ID      KEY     STATUS   BLOCKED BY  NAME
ENG-51  schema  created              Add the tokens table
ENG-52  api     created  schema      Token endpoints
ENG-53  docs    created  api         Document the token flow
```

The whole plan is checked before anything is written (unknown labels, an ended cycle, dependency
cycles). Work items without a state start out ready, and running the plan again creates only what is
missing. Add `--dry-run` to preview. The format, and how to write work items an agent can finish:
[plan-format.md](skills/plane/plan-format.md).

## Run a fleet of agents

```console
$ plane-so-skill agent status ENG
ENG  Engineering
backlog 4 · unstarted 6 · started 2 · completed 41 · cancelled 1

In progress (2)
ID      STATE        ASSIGNEES  UPDATED   NAME
ENG-38  In Progress  Ada        2d stale  Migrate avatars to S3
ENG-42  In Review    Ada        25m       Fix login redirect loop

Up next (3)
ID      PRIORITY  DUE         BLOCKED BY  NAME
ENG-44  high      2026-12-12              Rate-limit the export endpoint
ENG-43  medium                ENG-41      Retry failed webhooks
ENG-47  low                               Tidy up the settings page
```

`agent next ENG --count 5` lists what can run in parallel right now. Give every agent its own `--agent`
name (or `PLANE_AGENT_NAME`) and its own git worktree. In Claude Code, `/plane-so:plane-work ENG
--parallel 3` does this for you: the main session dispatches one [`plane-worker`](agents/plane-worker.md)
subagent per ready work item, and each worker claims, implements, verifies and reports back. When a
blocker is done, the work waiting on it shows up in the next `agent next`.

## The whole Plane API in your terminal

The agent commands sit on a complete Plane CLI that people use too:

```bash
plane-so-skill items list ENG --state-group started --assignee me
plane-so-skill items create ENG --name "Fix login redirect" --state Todo --priority high --label bug --dry-run
plane-so-skill items update ENG-42 --state Done
plane-so-skill items upsert ENG --external-source github --external-id 1234 --name "Crash on save"
plane-so-skill deps add ENG-43 --blocked-by ENG-41
plane-so-skill cycles create ENG --name "Sprint 3" --start 2026-02-02 --end 2026-02-13 --items ENG-42,ENG-43
plane-so-skill raw GET work-items/ --query search=login --all
```

| Command | Subcommands |
| :--- | :--- |
| `agent` | `next`, `pull`, `claim`, `log`, `done`, `release`, `status`, `plan` |
| `projects` | `list`, `get`, `create`, `update`, `archive`, `delete` |
| `items` | `list`, `get`, `create`, `upsert`, `update`, `archive`, `delete` |
| `comments`, `links`, `deps` | `list`, `add`, and `remove` for links and dependencies |
| `cycles` | `list`, `get`, `create`, `update`, `add-items`, `remove-items`, `archive`, `delete` |
| `modules` | `list`, `create`, `add-items`, `remove-items` |
| `states`, `labels`, `members` | `list`, and `create` for states and labels |
| `whoami`, `raw` | the token's user; any API request |

Projects are given by identifier (`ENG`), work items by key (`ENG-42`), and states, labels, cycles and
modules by name. Every command has `--help` and `--json`. Every write has `--dry-run`, deletes need
`--yes`, creates are idempotent where Plane has a natural key, and the token is never printed. Exit
codes: 0 ok, 1 API error, 2 usage error, 3 nothing to do.

## Install

| | |
| :--- | :--- |
| **npm / Bun** | `npx -y plane-so-skill --help`, `bunx plane-so-skill --help`, or `npm i -g plane-so-skill` |
| **Claude Code plugin** | `/plugin marketplace add vitorecomp/plane.so.skill`, then `/plugin install plane-so@plane-so-skill` (adds the `plane` and `plane-work` skills and the `plane-worker` agent) |
| **Skill folders** | `cp -r skills/plane skills/plane-work ~/.claude/skills/`, or wherever your agent loads `SKILL.md` skills. Keep the two side by side: `plane-work` runs `plane/scripts/plane.mjs`, so they need only Node.js 20+ or Bun. |

| Variable | Purpose |
| :--- | :--- |
| `PLANE_API_KEY` (or `PLANE_TOKEN`) | Personal access token. |
| `PLANE_WORKSPACE_SLUG` | The workspace slug, as in `https://app.plane.so/<slug>/`. |
| `PLANE_API_URL` | Default `https://api.plane.so`; your instance URL for a self-hosted Plane. |
| `PLANE_AGENT_NAME` | Default `--agent` name for the agent commands. |

Real environment variables win over a dotenv file: `--env-file PATH`, else `$PLANE_ENV_FILE`, else `./.env`.
Only `PLANE_*` keys are read from it, and the CLI warns when other users can read the file.

## FAQ

<details>
<summary><b>Do I need a Plane agent app or a bot user?</b></summary>
<br>

No. A personal access token is enough. Comments are posted as the token's user and signed with the agent
name (*"🤖 claude-1 ..."*). A dedicated Plane member for your agents keeps their work easy to filter.

</details>

<details>
<summary><b>Which Plane does it work with?</b></summary>
<br>

Plane Cloud, and self-hosted Plane instances that serve the REST API v2 (`/api/v2/`). Set `PLANE_API_URL`
for self-hosted.

</details>

<details>
<summary><b>What about rate limits?</b></summary>
<br>

Plane allows about 60 requests a minute per key. The CLI reads 200 rows per page, waits and retries on
HTTP 429, and uses Plane's bulk endpoint for plans.

</details>

<details>
<summary><b>Why one JavaScript file with no dependencies?</b></summary>
<br>

The skill folder has to work when copied anywhere with no install step, and `npx`/`bunx` should start
instantly. Node.js 20+ and Bun both ship `fetch`, so the client needs no HTTP library. Types are checked
with `tsc --checkJs` over JSDoc, so there is no build step and the published file is the reviewed source.

</details>

## Develop

```bash
npm ci
npm run check            # biome lint + tsc --checkJs + node --test
node skills/plane/scripts/plane.mjs --help
claude plugin validate . # plugin + marketplace manifests
```

The tests run against an in-memory Plane and never call the real API. To release, run
`npm version patch|minor|major && git push --follow-tags`: the version is synced into the plugin manifest
and the CLI, and the tag publishes to npm with provenance through
[`publish.yml`](.github/workflows/publish.yml) (npm trusted publishing, no stored token).
[CHANGELOG.md](CHANGELOG.md) lists what changed.

## License

[MIT](LICENSE)

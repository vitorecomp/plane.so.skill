---
name: plane
description: >-
  Plane (plane.so) project management and agent work queue through a zero-dependency CLI. Use when the user
  mentions Plane, types /plane, or names a work item key like ENG-123; when asked to create, update, triage
  or organize work items, cycles (sprints), modules or projects; or to work through a Plane project as an
  agent: take the next task, report progress, finish or hand back work, break a goal into tasks, or
  coordinate several agents on one board.
argument-hint: "[work <project> | plan <project> <goal> | status <project> | item <PROJ-123> | create <project> <title> | <instruction>]"
---

# Plane

The CLI is `node "${CLAUDE_SKILL_DIR}/scripts/plane.mjs"` (Node.js 20+; `bun` works too, and so does
`npx -y plane-so-skill` outside this skill folder). Below, `plane` stands for that command: always write it
out in full. `plane --help` and `plane <command> <subcommand> --help` list every option.

## Rules

- Never print, echo or paste the API key; the CLI never prints it. If a variable is missing, ask the user
  to set it in their environment or `.env`, never to paste the key into the chat.
- Preview with `--dry-run` any write that is bulk, destructive, or not spelled out exactly by the user.
  Deletes need `--yes`; ask the user first.
- Use the CLI rather than hand-written HTTP. For an endpoint it lacks, use `plane raw`.
- Name work items by key (`ENG-123`) and projects by identifier (`ENG`); states, labels, cycles and modules
  by name. Add `--json` to parse output or to see fields the tables leave out.
- Exit codes: 0 ok, 1 API error, 2 usage error, 3 nothing to do (no ready work item, or another agent holds
  the claim).

## The agent loop

Plane is the work queue: people (or a planning agent) write work items, agents take them one at a time and
report back on the work item, so the board always shows who is doing what. Run this loop when asked to
work on a Plane project. Use one `--agent` name per agent; it is how Plane tells agents apart (default:
`$PLANE_AGENT_NAME`, else `agent`).

1. **Take a work item.** `plane agent next ENG --claim --agent <name>` (add `--label agent`, `--cycle`,
   `--module` when the user scopes the work). It picks the best ready work item (unstarted, unblocked,
   unassigned or yours; by priority, due date, age), claims it race-safely, moves it to a started state,
   assigns it, and prints it with its description and comments. Exit code 3 means nothing is ready: stop
   and report the reason it prints. Done when you hold a claimed work item.
2. **Read the brief.** The printed description and comments are the spec. Done when you can state the
   acceptance criteria; if they are missing or contradictory, go to step 5 instead of guessing.
3. **Do the work** in the repository. At milestones (a plan settled, tests green, a pull request open),
   post a note: `plane agent log ENG-42 --text "..."`.
4. **Finish.** Verify against the acceptance criteria (run the tests), then
   `plane agent done ENG-42 --text "<what changed, how it was verified>" --link <pull request URL>`.
   It attaches the links, moves the work item to the first completed state (pass `--state "In Review"`
   when people review agent work first) and comments the summary. Done when the command exits 0.
5. **Hand back** what you cannot finish: `plane agent release ENG-42 --text "<what is missing, what you
   tried>" --label blocked`. It moves to backlog, out of the queue, with the reason on record, so people
   can unblock it (`--state Todo` instead puts it straight back in the queue for another agent).

Continue with step 1 when asked to keep going; report each work item finished or handed back.

Claims are comments tagged by the CLI; the first claim after the last `done`/`release` wins, and an agent
that loses a race withdraws its comment and takes the next work item. `agent claim ENG-42` claims a
specific work item; `--force` takes over a claim left by a crashed agent (check `agent status` first).

## Planning and coordinating

- **Break a goal into work items:** write a plan file (format: [plan-format.md](plan-format.md)), run
  `plane agent plan ENG --file plan.json --dry-run`, show the user the result, then run it without
  `--dry-run`. It creates the work items in one batch with dependencies, an optional parent, cycle and
  module; re-running it creates only what is missing.
- **See the board:** `plane agent status ENG` shows counts by state group, work in progress (stale work
  flagged), and what is up next with its blockers.
- **Run several agents:** `plane agent next ENG --count 5` lists the work items ready in parallel. Dispatch
  one subagent per work item (the `plane-worker` agent when the plugin provides it), each with its own
  `--agent` name and its own git worktree, told to run `plane agent claim <KEY> --agent <name>` and then
  steps 2-5 of the loop. Re-check `agent status` as they finish; finished blockers unblock more work.

## `/plane` shorthands

| The user types | Do |
| :--- | :--- |
| `/plane` or `/plane projects [filter]` | `plane projects list [--search <filter>]` |
| `/plane work <project>` | The agent loop on that project |
| `/plane plan <project> <goal>` | Plan the goal into work items (Planning and coordinating) |
| `/plane status <project>` | `plane agent status <project>` |
| `/plane item <PROJ-123>` | `plane items get <PROJ-123> --comments` |
| `/plane create <project> <title>` | `plane items create <project> --name "<title>"` |
| `/plane <anything else>` | Do what the user asks with the commands below |

## Configuration

| Variable | Purpose |
| :--- | :--- |
| `PLANE_API_KEY` (or `PLANE_TOKEN`) | Personal access token: Plane, Profile settings, Personal access tokens. |
| `PLANE_WORKSPACE_SLUG` | The workspace slug, as in `https://app.plane.so/<slug>/`. |
| `PLANE_API_URL` | Default `https://api.plane.so`; set it for a self-hosted Plane. |
| `PLANE_AGENT_NAME` | Default `--agent` name for the agent commands. |

Real environment variables win over a dotenv file: `--env-file PATH`, else `$PLANE_ENV_FILE`, else `./.env`.
Only `PLANE_*` keys are read from it.

## Commands

```bash
plane whoami                                   # check the token and workspace
plane projects list|get|create|update|archive  # get ENG shows states, labels, cycles
plane states list ENG | labels list ENG | members list [ENG]

plane items list ENG [--state "In Progress"] [--state-group unstarted,started] [--assignee me|<email>] \
  [--label bug] [--cycle "Sprint 3"] [--module API] [--priority high,urgent] [--search login] [--limit 0]
plane items get ENG-42 [--comments]
plane items create ENG --name "Fix login redirect" --description "..." --state Todo --priority high \
  --assignee me --label bug,frontend --due 2026-02-01 [--parent ENG-40] [--cycle "Sprint 3"] [--module API]
plane items update ENG-42 --state Done         # only the fields you pass change
plane items upsert ENG --external-source github --external-id 123 --name "..."   # sync from another system
plane items archive ENG-42 | items delete ENG-42 --yes

plane comments list ENG-42 | comments add ENG-42 --text "Deployed to staging."
plane links add ENG-42 https://github.com/acme/web/pull/7 | links list ENG-42
plane deps add ENG-42 --blocked-by ENG-40,ENG-41 | deps list ENG-42 | deps remove ENG-42 ENG-40

plane cycles list|get|create|update|add-items|remove-items|archive ENG ...
plane modules list|create|add-items|remove-items ENG ...

plane raw GET work-items/ --query search=login --all   # any endpoint; paths are workspace-relative
```

Long text: `--description-file path` / `--file path` (`-` reads stdin). Plain text becomes HTML paragraphs;
`--description-html` / `--html` send HTML as is. Creates are idempotent where Plane has a natural key:
`projects create` (identifier), `states`/`labels`/`cycles`/`modules create` (name),
`items create --external-source S --external-id ID`.

## Plane behaviors to know

- **State groups**: every state belongs to `backlog`, `unstarted`, `started`, `completed`, `cancelled` or
  `triage`. The agent commands pick states by group (first in workflow order), so they work whatever the
  states are called. Work items in `backlog` are not ready; `agent next` says when matching ones wait
  there, and `--state-group backlog,unstarted` includes them.
- **Replacing lists**: `--label` and `--assignee` on `items update` replace the current ones; read the
  work item first (`items get --json`) to keep them. `agent release --label` adds instead.
- **Ended cycles**: Plane refuses new work items in a cycle whose end date has passed. The CLI stops before
  writing; `--allow-ended` clears the cycle's dates, adds, and restores them.
- **Archiving**: a work item only from a completed or cancelled state; a cycle only after it ended.
- **Rate limit**: about 60 requests a minute per key. The CLI waits and retries on HTTP 429.

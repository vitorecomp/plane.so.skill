---
name: plane
description: >-
  Manage Plane (plane.so) project management: projects, work items (issues, stories, tasks, bugs),
  workflow states, labels, cycles (sprints), modules, comments and members, through the Plane REST API v2
  with a zero-dependency CLI. Use when the user types "/plane", mentions Plane or a work item key like
  ENG-123, or asks to inspect, create, update, plan, triage or organize work items, sprints/cycles,
  modules or projects in Plane.
argument-hint: "[projects | status <project> | items <project> | item <PROJ-123> | create <project> <title> | <instruction>]"
---

# Plane

The CLI is `node "${CLAUDE_SKILL_DIR}/scripts/plane.mjs"` (Node.js 20+; with Bun use
`bun "${CLAUDE_SKILL_DIR}/scripts/plane.mjs"`, or `bunx plane-so-skill` / `npx -y plane-so-skill` when the
package is installed from npm). It has no dependencies and talks to the Plane REST API v2.
Run it with `--help`, or `<command> --help`, for the full option list.

Below, `plane` stands for `node "${CLAUDE_SKILL_DIR}/scripts/plane.mjs"`: always write out the full command.

## Rules

- Never print, echo or paste the API key. The CLI never prints it.
- Preview every write with `--dry-run` first when the change is not trivial, a bulk change, or anything
  the user did not spell out exactly. Deletes need `--yes`; ask the user before deleting.
- Use the CLI, not hand-written curl or inline HTTP snippets. For an endpoint the CLI lacks, use
  `plane raw` (below).
- Refer to work items by their key (`ENG-123`) and to projects by identifier (`ENG`). States, labels,
  cycles and modules are given by name (case-insensitive) or id.
- Add `--json` when you need fields the table leaves out, or want to parse the output.

## `/plane` shorthands

| The user types | Run |
| :--- | :--- |
| `/plane` or `/plane projects [filter]` | `plane projects list [--search <filter>]` |
| `/plane status <project>` | `plane projects get <project>`, then `plane items list <project> --state-group started` and `plane cycles list <project>` |
| `/plane items <project>` | `plane items list <project>` |
| `/plane item <PROJ-123>` | `plane items get <PROJ-123> --comments` |
| `/plane create <project> <title>` | `plane items create <project> --name "<title>"` |
| `/plane cycle <project> <name> <start> <end>` | `plane cycles create <project> --name "<name>" --start <start> --end <end>` |
| `/plane <anything else>` | Do what the user asks with the commands below |

## Configuration

| Variable | Purpose |
| :--- | :--- |
| `PLANE_API_KEY` (or `PLANE_TOKEN`) | Personal access token: Plane, Profile settings, Personal access tokens. |
| `PLANE_WORKSPACE_SLUG` | The workspace slug, as in `https://app.plane.so/<slug>/`. |
| `PLANE_API_URL` | Default `https://api.plane.so`; set it for a self-hosted Plane. |

Real environment variables win over a dotenv file: `--env-file PATH`, else `$PLANE_ENV_FILE`, else
`./.env` in the current directory. Only `PLANE_*` keys are read from it. If the CLI says a variable is
missing, ask the user to set it; never ask them to paste the key into the chat.

## Commands

```bash
plane whoami                                   # check the token and workspace

# Projects
plane projects list [--search infra]
plane projects get ENG                         # details, states, labels, cycles
plane projects create --name "Engineering" --identifier ENG [--description ...] [--visibility private]
plane projects update ENG --description "..."
plane projects archive ENG

# Workflow states and labels (create is skipped when the name exists)
plane states list ENG
plane states create ENG --name "In review" --group started
plane labels list ENG
plane labels create ENG --name bug --color "#ef4444"
plane members list [ENG]                       # workspace (or project) members, with emails

# Work items
plane items list ENG [--state "In Progress"] [--state-group started] [--assignee me] [--label bug] \
  [--cycle "Sprint 3"] [--module API] [--priority high] [--search login] [--limit 0]
plane items get ENG-42 [--comments]
plane items create ENG --name "Fix login redirect" \
  --description "Steps to reproduce..." --state Todo --priority high \
  --assignee me --label bug,frontend --due 2026-02-01 [--parent ENG-40] [--cycle "Sprint 3"] [--module API]
plane items update ENG-42 --state Done
plane items update ENG-42 --cycle none --due none --label bug   # labels/assignees replace the current ones
plane items archive ENG-42                    # its state must be in the completed or cancelled group
plane items delete ENG-42 --yes

# Comments
plane comments list ENG-42
plane comments add ENG-42 --text "Deployed to staging."

# Cycles (sprints) and modules
plane cycles list ENG
plane cycles get ENG "Sprint 3"                # dates, status and its work items
plane cycles create ENG --name "Sprint 3" --start 2026-02-02 --end 2026-02-13 [--items ENG-1,ENG-2]
plane cycles add-items ENG "Sprint 3" ENG-42 ENG-43
plane cycles remove-items ENG "Sprint 3" ENG-42
plane modules list ENG
plane modules create ENG --name "API v2" --status in-progress
plane modules add-items ENG "API v2" ENG-42

# Anything else in the API (paths are relative to /api/v2/workspaces/<slug>/ unless they start with /api/)
plane raw GET projects/ --query per_page=5
plane raw GET work-items/ --query search=login --all
plane raw POST projects/<project-id>/work-items/upsert/ --data '{"name": "...", "external_source": "github", "external_id": "123"}' --dry-run
```

Long text: put descriptions or comments in a file and pass `--description-file path` / `--file path`
(`-` reads stdin). Plain text becomes HTML paragraphs; `--description-html` / `--html` send HTML as is.

Idempotency: `projects create` (identifier), `states create`, `labels create`, `cycles create`,
`modules create` (name) skip what already exists. `items create --external-source S --external-id ID`
reuses a work item already created with that pair, so a re-run never duplicates it.

## Plane behaviors to know

- **Ended cycles**: Plane refuses new work items in a cycle whose end date has passed. The CLI stops
  before writing anything and tells you. With `--allow-ended` it clears the cycle's dates, adds the
  items, and restores the dates. `cycles create --items` with past dates creates the cycle undated,
  fills it, then sets the dates.
- **State groups**: every state is in one group: `backlog`, `unstarted`, `started`, `completed`,
  `cancelled` (and `triage`). Filter by group with `--state-group` when state names differ between
  projects. Moving a work item into a `completed` state sets `completed_at` to now; it cannot be backdated.
- **Archiving**: a work item can be archived only from a completed or cancelled state; a cycle only after
  it ended; a module only when completed or cancelled.
- **Replacing lists**: `--label` and `--assignee` on `items update` replace the work item's current
  labels/assignees. Read the item first (`items get --json`) to keep the existing ones.
- **Rate limit**: the API allows about 60 requests a minute per key. The CLI waits and retries on HTTP
  429. For large batches, prefer one `raw` call to a `bulk-create` / `bulk-update` endpoint
  (up to 50 rows each) over many single calls.
- **Exit codes**: 0 success, 1 API error (the message has Plane's error code and detail), 2 usage error.

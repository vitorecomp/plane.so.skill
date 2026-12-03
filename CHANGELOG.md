# Changelog

## 1.0.0

### plane-work: implement a project's work items

- New `plane-work` skill (`/plane-so:plane-work ENG`): downloads the ready work items, then claims,
  implements, verifies and reports each one on Plane until none is ready. Each work item gets its own
  branch (stacked on an unmerged blocker it depends on). The run stops when two work items in a row fail
  for the same cause, and ends with a report. `--max`, `--pr`, `--review` and the queue scope options
  (`--label`, `--cycle`, `--module`) shape the run; `--parallel N` dispatches `plane-worker` subagents in
  worktrees.
- New `agent pull <project>`: writes the ready work items as Markdown briefs (facts, description, people's
  comments and agent notes, blockers) to `.plane/<PROJECT>/` in work order, blockers first, with an index.
  The folder keeps itself out of git, briefs of work items that left the queue are removed, and a folder
  it did not create is never written to. It takes
  the `agent next` scope options, plus `--dir`, `--limit` and `--ready-only`, and only reads from Plane.
- The `plane-worker` agent starts from the branch it is given and opens a pull request only when asked.
- Descriptions and comments keep links (`text (url)`), headings and checklist state (`- [x]`) when shown
  as text.
- The `plane` skill now covers single work items, planning and the board; the full loop lives in
  `plane-work`.

1.0 marks the CLI commands, their options, exit codes and the claim protocol as stable: breaking changes
to them now need a major version.

## 0.2.0

### Agent workflow

Plane becomes the work queue of coding agents.

- `agent next <project>` ranks the ready work items (unstarted, not drafts, not parents of open work
  items, not blocked by open dependencies, unassigned or yours) by priority, due date and age. `--claim`
  takes the first one; `--count` lists several for parallel agents; `--label`, `--cycle`, `--module`,
  `--state-group`, `--ready-state`, `--mine` and `--any` scope the queue.
- `agent claim <work-item>` claims race-safely through tagged comments: the first claim after the latest
  `done`/`release` wins, checked again after a settle wait, and a losing agent withdraws its comment. Any
  failure after the claim comment withdraws it too. It decides on the work item as it is at that moment,
  moves it to a started state, adds the token's user to the assignees, and prints the description and
  comments. `--force` takes over a claim.
- `agent log`, `agent done` (links, a completed or given state, a summary) and `agent release` (to backlog,
  out of the queue, labels added, the reason on record) report on the work item, and warn when another
  agent holds the claim.
- `agent status <project>` shows counts by state group, work in progress with stale work flagged, and
  what is up next with its blockers.
- `agent plan <project> --file plan.json` creates work items from a JSON plan through Plane's bulk
  endpoint, with an optional parent, cycle, module and `blocked_by` dependencies. It validates everything
  first (labels, states, ended cycles, dependency cycles, unknown work items). Re-runs create only what is
  missing (archived work items included) and repair cycle and module membership.
- Exit code 3 means nothing to do: no ready work item, or another agent holds the claim.
- The Claude Code plugin ships a `plane-worker` agent that executes one work item end to end, and an icon.

### New commands

- `links list|add|remove`: attach pull requests and other URLs to work items; an existing URL is skipped.
- `deps list|add|remove`: Plane work item dependencies (`--blocked-by`, `--blocks`).
- `items upsert`: create or update by `--external-source`/`--external-id`, for syncs from other systems.

### Fixes

- Comments are listed oldest first; Plane's default order is undocumented.
- `items get` shows the parent as `ENG-12` instead of a UUID.
- `items list --state-group` and `--priority` take several values (sent as `state_group__in` and
  `priority__in`), and `--assignee` takes an email.
- `items create --external-id` checks that the existing work item really has that id and source before
  skipping, instead of trusting the first row returned.
- `cycles create` on an existing ended cycle now needs `--allow-ended` before it clears and restores the
  cycle's dates, as `cycles add-items` does.
- Work item keys of projects whose identifier is longer than 12 characters are recognized.
- List requests read 200 rows per page (the v2 maximum), halving requests against the rate limit.
- HTML error pages (from a proxy or a gateway) are reported as one readable line.
- Piping output into `head` no longer crashes with EPIPE.
- Numeric HTML entities in descriptions and comments are decoded (out-of-range ones are kept as is).
- `cycles create` sets the dates of a new past-dated cycle even when adding its work items fails, and gives
  an undated existing cycle the dates passed; `--allow-ended` reports a failed date restore without hiding
  the add's own result.
- Lists stop with a note at Plane's 10,000-row offset limit instead of failing with HTTP 400.

## 0.1.1

- Release tooling: `npm version` syncs the version everywhere; tags publish to npm with provenance.

## 0.1.0

- First release: the Plane CLI (projects, states, labels, members, work items, comments, cycles,
  modules, `raw`), the `plane` skill and the Claude Code plugin.

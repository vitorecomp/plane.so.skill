---
name: plane-work
description: >-
  Implement a Plane (plane.so) project's work items in this repository, one after another until none is
  ready: download the tasks, then claim, build, verify and report each one on Plane. Use when the user types
  /plane-work, or asks to work through, implement, execute or fix the tasks, bugs or backlog of a Plane
  project, cycle, module or label.
argument-hint: "<project> [--label L] [--cycle C] [--module M] [--max N] [--parallel N] [--pr] [--review STATE]"
---

# Plane work

Turn a Plane project's ready work items into finished changes in this repository. Plane is the queue and
the record: each work item is claimed before work starts and ends **done** (with the change linked) or
**released** (with the reason), so the board always shows who is doing what.

The CLI is `node "${CLAUDE_SKILL_DIR}/../plane/scripts/plane.mjs"`, or `npx -y plane-so-skill` when that file
does not exist. Below, `plane` stands for that command: always write it out in full. Pass `--agent <name>`
to every `plane agent` command. The `plane` skill covers configuration and every other command. Keep the
API key out of the chat: the CLI never prints it, and a missing key is for the user to set in their
environment or `.env`.

## Arguments

| Argument | Meaning |
| :--- | :--- |
| `<project>` | Project identifier, such as `ENG`. Required. |
| `--label`, `--cycle`, `--module`, `--state-group`, `--mine`, `--any` | The **scope**: pass them unchanged to `agent pull` and `agent next`, so both see the same queue. |
| `--max N` | Stop after N work items. Default: when none is ready. |
| `--parallel N` | N workers at once (see Parallel mode). |
| `--pr` | Push each branch and open a pull request (`gh pr create`), linked on the work item. Default: local branches only. |
| `--review STATE` | Finish work items in this state (`"In Review"`) instead of the first completed state. |

## 1. Set up

1. `plane whoami` checks the token and the workspace.
2. `git status`: the working tree must be clean so each work item's commits hold only its change. Ask the
   user how to proceed when it is not. The current branch is the **base**.
3. Pick the agent name: `$PLANE_AGENT_NAME` when set, else `claude-` plus four random letters, kept for the
   whole run.
4. `plane agent status <project>`: work in progress under your agent name was left by an earlier run.
   Finish or release it (steps 3d to 3g) before taking new work.

Done when `whoami` succeeds, the tree is clean, and no earlier claim of yours is open.

## 2. Download the tasks

`plane agent pull <project> <scope>` writes one Markdown brief per ready work item to `.plane/<PROJECT>/`
(a folder that keeps itself out of git), in work order (blockers first), with an index `README.md`. Exit
code 3 means nothing is ready: report the reason it prints and stop.

Read the index and every brief: knowing the whole set up front lets each change fit the ones after it.
Show the user the work order, then start. Done when you have read every brief and shown the order.

## 3. Work the queue

Repeat until a stop condition holds:

a. **Take** `plane agent next <project> --claim --agent <name> <scope>`. It claims the best ready work item,
   re-checked live, so work finished or claimed by others since the download is skipped. Exit code 3 means
   the queue is empty: go to step 4.

b. **Read the brief**: `.plane/<PROJECT>/<KEY>.md`, plus the description and comments the claim printed
   (they are current and win where the two differ). List the acceptance criteria. When they are missing or
   contradictory, go to g.

c. **Branch** from the base: `git switch -c <key>-<short-slug> <base>` (`eng-42-login-redirect`). When
   `plane deps list <KEY>` shows a blocker you finished earlier in this run and its branch is unmerged,
   branch from that branch instead (a **stacked** branch), and name it in the summary and pull request.

d. **Implement** the change within the work item's scope. Post a note at each milestone (approach settled,
   tests green): `plane agent log <KEY> --agent <name> --text "..."`.

e. **Verify**: run the checks the brief names, else the project's tests, linters and type checks. Done when
   every acceptance criterion holds and every check passes; a failure you cannot fix goes to g.

f. **Deliver and finish.** Commit, following the repository's commit style and naming the key. With `--pr`,
   push the branch and open a pull request whose title names the key (against the stacked branch when
   there is one). Then `plane agent done <KEY> --agent <name> --text "<what changed; how it was verified;
   the branch>" [--link <pull request URL>] [--state <review state>]`.

g. **Hand back** what you cannot finish:
   `plane agent release <KEY> --agent <name> --label blocked --text "<what is missing; what you tried>"`.
   It moves to backlog, out of the queue, so the loop moves on. Keep a branch with useful work and name it
   in the text; delete an empty one.

h. `git switch <base>`. Each pass ends with the work item done or released and a clean tree on the base.

**Stop conditions**: `agent next` exits 3; `--max` work items are finished or released; the user stops you;
or two work items in a row were handed back for the same cause (a broken build, missing access). Report
that cause instead of releasing the rest of the queue.

## 4. Report

A table of every work item claimed in this run: key, title, done or released, branch or pull request, and
how it was verified. Then the branches to merge, in order (stacked ones after their base), and what is left
on the board: `plane agent status <project>`. Done when every claimed work item is in the table.

## Parallel mode

With `--parallel N`, after step 2 you dispatch workers instead of running step 3 yourself:

1. `plane agent next <project> --count N <scope>` lists work items ready to run side by side.
2. Dispatch one `plane-worker` subagent per work item, each in its own git worktree, with: the work item key,
   the project, a unique agent name (`<name>-1`, `<name>-2`, ...), the absolute path of its brief, the
   branch to start from (the base, or the stacked branch as in step 3c), and whether to open a pull
   request and which state to finish in.
3. As each worker reports, record its result and dispatch the next ready work item, skipping keys already
   dispatched, so at most N run at once. Finished blockers make more work ready.
4. When nothing is ready and no worker is running, write the step 4 report.

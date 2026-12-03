# Plan format for `plane agent plan`

A plan is a JSON object (or just its `items` array). Everything is validated before anything is written:
unknown labels or states, a cycle that has ended, dependencies on unknown keys, and dependency cycles all
stop the run with exit code 2.

```json
{
  "id": "auth-v2",
  "parent": { "name": "Auth v2", "description": "Replace cookie sessions with short-lived tokens." },
  "cycle": "Sprint 3",
  "module": "Auth",
  "labels": ["agent"],
  "priority": "medium",
  "items": [
    {
      "key": "schema",
      "name": "Add the tokens table",
      "description": "Context: ...\n\nChange: ...\n\nAcceptance criteria:\n- migration up and down\n- unit tests for the model\n\nVerify: npm test",
      "priority": "high",
      "estimate": "3"
    },
    { "key": "api", "name": "Token endpoints", "description": "...", "depends_on": ["schema"] },
    { "key": "docs", "name": "Document the token flow", "description": "...", "depends_on": ["api", "ENG-12"] }
  ]
}
```

| Field | Meaning |
| :--- | :--- |
| `id` | Names the plan; default: the file name. Re-runs match work items by `<id>:<key>` and create only the missing ones. |
| `parent` | Optional. An existing work item (`"ENG-10"`), or `{name, description?, priority?, labels?}` to create one; every item goes under it. |
| `cycle`, `module` | Optional names; new work items are added to them. |
| `labels`, `priority`, `state`, `assignees` | Defaults for every item. Labels add up with an item's own labels. |
| `items[].key` | Unique within the plan; default: a slug of the name. Used by `depends_on` and for re-runs. |
| `items[].name` | Required. The title. |
| `items[].description` | Plain text; blank lines split paragraphs. |
| `items[].priority` | `urgent`, `high`, `medium`, `low` or `none`. |
| `items[].state` | A state name. Default: the project's first unstarted state, so the work item is ready for agents. |
| `items[].labels`, `items[].assignees` | Label names; assignee emails or `me`. |
| `items[].estimate`, `items[].type` | Estimate value (`3`, `L`) and work item type name, when the project uses them. |
| `items[].start`, `items[].due` | `YYYY-MM-DD`. |
| `items[].depends_on` | Keys in this plan, or existing work items (`ENG-12`), that must finish first (Plane `blocked_by` dependencies). A key of this plan wins over a work item with the same name. `agent next` skips a work item until they are completed. |

## Writing work items an agent can finish

An agent working an item sees only that work item: its title, description and comments. Write each
description as the full brief:

- **Context**: why it matters and where in the code it lives.
- **Change**: what to build or fix, and what stays out of scope.
- **Acceptance criteria**: a checklist an agent can verify on its own.
- **Verify**: the command that proves it (tests, a build, a script).

Size each work item for one pull request. Split anything an agent cannot verify in one sitting, and record
the order with `depends_on` rather than in prose, so `agent next` can enforce it.

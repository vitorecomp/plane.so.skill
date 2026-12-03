# plane.so.skill

[Plane](https://plane.so) from the command line and as an agent skill. One zero-dependency script covers
projects, work items, workflow states, labels, members, comments, cycles (sprints) and modules through
the [Plane REST API v2](https://developers.plane.so/api-reference/v2/introduction), on Plane Cloud or a
self-hosted Plane.

It ships three ways, all running the same file
([`skills/plane/scripts/plane.mjs`](skills/plane/scripts/plane.mjs)):

- an npm package, run with `bunx plane-so-skill` or `npx plane-so-skill`
- a Claude Code plugin with a `plane` skill (this repository is also its marketplace)
- a plain skill folder you can copy into any agent that reads `SKILL.md`

## Configure

Create a personal access token in Plane (Profile settings, Personal access tokens), then set:

| Variable | Purpose |
| :--- | :--- |
| `PLANE_API_KEY` (or `PLANE_TOKEN`) | The personal access token. |
| `PLANE_WORKSPACE_SLUG` | The workspace slug, as in `https://app.plane.so/<slug>/`. |
| `PLANE_API_URL` | Optional. Default `https://api.plane.so`; set your instance URL for a self-hosted Plane. |

Real environment variables win over a dotenv file: `--env-file PATH`, else `$PLANE_ENV_FILE`, else `./.env`.
Only `PLANE_*` keys are read from it, and the CLI warns when other users can read the file.
[`.env.example`](.env.example) is a template. The token is never printed.

## Use it from the shell

```bash
bunx plane-so-skill --help            # or: npx -y plane-so-skill --help
bunx plane-so-skill whoami
bunx plane-so-skill projects list --search api
bunx plane-so-skill items list ENG --state-group started --assignee me
bunx plane-so-skill items get ENG-42 --comments
bunx plane-so-skill items create ENG --name "Fix login redirect" --state Todo --priority high \
  --assignee me --label bug --due 2026-02-01 --dry-run
bunx plane-so-skill items update ENG-42 --state Done
bunx plane-so-skill cycles create ENG --name "Sprint 3" --start 2026-02-02 --end 2026-02-13 --items ENG-42,ENG-43
bunx plane-so-skill raw GET work-items/ --query search=login --all
```

| Command | Subcommands |
| :--- | :--- |
| `whoami` | the user behind the token |
| `projects` | `list`, `get`, `create`, `update`, `archive`, `delete` |
| `states`, `labels` | `list`, `create` |
| `members` | `list` (workspace or project) |
| `items` | `list`, `get`, `create`, `update`, `archive`, `delete` |
| `comments` | `list`, `add` |
| `cycles` | `list`, `get`, `create`, `update`, `add-items`, `remove-items`, `archive`, `delete` |
| `modules` | `list`, `create`, `add-items`, `remove-items` |
| `raw` | any API request; workspace-relative path or `/api/...` |

Projects are given by identifier (`ENG`), name or id; work items by key (`ENG-42`); states, labels, cycles
and modules by name (case-insensitive) or id. Every command has `--help`. Global options: `--json`,
`--dry-run` (names are resolved, nothing is written), `--yes` (deletes), `--env-file`, `--workspace`,
`--api-url`. Exit codes: 0 success, 1 API error, 2 usage error.

Creates are idempotent where Plane has a natural key: `projects create` (identifier), `states`/`labels`/
`cycles`/`modules create` (name), and `items create --external-source S --external-id ID`. Plane refuses new
work items in a cycle whose end date has passed; the CLI says so before writing anything, and
`--allow-ended` clears the cycle's dates, adds the items and restores the dates. The API's rate limit
(about 60 requests a minute per key) is handled by waiting on HTTP 429.

## Use it in Claude Code (plugin)

In a Claude Code session:

```text
/plugin marketplace add vitorecomp/plane.so.skill
/plugin install plane-so@plane-so-skill
```

Or from your shell: `claude plugin marketplace add vitorecomp/plane.so.skill`, then
`claude plugin install plane-so@plane-so-skill`. Run `/reload-plugins` (or start a new session), set the
variables above in the environment Claude Code runs in, and ask about your Plane work, or type
`/plane-so:plane status ENG`. Update with `/plugin marketplace update plane-so-skill`.

To try a local checkout without installing: `claude --plugin-dir /path/to/plane.so.skill`.

## Use it as a plain skill

Copy the skill folder into your agent's skills directory, for example for Claude Code:

```bash
git clone https://github.com/vitorecomp/plane.so.skill
cp -r plane.so.skill/skills/plane ~/.claude/skills/plane     # or <project>/.claude/skills/plane
```

It is then available as `/plane`. The skill calls its own `scripts/plane.mjs` (through
`${CLAUDE_SKILL_DIR}`), so it needs Node.js 20+ or Bun and nothing else. For other agents that read
`SKILL.md` files, copy the same folder to wherever they load skills from.

## Why a single JavaScript file with no dependencies

The skill folder has to work when copied anywhere with no install step, and `bunx`/`npx` should start
instantly. Node.js 20+ and Bun both ship `fetch`, so the client needs no HTTP library, and the file is
plain ESM that both runtimes execute directly. Types are checked with `tsc --checkJs` over JSDoc
annotations, so there is no build step and the published file is the reviewed source. TypeScript and
Biome are development dependencies only.

## Develop

```bash
npm ci
npm run check            # biome lint + tsc --checkJs + node --test
node skills/plane/scripts/plane.mjs --help
claude plugin validate . # plugin + marketplace manifests
```

The tests use a fake `fetch` and never call Plane.

## Release

```bash
npm version patch        # or minor / major
git push --follow-tags
```

1. `npm version` runs `npm run check`, bumps `package.json`, then
   [`scripts/sync-version.mjs`](scripts/sync-version.mjs) copies the version into
   `.claude-plugin/plugin.json` and `VERSION` in `skills/plane/scripts/plane.mjs` (a test checks that they
   match). It commits everything as `chore(release): vX.Y.Z` and creates the `vX.Y.Z` tag.
2. Pushing the tag runs [`publish.yml`](.github/workflows/publish.yml), which runs the checks again and
   publishes to npm with provenance. It authenticates with npm trusted publishing (package settings on
   npmjs.com, Trusted Publisher, GitHub Actions, repository `vitorecomp/plane.so.skill`, workflow
   `publish.yml`), so no token is stored in GitHub. A version already on npm is skipped.

## License

[MIT](LICENSE)

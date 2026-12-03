// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  COMMANDS,
  cycleStatus,
  htmlToText,
  isIdentifier,
  loadEnvFile,
  main,
  PlaneClient,
  PlaneError,
  parseTokens,
  Resolver,
  resolveConfig,
  retryDelayMs,
  textToHtml,
  toDateTime,
  VERSION,
  workItemBody,
} from "../skills/plane/scripts/plane.mjs";

const TOKEN = "plane_api_secret_token_value";
const PROJECT = { id: "11111111-1111-4111-8111-111111111111", identifier: "ENG", name: "Engineering" };
const ITEM = { id: "22222222-2222-4222-8222-222222222222", identifier: "ENG-7", name: "Fix it", project_id: PROJECT.id };
const ME = { id: "33333333-3333-4333-8333-333333333333", email: "me@example.com", display_name: "me" };

/**
 * A fake fetch that answers from a route table and records every call.
 * @param {Record<string, (url: URL, init: any) => {status?: number, body?: unknown, headers?: Record<string, string>}>} routes
 *   keys: "METHOD /path" (query string ignored)
 */
function fakeFetch(routes) {
  /** @type {Array<{method: string, url: URL, body: any, headers: Record<string, string>}>} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetchFn = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers });
    const route = routes[`${method} ${url.pathname}`];
    if (!route)
      return new Response(JSON.stringify({ code: "not_found", detail: `no route ${method} ${url.pathname}` }), { status: 404 });
    const res = route(url, init);
    const text = res.body === undefined ? null : JSON.stringify(res.body);
    return new Response(text, { status: res.status ?? 200, headers: res.headers });
  };
  return { fetchFn, calls };
}

const WS = "/api/v2/workspaces/acme";
const list = (/** @type {any[]} */ data) => ({ body: { data, next: null, previous: null, pagination: { style: "offset" } } });

/** @param {string[]} argv @param {ReturnType<typeof fakeFetch>["fetchFn"]} fetchFn */
async function run(argv, fetchFn) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await main(argv, {
    env: { PLANE_API_KEY: TOKEN, PLANE_WORKSPACE_SLUG: "acme", PLANE_ENV_FILE: "/nonexistent/.env" },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    fetch: fetchFn,
    sleep: async () => {},
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("helpers", () => {
  it("recognizes work item identifiers", () => {
    assert.ok(isIdentifier("ENG-12"));
    assert.ok(isIdentifier("eng-1"));
    assert.ok(!isIdentifier("ENG"));
    assert.ok(!isIdentifier("ENG-"));
    assert.ok(!isIdentifier("11111111-1111-4111-8111-111111111111"));
  });

  it("converts text to HTML and back", () => {
    assert.equal(textToHtml("a <b>\nc\n\nd & e"), "<p>a &lt;b&gt;<br>c</p><p>d &amp; e</p>");
    assert.equal(htmlToText("<p>a &lt;b&gt;<br>c</p><p>d &amp; e</p>"), "a <b>\nc\nd & e");
    assert.equal(htmlToText(null), "");
  });

  it("turns dates into cycle date-times", () => {
    assert.equal(toDateTime("2026-01-05"), "2026-01-05T00:00:00Z");
    assert.equal(toDateTime("none"), null);
    assert.throws(() => toDateTime("tomorrow"));
  });

  it("derives a cycle's status from its dates", () => {
    const now = Date.parse("2026-06-15T00:00:00Z");
    assert.equal(cycleStatus({ start_date: null, end_date: null }, now), "draft");
    assert.equal(cycleStatus({ start_date: "2026-06-01", end_date: "2026-06-30" }, now), "current");
    assert.equal(cycleStatus({ start_date: "2026-07-01", end_date: "2026-07-14" }, now), "upcoming");
    assert.equal(cycleStatus({ start_date: "2026-05-01", end_date: "2026-05-14" }, now), "completed");
  });

  it("honors Retry-After, then X-RateLimit-Reset, then backs off", () => {
    assert.equal(retryDelayMs(new Headers({ "retry-after": "7" }), 1), 7000);
    assert.equal(retryDelayMs(new Headers({ "x-ratelimit-reset": "110" }), 1, 100_000), 11_000);
    assert.equal(retryDelayMs(new Headers(), 3), 8000);
  });

  it("keeps the CLI, package.json and plugin.json versions in sync", () => {
    /** @param {string} path */
    const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
    const pkg = json("../package.json");
    assert.equal(VERSION, pkg.version);
    assert.equal(json("../.claude-plugin/plugin.json").version, pkg.version);
    const market = json("../.claude-plugin/marketplace.json");
    assert.ok(market.plugins.some((/** @type {any} */ p) => p.name === json("../.claude-plugin/plugin.json").name));
  });
});

describe("argument parsing", () => {
  it("parses strings, booleans, repeatable/comma lists and --", () => {
    const spec = {
      name: { type: /** @type {const} */ ("string"), desc: "" },
      json: { type: /** @type {const} */ ("boolean"), desc: "" },
      label: { type: /** @type {const} */ ("list"), desc: "" },
      query: { type: /** @type {const} */ ("list"), desc: "", noSplit: true },
    };
    const { positionals, opts } = parseTokens(
      ["ENG", "--name=x", "--json", "--label", "a,b", "--label", "c", "--query", "fields=a,b", "--", "--literal"],
      spec,
    );
    assert.deepEqual(positionals, ["ENG", "--literal"]);
    assert.deepEqual(opts, { name: "x", json: true, label: ["a", "b", "c"], query: ["fields=a,b"] });
  });

  it("rejects unknown options and bad choices", () => {
    assert.throws(() => parseTokens(["--nope"], {}), /unknown option --nope/);
    assert.throws(
      () => parseTokens(["--priority", "huge"], { priority: { type: "string", desc: "", choices: ["high"] } }),
      /must be one of/,
    );
  });

  it("documents every command with a summary", () => {
    for (const [group, subs] of Object.entries(COMMANDS)) {
      for (const [sub, cmd] of Object.entries(subs)) assert.ok(cmd.summary, `${group} ${sub}`);
    }
  });
});

describe("configuration", () => {
  it("reads only PLANE_* keys from the env file and lets real env vars win", () => {
    const dir = mkdtempSync(join(tmpdir(), "plane-skill-"));
    const file = join(dir, ".env");
    writeFileSync(
      file,
      'PLANE_TOKEN="from-file"\nPLANE_WORKSPACE_SLUG=filews # comment\nOTHER=x\nexport PLANE_API_URL=https://plane.example.com/\n',
      {
        mode: 0o600,
      },
    );
    assert.deepEqual(loadEnvFile(file), {
      PLANE_TOKEN: "from-file",
      PLANE_WORKSPACE_SLUG: "filews",
      PLANE_API_URL: "https://plane.example.com/",
    });
    const config = resolveConfig({ envFile: file }, { PLANE_API_KEY: "from-env" });
    assert.deepEqual(config, { token: "from-env", workspace: "filews", apiUrl: "https://plane.example.com" });
    assert.equal(resolveConfig({ envFile: file, workspace: "flag" }, {}).workspace, "flag");
  });
});

describe("client", () => {
  it("follows v2 offset pagination and sends the API key header", async () => {
    const { fetchFn, calls } = fakeFetch({
      [`GET ${WS}/projects/`]: (url) =>
        url.searchParams.get("offset") === "2"
          ? { body: { data: [{ id: "c" }], next: null, pagination: { style: "offset" } } }
          : { body: { data: [{ id: "a" }, { id: "b" }], next: 2, pagination: { style: "offset" } } },
    });
    const client = new PlaneClient({ apiUrl: "https://api.example.com", token: TOKEN, workspace: "acme", fetch: fetchFn });
    const rows = await client.listAll(client.ws("projects/"));
    assert.deepEqual(
      rows.map((r) => r.id),
      ["a", "b", "c"],
    );
    assert.equal(calls[0].headers["X-Api-Key"], TOKEN);
  });

  it("follows v1 cursor pagination", async () => {
    const { fetchFn } = fakeFetch({
      "GET /api/v1/x/": (url) =>
        url.searchParams.get("cursor") === "100:1:0"
          ? { body: { results: [{ id: 2 }], next_cursor: "100:2:0", next_page_results: false } }
          : { body: { results: [{ id: 1 }], next_cursor: "100:1:0", next_page_results: true } },
    });
    const client = new PlaneClient({ apiUrl: "https://api.example.com", token: TOKEN, workspace: "acme", fetch: fetchFn });
    assert.deepEqual(
      (await client.listAll("/api/v1/x/")).map((r) => r.id),
      [1, 2],
    );
  });

  it("retries a 429 but never retries a failed POST on 5xx", async () => {
    let gets = 0;
    let posts = 0;
    const { fetchFn } = fakeFetch({
      "GET /api/v2/users/me/": () =>
        ++gets === 1 ? { status: 429, headers: { "retry-after": "1" }, body: { code: "rate_limited" } } : { body: ME },
      [`POST ${WS}/projects/`]: () => {
        posts++;
        return { status: 502, body: { code: "bad_gateway" } };
      },
    });
    /** @type {number[]} */
    const waits = [];
    const client = new PlaneClient({
      apiUrl: "https://api.example.com",
      token: TOKEN,
      workspace: "acme",
      fetch: fetchFn,
      sleep: async (ms) => void waits.push(ms),
      log: () => {},
    });
    assert.equal((await client.get("/api/v2/users/me/")).id, ME.id);
    assert.deepEqual(waits, [1000]);
    await assert.rejects(
      client.request("POST", client.ws("projects/"), { body: {} }),
      (e) => e instanceof PlaneError && e.status === 502,
    );
    assert.equal(posts, 1);
  });

  it("formats problem+json errors without leaking the token", async () => {
    const { fetchFn } = fakeFetch({
      [`POST ${WS}/projects/`]: () => ({
        status: 400,
        body: {
          type: "invalid_request",
          code: "invalid_request",
          detail: "bad",
          errors: [{ field: "name", message: "required" }],
        },
      }),
    });
    const client = new PlaneClient({ apiUrl: "https://api.example.com", token: TOKEN, workspace: "acme", fetch: fetchFn });
    await assert.rejects(client.request("POST", client.ws("projects/"), { body: {} }), (e) => {
      assert.ok(e instanceof PlaneError);
      assert.match(e.message, /invalid_request \| bad \| name: required/);
      assert.ok(!e.message.includes(TOKEN));
      return true;
    });
  });
});

describe("work item payloads", () => {
  it("uses Plane's human-readable write fields and resolves me", async () => {
    const { fetchFn } = fakeFetch({ "GET /api/v2/users/me/": () => ({ body: ME }) });
    const r = new Resolver(
      new PlaneClient({ apiUrl: "https://api.example.com", token: TOKEN, workspace: "acme", fetch: fetchFn }),
    );
    const body = await workItemBody(
      {
        name: "T",
        description: "hi",
        state: "In Progress",
        label: ["bug", "ui"],
        assignee: ["me", "x@example.com"],
        parent: "eng-1",
        due: "2026-02-01",
      },
      r,
    );
    assert.deepEqual(body, {
      name: "T",
      description_html: "<p>hi</p>",
      state: "In Progress",
      parent: "ENG-1",
      target_date: "2026-02-01",
      labels: ["bug", "ui"],
      assignees: ["me@example.com", "x@example.com"],
    });
  });

  it("refuses mixed ids and names", async () => {
    const r = new Resolver(new PlaneClient({ apiUrl: "https://api.example.com", token: TOKEN, workspace: "acme" }));
    await assert.rejects(workItemBody({ label: [PROJECT.id, "bug"] }, r), /either ids or names/);
  });
});

describe("commands", () => {
  const baseRoutes = {
    [`GET ${WS}/projects/`]: () => list([PROJECT]),
    [`GET ${WS}/work-items/ENG-7/`]: () => ({ body: ITEM }),
    [`GET ${WS}/projects/${PROJECT.id}/cycles/`]: () =>
      list([
        { id: "c-old", name: "Sprint 1", start_date: "2020-01-01T00:00:00Z", end_date: "2020-01-14T00:00:00Z" },
        { id: "c-new", name: "Sprint 9", start_date: null, end_date: null },
      ]),
    [`GET ${WS}/projects/${PROJECT.id}/states/`]: () => list([{ id: "s1", name: "Todo", group: "unstarted" }]),
  };

  it("--help and --version work without credentials", async () => {
    const { fetchFn, calls } = fakeFetch({});
    assert.match((await run(["--help"], fetchFn)).out, /items create <project>/);
    assert.equal((await run(["--version"], fetchFn)).out, VERSION);
    assert.match((await run(["items", "create", "--help"], fetchFn)).out, /--allow-ended/);
    assert.equal(calls.length, 0);
  });

  it("lists work items with names resolved to ids", async () => {
    const { fetchFn, calls } = fakeFetch({
      ...baseRoutes,
      [`GET ${WS}/projects/${PROJECT.id}/work-items/`]: () => list([{ ...ITEM, state: { name: "Todo" }, priority: "high" }]),
    });
    const res = await run(["items", "list", "eng", "--state", "todo"], fetchFn);
    assert.equal(res.code, 0, res.err);
    assert.match(res.out, /ENG-7\s+Todo\s+high/);
    const listCall = calls.find((c) => c.url.pathname.endsWith("/work-items/"));
    assert.equal(listCall?.url.searchParams.get("state_id"), "s1");
  });

  it("--dry-run sends no writes", async () => {
    const { fetchFn, calls } = fakeFetch(baseRoutes);
    const res = await run(["items", "create", "ENG", "--name", "New", "--cycle", "Sprint 9", "--dry-run"], fetchFn);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[dry-run\] create work item in ENG/);
    assert.match(res.err, /\[dry-run\] add to cycle Sprint 9/);
    assert.ok(calls.every((c) => c.method === "GET"));
  });

  it("refuses to add to an ended cycle unless --allow-ended, then clears and restores its dates", async () => {
    const { fetchFn, calls } = fakeFetch({
      ...baseRoutes,
      [`PATCH ${WS}/projects/${PROJECT.id}/cycles/c-old/`]: () => ({ body: {} }),
      [`POST ${WS}/projects/${PROJECT.id}/cycles/c-old/work-items/`]: () => ({ body: { added: [ITEM.id], removed: [] } }),
    });
    const refused = await run(["cycles", "add-items", "ENG", "Sprint 1", "ENG-7"], fetchFn);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /ended on 2020-01-14.*--allow-ended/);
    assert.ok(calls.every((c) => c.method === "GET"));

    const ok = await run(["cycles", "add-items", "ENG", "Sprint 1", "ENG-7", "--allow-ended"], fetchFn);
    assert.equal(ok.code, 0, ok.err);
    const writes = calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.body]);
    assert.deepEqual(writes, [
      ["PATCH", { start_date: null, end_date: null }],
      ["POST", { add: [ITEM.id] }],
      ["PATCH", { start_date: "2020-01-01T00:00:00Z", end_date: "2020-01-14T00:00:00Z" }],
    ]);
  });

  it("deletes only with --yes", async () => {
    const { fetchFn, calls } = fakeFetch({
      ...baseRoutes,
      [`DELETE ${WS}/projects/${PROJECT.id}/work-items/${ITEM.id}/`]: () => ({ status: 204 }),
    });
    assert.equal((await run(["items", "delete", "ENG-7"], fetchFn)).code, 2);
    assert.ok(calls.every((c) => c.method === "GET"));
    assert.equal((await run(["items", "delete", "ENG-7", "--yes"], fetchFn)).code, 0);
    assert.ok(calls.some((c) => c.method === "DELETE"));
  });

  it("skips creating a project whose identifier exists", async () => {
    const { fetchFn, calls } = fakeFetch(baseRoutes);
    const res = await run(["projects", "create", "--name", "Engineering", "--identifier", "eng"], fetchFn);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /already exists/);
    assert.ok(calls.every((c) => c.method === "GET"));
  });

  it("reports usage errors with exit code 2 and API errors with 1", async () => {
    const { fetchFn } = fakeFetch(baseRoutes);
    assert.equal((await run(["items", "get"], fetchFn)).code, 2);
    assert.equal((await run(["items", "get", "nope"], fetchFn)).code, 2);
    const missing = await run(["items", "get", "ENG-404"], fetchFn);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /HTTP 404/);
  });
});

// @ts-check
// The agent workflow against an in-memory Plane: queue ranking, race-safe claims, done/release, plans.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  activeClaim,
  ago,
  describeBody,
  htmlToText,
  linkTitle,
  MARKER_SOURCE,
  main,
  PLAN_SOURCE,
  PlaneClient,
  parsePlan,
  parseTokens,
  readyQueue,
  slug,
  taskMarkdown,
  workOrder,
} from "../skills/plane/scripts/plane.mjs";

const WS = "/api/v2/workspaces/acme";
const PID = "11111111-1111-4111-8111-111111111111";
const ME = { id: "33333333-3333-4333-8333-333333333333", email: "me@example.com", display_name: "me" };
const OTHER = "44444444-4444-4444-8444-444444444444";

/**
 * A small in-memory Plane v2: enough of projects, states, labels, work items, comments, dependencies,
 * links, cycles and bulk-create for the agent commands.
 */
function fakePlane() {
  let clock = Date.parse("2026-12-01T10:00:00Z");
  const tick = () => {
    clock += 1000;
    return new Date(clock).toISOString().replace("Z", "123Z");
  };
  let seq = 0;
  let uid = 0;
  const id = (/** @type {string} */ prefix) => `${prefix}-${++uid}`;
  const db = {
    states: [
      { id: "s-backlog", name: "Backlog", group: "backlog", sequence: 1000 },
      { id: "s-review", name: "In Review", group: "started", sequence: 3500 },
      { id: "s-todo", name: "Todo", group: "unstarted", sequence: 2000 },
      { id: "s-doing", name: "In Progress", group: "started", sequence: 3000 },
      { id: "s-done", name: "Done", group: "completed", sequence: 4000 },
      { id: "s-cancel", name: "Cancelled", group: "cancelled", sequence: 5000 },
    ],
    labels: [
      { id: "l-agent", name: "agent" },
      { id: "l-blocked", name: "blocked" },
    ],
    cycles: /** @type {any[]} */ ([{ id: "c-1", name: "Sprint 1", start_date: null, end_date: null }]),
    modules: /** @type {any[]} */ ([{ id: "m-1", name: "Auth" }]),
    /** @type {any[]} */
    items: [],
    /** @type {any[]} */
    comments: [],
    /** @type {Record<string, Record<string, string[]>>} */
    deps: {},
    /** @type {any[]} */
    links: [],
    /** @type {Array<{method: string, path: string, query: URLSearchParams, body: any}>} */
    calls: [],
    /** Called before a comment is stored; lets a test slip a competing claim in first. */
    beforeComment: /** @type {null | ((body: any) => void)} */ (null),
    /** When true, the work item list ignores external_id/external_source (a server without that filter). */
    ignoreExternalFilter: false,
    /** Called when the CLI sleeps (the claim settle wait, retries). */
    onSleep: /** @type {null | ((ms: number) => void)} */ (null),
    /** Called on every request before it is handled. */
    onRequest: /** @type {null | ((method: string, path: string) => void)} */ (null),
    /** When true, work item PATCHes fail with HTTP 500. */
    failPatch: false,
  };

  /** @param {Record<string, any>} fields @returns {any} */
  const addItem = (fields) => {
    /** @type {any} */
    const item = {
      id: id("wi"),
      sequence_id: ++seq,
      project_id: PID,
      priority: "none",
      state_id: "s-todo",
      label_ids: [],
      assignee_ids: [],
      module_ids: [],
      parent_id: null,
      cycle_id: null,
      target_date: null,
      is_draft: false,
      archived_at: null,
      external_id: null,
      external_source: null,
      description_html: "",
      created_at: tick(),
      updated_at: new Date(clock).toISOString(),
      ...fields,
    };
    item.identifier = `ENG-${item.sequence_id}`;
    db.items.push(item);
    return item;
  };

  /** Applies Plane's human-readable write fields. @param {any} item @param {any} body */
  const applyWrite = (item, body) => {
    const b = { ...body };
    if ("state" in b) {
      const s = db.states.find((x) => x.name.toLowerCase() === String(b.state).toLowerCase());
      if (!s) throw Object.assign(new Error("bad state"), { status: 400 });
      b.state_id = s.id;
      delete b.state;
    }
    if ("labels" in b) {
      b.label_ids = b.labels.map((/** @type {string} */ n) => {
        const l = db.labels.find((x) => x.name === n);
        if (!l) throw Object.assign(new Error(`no label ${n}`), { status: 400 });
        return l.id;
      });
      delete b.labels;
    }
    if ("assignees" in b) {
      b.assignee_ids = b.assignees.map((/** @type {string} */ e) => (e === ME.email ? ME.id : OTHER));
      delete b.assignees;
    }
    if ("parent" in b) {
      b.parent_id = db.items.find((x) => x.identifier === b.parent)?.id ?? null;
      delete b.parent;
    }
    Object.assign(item, b, { updated_at: tick() });
    return item;
  };

  /** @param {any} item @param {URLSearchParams} q */
  const view = (item, q) => {
    const expand = (q.get("expand") ?? "").split(",");
    const out = { ...item };
    if (expand.includes("state")) out.state = db.states.find((s) => s.id === item.state_id);
    if (expand.includes("assignees")) {
      out.assignees = item.assignee_ids.map((/** @type {string} */ a) =>
        a === ME.id ? ME : { id: a, display_name: "other", email: "o@example.com" },
      );
    }
    if (expand.includes("labels")) out.labels = db.labels.filter((l) => item.label_ids.includes(l.id));
    if (expand.includes("cycle")) out.cycle = db.cycles.find((c) => c.id === item.cycle_id) ?? null;
    if (expand.includes("modules")) out.modules = db.modules.filter((m) => item.module_ids.includes(m.id));
    if (expand.includes("parent") && item.parent_id) {
      const parent = db.items.find((i) => i.id === item.parent_id);
      out.parent = { id: parent.id, name: parent.name, sequence_id: parent.sequence_id };
    }
    return out;
  };

  /** @param {any[]} data @param {URLSearchParams} q */
  const page = (data, q) => {
    const per = Number(q.get("per_page") ?? 50);
    const offset = Number(q.get("offset") ?? 0);
    const slice = data.slice(offset, offset + per);
    const next = offset + per < data.length ? offset + per : null;
    return { data: slice, next, previous: null, total_count: data.length, pagination: { style: "offset" } };
  };

  /**
   * @param {string} method
   * @param {string} path
   * @param {URLSearchParams} q
   * @param {any} body
   * @returns {{status?: number, body?: any, headers?: Record<string, string>}}
   */
  const handle = (method, path, q, body) => {
    if (path === "/api/v2/users/me/") return { body: ME };
    if (path === `${WS}/projects/`) return { body: page([{ id: PID, identifier: "ENG", name: "Engineering" }], q) };
    const m1 = new RegExp(`^${WS}/projects/${PID}/(states|labels|cycles|modules)/$`).exec(path);
    if (m1) {
      return { body: page(db[/** @type {"states" | "labels" | "cycles" | "modules"} */ (m1[1])], q) };
    }
    const m2 = new RegExp(`^${WS}/work-items/(ENG-\\d+)/$`).exec(path);
    if (m2) {
      const item = db.items.find((i) => i.identifier === m2[1]);
      return item ? { body: view(item, q) } : { status: 404, body: { code: "not_found", detail: "no such work item" } };
    }
    const base = `${WS}/projects/${PID}/work-items/`;
    if (path === base && method === "GET") {
      let rows = db.items.filter((i) => (q.get("archived") === "only" ? i.archived_at : !i.archived_at));
      const groups = q.get("state_group__in")?.split(",") ?? (q.get("state_group") ? [String(q.get("state_group"))] : null);
      if (groups) rows = rows.filter((i) => groups.includes(db.states.find((s) => s.id === i.state_id)?.group ?? ""));
      if (!db.ignoreExternalFilter) {
        for (const key of ["external_source", "external_id"]) {
          const v = q.get(key);
          if (v !== null) rows = rows.filter((i) => i[key] === v);
        }
      }
      return {
        body: page(
          rows.map((i) => view(i, q)),
          q,
        ),
      };
    }
    if (path === base && method === "POST") return { status: 201, body: applyWrite(addItem({}), body) };
    if (path === `${base}bulk-create/` && method === "POST") {
      const results = body.items.map((/** @type {any} */ row, /** @type {number} */ index) => ({
        index,
        result: "created",
        id: applyWrite(addItem({}), row).id,
      }));
      return { body: { results, succeeded: results.length, failed: 0 } };
    }
    const m3 = new RegExp(`^${base}([^/]+)/(comments|dependencies|links)/(?:([^/]+)/)?$`).exec(path);
    if (m3) {
      const [, itemId, kind, sub] = m3;
      if (kind === "comments") {
        if (method === "GET") {
          let rows = db.comments.filter((c) => c.work_item_id === itemId);
          const source = q.get("external_source");
          if (source !== null) rows = rows.filter((c) => c.external_source === source);
          return { body: page(rows, q) };
        }
        if (method === "POST") {
          db.beforeComment?.(body);
          const c = { id: id("cm"), work_item_id: itemId, actor_id: ME.id, created_at: tick(), ...body };
          db.comments.push(c);
          return { status: 201, body: c };
        }
        if (method === "DELETE") {
          db.comments = db.comments.filter((c) => c.id !== sub);
          return { status: 204 };
        }
      }
      if (kind === "dependencies") {
        db.deps[itemId] ??= { blocked_by: [], blocking: [] };
        if (method === "POST") {
          const list = db.deps[itemId][body.relation_type];
          for (const other of body.work_item_ids) if (!list.includes(other)) list.push(other);
          return { status: 201, body: db.deps[itemId] };
        }
        return { body: db.deps[itemId] };
      }
      if (kind === "links") {
        if (method === "GET")
          return {
            body: page(
              db.links.filter((l) => l.work_item_id === itemId),
              q,
            ),
          };
        if (method === "DELETE") {
          db.links = db.links.filter((l) => l.id !== sub);
          return { status: 204 };
        }
        const link = { id: id("ln"), work_item_id: itemId, ...body };
        db.links.push(link);
        return { status: 201, body: link };
      }
    }
    const m4 = new RegExp(`^${base}([^/]+)/$`).exec(path);
    if (m4) {
      const item = db.items.find((i) => i.id === m4[1]);
      if (!item) return { status: 404, body: { code: "not_found", detail: "gone" } };
      if (method === "PATCH" && db.failPatch) return { status: 500, body: { code: "server_error", detail: "boom" } };
      if (method === "PATCH") return { body: applyWrite(item, body) };
      return { body: view(item, q) };
    }
    const cyclePatch = new RegExp(`^${WS}/projects/${PID}/cycles/([^/]+)/$`).exec(path);
    if (cyclePatch && method === "PATCH") {
      const cycle = db.cycles.find((c) => c.id === cyclePatch[1]);
      Object.assign(cycle, body);
      return { body: cycle };
    }
    const m5 = new RegExp(`^${WS}/projects/${PID}/(cycles|modules)/([^/]+)/work-items/$`).exec(path);
    if (m5) {
      const field = m5[1] === "cycles" ? "cycle_id" : "module_ids";
      for (const wid of body.add ?? []) {
        const item = db.items.find((i) => i.id === wid);
        if (item && field === "cycle_id") item.cycle_id = m5[2];
        else if (item) item.module_ids = [...item.module_ids, m5[2]];
      }
      return { body: { added: body.add ?? [], removed: [] } };
    }
    return { status: 404, body: { code: "not_found", detail: `no route ${method} ${path}` } };
  };

  /** @type {typeof fetch} */
  const fetchFn = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    db.calls.push({ method, path: url.pathname, query: url.searchParams, body });
    db.onRequest?.(method, url.pathname);
    let res;
    try {
      res = handle(method, url.pathname, url.searchParams, body);
    } catch (e) {
      res = { status: /** @type {any} */ (e).status ?? 500, body: { code: "invalid_request", detail: String(e) } };
    }
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: res.headers,
    });
  };

  /** @param {string[]} argv @param {Record<string, string>} [env] */
  const run = async (argv, env = {}) => {
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const code = await main(argv, {
      env: { PLANE_API_KEY: "k", PLANE_WORKSPACE_SLUG: "acme", PLANE_ENV_FILE: "/nonexistent/.env", ...env },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      fetch: fetchFn,
      sleep: async (ms) => db.onSleep?.(ms),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  const writes = () => db.calls.filter((c) => c.method !== "GET");
  return { db, addItem, run, writes, tick };
}

describe("agent queue", () => {
  it("ranks ready work items and skips blocked, parent, draft and other people's items", async () => {
    const p = fakePlane();
    const low = p.addItem({ name: "low", priority: "low" });
    p.addItem({ name: "theirs", priority: "urgent", assignee_ids: [OTHER] });
    const high = p.addItem({ name: "high", priority: "high", target_date: "2026-12-20" });
    const highSooner = p.addItem({ name: "high sooner", priority: "high", target_date: "2026-12-10" });
    const blocker = p.addItem({ name: "blocker", priority: "medium", state_id: "s-backlog" });
    const blocked = p.addItem({ name: "blocked", priority: "urgent" });
    p.db.deps[blocked.id] = { blocked_by: [blocker.id], blocking: [] };
    const epic = p.addItem({ name: "epic", priority: "urgent" });
    const child = p.addItem({ name: "child", priority: "medium", parent_id: epic.id });
    p.addItem({ name: "draft", priority: "urgent", is_draft: true });
    p.addItem({ name: "doing", priority: "urgent", state_id: "s-doing" });

    const res = await p.run(["agent", "next", "ENG", "--count", "5", "--json"]);
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(
      JSON.parse(res.out).map((/** @type {any} */ i) => i.name),
      ["high sooner", "high", "child", "low"],
    );
    assert.match(res.err, new RegExp(`\\[skip\\] ${blocked.identifier} is blocked by ${blocker.identifier}`));
    assert.ok(p.writes().length === 0, "listing writes nothing");
    assert.ok(high && highSooner && low && child);
  });

  it("exits 3 with a hint when the ready work waits in backlog", async () => {
    const p = fakePlane();
    p.addItem({ name: "later", state_id: "s-backlog" });
    const res = await p.run(["agent", "next", "ENG"]);
    assert.equal(res.code, 3);
    assert.match(res.err, /nothing to do: no ready work item in ENG; 1 matching .*--state-group backlog,unstarted/);
    assert.equal((await p.run(["agent", "next", "ENG", "--state-group", "backlog,unstarted", "--json"])).code, 0);
  });

  it("filters by label and lets --any include other people's work", async () => {
    const p = fakePlane();
    p.addItem({ name: "plain", priority: "urgent" });
    p.addItem({ name: "tagged", priority: "low", label_ids: ["l-agent"] });
    p.addItem({ name: "tagged theirs", priority: "high", label_ids: ["l-agent"], assignee_ids: [OTHER] });
    const mine = await p.run(["agent", "next", "ENG", "--label", "agent", "--count", "5", "--json"]);
    assert.deepEqual(
      JSON.parse(mine.out).map((/** @type {any} */ i) => i.name),
      ["tagged"],
    );
    const any = await p.run(["agent", "next", "ENG", "--label", "agent", "--any", "--count", "5", "--json"]);
    assert.deepEqual(
      JSON.parse(any.out).map((/** @type {any} */ i) => i.name),
      ["tagged theirs", "tagged"],
    );
  });
});

describe("agent claims", () => {
  it("claims the top work item: a tagged comment, a started state, the token's user assigned", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "Fix login", priority: "high", description_html: "<p>Steps: open /login</p>" });
    const res = await p.run(["agent", "next", "ENG", "--claim", "--agent", "claude-1"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.out, /ENG-1\s+Fix login/);
    assert.match(res.out, /Steps: open \/login/);
    assert.match(res.out, /claude-1/);
    assert.equal(item.state_id, "s-doing", "the first started state in workflow order");
    assert.deepEqual(item.assignee_ids, [ME.id]);
    const [claim] = p.db.comments;
    assert.equal(claim.external_source, MARKER_SOURCE);
    assert.match(claim.external_id, /^claim:[0-9a-f]{8}:claude-1$/);
    assert.match(claim.comment_html, /<strong>claude-1<\/strong> is working on this/);
  });

  it("loses a race gracefully: withdraws its claim and takes the next work item", async () => {
    const p = fakePlane();
    const first = p.addItem({ name: "first", priority: "urgent" });
    const second = p.addItem({ name: "second", priority: "low" });
    let raced = false;
    p.db.beforeComment = (body) => {
      if (raced || !String(body.external_id).startsWith("claim:")) return;
      raced = true; // another agent's claim lands first
      p.db.comments.push({
        id: "cm-rival",
        work_item_id: first.id,
        external_source: MARKER_SOURCE,
        external_id: "claim:deadbeef:claude-2",
        comment_html: "<p>rival</p>",
        created_at: p.tick(),
      });
    };
    const res = await p.run(["agent", "next", "ENG", "--claim", "--agent", "claude-1", "--json"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[skip\] ENG-1 was claimed by claude-2 first/);
    assert.equal(JSON.parse(res.out).identifier, second.identifier);
    assert.equal(first.state_id, "s-todo", "the lost work item is untouched");
    const onFirst = p.db.comments.filter((c) => c.work_item_id === first.id).map((c) => c.external_id);
    assert.deepEqual(onFirst, ["claim:deadbeef:claude-2"], "the losing claim was withdrawn");
    assert.equal(second.state_id, "s-doing");
  });

  it("refuses another agent's claim unless --force, and re-claiming your own is a no-op", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    assert.equal((await p.run(["agent", "claim", item.identifier, "--agent", "a"])).code, 0);
    const taken = await p.run(["agent", "claim", item.identifier, "--agent", "b"]);
    assert.equal(taken.code, 3);
    assert.match(taken.err, /claimed by a since 2026-12-01; pass --force/);
    const before = p.db.comments.length;
    assert.equal((await p.run(["agent", "claim", item.identifier, "--agent", "a"])).code, 0);
    assert.equal(p.db.comments.length, before, "no second claim comment");
    // Mid-claim (claim comment posted, work item not started yet) the same name is not trusted.
    item.state_id = "s-todo";
    assert.equal((await p.run(["agent", "claim", item.identifier, "--agent", "a"])).code, 3);
    item.state_id = "s-doing";
    const forced = await p.run(["agent", "claim", item.identifier, "--agent", "b", "--force"]);
    assert.equal(forced.code, 0, forced.err);
    assert.equal(activeClaim(p.db.comments)?.agent, "b");
    assert.match(p.db.comments.at(-2)?.comment_html, /took this work item over from <strong>a<\/strong>/);
  });

  it("refuses a closed work item", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x", state_id: "s-done" });
    const res = await p.run(["agent", "claim", item.identifier]);
    assert.equal(res.code, 3);
    assert.match(res.err, /already completed/);
  });

  it("--dry-run claims nothing", async () => {
    const p = fakePlane();
    p.addItem({ name: "x" });
    const res = await p.run(["agent", "next", "ENG", "--claim", "--dry-run"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[dry-run\] claim comment on ENG-1/);
    assert.match(res.err, /\[dry-run\] move ENG-1 to In Progress/);
    assert.equal(p.writes().length, 0);
  });
});

describe("agent reporting", () => {
  it("done: links the pull request once, moves to a completed state, ends the claim", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    await p.run(["agent", "claim", item.identifier, "--agent", "claude-1"]);
    const pr = "https://github.com/acme/web/pull/42";
    const res = await p.run(["agent", "done", item.identifier, "--agent", "claude-1", "--text", "Fixed it.", "--link", pr]);
    assert.equal(res.code, 0, res.err);
    assert.equal(item.state_id, "s-done");
    assert.deepEqual(
      p.db.links.map((l) => [l.url, l.title]),
      [[pr, "web PR #42"]],
    );
    const done = p.db.comments.at(-1);
    assert.match(done.external_id, /^done:/);
    assert.match(done.comment_html, /moved it to <strong>Done<\/strong>.*Fixed it\..*web PR #42/s);
    assert.equal(activeClaim(p.db.comments), null);
    await p.run(["agent", "done", item.identifier, "--link", pr, "--state", "In Review"]);
    assert.equal(p.db.links.length, 1, "an attached URL is not attached twice");
    assert.equal(item.state_id, "s-review");
  });

  it("release: to backlog (out of the queue), labels added (not replaced), reason posted", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x", label_ids: ["l-agent"] });
    await p.run(["agent", "claim", item.identifier]);
    const res = await p.run([
      "agent",
      "release",
      item.identifier,
      "--label",
      "blocked",
      "--unassign",
      "--text",
      "Needs an API key.",
    ]);
    assert.equal(res.code, 0, res.err);
    assert.equal(item.state_id, "s-backlog");
    assert.deepEqual(item.label_ids, ["l-agent", "l-blocked"]);
    assert.deepEqual(item.assignee_ids, []);
    assert.match(
      p.db.comments.at(-1)?.comment_html,
      /released this work item back to <strong>Backlog<\/strong>.*Needs an API key/s,
    );
    assert.equal(activeClaim(p.db.comments), null);
    assert.equal((await p.run(["agent", "release", item.identifier])).code, 2, "a release needs a reason");
    // A `while agent next --claim` loop does not take the released work item straight back.
    assert.equal((await p.run(["agent", "next", "ENG", "--label", "agent", "--claim"])).code, 3);
    await p.run(["agent", "claim", item.identifier]);
    await p.run(["agent", "release", item.identifier, "--state", "Todo", "--text", "Someone else, please."]);
    assert.equal(item.state_id, "s-todo", "--state Todo puts it back in the queue");
  });

  it("log posts a tagged progress note", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    assert.equal((await p.run(["agent", "log", item.identifier, "--text", "Tests pass."], { PLANE_AGENT_NAME: "bot" })).code, 0);
    const [c] = p.db.comments;
    assert.match(c.external_id, /^log:[0-9a-f]{8}:bot$/);
    assert.match(c.comment_html, /<strong>bot<\/strong> posted an update:<\/p><p>Tests pass\.<\/p>/);
  });

  it("status: counts, work in progress with stale flags, and what is up next", async () => {
    const p = fakePlane();
    p.addItem({ name: "doing", state_id: "s-doing", assignee_ids: [ME.id], updated_at: "2020-01-01T00:00:00Z" });
    p.addItem({ name: "ready", priority: "high" });
    p.addItem({ name: "done", state_id: "s-done" });
    const res = await p.run(["agent", "status", "ENG"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.out, /backlog 0 · unstarted 1 · started 1 · completed 1 · cancelled 0/);
    assert.match(res.out, /ENG-1\s+In Progress\s+me\s+\d+d stale\s+doing/);
    assert.match(res.out, /Up next \(1\)\n.*\nENG-2\s+high/);
  });
});

describe("agent plan", () => {
  const PLAN = {
    id: "auth-v2",
    parent: { name: "Auth v2", description: "Replace sessions with tokens." },
    labels: ["agent"],
    cycle: "Sprint 1",
    module: "Auth",
    items: [
      { key: "schema", name: "Add the tokens table", priority: "high" },
      { key: "api", name: "Token endpoints", depends_on: ["schema"] },
      { name: "Docs", depends_on: ["api", "schema"], state: "Backlog" },
    ],
  };

  /** @param {unknown} plan */
  const planFile = (plan) => {
    const file = join(mkdtempSync(join(tmpdir(), "plan-")), "auth.json");
    writeFileSync(file, JSON.stringify(plan));
    return file;
  };

  it("creates the parent, the work items (ready by default) and their dependencies; re-runs create nothing", async () => {
    const p = fakePlane();
    const file = planFile(PLAN);
    const res = await p.run(["agent", "plan", "ENG", "--file", file]);
    assert.equal(res.code, 0, res.err);
    const [parent, schema, api, docs] = p.db.items;
    assert.equal(parent.name, "Auth v2");
    assert.equal(parent.external_id, "auth-v2:_parent");
    assert.deepEqual(
      [schema, api, docs].map((i) => [i.name, i.parent_id, i.state_id, i.label_ids, i.external_source, i.external_id]),
      [
        ["Add the tokens table", parent.id, "s-todo", ["l-agent"], PLAN_SOURCE, "auth-v2:schema"],
        ["Token endpoints", parent.id, "s-todo", ["l-agent"], PLAN_SOURCE, "auth-v2:api"],
        ["Docs", parent.id, "s-backlog", ["l-agent"], PLAN_SOURCE, "auth-v2:docs"],
      ],
    );
    assert.deepEqual(p.db.deps[api.id].blocked_by, [schema.id]);
    assert.deepEqual(p.db.deps[docs.id].blocked_by, [api.id, schema.id]);
    assert.ok([schema, api, docs].every((i) => i.cycle_id === "c-1" && i.module_ids.includes("m-1")));
    assert.equal(p.db.calls.filter((c) => c.path.endsWith("/bulk-create/")).length, 1, "one bulk request");
    assert.match(res.out, /plan auth-v2 in ENG under ENG-1: 3 new, 0 existing/);

    const again = await p.run(["agent", "plan", "ENG", "--file", file, "--json"]);
    assert.equal(again.code, 0, again.err);
    assert.equal(p.db.items.length, 4, "nothing duplicated");
    assert.deepEqual(
      JSON.parse(again.out).items.map((/** @type {any} */ r) => r.status),
      ["exists", "exists", "exists"],
    );

    const next = await p.run(["agent", "next", "ENG", "--label", "agent", "--count", "5", "--json"]);
    assert.deepEqual(
      JSON.parse(next.out).map((/** @type {any} */ i) => i.name),
      ["Add the tokens table"],
      "only the unblocked step is ready; the parent is not",
    );
  });

  it("validates the whole plan before writing anything", async () => {
    const p = fakePlane();
    const cyclic = planFile({
      id: "x",
      items: [
        { key: "a", name: "A", depends_on: ["b"] },
        { key: "b", name: "B", depends_on: ["a"] },
      ],
    });
    const res = await p.run(["agent", "plan", "ENG", "--file", cyclic]);
    assert.equal(res.code, 2);
    assert.match(res.err, /dependency cycle: a -> b -> a/);
    const badLabel = planFile({ id: "x", labels: ["nope"], items: [{ name: "A" }] });
    const res2 = await p.run(["agent", "plan", "ENG", "--file", badLabel]);
    assert.equal(res2.code, 2);
    assert.match(res2.err, /no label "nope"/);
    assert.equal(p.writes().length, 0);
  });

  it("--dry-run prints the writes and sends none", async () => {
    const p = fakePlane();
    const res = await p.run(["agent", "plan", "ENG", "--file", planFile(PLAN), "--dry-run"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[dry-run\] create the parent Auth v2/);
    assert.match(res.err, /\[dry-run\] create 3 work item\(s\) in ENG/);
    assert.match(res.err, /\[dry-run\] <api> blocked by <schema>/);
    assert.match(res.out, /would create/);
    assert.equal(p.writes().length, 0);
  });
});

describe("plans, claims and helpers", () => {
  it("parsePlan normalizes keys and references", () => {
    const plan = parsePlan([{ name: "Set up CI!" }, { name: "Ship", depends_on: ["Set up CI!", "eng-4"] }], "my plan");
    assert.equal(plan.id, "my-plan");
    assert.deepEqual(
      plan.items.map((i) => [i.key, i.depends_on]),
      [
        ["set-up-ci", []],
        ["ship", ["set-up-ci", "ENG-4"]],
      ],
    );
    assert.throws(() => parsePlan({ items: [] }, "x"), /non-empty items/);
    assert.throws(() => parsePlan([{ name: "A" }, { name: "a" }], "x"), /two items have the key "a"/);
    assert.throws(() => parsePlan([{ name: "A", depends_on: ["zzz"] }], "x"), /neither a key in the plan/);
    assert.throws(() => parsePlan([{ name: "A", priority: "asap" }], "x"), /priority must be one of/);
    assert.throws(() => parsePlan([{ name: "A", due: "soon" }], "x"), /due must be YYYY-MM-DD/);
    assert.throws(() => parsePlan({ parent: "nope", items: [{ name: "A" }] }, "x"), /"parent" must be/);
  });

  it("activeClaim: the first claim after the latest release wins, by microsecond order", () => {
    const c = (/** @type {string} */ externalId, /** @type {string} */ at, id = at) => ({
      id,
      external_source: MARKER_SOURCE,
      external_id: externalId,
      created_at: at,
    });
    assert.equal(activeClaim([]), null);
    const claims = [c("claim:2:b", "2026-01-01T00:00:00.000002Z"), c("claim:1:a", "2026-01-01T00:00:00.000001Z")];
    assert.equal(activeClaim(claims)?.agent, "a");
    assert.equal(activeClaim([...claims, c("done:3:a", "2026-01-01T00:00:01Z")]), null);
    assert.equal(
      activeClaim([...claims, c("release:3:a", "2026-01-01T00:00:01Z"), c("claim:4:c:with:colons", "2026-01-01T00:00:02Z")])
        ?.agent,
      "c:with:colons",
    );
    assert.equal(activeClaim([{ ...c("claim:1:a", "2026-01-01T00:00:00Z"), external_source: "github" }]), null);
  });

  it("readyQueue puts urgent before dated before old", () => {
    const f = { groups: ["unstarted"], meId: ME.id };
    const s = { group: "unstarted" };
    const q = readyQueue(
      [
        { id: "1", sequence_id: 1, priority: "none", state: s },
        { id: "2", sequence_id: 2, priority: "urgent", state: s },
        { id: "3", sequence_id: 3, priority: "medium", state: s, target_date: "2026-01-02" },
        { id: "4", sequence_id: 4, priority: "medium", state: s },
        { id: "5", sequence_id: 5, priority: "medium", state: s, target_date: "2026-01-01" },
      ],
      f,
    );
    assert.deepEqual(
      q.map((i) => i.id),
      ["2", "5", "3", "4", "1"],
    );
  });

  it("small helpers", () => {
    assert.equal(linkTitle("https://github.com/acme/web/pull/7/files"), "web PR #7");
    assert.equal(linkTitle("https://gitlab.com/acme/api/-/merge_requests/3"), "api MR !3");
    assert.equal(linkTitle("https://example.com"), undefined);
    assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-01T00:30:00Z")), "30m");
    assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-03T12:00:00Z")), "3d");
    assert.equal(slug("  Héllo, World_2 "), "hello-world-2");
    assert.equal(htmlToText("<p>a &#8212; b &#x2713;</p>"), "a — b ✓");
    assert.equal(
      describeBody("<html><head><style>x{}</style></head><body><h1>502 Bad Gateway</h1></body></html>"),
      "502 Bad Gateway",
    );
    assert.throws(
      () => parseTokens(["--g", "started,nope"], { g: { type: "list", desc: "", choices: ["started"] } }),
      /must be one of: started \(got nope\)/,
    );
  });
});

describe("fixed behaviors", () => {
  it("items list sends multi-value filters as __in and comments come oldest first", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x", priority: "high" });
    await p.run(["items", "list", "ENG", "--state-group", "unstarted,started", "--priority", "high,urgent"]);
    const list = p.db.calls.find((c) => c.path.endsWith("/work-items/") && c.method === "GET");
    assert.equal(list?.query.get("state_group__in"), "unstarted,started");
    assert.equal(list?.query.get("priority__in"), "high,urgent");
    await p.run(["comments", "list", item.identifier]);
    const comments = p.db.calls.find((c) => c.path.endsWith("/comments/"));
    assert.equal(comments?.query.get("order_by"), "created_at");
  });

  it("items create --external-id checks the match instead of trusting the first row", async () => {
    const p = fakePlane();
    p.addItem({ name: "unrelated" });
    p.db.ignoreExternalFilter = true; // a server that ignores the filter returns every work item
    const res = await p.run(["items", "create", "ENG", "--name", "New", "--external-source", "github", "--external-id", "9"]);
    assert.equal(res.code, 0, res.err);
    assert.equal(p.db.items.length, 2, "created, not skipped");
    const again = await p.run(["items", "create", "ENG", "--name", "New", "--external-source", "github", "--external-id", "9"]);
    assert.match(again.err, /ENG-2 already exists for github:9/);
    assert.equal(p.db.items.length, 2);
  });

  it("deps add/list and links add/remove", async () => {
    const p = fakePlane();
    const a = p.addItem({ name: "a" });
    const b = p.addItem({ name: "b", state_id: "s-doing" });
    assert.equal((await p.run(["deps", "add", a.identifier, "--blocked-by", b.identifier])).code, 0);
    assert.deepEqual(p.db.deps[a.id].blocked_by, [b.id]);
    const listed = await p.run(["deps", "list", a.identifier]);
    assert.match(listed.out, /blocked_by: ENG-2 \(In Progress\)/);
    assert.equal((await p.run(["deps", "add", a.identifier, "--blocked-by", a.identifier])).code, 2);
    assert.equal((await p.run(["links", "add", a.identifier, "https://example.com/doc", "--title", "Spec"])).code, 0);
    assert.deepEqual(
      p.db.links.map((l) => l.title),
      ["Spec"],
    );
    assert.equal((await p.run(["links", "add", a.identifier, "not a url"])).code, 2);
    assert.equal((await p.run(["links", "remove", a.identifier, "https://example.com/doc"])).code, 0);
    assert.equal(p.db.links.length, 0);
    assert.equal((await p.run(["links", "remove", a.identifier, "https://example.com/doc"])).code, 2);
  });
});

describe("claim robustness", () => {
  it("re-checks after the settle wait: a rival claim that commits late still wins", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    /** @type {number[]} */
    const waits = [];
    p.db.onSleep = (ms) => {
      waits.push(ms);
      // During the wait, a claim stamped before ours becomes visible.
      const mine = p.db.comments.find((c) => String(c.external_id).startsWith("claim:"));
      p.db.comments.push({
        id: "cm-0",
        work_item_id: item.id,
        external_source: MARKER_SOURCE,
        external_id: "claim:00000000:claude-2",
        created_at: mine.created_at.replace(/\.(\d+)Z$/, ".000Z"),
      });
    };
    const res = await p.run(["agent", "claim", item.identifier, "--agent", "claude-1"]);
    assert.equal(res.code, 3);
    assert.match(res.err, /claimed by claude-2 first/);
    assert.deepEqual(waits, [2000]);
    assert.equal(item.state_id, "s-todo", "not touched");
    assert.deepEqual(
      p.db.comments.map((c) => c.external_id),
      ["claim:00000000:claude-2"],
      "our claim was withdrawn",
    );
  });

  it("withdraws its claim when a later step fails, so the work item is not locked", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    p.db.failPatch = true;
    const failed = await p.run(["agent", "claim", item.identifier, "--agent", "claude-1"]);
    assert.equal(failed.code, 1);
    assert.equal(p.db.comments.length, 0, "no orphan claim");
    p.db.failPatch = false;
    const retry = await p.run(["agent", "claim", item.identifier, "--agent", "claude-2"]);
    assert.equal(retry.code, 0, retry.err);
    assert.equal(item.state_id, "s-doing");
  });

  it("decides on the work item as it is now, not as it was listed", async () => {
    const p = fakePlane();
    const first = p.addItem({ name: "first", priority: "urgent" });
    const second = p.addItem({ name: "second", priority: "low" });
    let cancelled = false;
    p.db.onRequest = (method, path) => {
      // Someone cancels the top work item while the agent checks its dependencies.
      if (!cancelled && method === "GET" && path.endsWith(`/${first.id}/dependencies/`)) {
        cancelled = true;
        first.state_id = "s-cancel";
      }
    };
    const res = await p.run(["agent", "next", "ENG", "--claim", "--json"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[skip\] ENG-1 is already cancelled/);
    assert.equal(first.state_id, "s-cancel", "a cancelled work item is not reopened");
    assert.equal(JSON.parse(res.out).identifier, second.identifier);
  });

  it("warns when reporting on a work item another agent holds", async () => {
    const p = fakePlane();
    const item = p.addItem({ name: "x" });
    await p.run(["agent", "claim", item.identifier, "--agent", "a"]);
    const res = await p.run(["agent", "log", item.identifier, "--agent", "b", "--text", "hi"]);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /\[warn\] ENG-1 is claimed by a, not b/);
  });
});

describe("plan robustness", () => {
  /** @param {unknown} plan */
  const planFile = (plan) => {
    const file = join(mkdtempSync(join(tmpdir(), "plan-")), "p.json");
    writeFileSync(file, JSON.stringify(plan));
    return file;
  };

  it("keys shaped like work item keys stay plan keys; unknown work items fail before writing", async () => {
    const p = fakePlane();
    p.addItem({ name: "unrelated ENG-1" });
    const ok = await p.run([
      "agent",
      "plan",
      "ENG",
      "--file",
      planFile({
        id: "s",
        items: [
          { key: "eng-1", name: "A" },
          { key: "step-2", name: "B", depends_on: ["eng-1"] },
        ],
      }),
    ]);
    assert.equal(ok.code, 0, ok.err);
    const [, a, b] = p.db.items;
    assert.deepEqual(p.db.deps[b.id].blocked_by, [a.id], "blocked by the planned item, not the existing ENG-1");
    const writes = p.writes().length;
    const bad = await p.run([
      "agent",
      "plan",
      "ENG",
      "--file",
      planFile({ id: "t", items: [{ name: "C", depends_on: ["ENG-999"] }] }),
    ]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /depends on ENG-999, which is neither a key in the plan nor an existing work item/);
    assert.equal(p.writes().length, writes);
  });

  it("re-runs repair cycle and module membership and never re-create archived work items", async () => {
    const p = fakePlane();
    const file = planFile({
      id: "r",
      cycle: "Sprint 1",
      module: "Auth",
      items: [
        { key: "a", name: "A" },
        { key: "b", name: "B" },
      ],
    });
    // A previous run created the work items but stopped before adding them to the cycle and module.
    p.addItem({ name: "A", external_source: PLAN_SOURCE, external_id: "r:a" });
    p.addItem({
      name: "B",
      external_source: PLAN_SOURCE,
      external_id: "r:b",
      archived_at: "2026-11-01T00:00:00Z",
      state_id: "s-done",
    });
    const res = await p.run(["agent", "plan", "ENG", "--file", file]);
    assert.equal(res.code, 0, res.err);
    assert.equal(p.db.items.length, 2, "the archived B was not planned again");
    const [a] = p.db.items;
    assert.equal(a.cycle_id, "c-1");
    assert.deepEqual(a.module_ids, ["m-1"]);
  });
});

describe("more fixes", () => {
  it("cycles create gives an undated existing cycle its dates", async () => {
    const p = fakePlane();
    const res = await p.run(["cycles", "create", "ENG", "--name", "Sprint 1", "--start", "2030-01-01", "--end", "2030-01-14"]);
    assert.equal(res.code, 0, res.err);
    assert.equal(p.db.cycles[0].start_date, "2030-01-01T00:00:00Z");
    assert.equal(p.db.cycles[0].end_date, "2030-01-14T00:00:00Z");
  });

  it("listAll stops at Plane's offset limit with a note instead of failing", async () => {
    /** @type {string[]} */
    const notes = [];
    /** @type {typeof fetch} */
    const fetchFn = async (input) => {
      const offset = Number(new URL(String(input)).searchParams.get("offset") ?? 0);
      const next = offset + 200;
      return new Response(JSON.stringify({ data: [{ id: offset }], next, pagination: { style: "offset" } }));
    };
    const client = new PlaneClient({
      apiUrl: "https://x.example",
      token: "k",
      workspace: "acme",
      fetch: fetchFn,
      log: (m) => notes.push(m),
    });
    const rows = await client.listAll(client.ws("projects/"));
    assert.equal(rows.length, 51, "offsets 0..10000");
    assert.match(notes[0], /stopped after 51 rows: Plane's offset pagination ends at 10000/);
  });

  it("htmlToText keeps out-of-range numeric entities instead of crashing", () => {
    assert.equal(htmlToText("<p>&#99999999; &#0; ok</p>"), "&#99999999; &#0; ok");
  });
});

describe("agent pull", () => {
  /** @param {string} name */
  const marker = (name) => ({ external_source: MARKER_SOURCE, external_id: `${name}:abcd1234:claude-1` });

  it("workOrder puts each work item after its blockers, and work waiting on outside work last", () => {
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
    const blockers = new Map([
      ["a", [b]], // a waits on b, later in the queue
      ["c", [{ id: "elsewhere" }]], // c waits on work outside the set
      ["d", [e]],
      ["e", [d]], // d and e block each other
    ]);
    assert.deepEqual(
      workOrder([a, b, c, d, e], blockers).map((i) => i.id),
      ["b", "a", "c", "d", "e"],
    );
    assert.deepEqual(
      workOrder([a, b], new Map()).map((i) => i.id),
      ["a", "b"],
      "queue order without dependencies",
    );
  });

  it("taskMarkdown writes the brief, the facts, people's comments and agent notes, and how to report", () => {
    const md = taskMarkdown(
      {
        identifier: "ENG-7",
        name: "Fix login",
        priority: "high",
        state: { name: "Todo" },
        labels: [{ name: "bug" }, { name: "agent" }],
        target_date: "2026-12-20",
        parent: { id: "p", name: "Auth v2", sequence_id: 3 },
        description_html: '<h2>Acceptance</h2><ul><li data-checked="false">redirect works</li></ul>',
      },
      [
        { actor: { display_name: "ana" }, created_at: "2026-12-01T10:00:00Z", comment_html: "<p>Use the new router.</p>" },
        { ...marker("claim"), comment_html: "<p>claimed</p>" },
        { ...marker("log"), actor: { display_name: "me" }, created_at: "2026-12-02T10:00:00Z", comment_html: "<p>tried X</p>" },
        { ...marker("release"), comment_html: "<p>released</p>" },
      ],
      [{ identifier: "ENG-5", state: { name: "In Progress" } }],
    );
    assert.match(md, /^# ENG-7: Fix login\n/);
    assert.match(md, /\*\*State:\*\* Todo · \*\*Priority:\*\* high/);
    assert.match(md, /\*\*Labels:\*\* bug, agent/);
    assert.match(md, /\*\*Dates:\*\* \? -> 2026-12-20/);
    assert.match(md, /\*\*Parent:\*\* ENG-3 Auth v2/);
    assert.match(md, /\*\*Blocked by:\*\* ENG-5 \(In Progress\)/);
    assert.match(md, /## Acceptance\n- \[ \] redirect works/);
    assert.match(md, /\*\*ana\*\*, 2026-12-01\n\nUse the new router\./);
    assert.match(md, /tried X/, "agent notes stay: they say what was tried");
    assert.doesNotMatch(md, /claimed|released/, "claim markers are bookkeeping");
    assert.match(md, /agent claim ENG-7/);
    assert.equal(taskMarkdown({ identifier: "ENG-1", name: "x" }, []).includes("_No description._"), true);
  });

  it("downloads the ready work items in work order, an index, and a folder that keeps itself out of git", async () => {
    const p = fakePlane();
    const api = p.addItem({ name: "Token endpoints", priority: "urgent", label_ids: ["l-agent"], cycle_id: "c-1" });
    const schema = p.addItem({ name: "Tokens | table", priority: "low", description_html: "<p>Add the table.</p>" });
    p.db.deps[api.id] = { blocked_by: [schema.id], blocking: [] };
    p.addItem({ name: "doing", state_id: "s-doing" });
    p.addItem({ name: "later", state_id: "s-backlog" });
    p.db.comments.push({
      id: "cm-x",
      work_item_id: api.id,
      actor: { display_name: "ana" },
      created_at: "2026-12-01T09:00:00Z",
      comment_html: "<p>Rate limit it.</p>",
    });
    const dir = join(mkdtempSync(join(tmpdir(), "plane-pull-")), "tasks");

    const res = await p.run(["agent", "pull", "ENG", "--dir", dir]);
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(p.writes(), [], "reading only: nothing is claimed");
    assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "ENG-1.md", "ENG-2.md", "README.md"]);
    assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\*$/m);
    const index = readFileSync(join(dir, "README.md"), "utf8");
    assert.ok(index.indexOf("[ENG-2]") < index.indexOf("[ENG-1]"), "the blocker comes first despite its priority");
    assert.match(index, /\| 2 \| \[ENG-1\]\(ENG-1\.md\) \| urgent \| {2}\| ENG-2 \| Token endpoints \|/);
    assert.match(index, /Tokens \\\| table/, "pipes in titles are escaped");
    const brief = readFileSync(join(dir, "ENG-1.md"), "utf8");
    assert.match(brief, /\*\*Blocked by:\*\* ENG-2 \(Todo\)/);
    assert.match(brief, /\*\*Labels:\*\* agent/);
    assert.match(brief, /\*\*Cycle:\*\* Sprint 1/);
    assert.match(brief, /Rate limit it\./);
    assert.match(readFileSync(join(dir, "ENG-2.md"), "utf8"), /Add the table\./);
    assert.match(res.out, /\[ok\] wrote 2 brief\(s\)/);

    // Download again after ENG-2 is done: its brief goes, other files stay.
    writeFileSync(join(dir, "notes.txt"), "mine");
    schema.state_id = "s-done";
    const again = await p.run(["agent", "pull", "ENG", "--dir", dir, "--json"]);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "ENG-1.md", "README.md", "notes.txt"]);
    assert.deepEqual(
      JSON.parse(again.out).items.map((/** @type {any} */ r) => r.identifier),
      ["ENG-1"],
    );
    assert.doesNotMatch(readFileSync(join(dir, "ENG-1.md"), "utf8"), /Blocked by/, "a completed blocker is not listed");
  });

  it("--ready-only leaves blocked work out, --limit caps it, --dry-run writes nothing, and exit 3 when empty", async () => {
    const p = fakePlane();
    const blocker = p.addItem({ name: "blocker", state_id: "s-doing" });
    const blocked = p.addItem({ name: "blocked", priority: "urgent" });
    p.db.deps[blocked.id] = { blocked_by: [blocker.id], blocking: [] };
    p.addItem({ name: "free a", priority: "high" });
    p.addItem({ name: "free b", priority: "low" });
    const dir = join(mkdtempSync(join(tmpdir(), "plane-pull-")), "tasks");

    const ready = await p.run(["agent", "pull", "ENG", "--dir", dir, "--ready-only", "--limit", "1", "--json"]);
    assert.equal(ready.code, 0, ready.err);
    assert.deepEqual(
      JSON.parse(ready.out).items.map((/** @type {any} */ r) => r.identifier),
      ["ENG-3"],
    );

    const dry = await p.run(["agent", "pull", "ENG", "--dir", join(dir, "dry"), "--dry-run"]);
    assert.equal(dry.code, 0, dry.err);
    assert.equal(existsSync(join(dir, "dry")), false);
    assert.match(dry.err, /\[dry-run\] write .*ENG-2\.md/);
    assert.match(dry.out, /would write 3 brief/);

    const foreign = mkdtempSync(join(tmpdir(), "plane-pull-"));
    writeFileSync(join(foreign, "README.md"), "my project");
    const refused = await p.run(["agent", "pull", "ENG", "--dir", foreign]);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /has files of its own/);
    assert.deepEqual(readdirSync(foreign), ["README.md"], "a folder it did not create is left alone");
    assert.equal(readFileSync(join(foreign, "README.md"), "utf8"), "my project");

    const none = await p.run(["agent", "pull", "ENG", "--dir", dir, "--label", "agent"]);
    assert.equal(none.code, 3);
    assert.match(none.err, /no work item to download in ENG/);
  });

  it("htmlToText keeps links, headings and checklists", () => {
    assert.equal(
      htmlToText(
        '<h3>Notes</h3><p>See <a href="https://x.example/a">the spec</a> and <a href="https://x.example/b">https://x.example/b</a></p><ul><li data-checked="true">done</li><li data-checked="false">todo</li></ul>',
      ),
      "### Notes\nSee the spec (https://x.example/a) and https://x.example/b\n- [x] done\n- [ ] todo",
    );
  });
});

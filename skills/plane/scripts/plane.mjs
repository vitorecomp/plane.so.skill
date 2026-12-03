#!/usr/bin/env node
// @ts-check
/**
 * plane-so-skill: a zero-dependency CLI for the Plane REST API v2 (Plane Cloud or self-hosted).
 *
 * Projects, states, labels, members, work items, comments, links, dependencies, cycles and modules, an
 * `agent` workflow that turns a Plane project into a work queue for coding agents (next / claim / log /
 * done / release / plan / status), plus a `raw` escape hatch.
 * Runs on Node.js >= 20 and Bun with no install step, so the same file serves as the npm/bunx binary,
 * the Claude Code plugin skill script and a copied standalone skill.
 *
 * Configuration (real environment variables win over the .env file):
 *   PLANE_API_KEY (or PLANE_TOKEN)  personal access token (Plane: Profile settings -> Personal access tokens)
 *   PLANE_WORKSPACE_SLUG            the slug in https://app.plane.so/<slug>/
 *   PLANE_API_URL                   default https://api.plane.so (self-hosted: your instance URL)
 *   PLANE_AGENT_NAME                default --agent name for the agent commands
 * The .env file is --env-file PATH, else $PLANE_ENV_FILE, else ./.env when present. Only PLANE_* keys are read.
 *
 * Every write supports --dry-run (reads still run, so names resolve, but nothing is sent).
 * The token is never printed.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const VERSION = "1.0.0";
export const DEFAULT_API_URL = "https://api.plane.so";
const USER_AGENT = `plane-so-skill/${VERSION}`;
const MAX_ATTEMPTS = 6;
const MAX_OFFSET = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER_RE = /^[A-Za-z0-9]+-\d+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATE_GROUPS = ["backlog", "unstarted", "started", "completed", "cancelled", "triage"];
const PRIORITIES = ["urgent", "high", "medium", "low", "none"];
const MODULE_STATUSES = ["backlog", "planned", "in-progress", "paused", "completed", "cancelled"];
const GROUP_COLORS = /** @type {Record<string, string>} */ ({
  backlog: "#a3a3a3",
  unstarted: "#3a3a3a",
  started: "#f59e0b",
  completed: "#16a34a",
  cancelled: "#ef4444",
  triage: "#4e5355",
});

// ---------------------------------------------------------------------------
// Errors and small helpers
// ---------------------------------------------------------------------------

export class UsageError extends Error {}

export class PlaneError extends Error {
  /**
   * @param {number} status HTTP status (0 for network errors)
   * @param {string} method
   * @param {string} path
   * @param {unknown} body parsed response body
   */
  constructor(status, method, path, body) {
    super(`${method} ${path} -> ${status ? `HTTP ${status}` : "no response"}: ${describeBody(body)}`);
    this.status = status;
    this.body = body;
    /** @type {string | undefined} */
    this.code = body && typeof body === "object" && "code" in body ? String(body.code) : undefined;
  }
}

/** @param {unknown} body */
export function describeBody(body) {
  if (body && typeof body === "object") {
    const b = /** @type {Record<string, any>} */ (body);
    const parts = [];
    if (b.code) parts.push(String(b.code));
    if (b.detail) parts.push(String(b.detail));
    if (b.error) parts.push(String(b.error));
    if (Array.isArray(b.errors)) {
      for (const e of b.errors)
        parts.push(e && typeof e === "object" ? `${e.field ?? "?"}: ${e.message ?? e.code ?? ""}` : String(e));
    }
    return parts.length ? parts.join(" | ") : JSON.stringify(b).slice(0, 500);
  }
  const text = String(body ?? "");
  if (/^\s*</.test(text)) {
    return (
      text
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200) || "(HTML error page)"
    );
  }
  return text.slice(0, 500) || "(empty body)";
}

/** @param {string} value */
export const isUuid = (value) => UUID_RE.test(value);
/** @param {string} value */
export const isIdentifier = (value) => IDENTIFIER_RE.test(value);

/** @param {string} text */
export function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text -> Plane HTML: blank lines split paragraphs, single newlines become <br>. @param {string} text */
export function textToHtml(text) {
  const paragraphs = text
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/);
  return paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
}

/** A character for an HTML numeric entity, or the entity as is when out of range. @param {number} n @param {string} raw */
const codePoint = (n, raw) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw);

/** Plane HTML -> readable text (for terminal output only). @param {string | null | undefined} html */
export function htmlToText(html) {
  if (!html) return "";
  return html
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) =>
      text.replace(/<[^>]+>/g, "") === href ? href : `${text} (${href})`,
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<h([1-6])[^>]*>/gi, (_, n) => `${"#".repeat(Number(n))} `)
    .replace(/<\/(p|div|h[1-6]|li|pre|blockquote)>/gi, "\n")
    .replace(/<li[^>]*data-checked="true"[^>]*>/gi, "- [x] ")
    .replace(/<li[^>]*data-checked="false"[^>]*>/gi, "- [ ] ")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (raw, n) => codePoint(Number(n), raw))
    .replace(/&#x([0-9a-f]+);/gi, (raw, n) => codePoint(Number.parseInt(n, 16), raw))
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** YYYY-MM-DD -> ISO date-time at UTC midnight (cycles take date-times); "none" -> null. @param {string} value */
export function toDateTime(value) {
  if (value === "none") return null;
  if (DATE_RE.test(value)) return `${value}T00:00:00Z`;
  if (Number.isNaN(Date.parse(value))) throw new UsageError(`not a date: ${value} (use YYYY-MM-DD)`);
  return value;
}

/** YYYY-MM-DD (work items and modules take dates); "none" -> null. @param {string} value */
export function toDate(value) {
  if (value === "none") return null;
  if (!DATE_RE.test(value)) throw new UsageError(`not a date: ${value} (use YYYY-MM-DD, or none to clear)`);
  return value;
}

/** @param {number} ms */
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Seconds to wait before retrying a 429/5xx: Retry-After, then X-RateLimit-Reset, then exponential backoff.
 * @param {Headers} headers
 * @param {number} attempt 1-based
 * @param {number} [nowMs]
 */
export function retryDelayMs(headers, attempt, nowMs = Date.now()) {
  const retryAfter = headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Math.max(1, Number(retryAfter)) * 1000;
  const reset = headers.get("x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) {
    return Math.min(65_000, Math.max(1000, Number(reset) * 1000 - nowMs + 1000));
  }
  return Math.min(60_000, 1000 * 2 ** attempt);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Reads PLANE_* keys from a dotenv file. Missing file -> {}. Warns when group/others can read it.
 * @param {string} path
 * @param {(msg: string) => void} [warn]
 * @returns {Record<string, string>}
 */
export function loadEnvFile(path, warn = () => {}) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  try {
    if (process.platform !== "win32" && statSync(path).mode & 0o077) {
      warn(`[warn] ${path} is readable by other users; run: chmod 600 ${path}`);
    }
  } catch {
    // ignore
  }
  /** @type {Record<string, string>} */
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (!/^PLANE_[A-Z0-9_]*$/.test(key)) continue;
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    } else if (value.includes(" #")) {
      value = value.slice(0, value.indexOf(" #")).trim();
    }
    values[key] = value;
  }
  return values;
}

/**
 * @param {{envFile?: string, workspace?: string, apiUrl?: string}} flags
 * @param {Record<string, string | undefined>} env
 * @param {(msg: string) => void} [warn]
 */
export function resolveConfig(flags, env, warn) {
  const file = flags.envFile || env.PLANE_ENV_FILE || ".env";
  const fromFile = loadEnvFile(file, warn);
  /** @param {string} key */
  const pick = (key) => (env[key] ?? "").trim() || (fromFile[key] ?? "").trim();
  return {
    token: pick("PLANE_API_KEY") || pick("PLANE_TOKEN"),
    workspace: (flags.workspace ?? "").trim() || pick("PLANE_WORKSPACE_SLUG") || pick("PLANE_WORKSPACE"),
    apiUrl: ((flags.apiUrl ?? "").trim() || pick("PLANE_API_URL") || DEFAULT_API_URL).replace(/\/+$/, ""),
  };
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

/**
 * @typedef {Record<string, string | number | boolean | null | undefined>} Query
 * @typedef {{apiUrl: string, token: string, workspace: string, dryRun?: boolean,
 *   fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, log?: (msg: string) => void}} ClientOptions
 */

export class PlaneClient {
  /** @param {ClientOptions} opts */
  constructor(opts) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.workspace = opts.workspace;
    this.dryRun = Boolean(opts.dryRun);
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.sleep = opts.sleep ?? realSleep;
    this.log = opts.log ?? ((msg) => process.stderr.write(`${msg}\n`));
    this.requests = 0;
    /** @type {{status: number, headers: Headers} | null} */
    this.last = null;
  }

  /** Workspace-scoped v2 path. @param {string} suffix */
  ws(suffix) {
    if (!this.workspace) throw new UsageError("set PLANE_WORKSPACE_SLUG (or pass --workspace)");
    return `/api/v2/workspaces/${encodeURIComponent(this.workspace)}/${suffix.replace(/^\/+/, "")}`;
  }

  /**
   * One HTTP request. 429 is retried for every method; 5xx and network errors only for GET (a retried
   * POST could create something twice).
   * @param {string} method
   * @param {string} path absolute API path, e.g. /api/v2/users/me/
   * @param {{query?: Query, body?: unknown}} [options]
   * @returns {Promise<any>}
   */
  async request(method, path, options = {}) {
    if (!this.token) throw new UsageError("set PLANE_API_KEY (or PLANE_TOKEN) to a Plane personal access token");
    const url = new URL(this.apiUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    /** @type {Record<string, string>} */
    const headers = { "X-Api-Key": this.token, Accept: "application/json", "User-Agent": USER_AGENT };
    const hasBody = options.body !== undefined;
    if (hasBody) headers["Content-Type"] = "application/json";
    const retryable = method === "GET";
    for (let attempt = 1; ; attempt++) {
      /** @type {Response} */
      let res;
      try {
        this.requests++;
        res = await this.fetch(url, {
          method,
          headers,
          body: hasBody ? JSON.stringify(options.body) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (!retryable || attempt >= MAX_ATTEMPTS) throw new PlaneError(0, method, path, `network error: ${reason}`);
        const wait = Math.min(30_000, 1000 * 2 ** attempt);
        this.log(`[wait] ${method} ${path}: ${reason}; retrying in ${Math.round(wait / 1000)}s`);
        await this.sleep(wait);
        continue;
      }
      const text = await res.text();
      /** @type {any} */
      let parsed = text;
      try {
        parsed = text.trim() ? JSON.parse(text) : {};
      } catch {
        // keep the raw text
      }
      this.last = { status: res.status, headers: res.headers };
      if (res.ok) return parsed;
      const again = res.status === 429 || (retryable && res.status >= 500);
      if (again && attempt < MAX_ATTEMPTS) {
        const wait = retryDelayMs(res.headers, attempt);
        this.log(`[wait] ${method} ${path} -> HTTP ${res.status}; retrying in ${Math.round(wait / 1000)}s`);
        await this.sleep(wait);
        continue;
      }
      throw new PlaneError(res.status, method, path, parsed);
    }
  }

  /** @param {string} path @param {Query} [query] */
  get(path, query) {
    return this.request("GET", path, { query });
  }

  /**
   * Every row of a list endpoint. Understands v2 offset ({data, next: <offset>}), v2 cursor
   * ({data, next_cursor, has_more}), older v2 ({data, next: <url>}), v1 ({results, next_cursor,
   * next_page_results}) and plain arrays.
   * @param {string} path
   * @param {Query} [query]
   * @param {number} [limit]
   * @returns {Promise<any[]>}
   */
  async listAll(path, query = {}, limit = Number.POSITIVE_INFINITY) {
    /** @type {any[]} */
    const rows = [];
    /** @type {Query} */
    let q = { per_page: Number.isFinite(limit) ? Math.min(200, Math.max(1, limit)) : 200, ...query };
    for (let page = 0; page < 1000; page++) {
      const data = await this.get(path, q);
      if (Array.isArray(data)) return rows.concat(data).slice(0, limit);
      if (!data || typeof data !== "object") return rows;
      const isV2 = Array.isArray(data.data);
      rows.push(...(isV2 ? data.data : Array.isArray(data.results) ? data.results : []));
      if (rows.length >= limit) return rows.slice(0, limit);
      if (isV2) {
        if (data.pagination?.style === "cursor" || "has_more" in data) {
          if (!data.has_more || !data.next_cursor) return rows;
          q = { ...q, cursor: data.next_cursor };
        } else if (typeof data.next === "number" || (typeof data.next === "string" && /^\d+$/.test(data.next))) {
          if (Number(data.next) > MAX_OFFSET) {
            this.log(
              `[more] stopped after ${rows.length} rows: Plane's offset pagination ends at ${MAX_OFFSET}; narrow the filters`,
            );
            return rows;
          }
          q = { ...q, offset: Number(data.next) };
        } else if (typeof data.next === "string" && data.next) {
          const next = new URL(data.next, this.apiUrl);
          q = { ...q };
          for (const [key, value] of next.searchParams) if (key !== "per_page") q[key] = value;
        } else {
          return rows;
        }
      } else {
        if (!data.next_page_results || !data.next_cursor) return rows;
        q = { ...q, cursor: data.next_cursor };
      }
    }
    return rows;
  }

  /**
   * A write, unless --dry-run (then it is printed and null is returned).
   * @param {"POST" | "PATCH" | "DELETE"} method
   * @param {string} path
   * @param {unknown} body
   * @param {string} what human description
   * @returns {Promise<any>}
   */
  async write(method, path, body, what) {
    if (this.dryRun) {
      this.log(`[dry-run] ${what}: ${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`);
      return null;
    }
    return this.request(method, path, { body });
  }
}

// ---------------------------------------------------------------------------
// Name / identifier resolution (cached per run)
// ---------------------------------------------------------------------------

export class Resolver {
  /** @param {PlaneClient} client */
  constructor(client) {
    this.c = client;
    /** @type {any[] | null} */
    this._projects = null;
    /** @type {any} */
    this._me = null;
    /** @type {Map<string, any[]>} */
    this._lists = new Map();
  }

  async me() {
    this._me ??= await this.c.get("/api/v2/users/me/");
    return this._me;
  }

  async projects() {
    this._projects ??= await this.c.listAll(this.c.ws("projects/"));
    return this._projects ?? [];
  }

  /** A project by UUID, identifier (ENG) or exact name (case-insensitive). @param {string} ref */
  async project(ref) {
    const projects = await this.projects();
    const lower = ref.toLowerCase();
    const found =
      projects.find((p) => p.id === ref) ||
      projects.find((p) => String(p.identifier ?? "").toLowerCase() === lower) ||
      projects.find((p) => String(p.name ?? "").toLowerCase() === lower);
    if (found) return found;
    if (isUuid(ref)) return this.c.get(this.c.ws(`projects/${ref}/`));
    const close = projects
      .filter((p) => `${p.identifier} ${p.name}`.toLowerCase().includes(lower))
      .slice(0, 8)
      .map((p) => `${p.identifier} (${p.name})`);
    throw new UsageError(`no project ${JSON.stringify(ref)}${close.length ? `; did you mean: ${close.join(", ")}` : ""}`);
  }

  /** @param {string} pid @param {"states" | "labels" | "cycles" | "modules"} kind */
  async list(pid, kind) {
    const key = `${pid}/${kind}`;
    if (!this._lists.has(key)) this._lists.set(key, await this.c.listAll(this.c.ws(`projects/${pid}/${kind}/`)));
    return this._lists.get(key) ?? [];
  }

  /** Forget a cached list after a write. @param {string} pid @param {string} kind */
  invalidate(pid, kind) {
    this._lists.delete(`${pid}/${kind}`);
  }

  /**
   * UUID passthrough, else a case-insensitive name match within the project.
   * @param {string} pid
   * @param {"states" | "labels" | "cycles" | "modules"} kind
   * @param {string} ref
   * @returns {Promise<any>}
   */
  async named(pid, kind, ref) {
    const rows = await this.list(pid, kind);
    const lower = ref.toLowerCase();
    const found = rows.find((r) => r.id === ref) || rows.find((r) => String(r.name ?? "").toLowerCase() === lower);
    if (found) return found;
    if (isUuid(ref)) return { id: ref, name: ref };
    const names = rows.map((r) => r.name).slice(0, 30);
    throw new UsageError(
      `no ${kind.slice(0, -1)} ${JSON.stringify(ref)} in this project${names.length ? `; available: ${names.join(", ")}` : ""}`,
    );
  }

  /**
   * A work item by its PROJ-123 identifier (workspace-wide) or by UUID (needs the project).
   * @param {string} ref
   * @param {string} [projectRef]
   * @param {Query} [query]
   * @returns {Promise<any>}
   */
  async workItem(ref, projectRef, query) {
    if (isIdentifier(ref)) return this.c.get(this.c.ws(`work-items/${ref.toUpperCase()}/`), query);
    if (!isUuid(ref)) throw new UsageError(`not a work item reference: ${ref} (use PROJ-123, or a UUID with --project)`);
    if (!projectRef) throw new UsageError(`a work item UUID needs --project <project>`);
    const project = await this.project(projectRef);
    return this.c.get(this.c.ws(`projects/${project.id}/work-items/${ref}/`), query);
  }

  /** A user id from `me`, a UUID, or a workspace member's email. @param {string} ref */
  async userId(ref) {
    if (ref === "me") return (await this.me()).id;
    if (isUuid(ref)) return ref;
    if (!ref.includes("@")) throw new UsageError(`not a user: ${ref} (use me, an email or a user id)`);
    const rows = await this.c.listAll(this.c.ws("members/"), { search: ref, expand: "member" });
    const found = rows.find((m) => String(m.member?.email ?? "").toLowerCase() === ref.toLowerCase());
    if (!found) throw new UsageError(`no workspace member with email ${ref}`);
    return found.member_id ?? found.member?.id;
  }

  /** Work item ids for a list of PROJ-123 / UUID references. @param {string[]} refs @param {string} [projectRef] */
  async workItemIds(refs, projectRef) {
    /** @type {string[]} */
    const ids = [];
    for (const ref of refs) ids.push(isUuid(ref) ? ref : (await this.workItem(ref, projectRef)).id);
    return ids;
  }
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/**
 * @typedef {{type: "string" | "boolean" | "list" | "int", desc: string, required?: boolean, choices?: string[],
 *   noSplit?: boolean}} OptSpec  list options are repeatable and comma-separated unless noSplit
 * @typedef {{json: boolean, out: (s: string) => void, log: (s: string) => void, c: PlaneClient, r: Resolver,
 *   args: string[], opts: Record<string, any>, globals: Record<string, any>,
 *   env: Record<string, string | undefined>}} Ctx
 * @typedef {{summary: string, args?: string, minArgs?: number, maxArgs?: number, opts?: Record<string, OptSpec>,
 *   write?: boolean, run: (ctx: Ctx) => Promise<void>}} Command
 */

/** @type {Record<string, OptSpec>} */
export const GLOBAL_OPTS = {
  json: { type: "boolean", desc: "Print raw JSON instead of tables" },
  "dry-run": { type: "boolean", desc: "Resolve names and print every write instead of sending it" },
  yes: { type: "boolean", desc: "Confirm a delete" },
  "env-file": { type: "string", desc: "dotenv file with PLANE_* keys (default: $PLANE_ENV_FILE or ./.env)" },
  workspace: { type: "string", desc: "Workspace slug (default: $PLANE_WORKSPACE_SLUG)" },
  "api-url": { type: "string", desc: `API base URL (default: $PLANE_API_URL or ${DEFAULT_API_URL})` },
  help: { type: "boolean", desc: "Show help" },
  version: { type: "boolean", desc: "Show the version" },
};

/**
 * Parses option tokens against a spec: --name value, --name=value, repeatable list options (also
 * comma-separated), booleans, and `--` to end options.
 * @param {string[]} tokens
 * @param {Record<string, OptSpec>} spec
 */
export function parseTokens(tokens, spec) {
  /** @type {string[]} */
  const positionals = [];
  /** @type {Record<string, any>} */
  const opts = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (token === "-h") {
      opts.help = true;
      continue;
    }
    if (!token.startsWith("--") || token === "-") {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    const def = spec[name];
    if (!def) throw new UsageError(`unknown option --${name}`);
    if (def.type === "boolean") {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      opts[name] = true;
      continue;
    }
    let value;
    if (eq !== -1) value = token.slice(eq + 1);
    else {
      value = tokens[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
    }
    if (def.choices && def.type !== "list" && !def.choices.includes(value)) {
      throw new UsageError(`--${name} must be one of: ${def.choices.join(", ")}`);
    }
    if (def.type === "int") {
      if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a whole number`);
      opts[name] = Number(value);
    } else if (def.type === "list") {
      const items = def.noSplit
        ? [value]
        : value
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
      const bad = def.choices ? items.filter((v) => !def.choices?.includes(v)) : [];
      if (bad.length) throw new UsageError(`--${name} must be one of: ${def.choices?.join(", ")} (got ${bad.join(", ")})`);
      opts[name] = [...(opts[name] ?? []), ...items];
    } else {
      opts[name] = value;
    }
  }
  return { positionals, opts };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Left-aligned text table.
 * @param {any[]} rows
 * @param {Array<[string, (row: any) => unknown]>} columns
 */
export function table(rows, columns) {
  const cells = rows.map((row) => columns.map(([, get]) => String(get(row) ?? "").replace(/\s+/g, " ")));
  const widths = columns.map(([header], i) => Math.min(60, Math.max(header.length, ...cells.map((c) => c[i].length))));
  /** @param {string[]} values */
  const line = (values) =>
    values
      .map((v, i) =>
        i === values.length - 1 ? v : (v.length > widths[i] ? `${v.slice(0, widths[i] - 1)}…` : v).padEnd(widths[i]),
      )
      .join("  ")
      .trimEnd();
  return [line(columns.map(([h]) => h.toUpperCase())), ...cells.map(line)].join("\n");
}

/** @param {Ctx} ctx @param {unknown} data @param {() => string} human */
function emit(ctx, data, human) {
  ctx.out(ctx.json ? JSON.stringify(data, null, 2) : human());
}

/** @param {string | null | undefined} value */
const day = (value) => (value ? String(value).slice(0, 10) : "");

/** Current / upcoming / completed / draft, from a cycle's dates. @param {any} cycle @param {number} [now] */
export function cycleStatus(cycle, now = Date.now()) {
  if (cycle.archived_at) return "archived";
  const start = cycle.start_date ? Date.parse(cycle.start_date) : Number.NaN;
  const end = cycle.end_date ? Date.parse(cycle.end_date) : Number.NaN;
  if (Number.isNaN(start) || Number.isNaN(end)) return "draft";
  if (now < start) return "upcoming";
  if (now > end) return "completed";
  return "current";
}

/** Description from --description / --description-file / --description-html. @param {Record<string, any>} opts */
function descriptionHtml(opts) {
  if (opts["description-html"] !== undefined) return String(opts["description-html"]);
  if (opts["description-file"] !== undefined) {
    const file = String(opts["description-file"]);
    return textToHtml(readFileSync(file === "-" ? 0 : file, "utf8"));
  }
  if (opts.description !== undefined) return textToHtml(String(opts.description));
  return undefined;
}

// ---------------------------------------------------------------------------
// Work item payloads
// ---------------------------------------------------------------------------

/**
 * Splits references into ids (all UUIDs) or names; mixing both in one option is refused.
 * @param {string[]} refs
 * @param {string} option
 */
function idsOrNames(refs, option) {
  const uuids = refs.filter(isUuid);
  if (uuids.length && uuids.length !== refs.length) throw new UsageError(`--${option}: use either ids or names, not both`);
  return { ids: uuids.length ? uuids : null, names: uuids.length ? null : refs };
}

/**
 * Builds a v2 work item create/update body from CLI options, using Plane's human-readable write fields
 * (state, labels, assignees by email, parent by identifier, estimate value, type name) so no lookups are
 * needed. `me` in --assignee resolves to the token's user.
 * @param {Record<string, any>} opts
 * @param {Resolver} r
 */
export async function workItemBody(opts, r) {
  /** @type {Record<string, unknown>} */
  const body = {};
  if (opts.name !== undefined) body.name = opts.name;
  const html = descriptionHtml(opts);
  if (html !== undefined) body.description_html = html;
  if (opts.priority !== undefined) body.priority = opts.priority;
  if (opts.state !== undefined) body[isUuid(opts.state) ? "state_id" : "state"] = opts.state;
  if (opts.type !== undefined) body[isUuid(opts.type) ? "type_id" : "type"] = opts.type;
  if (opts.estimate !== undefined) body[isUuid(opts.estimate) ? "estimate_point_id" : "estimate"] = opts.estimate;
  if (opts.parent !== undefined) {
    if (opts.parent === "none") body.parent_id = null;
    else
      body[isUuid(opts.parent) ? "parent_id" : "parent"] = isUuid(opts.parent) ? opts.parent : String(opts.parent).toUpperCase();
  }
  if (opts.start !== undefined) body.start_date = toDate(opts.start);
  if (opts.due !== undefined) body.target_date = toDate(opts.due);
  if (opts.label !== undefined) {
    const { ids, names } = idsOrNames(opts.label, "label");
    if (ids) body.label_ids = ids;
    else body.labels = names;
  }
  if (opts.assignee !== undefined) {
    /** @type {string[]} */
    const refs = [];
    for (const a of opts.assignee) refs.push(a === "me" ? (await r.me()).email : a);
    const { ids, names } = idsOrNames(refs, "assignee");
    if (ids) body.assignee_ids = ids;
    else body.assignees = names;
  }
  if (opts["external-id"] !== undefined) body.external_id = opts["external-id"];
  if (opts["external-source"] !== undefined) body.external_source = opts["external-source"];
  return body;
}

/** @type {Record<string, OptSpec>} */
const ITEM_FIELDS = {
  name: { type: "string", desc: "Title" },
  description: { type: "string", desc: "Description as plain text (blank lines split paragraphs)" },
  "description-file": { type: "string", desc: "Read the plain-text description from a file (- for stdin)" },
  "description-html": { type: "string", desc: "Description as HTML" },
  state: { type: "string", desc: "State name (case-insensitive) or id" },
  priority: { type: "string", desc: `One of ${PRIORITIES.join(", ")}`, choices: PRIORITIES },
  assignee: { type: "list", desc: "Assignee email, user id, or me (repeatable or comma-separated)" },
  label: { type: "list", desc: "Label name or id (repeatable or comma-separated)" },
  parent: { type: "string", desc: "Parent work item (PROJ-123 or id; none to clear)" },
  start: { type: "string", desc: "Start date YYYY-MM-DD (none to clear)" },
  due: { type: "string", desc: "Due (target) date YYYY-MM-DD (none to clear)" },
  estimate: { type: "string", desc: "Estimate point value (e.g. 3 or L) or id" },
  type: { type: "string", desc: "Work item type name or id (projects with types enabled)" },
  cycle: { type: "string", desc: "Cycle name or id to put the work item in (update: none to remove)" },
  module: { type: "list", desc: "Module name or id to add the work item to (repeatable)" },
};

/** @param {any} item */
const itemState = (item) => item.state?.name ?? item.state_id ?? "";

/** @param {any} item */
const itemKey = (item) => item.identifier ?? item.id;

/** The comments endpoint of a work item. @param {Ctx} ctx @param {any} item */
const commentsPath = (ctx, item) => ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/comments/`);

/** A work item's comments, oldest first. @param {Ctx} ctx @param {any} item @param {Query} [query] */
const listComments = (ctx, item, query = {}) =>
  ctx.c.listAll(commentsPath(ctx, item), { expand: "actor", order_by: "created_at", ...query });

/**
 * The expanded parent of a work item as "ENG-12 Title". The expansion has id, name and sequence_id, and
 * parents are almost always in the same project.
 * @param {any} item
 */
const parentLabel = (item) => {
  const prefix = String(item.identifier ?? "").replace(/-\d+$/, "");
  const key = item.parent.sequence_id != null && prefix ? `${prefix}-${item.parent.sequence_id}` : item.parent.id;
  return `${key} ${item.parent.name ?? ""}`.trimEnd();
};

/**
 * A work item (fetched with expand=state,labels,assignees,cycle,modules,parent) as readable text.
 * @param {any} item
 * @param {any[]} [comments]
 */
export function renderItem(item, comments) {
  const lines = [`${item.identifier}  ${item.name}`, `state: ${itemState(item)}   priority: ${item.priority}   id: ${item.id}`];
  if (item.assignees?.length)
    lines.push(`assignees: ${item.assignees.map((/** @type {any} */ a) => a.display_name ?? a.email).join(", ")}`);
  if (item.labels?.length) lines.push(`labels: ${item.labels.map((/** @type {any} */ l) => l.name).join(", ")}`);
  if (item.cycle) lines.push(`cycle: ${item.cycle.name}`);
  if (item.modules?.length) lines.push(`modules: ${item.modules.map((/** @type {any} */ m) => m.name).join(", ")}`);
  if (item.parent) lines.push(`parent: ${parentLabel(item)}`);
  if (item.start_date || item.target_date) lines.push(`dates: ${day(item.start_date) || "?"} -> ${day(item.target_date) || "?"}`);
  if (item.completed_at) lines.push(`completed: ${item.completed_at}`);
  const text = htmlToText(item.description_html);
  if (text) lines.push("", text);
  for (const c of comments ?? []) {
    lines.push("", `--- ${c.actor?.display_name ?? c.actor_id ?? "?"} ${day(c.created_at)}`, htmlToText(c.comment_html));
  }
  return lines.join("\n");
}

/** Expansions for showing one work item. */
const ITEM_EXPAND = "state,labels,assignees,cycle,modules,parent";

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Adds/removes work items to/from a cycle. Plane refuses new items in a cycle whose end date has passed;
 * with allowEnded the cycle's dates are cleared, the items added, and the dates restored.
 * @param {Ctx} ctx
 * @param {any} project
 * @param {any} cycle
 * @param {{add?: string[], remove?: string[]}} change
 * @param {boolean} allowEnded
 */
async function changeCycleItems(ctx, project, cycle, change, allowEnded) {
  const path = ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/work-items/`);
  const ended = isEnded(cycle);
  if (change.add?.length && ended && allowEnded) {
    const dates = { start_date: cycle.start_date ?? null, end_date: cycle.end_date ?? null };
    const cyclePath = ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`);
    await ctx.c.write("PATCH", cyclePath, { start_date: null, end_date: null }, `clear the dates of ended cycle ${cycle.name}`);
    /** @type {unknown} */
    let failure;
    let result;
    try {
      result = await ctx.c.write("POST", path, change, `add ${change.add.length} work item(s) to ${cycle.name}`);
    } catch (e) {
      failure = e;
    }
    try {
      await ctx.c.write("PATCH", cyclePath, dates, `restore the dates of ${cycle.name}`);
    } catch (e) {
      ctx.log(
        `[warn] cycle ${cycle.name} is left without dates; restore them with: cycles update ${project.identifier} "${cycle.name}" --start ${day(dates.start_date)} --end ${day(dates.end_date)}`,
      );
      failure ??= e;
    }
    if (failure) throw failure;
    return result;
  }
  try {
    return await ctx.c.write("POST", path, change, `${change.add?.length ? "add to" : "remove from"} cycle ${cycle.name}`);
  } catch (err) {
    if (err instanceof PlaneError && ended && change.add?.length) {
      throw new PlaneError(
        err.status,
        "POST",
        path,
        `${describeBody(err.body)} (cycle ${cycle.name} ended on ${day(cycle.end_date)}: Plane refuses new work items in an ended cycle; re-run with --allow-ended to clear its dates, add, and restore them)`,
      );
    }
    throw err;
  }
}

/** @param {any} cycle */
export const isEnded = (cycle) => Boolean(cycle?.end_date) && Date.parse(cycle.end_date) < Date.now();

/**
 * Refuses to add to an ended cycle before anything is written (a created work item would otherwise be
 * left outside the cycle), unless --allow-ended.
 * @param {any} cycle
 * @param {boolean} allowEnded
 */
function assertCycleOpen(cycle, allowEnded) {
  if (cycle && isEnded(cycle) && !allowEnded) {
    throw new UsageError(
      `cycle ${cycle.name} ended on ${day(cycle.end_date)}: Plane refuses new work items in an ended cycle; pass --allow-ended to clear its dates, add, and restore them`,
    );
  }
}

// ---------------------------------------------------------------------------
// Links and dependencies
// ---------------------------------------------------------------------------

const DEPENDENCY_TYPES = ["blocked_by", "blocking", "start_before", "start_after", "finish_before", "finish_after"];

/** @param {Ctx} ctx @param {any} item */
const itemPath = (ctx, item) => ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/`);
/** @param {Ctx} ctx @param {any} item */
const linksPath = (ctx, item) => `${itemPath(ctx, item)}links/`;
/** @param {Ctx} ctx @param {any} item */
const depsPath = (ctx, item) => `${itemPath(ctx, item)}dependencies/`;

/** A short title for GitHub pull request and GitLab merge request URLs, else undefined. @param {string} url */
export function linkTitle(url) {
  const gh = /^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url);
  if (gh) return `${gh[1]} PR #${gh[2]}`;
  const gl = /\/([^/]+)\/-\/merge_requests\/(\d+)/.exec(url);
  if (gl) return `${gl[1]} MR !${gl[2]}`;
  return undefined;
}

/**
 * Attaches URLs to a work item, skipping the ones it already has. Returns the links created.
 * @param {Ctx} ctx
 * @param {any} item
 * @param {string[]} urls
 * @param {string} [title]
 */
async function addLinks(ctx, item, urls, title) {
  for (const url of urls) if (!/^https?:\/\/\S+$/i.test(url)) throw new UsageError(`not a URL: ${url}`);
  const existing = new Set((await ctx.c.listAll(linksPath(ctx, item))).map((l) => l.url));
  /** @type {any[]} */
  const added = [];
  for (const url of urls) {
    if (existing.has(url)) {
      ctx.log(`[ok] ${itemKey(item)} already links ${url}`);
      continue;
    }
    const res = await ctx.c.write(
      "POST",
      linksPath(ctx, item),
      { url, title: title ?? linkTitle(url) },
      `link ${url} to ${itemKey(item)}`,
    );
    if (res) added.push(res);
    existing.add(url);
  }
  return added;
}

/**
 * A work item of this project by UUID (with its state), or just {id} when it is in another project or gone.
 * @param {Ctx} ctx
 * @param {string} projectId
 * @param {string} id
 */
async function peekItem(ctx, projectId, id) {
  try {
    return await ctx.c.get(ctx.c.ws(`projects/${projectId}/work-items/${id}/`), { expand: "state" });
  } catch (e) {
    if (e instanceof PlaneError && e.status === 404) return { id };
    throw e;
  }
}

/** --text, or --file (- for stdin). @param {Record<string, any>} o @param {boolean} required */
function readText(o, required) {
  if (o.text !== undefined && o.file !== undefined) throw new UsageError("pass --text or --file, not both");
  if (o.file !== undefined) return readFileSync(o.file === "-" ? 0 : String(o.file), "utf8");
  if (o.text !== undefined) return String(o.text);
  if (required) throw new UsageError("pass --text or --file");
  return "";
}

// ---------------------------------------------------------------------------
// Agent workflow: a Plane project as the work queue of coding agents
// ---------------------------------------------------------------------------
//
// `agent next` ranks the ready work items, `agent claim` takes one, and `agent log`, `agent done` and
// `agent release` report back. A claim is an ordinary comment whose external_source is MARKER_SOURCE and
// whose external_id is `claim:<nonce>:<agent>`; `release:` and `done:` markers end it. Plane has no
// compare-and-swap, so concurrent claims are settled by comment order: the first claim after the latest
// release/done wins, and the losers withdraw their comment and move on. People see it all in Plane.

/** The external_source of the comments the agent commands write. */
export const MARKER_SOURCE = "plane-so-skill";
/** The external_source of the work items `agent plan` creates; external_id is `<plan id>:<item key>`. */
export const PLAN_SOURCE = "plane-so-skill:plan";
const OPEN_GROUPS = ["backlog", "unstarted", "started", "triage"];
const PRIORITY_RANK = /** @type {Record<string, number>} */ ({ urgent: 0, high: 1, medium: 2, low: 3, none: 4 });

/** Nothing for this agent to do: no ready work item, or another agent holds the claim. Exit code 3. */
export class NothingToDo extends Error {}

/** The agent's name: --agent, else $PLANE_AGENT_NAME, else "agent". @param {Record<string, any>} opts @param {Record<string, string | undefined>} env */
export function agentName(opts, env) {
  const name = String(opts.agent ?? env.PLANE_AGENT_NAME ?? "agent").trim();
  if (!name || name.length > 64 || /[\r\n<>]/.test(name)) {
    throw new UsageError("the agent name must be 1-64 characters on one line, without < or >");
  }
  return name;
}

/** @param {any} comment @returns {{kind: string, nonce: string, agent: string} | null} */
export function parseMarker(comment) {
  if (comment?.external_source !== MARKER_SOURCE || typeof comment.external_id !== "string") return null;
  const [kind, nonce, ...agent] = comment.external_id.split(":");
  return kind && nonce ? { kind, nonce, agent: agent.join(":") } : null;
}

/** Microseconds since the epoch (Date.parse keeps only milliseconds; Plane sends microseconds). @param {unknown} value */
function micros(value) {
  const text = String(value ?? "");
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return 0;
  const fraction = /\.(\d+)/.exec(text)?.[1] ?? "";
  return ms * 1000 + Number(`${fraction}000000`.slice(3, 6));
}

/** Oldest first, ties broken by id, so every agent sees the same order. @param {any[]} rows */
function sortByCreated(rows) {
  return [...rows].sort(
    (a, b) =>
      micros(a.created_at) - micros(b.created_at) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0),
  );
}

/**
 * The claim in force: the first claim after the latest release/done marker.
 * @param {any[]} comments
 * @returns {{agent: string, nonce: string, at: string, comment: any} | null}
 */
export function activeClaim(comments) {
  /** @type {{agent: string, nonce: string, at: string, comment: any} | null} */
  let active = null;
  for (const c of sortByCreated(comments)) {
    const m = parseMarker(c);
    if (m?.kind === "claim") active ??= { agent: m.agent, nonce: m.nonce, at: c.created_at, comment: c };
    else if (m?.kind === "release" || m?.kind === "done") active = null;
  }
  return active;
}

/** A work item's agent marker comments. @param {Ctx} ctx @param {any} item */
async function markerComments(ctx, item) {
  return (await listComments(ctx, item, { external_source: MARKER_SOURCE })).filter((c) => c.external_source === MARKER_SOURCE);
}

/** @param {string} agent @param {string} action HTML @param {string} [text] plain text */
const agentHtml = (agent, action, text) =>
  `<p>🤖 <strong>${escapeHtml(agent)}</strong> ${action}</p>${text?.trim() ? textToHtml(text) : ""}`;

/**
 * Comments on a work item as the agent, tagged so the CLI can read the comment back.
 * @param {Ctx} ctx
 * @param {any} item
 * @param {"claim" | "log" | "done" | "release"} kind
 * @param {string} agent
 * @param {string} html
 * @param {string} [nonce]
 */
async function postMarker(ctx, item, kind, agent, html, nonce = randomUUID().slice(0, 8)) {
  const comment = await ctx.c.write(
    "POST",
    commentsPath(ctx, item),
    { comment_html: html, external_source: MARKER_SOURCE, external_id: `${kind}:${nonce}:${agent}` },
    `${kind} comment on ${itemKey(item)}`,
  );
  return { nonce, comment };
}

/**
 * A state given by name or id, else the first state, in workflow order, of the first of these groups that
 * the project has.
 * @param {Resolver} r
 * @param {string} pid
 * @param {string | string[]} groups
 * @param {string} [ref]
 */
async function stateFor(r, pid, groups, ref) {
  if (ref) return r.named(pid, "states", ref);
  const all = await r.list(pid, "states");
  for (const group of [groups].flat()) {
    const states = all.filter((s) => s.group === group);
    states.sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
    if (states[0]) return states[0];
  }
  throw new UsageError(`the project has no state in the ${[groups].flat().join(" or ")} group; pass --state`);
}

/**
 * How long a winning claim waits before it checks again. Plane stamps comments with the server clock before
 * they commit, so a rival claim stamped earlier can become visible late; the second check settles it before
 * the work item is touched.
 */
const CLAIM_SETTLE_MS = 2000;

/**
 * Claims a work item: re-reads it, reads the claim markers, posts a claim, checks it won (twice, around a
 * settle wait), then moves the work item to a started state and adds the token's user to its assignees.
 * Any failure after the claim comment was posted withdraws it, so no orphan claim locks the work item.
 * Throws NothingToDo when the work item is closed, changed since it was listed, or held by another agent.
 * @param {Ctx} ctx
 * @param {any} listed the work item as listed or fetched (with state expanded)
 * @param {string} agent
 * @param {{state?: string, force?: boolean, fromQueue?: boolean}} o
 */
async function claimItem(ctx, listed, agent, o) {
  // Decide on the work item as it is now: a listing can be minutes old.
  const item = ctx.c.dryRun ? listed : await ctx.c.get(itemPath(ctx, listed), { expand: "state" });
  const key = itemKey(item);
  const group = item.state?.group;
  if ((group === "completed" || group === "cancelled") && !o.force) {
    throw new NothingToDo(`${key} is already ${group}; pass --force to claim it anyway`);
  }
  const sameIds = (/** @type {string[] | undefined} */ a, /** @type {string[] | undefined} */ b) =>
    [...(a ?? [])].sort().join() === [...(b ?? [])].sort().join();
  if (o.fromQueue && (item.state_id !== listed.state_id || !sameIds(item.assignee_ids, listed.assignee_ids))) {
    throw new NothingToDo(`${key} changed since it was listed`);
  }
  const current = activeClaim(await markerComments(ctx, item));
  // Re-claiming your own work item (a resumed session) is a no-op once the claim went through, i.e. the
  // work item is started. Before that, a claim under the same name may be a parallel agent mid-claim.
  if (current?.agent === agent && group === "started") {
    ctx.log(`[ok] ${key} is already claimed by ${agent}`);
    return;
  }
  if (current && !o.force) {
    throw new NothingToDo(`${key} is claimed by ${current.agent} since ${day(current.at)}; pass --force to take it over`);
  }
  if (current) {
    const from = `<strong>${escapeHtml(current.agent)}</strong>`;
    await postMarker(ctx, item, "release", agent, agentHtml(agent, `took this work item over from ${from}.`));
  }
  const nonce = randomUUID().slice(0, 8);
  try {
    await postMarker(ctx, item, "claim", agent, agentHtml(agent, "is working on this."), nonce);
    if (!ctx.c.dryRun) {
      for (const wait of [0, CLAIM_SETTLE_MS]) {
        if (wait) await ctx.c.sleep(wait);
        const winner = activeClaim(await markerComments(ctx, item));
        if (winner?.nonce !== nonce) throw new NothingToDo(`${key} was claimed by ${winner?.agent ?? "another agent"} first`);
      }
    }
    const state = await stateFor(ctx.r, item.project_id, "started", o.state);
    const me = await ctx.r.me();
    /** @type {Record<string, unknown>} */
    const body = {};
    if (state.id !== item.state_id) body.state_id = state.id;
    const assignees = item.assignee_ids ?? [];
    if (!assignees.includes(me.id)) body.assignee_ids = [...assignees, me.id];
    if (Object.keys(body).length)
      await ctx.c.write("PATCH", itemPath(ctx, item), body, `move ${key} to ${state.name}, assign it`);
  } catch (e) {
    if (!ctx.c.dryRun) await withdrawClaim(ctx, item, nonce);
    throw e;
  }
}

/**
 * Deletes this run's claim comment, found by its nonce (so it works even when the POST's response was lost).
 * Best effort: a failure is reported, not thrown.
 * @param {Ctx} ctx
 * @param {any} item
 * @param {string} nonce
 */
async function withdrawClaim(ctx, item, nonce) {
  try {
    for (const c of await markerComments(ctx, item)) {
      const m = parseMarker(c);
      if (m?.kind === "claim" && m.nonce === nonce) {
        await ctx.c.write("DELETE", `${commentsPath(ctx, item)}${c.id}/`, undefined, "withdraw the claim");
      }
    }
  } catch (e) {
    ctx.log(
      `[warn] could not withdraw the claim on ${itemKey(item)} (${e instanceof Error ? e.message : e}); run: agent release ${itemKey(item)}`,
    );
  }
}

/** Warns when another agent holds the claim on a work item this agent reports on. @param {Ctx} ctx @param {any} item @param {string} agent */
async function warnUnlessHolder(ctx, item, agent) {
  const current = activeClaim(await markerComments(ctx, item));
  if (current && current.agent !== agent) ctx.log(`[warn] ${itemKey(item)} is claimed by ${current.agent}, not ${agent}`);
}

/** A claimed work item with its description and comments, for the agent to start from. @param {Ctx} ctx @param {any} item */
async function showClaimed(ctx, item) {
  const full = ctx.c.dryRun ? item : await ctx.c.get(itemPath(ctx, item), { expand: ITEM_EXPAND });
  const comments = await listComments(ctx, full);
  emit(ctx, { ...full, comments }, () => renderItem(full, comments));
}

/** Every open (backlog, unstarted, started, triage) work item of a project. @param {Ctx} ctx @param {any} project */
const openItems = (ctx, project) =>
  ctx.c.listAll(ctx.c.ws(`projects/${project.id}/work-items/`), {
    state_group__in: OPEN_GROUPS.join(","),
    expand: "state,assignees",
  });

/**
 * @typedef {{groups: string[], stateId?: string, labelIds?: string[], cycleId?: string, moduleId?: string,
 *   meId: string, assignee?: "free" | "mine" | "any"}} QueueFilter
 */

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The work items an agent could start, best first: in the ready state groups (or state), matching the
 * label/cycle/module filters, not drafts, not parents of other open work items, and unassigned or
 * assigned to the token's user (or anyone, with assignee "any"). Ordered by priority, due date, then age.
 * @param {any[]} open every open work item of the project, with state expanded
 * @param {QueueFilter} f
 */
export function readyQueue(open, f) {
  const parents = new Set(open.map((i) => i.parent_id).filter(Boolean));
  return open
    .filter((i) => {
      if (i.is_draft || i.archived_at || parents.has(i.id)) return false;
      if (f.stateId ? i.state_id !== f.stateId : !f.groups.includes(i.state?.group)) return false;
      const labels = i.label_ids ?? [];
      if (f.labelIds?.some((l) => !labels.includes(l))) return false;
      if (f.cycleId && i.cycle_id !== f.cycleId) return false;
      if (f.moduleId && !(i.module_ids ?? []).includes(f.moduleId)) return false;
      const assignees = i.assignee_ids ?? [];
      if (f.assignee === "mine") return assignees.includes(f.meId);
      if (f.assignee !== "any") return !assignees.length || assignees.includes(f.meId);
      return true;
    })
    .sort(
      (a, b) =>
        (PRIORITY_RANK[a.priority] ?? 4) - (PRIORITY_RANK[b.priority] ?? 4) ||
        cmp(String(a.target_date || "9999"), String(b.target_date || "9999")) ||
        (Number(a.sequence_id) || 0) - (Number(b.sequence_id) || 0),
    );
}

/** The queue filters of `agent next` / `agent status`. @param {Ctx} ctx @param {any} project @returns {Promise<QueueFilter>} */
async function queueFilter(ctx, project) {
  const o = ctx.opts;
  if (o.mine && o.any) throw new UsageError("pass --mine or --any, not both");
  /** @type {string[]} */
  const labelIds = [];
  for (const l of o.label ?? []) labelIds.push((await ctx.r.named(project.id, "labels", l)).id);
  return {
    groups: o["state-group"] ?? ["unstarted"],
    stateId: o["ready-state"] ? (await ctx.r.named(project.id, "states", o["ready-state"])).id : undefined,
    labelIds,
    cycleId: o.cycle ? (await ctx.r.named(project.id, "cycles", o.cycle)).id : undefined,
    moduleId: o.module ? (await ctx.r.named(project.id, "modules", o.module)).id : undefined,
    meId: (await ctx.r.me()).id,
    assignee: o.mine ? "mine" : o.any ? "any" : "free",
  };
}

/**
 * The open work items blocking this one. Dependencies on closed work items, or on work items in other
 * projects, do not block.
 * @param {Ctx} ctx
 * @param {any} item
 * @param {Map<string, any>} openById
 */
async function openBlockers(ctx, item, openById) {
  const deps = await ctx.c.get(depsPath(ctx, item));
  return (deps?.blocked_by ?? []).map((/** @type {string} */ id) => openById.get(id)).filter(Boolean);
}

/** A project's work item count for a filter, from total_count (null if the server omits it). @param {Ctx} ctx @param {any} project @param {Query} query */
async function countItems(ctx, project, query) {
  const res = await ctx.c.get(ctx.c.ws(`projects/${project.id}/work-items/`), { ...query, per_page: 1, fields: "id" });
  return typeof res?.total_count === "number" ? res.total_count : null;
}

/** "45m", "6h", "3d" since a date-time. @param {string | null | undefined} value @param {number} [now] */
export function ago(value, now = Date.now()) {
  const ms = now - Date.parse(String(value));
  if (Number.isNaN(ms)) return "";
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** A lower-case slug of letters, digits and dashes. @param {unknown} value */
export const slug = (value) =>
  String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

/**
 * @typedef {{key: string, name: string, description?: string, priority?: string, state?: string,
 *   labels: string[], assignees?: string[], estimate?: string, type?: string, start?: string, due?: string,
 *   depends_on: string[]}} PlanItem
 * @typedef {{id: string, parent?: string | {name: string, description?: string, priority?: string,
 *   labels?: string[]}, cycle?: string, module?: string, labels: string[], state?: string, priority?: string,
 *   assignees?: string[], items: PlanItem[]}} Plan
 */

/**
 * Validates and normalizes a plan, before anything is written. A plan is
 * `{id?, parent?, cycle?, module?, labels?, state?, priority?, assignees?, items: [...]}` or just the items
 * array. Each item: `{key?, name, description?, priority?, state?, labels?, assignees?, estimate?, type?,
 * start?, due?, depends_on?: [key | PROJ-123]}`. Keys default to a slug of the name.
 * @param {unknown} raw parsed JSON
 * @param {string} fallbackId plan id when the plan has none (the file name)
 * @returns {Plan}
 */
export function parsePlan(raw, fallbackId) {
  const plan = /** @type {Record<string, any>} */ (Array.isArray(raw) ? { items: raw } : raw);
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.items) || !plan.items.length) {
    throw new UsageError("a plan is a JSON object with a non-empty items array, or just that array");
  }
  const id = slug(plan.id ?? fallbackId);
  if (!id) throw new UsageError('the plan needs an "id" (it keeps re-runs from creating duplicates)');
  /** @param {unknown} v @param {string} where @returns {string[]} */
  const strings = (v, where) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
      throw new UsageError(`${where} must be an array of strings`);
    }
    return v.map((x) => x.trim());
  };
  /** @param {unknown} v @param {string} where */
  const optional = (v, where) => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" && typeof v !== "number") throw new UsageError(`${where} must be a string`);
    return String(v);
  };
  /** @param {unknown} v @param {string} where */
  const priority = (v, where) => {
    const p = optional(v, where);
    if (p !== undefined && !PRIORITIES.includes(p)) throw new UsageError(`${where} must be one of ${PRIORITIES.join(", ")}`);
    return p;
  };
  /** @param {unknown} v @param {string} where */
  const date = (v, where) => {
    const d = optional(v, where);
    if (d !== undefined && !DATE_RE.test(d)) throw new UsageError(`${where} must be YYYY-MM-DD`);
    return d;
  };
  // Keys first: a dependency names a key of this plan when one matches (even "step-1"), else a work item.
  const planKeys = new Set(
    plan.items.map((/** @type {any} */ it) => (it && typeof it === "object" ? slug(it.key ?? it.name) : "")),
  );
  /** @param {string} d */
  const ref = (d) => (planKeys.has(slug(d)) ? slug(d) : isIdentifier(d) ? d.toUpperCase() : slug(d));
  /** @type {PlanItem[]} */
  const items = plan.items.map((/** @type {any} */ it, /** @type {number} */ i) => {
    const where = `items[${i}]`;
    if (!it || typeof it !== "object" || typeof it.name !== "string" || !it.name.trim()) {
      throw new UsageError(`${where} needs a "name"`);
    }
    const key = slug(it.key ?? it.name);
    if (!key) throw new UsageError(`${where} needs a "key" made of letters or digits`);
    return {
      key,
      name: it.name.trim(),
      description: optional(it.description, `${where}.description`),
      priority: priority(it.priority, `${where}.priority`),
      state: optional(it.state, `${where}.state`),
      labels: strings(it.labels, `${where}.labels`),
      assignees: it.assignees === undefined ? undefined : strings(it.assignees, `${where}.assignees`),
      estimate: optional(it.estimate, `${where}.estimate`),
      type: optional(it.type, `${where}.type`),
      start: date(it.start, `${where}.start`),
      due: date(it.due, `${where}.due`),
      depends_on: strings(it.depends_on, `${where}.depends_on`).map(ref),
    };
  });
  const keys = new Set();
  for (const it of items) {
    if (keys.has(it.key)) throw new UsageError(`two items have the key "${it.key}"; give them distinct "key" values`);
    keys.add(it.key);
  }
  for (const it of items) {
    for (const d of it.depends_on) {
      if (d === it.key) throw new UsageError(`"${it.key}" depends on itself`);
      if (!keys.has(d) && !isIdentifier(d))
        throw new UsageError(`"${it.key}" depends on "${d}", which is neither a key in the plan nor a PROJ-123 work item`);
    }
  }
  // Refuse dependency cycles: they would leave every work item in the cycle blocked forever.
  const byKey = new Map(items.map((it) => [it.key, it]));
  /** @type {Map<string, "visiting" | "done">} */
  const seen = new Map();
  /** @param {string} key @param {string[]} path */
  const visit = (key, path) => {
    if (seen.get(key) === "done") return;
    if (seen.get(key) === "visiting") throw new UsageError(`dependency cycle: ${[...path, key].join(" -> ")}`);
    seen.set(key, "visiting");
    for (const d of byKey.get(key)?.depends_on ?? []) if (byKey.has(d)) visit(d, [...path, key]);
    seen.set(key, "done");
  };
  for (const it of items) visit(it.key, []);

  let parent;
  if (typeof plan.parent === "string") {
    if (!isIdentifier(plan.parent))
      throw new UsageError('"parent" must be a work item key like ENG-12, or an object with a name');
    parent = plan.parent.toUpperCase();
  } else if (plan.parent !== undefined && plan.parent !== null) {
    if (typeof plan.parent !== "object" || typeof plan.parent.name !== "string" || !plan.parent.name.trim()) {
      throw new UsageError('"parent" must be a work item key like ENG-12, or an object with a name');
    }
    parent = {
      name: plan.parent.name.trim(),
      description: optional(plan.parent.description, "parent.description"),
      priority: priority(plan.parent.priority, "parent.priority"),
      labels: strings(plan.parent.labels, "parent.labels"),
    };
  }
  return {
    id,
    parent,
    cycle: optional(plan.cycle, "cycle"),
    module: optional(plan.module, "module"),
    labels: strings(plan.labels, "labels"),
    state: optional(plan.state, "state"),
    priority: priority(plan.priority, "priority"),
    assignees: plan.assignees === undefined ? undefined : strings(plan.assignees, "assignees"),
    items,
  };
}

/**
 * The order to work through work items: each one after its open blockers within the set, otherwise in
 * queue order (priority, due date, age). Work items waiting on open work outside the set (or in a
 * dependency cycle) come last.
 * @param {any[]} queue work items in queue order
 * @param {Map<string, any[]>} blockers open blockers per work item id
 */
export function workOrder(queue, blockers) {
  /** @type {Set<string>} */
  const placed = new Set();
  /** @type {any[]} */
  const order = [];
  const remaining = [...queue];
  while (remaining.length) {
    const next = remaining.findIndex((i) => (blockers.get(i.id) ?? []).every((b) => placed.has(b.id)));
    if (next === -1) return [...order, ...remaining];
    const [item] = remaining.splice(next, 1);
    placed.add(item.id);
    order.push(item);
  }
  return order;
}

/** First line of the .gitignore that marks a folder written by `agent pull`. */
const PULL_MARK = "# Downloaded by plane-so-skill";

/**
 * Whether `agent pull` may write into a folder: a new or empty one, or one it wrote before. Anything else
 * (a repository root, a docs folder) has a README.md and .gitignore of its own to keep.
 * @param {string} dir
 */
function isPullDir(dir) {
  /** @type {string[]} */
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return true;
    throw e;
  }
  if (!entries.length) return true;
  try {
    return readFileSync(join(dir, ".gitignore"), "utf8").startsWith(PULL_MARK);
  } catch {
    return false;
  }
}

/**
 * A work item as a Markdown brief for an agent: facts, description, the people's comments (claim markers
 * left out), and how to claim and report.
 * @param {any} item a work item fetched with ITEM_EXPAND
 * @param {any[]} comments
 * @param {any[]} [blockedBy] open work items blocking it
 */
export function taskMarkdown(item, comments, blockedBy = []) {
  const key = item.identifier;
  /** @param {any[] | undefined} rows */
  const names = (rows) => (rows ?? []).map((r) => r.name).join(", ");
  const facts = [
    `- **State:** ${itemState(item)} · **Priority:** ${item.priority ?? "none"}`,
    item.labels?.length ? `- **Labels:** ${names(item.labels)}` : "",
    item.start_date || item.target_date ? `- **Dates:** ${day(item.start_date) || "?"} -> ${day(item.target_date) || "?"}` : "",
    item.cycle ? `- **Cycle:** ${item.cycle.name}` : "",
    item.modules?.length ? `- **Modules:** ${names(item.modules)}` : "",
    item.parent ? `- **Parent:** ${parentLabel(item)}` : "",
    blockedBy.length ? `- **Blocked by:** ${blockedBy.map((b) => `${itemKey(b)} (${itemState(b)})`).join(", ")}` : "",
  ].filter(Boolean);
  const lines = [
    `# ${key}: ${item.name}`,
    "",
    ...facts,
    "",
    "## Brief",
    "",
    htmlToText(item.description_html) || "_No description._",
  ];
  const said = comments.filter((c) => !["claim", "release", "done"].includes(parseMarker(c)?.kind ?? ""));
  if (said.length) {
    lines.push("", "## Comments");
    for (const c of said)
      lines.push("", `**${c.actor?.display_name ?? c.actor_id ?? "?"}**, ${day(c.created_at)}`, "", htmlToText(c.comment_html));
  }
  lines.push(
    "",
    "---",
    "",
    `Claim it before starting: \`agent claim ${key}\`. Finish with \`agent done ${key} --link <pull request>\`,`,
    `or hand it back with \`agent release ${key} --text "<why>"\`.`,
  );
  return `${lines.join("\n")}\n`;
}

/** Options shared by `agent next` and `agent status`. @type {Record<string, OptSpec>} */
const QUEUE_OPTS = {
  label: { type: "list", desc: "Only work items with all of these labels, e.g. agent" },
  "state-group": { type: "list", desc: "State groups that count as ready (default: unstarted)", choices: STATE_GROUPS },
  "ready-state": { type: "string", desc: "Only work items in this state, instead of --state-group" },
  cycle: { type: "string", desc: "Only work items in this cycle" },
  module: { type: "string", desc: "Only work items in this module" },
  mine: { type: "boolean", desc: "Only work items assigned to the token's user" },
  any: { type: "boolean", desc: "Also work items assigned to other people" },
};

/** @type {Record<string, OptSpec>} */
const AGENT_OPT = { agent: { type: "string", desc: "Agent name shown in Plane (default: $PLANE_AGENT_NAME, else agent)" } };
/** @type {Record<string, OptSpec>} */
const PROJECT_OPT = { project: { type: "string", desc: "Project, when the work item is given by UUID" } };

/** @type {Record<string, Record<string, Command>>} */
export const COMMANDS = {
  whoami: {
    "": {
      summary: "Show the user behind the token",
      maxArgs: 0,
      async run(ctx) {
        const me = await ctx.r.me();
        emit(ctx, me, () => `${me.display_name ?? ""} <${me.email ?? ""}> ${me.id}`);
      },
    },
  },

  agent: {
    next: {
      summary: "The best ready work item (priority, due date, age), skipping blocked ones; --claim takes it",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...QUEUE_OPTS,
        count: { type: "int", desc: "How many ready work items to list (default 1)" },
        claim: { type: "boolean", desc: "Claim the first ready work item; moves on when another agent wins it" },
        state: { type: "string", desc: "With --claim: the state to move it to (default: the first started state)" },
        "include-blocked": { type: "boolean", desc: "Do not skip work items blocked by open dependencies" },
        ...AGENT_OPT,
      },
      async run(ctx) {
        const o = ctx.opts;
        const project = await ctx.r.project(ctx.args[0]);
        const agent = agentName(o, ctx.env);
        if (o.count === 0) throw new UsageError("--count must be at least 1");
        const open = await openItems(ctx, project);
        const filter = await queueFilter(ctx, project);
        const openById = new Map(open.map((i) => [i.id, i]));
        const want = o.claim ? 1 : (o.count ?? 1);
        /** @type {any[]} */
        const ready = [];
        let blocked = 0;
        let lost = 0;
        for (const item of readyQueue(open, filter)) {
          if (ready.length >= want) break;
          if (!o["include-blocked"]) {
            const blockers = await openBlockers(ctx, item, openById);
            if (blockers.length) {
              blocked++;
              ctx.log(`[skip] ${item.identifier} is blocked by ${blockers.map(itemKey).join(", ")}`);
              continue;
            }
          }
          if (!o.claim) {
            ready.push(item);
            continue;
          }
          try {
            await claimItem(ctx, item, agent, { ...o, fromQueue: true });
          } catch (e) {
            if (!(e instanceof NothingToDo) || ++lost >= 25) throw e;
            ctx.log(`[skip] ${e.message}`);
            continue;
          }
          if (!ctx.c.dryRun) ctx.log(`[ok] ${agent} claimed ${item.identifier}`);
          return showClaimed(ctx, item);
        }
        if (!ready.length) {
          const waiting =
            filter.stateId || filter.groups.includes("backlog") ? 0 : readyQueue(open, { ...filter, groups: ["backlog"] }).length;
          throw new NothingToDo(
            `no ready work item in ${project.identifier}` +
              (blocked ? ` (${blocked} blocked by open dependencies)` : "") +
              (waiting ? `; ${waiting} matching work item(s) wait in backlog: add --state-group backlog,unstarted` : ""),
          );
        }
        emit(ctx, ready, () =>
          table(ready, [
            ["id", (i) => i.identifier],
            ["priority", (i) => i.priority],
            ["state", itemState],
            ["due", (i) => day(i.target_date)],
            ["name", (i) => i.name],
          ]),
        );
      },
    },
    pull: {
      summary: "Download the ready work items as Markdown briefs, in work order (blockers first), for an agent",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...QUEUE_OPTS,
        dir: { type: "string", desc: "Folder to write (default: .plane/<PROJECT>); it keeps itself out of git" },
        limit: { type: "int", desc: "Most work items to download (default 25; 0 = all)" },
        "ready-only": { type: "boolean", desc: "Leave out work items blocked by open dependencies" },
      },
      async run(ctx) {
        const o = ctx.opts;
        const project = await ctx.r.project(ctx.args[0]);
        const open = await openItems(ctx, project);
        const filter = await queueFilter(ctx, project);
        const openById = new Map(open.map((i) => [i.id, i]));
        const limit = o.limit === 0 ? Number.POSITIVE_INFINITY : (o.limit ?? 25);
        /** @type {Map<string, any[]>} */
        const blockers = new Map();
        /** @type {any[]} */
        const picked = [];
        for (const item of readyQueue(open, filter)) {
          if (picked.length >= limit) break;
          const b = await openBlockers(ctx, item, openById);
          if (b.length && o["ready-only"]) continue;
          blockers.set(item.id, b);
          picked.push(item);
        }
        if (!picked.length) throw new NothingToDo(`no work item to download in ${project.identifier}`);
        const ordered = workOrder(picked, blockers);

        const dir = String(o.dir ?? join(".plane", project.identifier));
        if (!isPullDir(dir)) {
          throw new UsageError(
            `${dir} has files of its own; pass a new or empty --dir (agent pull writes README.md and .gitignore there)`,
          );
        }
        /** @param {string} name @param {string} text */
        const save = (name, text) => {
          if (ctx.c.dryRun) ctx.log(`[dry-run] write ${join(dir, name)}`);
          else writeFileSync(join(dir, name), text);
        };
        if (!ctx.c.dryRun) {
          mkdirSync(dir, { recursive: true });
          // Briefs of earlier downloads that left the queue (done, claimed) would mislead: remove them.
          const keep = new Set(ordered.map((i) => `${i.identifier}.md`));
          const own = new RegExp(`^${project.identifier}-\\d+\\.md$`, "i");
          for (const f of readdirSync(dir)) if (own.test(f) && !keep.has(f)) unlinkSync(join(dir, f));
        }
        save(".gitignore", `${PULL_MARK}: keep these briefs out of git.\n*\n`);
        /** @type {any[]} */
        const rows = [];
        for (const [n, item] of ordered.entries()) {
          const full = await ctx.c.get(itemPath(ctx, item), { expand: ITEM_EXPAND });
          const blockedBy = blockers.get(item.id) ?? [];
          save(`${item.identifier}.md`, taskMarkdown(full, await listComments(ctx, full), blockedBy));
          rows.push({
            order: n + 1,
            identifier: item.identifier,
            name: item.name,
            priority: item.priority,
            due: day(item.target_date),
            blocked_by: blockedBy.map(itemKey),
            file: join(dir, `${item.identifier}.md`),
          });
        }
        /** @param {string} v */
        const cell = (v) => String(v).replace(/\|/g, "\\|");
        save(
          "README.md",
          [
            `# ${project.identifier}: work to do`,
            "",
            `Downloaded ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC by plane-so-skill. Work order: blockers first, then`,
            "priority, due date and age. Download again for fresh data; this folder keeps itself out of git.",
            "",
            "| # | Work item | Priority | Due | Blocked by | Title |",
            "| :- | :- | :- | :- | :- | :- |",
            ...rows.map(
              (r) =>
                `| ${r.order} | [${r.identifier}](${r.identifier}.md) | ${r.priority} | ${r.due} | ${r.blocked_by.join(", ")} | ${cell(r.name)} |`,
            ),
            "",
          ].join("\n"),
        );
        emit(ctx, { project: project.identifier, dir, items: rows }, () =>
          [
            table(rows, [
              ["#", (r) => r.order],
              ["id", (r) => r.identifier],
              ["priority", (r) => r.priority],
              ["blocked by", (r) => r.blocked_by.join(", ")],
              ["name", (r) => r.name],
            ]),
            `${ctx.c.dryRun ? "[dry-run] would write" : "[ok] wrote"} ${rows.length} brief(s) and an index to ${join(dir, "README.md")}`,
          ].join("\n"),
        );
      },
    },
    claim: {
      summary: "Claim a work item for this agent: race-safe; moves it to a started state and assigns it",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        state: { type: "string", desc: "State to move it to (default: the first started state)" },
        force: { type: "boolean", desc: "Take over another agent's claim, or claim a closed work item" },
        ...PROJECT_OPT,
        ...AGENT_OPT,
      },
      async run(ctx) {
        const agent = agentName(ctx.opts, ctx.env);
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project, { expand: "state" });
        await claimItem(ctx, item, agent, ctx.opts);
        if (!ctx.c.dryRun) ctx.log(`[ok] ${agent} claimed ${item.identifier}`);
        await showClaimed(ctx, item);
      },
    },
    log: {
      summary: "Post a progress note on a work item as this agent",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        text: { type: "string", desc: "The note, as plain text" },
        file: { type: "string", desc: "Read the note from a file (- for stdin)" },
        ...PROJECT_OPT,
        ...AGENT_OPT,
      },
      async run(ctx) {
        const agent = agentName(ctx.opts, ctx.env);
        const text = readText(ctx.opts, true);
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        await warnUnlessHolder(ctx, item, agent);
        await postMarker(ctx, item, "log", agent, agentHtml(agent, "posted an update:", text));
        if (!ctx.c.dryRun) ctx.log(`[ok] logged on ${item.identifier}`);
      },
    },
    done: {
      summary: "Finish a work item: attach links (the pull request), move it to a completed state, comment a summary",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        text: { type: "string", desc: "Summary of what was done" },
        file: { type: "string", desc: "Read the summary from a file (- for stdin)" },
        link: { type: "list", desc: "URL to attach, e.g. the pull request (repeatable)", noSplit: true },
        state: { type: "string", desc: 'State to move it to (default: the first completed state), e.g. "In Review"' },
        ...PROJECT_OPT,
        ...AGENT_OPT,
      },
      async run(ctx) {
        const o = ctx.opts;
        const agent = agentName(o, ctx.env);
        const text = readText(o, false);
        const item = await ctx.r.workItem(ctx.args[0], o.project, { expand: "state" });
        await warnUnlessHolder(ctx, item, agent);
        const state = await stateFor(ctx.r, item.project_id, "completed", o.state);
        const urls = o.link ?? [];
        if (urls.length) await addLinks(ctx, item, urls);
        const moved = state.id !== item.state_id;
        if (moved)
          await ctx.c.write("PATCH", itemPath(ctx, item), { state_id: state.id }, `move ${item.identifier} to ${state.name}`);
        const list = urls
          .map((/** @type {string} */ u) => `<li><a href="${escapeHtml(u)}">${escapeHtml(linkTitle(u) ?? u)}</a></li>`)
          .join("");
        const action = `finished this work item${moved ? ` and moved it to <strong>${escapeHtml(state.name)}</strong>` : ""}.`;
        await postMarker(ctx, item, "done", agent, agentHtml(agent, action, text) + (list ? `<ul>${list}</ul>` : ""));
        if (!ctx.c.dryRun) ctx.log(`[ok] ${item.identifier} is ${state.name}`);
      },
    },
    release: {
      summary: "Hand a work item back (blocked, unclear): reason comment, moved to backlog (out of the ready queue)",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        text: { type: "string", desc: "Why: what is missing, what was tried" },
        file: { type: "string", desc: "Read the reason from a file (- for stdin)" },
        state: { type: "string", desc: "State to move it to (default: the first backlog state; Todo puts it back in the queue)" },
        label: { type: "list", desc: "Labels to add, e.g. blocked (the existing ones stay)" },
        unassign: { type: "boolean", desc: "Remove the token's user from the assignees" },
        ...PROJECT_OPT,
        ...AGENT_OPT,
      },
      async run(ctx) {
        const o = ctx.opts;
        const agent = agentName(o, ctx.env);
        const text = readText(o, true);
        const item = await ctx.r.workItem(ctx.args[0], o.project, { expand: "state" });
        await warnUnlessHolder(ctx, item, agent);
        // Backlog takes it out of the ready queue, so a `next --claim` loop does not take it straight back.
        const state = await stateFor(ctx.r, item.project_id, ["backlog", "unstarted"], o.state);
        /** @type {Record<string, unknown>} */
        const body = {};
        if (state.id !== item.state_id) body.state_id = state.id;
        if (o.label) {
          const ids = [...(item.label_ids ?? [])];
          for (const l of o.label) {
            const id = (await ctx.r.named(item.project_id, "labels", l)).id;
            if (!ids.includes(id)) ids.push(id);
          }
          if (ids.length !== (item.label_ids ?? []).length) body.label_ids = ids;
        }
        if (o.unassign) {
          const me = await ctx.r.me();
          const assignees = item.assignee_ids ?? [];
          if (assignees.includes(me.id)) body.assignee_ids = assignees.filter((/** @type {string} */ id) => id !== me.id);
        }
        if (Object.keys(body).length) await ctx.c.write("PATCH", itemPath(ctx, item), body, `release ${item.identifier}`);
        const action = `released this work item${state.id !== item.state_id ? ` back to <strong>${escapeHtml(state.name)}</strong>` : ""}.`;
        await postMarker(ctx, item, "release", agent, agentHtml(agent, action, text));
        if (!ctx.c.dryRun) ctx.log(`[ok] released ${item.identifier} (${state.name})`);
      },
    },
    status: {
      summary: "Board overview: counts by state group, work in progress (stale flagged), what is up next",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...QUEUE_OPTS,
        next: { type: "int", desc: "How many upcoming work items to show (default 5)" },
        "stale-hours": { type: "int", desc: "Flag work in progress not updated for this many hours (default 24)" },
      },
      async run(ctx) {
        const o = ctx.opts;
        const project = await ctx.r.project(ctx.args[0]);
        const open = await openItems(ctx, project);
        const filter = await queueFilter(ctx, project);
        /** @type {Record<string, number | null>} */
        const counts = { triage: 0, backlog: 0, unstarted: 0, started: 0 };
        for (const i of open) {
          const group = i.state?.group;
          if (group in counts) counts[group] = (counts[group] ?? 0) + 1;
        }
        counts.completed = await countItems(ctx, project, { state_group: "completed" });
        counts.cancelled = await countItems(ctx, project, { state_group: "cancelled" });
        const staleMs = (o["stale-hours"] ?? 24) * 3_600_000;
        const now = Date.now();
        const wip = open
          .filter((i) => i.state?.group === "started")
          .sort((a, b) => cmp(String(a.updated_at ?? ""), String(b.updated_at ?? "")))
          .map((i) => ({ ...i, stale: now - Date.parse(i.updated_at) > staleMs }));
        const openById = new Map(open.map((i) => [i.id, i]));
        /** @type {any[]} */
        const next = [];
        for (const i of readyQueue(open, filter).slice(0, o.next ?? 5)) {
          next.push({ ...i, blocked_by: (await openBlockers(ctx, i, openById)).map(itemKey) });
        }
        const data = {
          project: { id: project.id, identifier: project.identifier, name: project.name },
          counts,
          in_progress: wip,
          up_next: next,
        };
        emit(ctx, data, () => {
          const tally = Object.entries(counts)
            .filter(([group, n]) => n !== 0 || group !== "triage")
            .map(([group, n]) => `${group} ${n ?? "?"}`)
            .join(" · ");
          /** @param {any} i */
          const who = (i) => (i.assignees ?? []).map((/** @type {any} */ a) => a.display_name ?? a.email).join(", ") || "-";
          return [
            `${project.identifier}  ${project.name}`,
            tally,
            "",
            `In progress (${wip.length})`,
            wip.length
              ? table(wip, [
                  ["id", (i) => i.identifier],
                  ["state", itemState],
                  ["assignees", who],
                  ["updated", (i) => `${ago(i.updated_at, now)}${i.stale ? " stale" : ""}`],
                  ["name", (i) => i.name],
                ])
              : "  nothing",
            "",
            `Up next (${next.length})`,
            next.length
              ? table(next, [
                  ["id", (i) => i.identifier],
                  ["priority", (i) => i.priority],
                  ["due", (i) => day(i.target_date)],
                  ["blocked by", (i) => i.blocked_by.join(", ")],
                  ["name", (i) => i.name],
                ])
              : "  nothing ready",
          ].join("\n");
        });
      },
    },
    plan: {
      summary: "Create work items from a JSON plan: dependencies, parent, cycle, module; re-runs skip what exists",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        file: { type: "string", desc: "The plan, as JSON (- for stdin); see the skill docs for the format", required: true },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const pid = project.id;
        const file = String(ctx.opts.file);
        let raw;
        try {
          raw = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
        } catch (e) {
          throw new UsageError(`cannot read the plan ${file}: ${e instanceof Error ? e.message : e}`);
        }
        const plan = parsePlan(raw, file === "-" ? "" : basename(file).replace(/\.[^.]*$/, ""));
        /** @param {string} key */
        const extId = (key) => `${plan.id}:${key}`;

        // Resolve every name first, so a typo fails before anything is written.
        const cycle = plan.cycle ? await ctx.r.named(pid, "cycles", plan.cycle) : null;
        assertCycleOpen(cycle, false);
        const mod = plan.module ? await ctx.r.named(pid, "modules", plan.module) : null;
        const labelNames = new Set([...plan.labels, ...plan.items.flatMap((it) => it.labels)]);
        if (plan.parent && typeof plan.parent === "object") for (const l of plan.parent.labels ?? []) labelNames.add(l);
        for (const l of labelNames) await ctx.r.named(pid, "labels", l);
        for (const s of new Set([plan.state, ...plan.items.map((it) => it.state)])) if (s) await ctx.r.named(pid, "states", s);
        // Work items without a state start in the first unstarted state, so agents see them as ready.
        const readyState = await stateFor(ctx.r, pid, "unstarted").catch(() => null);
        /** @type {Map<string, string>} */
        const outside = new Map();
        const keys = new Set(plan.items.map((it) => it.key));
        for (const d of new Set(plan.items.flatMap((it) => it.depends_on).filter((d) => !keys.has(d)))) {
          try {
            outside.set(d, (await ctx.r.workItem(d)).id);
          } catch (e) {
            if (e instanceof PlaneError && e.status === 404) {
              throw new UsageError(`the plan depends on ${d}, which is neither a key in the plan nor an existing work item`);
            }
            throw e;
          }
        }

        // Archived work items count too: a finished, auto-archived step must not be planned again.
        const listPlanned = async () => {
          const path = ctx.c.ws(`projects/${pid}/work-items/`);
          const rows = [
            ...(await ctx.c.listAll(path, { external_source: PLAN_SOURCE })),
            ...(await ctx.c.listAll(path, { external_source: PLAN_SOURCE, archived: "only" })),
          ];
          return new Map(
            rows
              .filter((i) => i.external_source === PLAN_SOURCE && String(i.external_id ?? "").startsWith(`${plan.id}:`))
              .map((i) => [String(i.external_id), i]),
          );
        };
        let existing = await listPlanned();

        let parentKey = typeof plan.parent === "string" ? (await ctx.r.workItem(plan.parent)).identifier : undefined;
        if (plan.parent && typeof plan.parent === "object") {
          const found = existing.get(extId("_parent"));
          if (found) parentKey = found.identifier;
          else {
            const body = await workItemBody(
              {
                name: plan.parent.name,
                description: plan.parent.description,
                priority: plan.parent.priority ?? plan.priority,
                label: plan.parent.labels?.length ? plan.parent.labels : undefined,
                "external-id": extId("_parent"),
                "external-source": PLAN_SOURCE,
              },
              ctx.r,
            );
            const created = await ctx.c.write(
              "POST",
              ctx.c.ws(`projects/${pid}/work-items/`),
              body,
              `create the parent ${plan.parent.name}`,
            );
            parentKey = created?.identifier ?? "<parent>";
          }
        }

        const missing = plan.items.filter((it) => !existing.has(extId(it.key)));
        /** @type {Record<string, unknown>[]} */
        const bodies = [];
        for (const it of missing) {
          const labels = [...new Set([...plan.labels, ...it.labels])];
          const body = await workItemBody(
            {
              name: it.name,
              description: it.description,
              priority: it.priority ?? plan.priority,
              state: it.state ?? plan.state,
              label: labels.length ? labels : undefined,
              assignee: it.assignees ?? plan.assignees,
              estimate: it.estimate,
              type: it.type,
              start: it.start,
              due: it.due,
              parent: parentKey,
              "external-id": extId(it.key),
              "external-source": PLAN_SOURCE,
            },
            ctx.r,
          );
          if (body.state === undefined && body.state_id === undefined && readyState) body.state_id = readyState.id;
          bodies.push(body);
        }
        for (let i = 0; i < bodies.length; i += 50) {
          const chunk = bodies.slice(i, i + 50);
          const res = await ctx.c.write(
            "POST",
            ctx.c.ws(`projects/${pid}/work-items/bulk-create/`),
            { items: chunk, all_or_none: true },
            `create ${chunk.length} work item(s) in ${project.identifier}`,
          );
          if (res && Number(res.failed) > 0) throw new PlaneError(409, "POST", "bulk-create", res);
        }
        if (missing.length && !ctx.c.dryRun) existing = await listPlanned();

        /** @param {string} key */
        const planned = (key) => existing.get(extId(key)) ?? { id: `<${key}>`, identifier: `<${key}>`, project_id: pid };
        for (const it of plan.items) {
          if (!it.depends_on.length) continue;
          const ids = it.depends_on.map((d) => outside.get(d) ?? planned(d).id);
          await ctx.c.write(
            "POST",
            depsPath(ctx, planned(it.key)),
            { relation_type: "blocked_by", work_item_ids: ids },
            `${planned(it.key).identifier} blocked by ${it.depends_on.map((d) => (outside.has(d) ? d : planned(d).identifier)).join(", ")}`,
          );
        }
        // Membership is checked on every run, so a run cut short is repaired by the next one. Work items
        // already in another cycle stay there (people move work between cycles).
        const all = plan.items.map((it) => planned(it.key)).filter((i) => !i.archived_at);
        const toCycle = all.filter((i) => !i.cycle_id).map((i) => i.id);
        if (cycle && toCycle.length) await changeCycleItems(ctx, project, cycle, { add: toCycle }, false);
        const toModule = mod ? all.filter((i) => !(i.module_ids ?? []).includes(mod.id)).map((i) => i.id) : [];
        if (mod && toModule.length) {
          await ctx.c.write(
            "POST",
            ctx.c.ws(`projects/${pid}/modules/${mod.id}/work-items/`),
            { add: toModule },
            `add to module ${mod.name}`,
          );
        }

        const isNew = new Set(missing.map((it) => it.key));
        const rows = plan.items.map((it) => ({
          key: it.key,
          identifier: planned(it.key).identifier,
          id: planned(it.key).id,
          status: isNew.has(it.key) ? (ctx.c.dryRun ? "would create" : "created") : "exists",
          depends_on: it.depends_on,
          name: it.name,
        }));
        emit(ctx, { plan: plan.id, parent: parentKey ?? null, items: rows }, () =>
          [
            `plan ${plan.id} in ${project.identifier}${parentKey ? ` under ${parentKey}` : ""}: ${missing.length} new, ${plan.items.length - missing.length} existing`,
            table(rows, [
              ["id", (r) => r.identifier],
              ["key", (r) => r.key],
              ["status", (r) => r.status],
              ["blocked by", (r) => r.depends_on.join(", ")],
              ["name", (r) => r.name],
            ]),
          ].join("\n"),
        );
      },
    },
  },

  projects: {
    list: {
      summary: "List projects",
      maxArgs: 0,
      opts: { search: { type: "string", desc: "Filter by identifier, name or description" } },
      async run(ctx) {
        let rows = await ctx.r.projects();
        if (ctx.opts.search) {
          const q = String(ctx.opts.search).toLowerCase();
          rows = rows.filter((p) => `${p.identifier} ${p.name} ${p.description ?? ""}`.toLowerCase().includes(q));
        }
        emit(ctx, rows, () =>
          table(rows, [
            ["identifier", (p) => p.identifier],
            ["name", (p) => p.name],
            ["visibility", (p) => (String(p.network) === "0" ? "private" : "workspace")],
            ["id", (p) => p.id],
          ]),
        );
      },
    },
    get: {
      summary: "Show a project with its states, labels and cycles",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const full = await ctx.c.get(ctx.c.ws(`projects/${project.id}/`));
        const [states, labels, cycles] = await Promise.all([
          ctx.r.list(project.id, "states"),
          ctx.r.list(project.id, "labels"),
          ctx.r.list(project.id, "cycles"),
        ]);
        emit(ctx, { ...full, states, labels, cycles }, () =>
          [
            `${full.identifier}  ${full.name}  (${full.id})`,
            full.description ? `\n${full.description}` : "",
            `\nStates: ${states.map((s) => `${s.name} [${s.group}]`).join(", ") || "-"}`,
            `Labels: ${labels.map((l) => l.name).join(", ") || "-"}`,
            `Cycles: ${cycles.map((c) => `${c.name} (${cycleStatus(c)})`).join(", ") || "-"}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      },
    },
    create: {
      summary: "Create a project (skipped when the identifier already exists)",
      write: true,
      maxArgs: 0,
      opts: {
        name: { type: "string", desc: "Project name", required: true },
        identifier: { type: "string", desc: "Short key used in work item ids, e.g. ENG (max 12)", required: true },
        description: { type: "string", desc: "Description" },
        visibility: { type: "string", desc: "workspace (default) or private", choices: ["workspace", "private"] },
      },
      async run(ctx) {
        const identifier = String(ctx.opts.identifier).toUpperCase();
        const existing = (await ctx.r.projects()).find((p) => String(p.identifier).toUpperCase() === identifier);
        if (existing) {
          ctx.log(`[ok] project ${identifier} already exists (${existing.id})`);
          if (ctx.json) ctx.out(JSON.stringify(existing, null, 2));
          return;
        }
        /** @type {Record<string, unknown>} */
        const body = { name: ctx.opts.name, identifier };
        if (ctx.opts.description) body.description = ctx.opts.description;
        if (ctx.opts.visibility) body.network = ctx.opts.visibility === "private" ? 0 : 2;
        const created = await ctx.c.write("POST", ctx.c.ws("projects/"), body, `create project ${identifier}`);
        if (created) emit(ctx, created, () => `[ok] created project ${created.identifier} (${created.id})`);
      },
    },
    update: {
      summary: "Update a project's name, description or visibility",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        name: { type: "string", desc: "New name" },
        description: { type: "string", desc: "New description" },
        visibility: { type: "string", desc: "workspace or private", choices: ["workspace", "private"] },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        /** @type {Record<string, unknown>} */
        const body = {};
        if (ctx.opts.name !== undefined) body.name = ctx.opts.name;
        if (ctx.opts.description !== undefined) body.description = ctx.opts.description;
        if (ctx.opts.visibility) body.network = ctx.opts.visibility === "private" ? 0 : 2;
        if (!Object.keys(body).length) throw new UsageError("nothing to update");
        const res = await ctx.c.write("PATCH", ctx.c.ws(`projects/${project.id}/`), body, `update project ${project.identifier}`);
        if (res) emit(ctx, res, () => `[ok] updated project ${project.identifier}`);
      },
    },
    archive: {
      summary: "Archive a project",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/archive/`),
          undefined,
          `archive project ${project.identifier}`,
        );
        if (!ctx.c.dryRun) ctx.log(`[ok] archived project ${project.identifier}`);
      },
    },
    delete: {
      summary: "Delete a project and everything in it (needs --yes)",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        if (!ctx.globals.yes && !ctx.c.dryRun) throw new UsageError(`deleting ${project.identifier} is permanent: add --yes`);
        await ctx.c.write("DELETE", ctx.c.ws(`projects/${project.id}/`), undefined, `delete project ${project.identifier}`);
        if (!ctx.c.dryRun) ctx.log(`[ok] deleted project ${project.identifier}`);
      },
    },
  },

  states: {
    list: {
      summary: "List a project's workflow states",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const rows = await ctx.r.list(project.id, "states");
        emit(ctx, rows, () =>
          table(rows, [
            ["name", (s) => s.name],
            ["group", (s) => s.group],
            ["default", (s) => (s.is_default ? "yes" : "")],
            ["color", (s) => s.color],
            ["id", (s) => s.id],
          ]),
        );
      },
    },
    create: {
      summary: "Create a state (skipped when the name exists)",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        name: { type: "string", desc: "State name", required: true },
        group: { type: "string", desc: STATE_GROUPS.join(", "), required: true, choices: STATE_GROUPS },
        color: { type: "string", desc: "Hex color (default: by group)" },
        description: { type: "string", desc: "Description" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const name = String(ctx.opts.name);
        const existing = (await ctx.r.list(project.id, "states")).find((s) => s.name.toLowerCase() === name.toLowerCase());
        if (existing) return void ctx.log(`[ok] state ${existing.name} already exists (${existing.id})`);
        const body = {
          name,
          group: ctx.opts.group,
          color: ctx.opts.color ?? GROUP_COLORS[ctx.opts.group],
          description: ctx.opts.description,
        };
        const res = await ctx.c.write("POST", ctx.c.ws(`projects/${project.id}/states/`), body, `create state ${name}`);
        if (res) emit(ctx, res, () => `[ok] created state ${res.name} (${res.id})`);
      },
    },
  },

  labels: {
    list: {
      summary: "List a project's labels",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const rows = await ctx.r.list(project.id, "labels");
        emit(ctx, rows, () =>
          table(rows, [
            ["name", (l) => l.name],
            ["color", (l) => l.color],
            ["id", (l) => l.id],
          ]),
        );
      },
    },
    create: {
      summary: "Create a label (skipped when the name exists)",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        name: { type: "string", desc: "Label name", required: true },
        color: { type: "string", desc: "Hex color" },
        parent: { type: "string", desc: "Parent label name or id" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const name = String(ctx.opts.name);
        const existing = (await ctx.r.list(project.id, "labels")).find((l) => l.name.toLowerCase() === name.toLowerCase());
        if (existing) return void ctx.log(`[ok] label ${existing.name} already exists (${existing.id})`);
        /** @type {Record<string, unknown>} */
        const body = { name };
        if (ctx.opts.color) body.color = ctx.opts.color;
        if (ctx.opts.parent) body.parent_id = (await ctx.r.named(project.id, "labels", ctx.opts.parent)).id;
        const res = await ctx.c.write("POST", ctx.c.ws(`projects/${project.id}/labels/`), body, `create label ${name}`);
        if (res) emit(ctx, res, () => `[ok] created label ${res.name} (${res.id})`);
      },
    },
  },

  members: {
    list: {
      summary: "List workspace members, or a project's members",
      args: "[project]",
      maxArgs: 1,
      async run(ctx) {
        const path = ctx.args[0] ? ctx.c.ws(`projects/${(await ctx.r.project(ctx.args[0])).id}/members/`) : ctx.c.ws("members/");
        const rows = await ctx.c.listAll(path, { expand: "member" });
        emit(ctx, rows, () =>
          table(rows, [
            ["name", (m) => m.member?.display_name ?? ""],
            ["email", (m) => m.member?.email ?? ""],
            ["role", (m) => m.role],
            ["user id", (m) => m.member_id ?? m.member?.id],
          ]),
        );
      },
    },
  },

  items: {
    list: {
      summary: "List work items in a project",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      opts: {
        state: { type: "string", desc: "State name or id" },
        "state-group": { type: "list", desc: `${STATE_GROUPS.join(", ")} (comma-separated for several)`, choices: STATE_GROUPS },
        priority: { type: "list", desc: `${PRIORITIES.join(", ")} (comma-separated for several)`, choices: PRIORITIES },
        assignee: { type: "string", desc: "me, an email or a user id" },
        label: { type: "string", desc: "Label name or id" },
        cycle: { type: "string", desc: "Cycle name or id" },
        module: { type: "string", desc: "Module name or id" },
        parent: { type: "string", desc: "Parent work item (PROJ-123 or id)" },
        search: { type: "string", desc: "Match in the title" },
        archived: { type: "boolean", desc: "Only archived work items" },
        limit: { type: "int", desc: "Maximum rows (default 100; 0 = all)" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const o = ctx.opts;
        /** @type {Query} */
        const query = {
          expand: "state",
          search: o.search,
          priority__in: o.priority?.join(","),
          state_group__in: o["state-group"]?.join(","),
        };
        if (o.state) query.state_id = (await ctx.r.named(project.id, "states", o.state)).id;
        if (o.label) query.label_id = (await ctx.r.named(project.id, "labels", o.label)).id;
        if (o.cycle) query.cycle_id = (await ctx.r.named(project.id, "cycles", o.cycle)).id;
        if (o.module) query.module_id = (await ctx.r.named(project.id, "modules", o.module)).id;
        if (o.assignee) query.assignee_id = await ctx.r.userId(o.assignee);
        if (o.parent) query.parent_id = isUuid(o.parent) ? o.parent : (await ctx.r.workItem(o.parent)).id;
        if (o.archived) query.archived = "only";
        const limit = o.limit === 0 ? Number.POSITIVE_INFINITY : (o.limit ?? 100);
        const rows = await ctx.c.listAll(ctx.c.ws(`projects/${project.id}/work-items/`), query, limit);
        if (rows.length === limit) ctx.log(`[more] showing the first ${limit}; pass --limit 0 for all`);
        emit(ctx, rows, () =>
          table(rows, [
            ["id", (i) => i.identifier ?? `${project.identifier}-${i.sequence_id}`],
            ["state", itemState],
            ["priority", (i) => i.priority],
            ["due", (i) => day(i.target_date)],
            ["name", (i) => i.name],
          ]),
        );
      },
    },
    get: {
      summary: "Show a work item (PROJ-123, or a UUID with --project)",
      args: "<work-item>",
      minArgs: 1,
      maxArgs: 1,
      opts: {
        project: { type: "string", desc: "Project, when the work item is given by UUID" },
        comments: { type: "boolean", desc: "Also show the comments" },
      },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project, { expand: ITEM_EXPAND });
        const comments = ctx.opts.comments ? await listComments(ctx, item) : undefined;
        emit(ctx, comments ? { ...item, comments } : item, () => renderItem(item, comments));
      },
    },
    create: {
      summary: "Create a work item",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...ITEM_FIELDS,
        name: { type: "string", desc: "Title", required: true },
        "external-id": { type: "string", desc: "Your system's id: with --external-source, an existing match is reused" },
        "external-source": { type: "string", desc: "Your system's name, e.g. github" },
        "allow-ended": { type: "boolean", desc: "With --cycle on an ended cycle: clear its dates, add, restore them" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const o = ctx.opts;
        if (o["external-id"] && o["external-source"]) {
          const existing = (
            await ctx.c.listAll(
              ctx.c.ws(`projects/${project.id}/work-items/`),
              { external_id: o["external-id"], external_source: o["external-source"] },
              50,
            )
          ).find((i) => i.external_id === o["external-id"] && i.external_source === o["external-source"]);
          if (existing) {
            ctx.log(`[ok] ${existing.identifier} already exists for ${o["external-source"]}:${o["external-id"]}`);
            if (ctx.json) ctx.out(JSON.stringify(existing, null, 2));
            return;
          }
        }
        const body = await workItemBody(o, ctx.r);
        const cycle = o.cycle ? await ctx.r.named(project.id, "cycles", o.cycle) : null;
        assertCycleOpen(cycle, Boolean(o["allow-ended"]));
        const modules = [];
        for (const m of o.module ?? []) modules.push(await ctx.r.named(project.id, "modules", m));
        const created = await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/work-items/`),
          body,
          `create work item in ${project.identifier}`,
        );
        const id = created?.id ?? "<new-id>";
        if (cycle) await changeCycleItems(ctx, project, cycle, { add: [id] }, Boolean(o["allow-ended"]));
        for (const m of modules) {
          await ctx.c.write(
            "POST",
            ctx.c.ws(`projects/${project.id}/modules/${m.id}/work-items/`),
            { add: [id] },
            `add to module ${m.name}`,
          );
        }
        if (created) emit(ctx, created, () => `[ok] created ${created.identifier ?? created.id}: ${created.name}`);
      },
    },
    upsert: {
      summary: "Create, or update, the work item with this --external-source/--external-id pair (for syncs)",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...ITEM_FIELDS,
        name: { type: "string", desc: "Title", required: true },
        "external-id": { type: "string", desc: "Your system's id for this work item", required: true },
        "external-source": { type: "string", desc: "Your system's name, e.g. github", required: true },
        module: { type: "list", desc: "Module names or ids; replaces the work item's modules (repeatable)" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const o = ctx.opts;
        const body = await workItemBody(o, ctx.r);
        if (o.cycle !== undefined)
          body.cycle_id = o.cycle === "none" ? null : (await ctx.r.named(project.id, "cycles", o.cycle)).id;
        if (o.module !== undefined) {
          /** @type {string[]} */
          const ids = [];
          for (const m of o.module) ids.push((await ctx.r.named(project.id, "modules", m)).id);
          body.module_ids = ids;
        }
        const res = await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/work-items/upsert/`),
          body,
          `upsert ${o["external-source"]}:${o["external-id"]} in ${project.identifier}`,
        );
        if (!res) return;
        const how = ctx.c.last?.headers.get("x-plane-upsert") ?? (ctx.c.last?.status === 201 ? "created" : "updated");
        emit(ctx, res, () => `[ok] ${how} ${res.identifier ?? res.id}: ${res.name}`);
      },
    },
    update: {
      summary: "Update a work item (only the fields you pass change)",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        ...ITEM_FIELDS,
        project: { type: "string", desc: "Project, when the work item is given by UUID" },
        "allow-ended": { type: "boolean", desc: "With --cycle on an ended cycle: clear its dates, add, restore them" },
      },
      async run(ctx) {
        const o = ctx.opts;
        const item = await ctx.r.workItem(ctx.args[0], o.project);
        const project = await ctx.r.project(item.project_id);
        const body = await workItemBody(o, ctx.r);
        if (!Object.keys(body).length && o.cycle === undefined && o.module === undefined)
          throw new UsageError("nothing to update");
        let res = item;
        if (Object.keys(body).length) {
          res = await ctx.c.write(
            "PATCH",
            ctx.c.ws(`projects/${project.id}/work-items/${item.id}/`),
            body,
            `update ${item.identifier}`,
          );
        }
        if (o.cycle === "none") {
          if (item.cycle_id) {
            await changeCycleItems(ctx, project, { id: item.cycle_id, name: item.cycle_id }, { remove: [item.id] }, false);
          }
        } else if (o.cycle !== undefined) {
          const cycle = await ctx.r.named(project.id, "cycles", o.cycle);
          if (cycle.id !== item.cycle_id) assertCycleOpen(cycle, Boolean(o["allow-ended"]));
          if (cycle.id !== item.cycle_id)
            await changeCycleItems(ctx, project, cycle, { add: [item.id] }, Boolean(o["allow-ended"]));
        }
        for (const m of o.module ?? []) {
          const mod = await ctx.r.named(project.id, "modules", m);
          await ctx.c.write(
            "POST",
            ctx.c.ws(`projects/${project.id}/modules/${mod.id}/work-items/`),
            { add: [item.id] },
            `add to module ${mod.name}`,
          );
        }
        if (!ctx.c.dryRun) emit(ctx, res, () => `[ok] updated ${item.identifier}`);
      },
    },
    archive: {
      summary: "Archive a work item (its state must be completed or cancelled)",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/archive/`),
          undefined,
          `archive ${item.identifier}`,
        );
        if (!ctx.c.dryRun) ctx.log(`[ok] archived ${item.identifier}`);
      },
    },
    delete: {
      summary: "Delete a work item (needs --yes)",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        if (!ctx.globals.yes && !ctx.c.dryRun) throw new UsageError(`deleting ${item.identifier} is permanent: add --yes`);
        await ctx.c.write(
          "DELETE",
          ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/`),
          undefined,
          `delete ${item.identifier}`,
        );
        if (!ctx.c.dryRun) ctx.log(`[ok] deleted ${item.identifier}`);
      },
    },
  },

  comments: {
    list: {
      summary: "List a work item's comments",
      args: "<work-item>",
      minArgs: 1,
      maxArgs: 1,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const rows = await listComments(ctx, item);
        emit(ctx, rows, () =>
          table(rows, [
            ["date", (c) => day(c.created_at)],
            ["author", (c) => c.actor?.display_name ?? c.actor_id ?? ""],
            ["comment", (c) => htmlToText(c.comment_html)],
          ]),
        );
      },
    },
    add: {
      summary: "Comment on a work item",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        project: { type: "string", desc: "Project, when the work item is given by UUID" },
        text: { type: "string", desc: "Comment as plain text" },
        file: { type: "string", desc: "Read the plain-text comment from a file (- for stdin)" },
        html: { type: "string", desc: "Comment as HTML" },
      },
      async run(ctx) {
        const o = ctx.opts;
        const given = ["text", "file", "html"].filter((k) => o[k] !== undefined);
        if (given.length !== 1) throw new UsageError("pass exactly one of --text, --file, --html");
        const html = o.html ?? textToHtml(o.text ?? readFileSync(o.file === "-" ? 0 : String(o.file), "utf8"));
        const item = await ctx.r.workItem(ctx.args[0], o.project);
        const res = await ctx.c.write("POST", commentsPath(ctx, item), { comment_html: html }, `comment on ${item.identifier}`);
        if (res) emit(ctx, res, () => `[ok] commented on ${item.identifier}`);
      },
    },
  },

  links: {
    list: {
      summary: "List a work item's links",
      args: "<work-item>",
      minArgs: 1,
      maxArgs: 1,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const rows = await ctx.c.listAll(linksPath(ctx, item));
        emit(ctx, rows, () =>
          table(rows, [
            ["title", (l) => l.title ?? ""],
            ["url", (l) => l.url],
            ["id", (l) => l.id],
          ]),
        );
      },
    },
    add: {
      summary: "Attach a link (pull request, doc, build) to a work item; an existing URL is skipped",
      args: "<work-item> <url>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      opts: {
        title: { type: "string", desc: "Display title (default: derived for GitHub/GitLab pull requests)" },
        project: { type: "string", desc: "Project, when the work item is given by UUID" },
      },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const [added] = await addLinks(ctx, item, [ctx.args[1]], ctx.opts.title);
        if (added) emit(ctx, added, () => `[ok] linked ${ctx.args[1]} to ${item.identifier}`);
      },
    },
    remove: {
      summary: "Remove a link from a work item (by link id or URL)",
      args: "<work-item> <link>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const ref = ctx.args[1];
        const link = (await ctx.c.listAll(linksPath(ctx, item))).find((l) => l.id === ref || l.url === ref);
        if (!link) throw new UsageError(`${item.identifier} has no link ${ref}`);
        await ctx.c.write("DELETE", `${linksPath(ctx, item)}${link.id}/`, undefined, `remove link ${link.url}`);
        if (!ctx.c.dryRun) ctx.log(`[ok] removed ${link.url} from ${item.identifier}`);
      },
    },
  },

  deps: {
    list: {
      summary: "Show what blocks a work item and what it blocks",
      args: "<work-item>",
      minArgs: 1,
      maxArgs: 1,
      opts: { project: { type: "string", desc: "Project, when the work item is given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const deps = await ctx.c.get(depsPath(ctx, item));
        /** @type {Record<string, any[]>} */
        const shown = {};
        for (const kind of DEPENDENCY_TYPES) {
          shown[kind] = [];
          for (const id of deps?.[kind] ?? []) shown[kind].push(await peekItem(ctx, item.project_id, id));
        }
        emit(ctx, shown, () => {
          const lines = DEPENDENCY_TYPES.filter((k) => shown[k].length).map(
            (k) => `${k}: ${shown[k].map((d) => (d.identifier ? `${d.identifier} (${itemState(d)})` : d.id)).join(", ")}`,
          );
          return lines.length ? lines.join("\n") : `${item.identifier} has no dependencies`;
        });
      },
    },
    add: {
      summary: "Add dependencies: --blocked-by items must finish first; --blocks items wait for this one",
      args: "<work-item>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        "blocked-by": { type: "list", desc: "Work items that block this one (PROJ-123, repeatable or comma-separated)" },
        blocks: { type: "list", desc: "Work items this one blocks" },
        project: { type: "string", desc: "Project, when the work item is given by UUID" },
      },
      async run(ctx) {
        const o = ctx.opts;
        if (!o["blocked-by"] && !o.blocks) throw new UsageError("pass --blocked-by and/or --blocks");
        const item = await ctx.r.workItem(ctx.args[0], o.project);
        for (const [option, relation] of /** @type {const} */ ([
          ["blocked-by", "blocked_by"],
          ["blocks", "blocking"],
        ])) {
          if (!o[option]) continue;
          const ids = await ctx.r.workItemIds(o[option], item.project_id);
          if (ids.includes(item.id)) throw new UsageError(`${item.identifier} cannot depend on itself`);
          await ctx.c.write(
            "POST",
            depsPath(ctx, item),
            { relation_type: relation, work_item_ids: ids },
            `${item.identifier} ${relation.replace("_", " ")} ${o[option].join(", ")}`,
          );
        }
        if (!ctx.c.dryRun) ctx.log(`[ok] updated the dependencies of ${item.identifier}`);
      },
    },
    remove: {
      summary: "Remove the dependency between two work items (either direction)",
      args: "<work-item> <other-work-item>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      opts: { project: { type: "string", desc: "Project, when the work items are given by UUID" } },
      async run(ctx) {
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project);
        const [other] = await ctx.r.workItemIds([ctx.args[1]], item.project_id);
        await ctx.c.write("DELETE", `${depsPath(ctx, item)}${other}/`, undefined, `remove ${item.identifier} <-> ${ctx.args[1]}`);
        if (!ctx.c.dryRun) ctx.log(`[ok] removed the dependency between ${item.identifier} and ${ctx.args[1]}`);
      },
    },
  },

  cycles: {
    list: {
      summary: "List a project's cycles",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      opts: { archived: { type: "boolean", desc: "Archived cycles instead" } },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const rows = ctx.opts.archived
          ? await ctx.c.listAll(ctx.c.ws(`projects/${project.id}/cycles/`), { is_archived: true })
          : await ctx.r.list(project.id, "cycles");
        emit(ctx, rows, () =>
          table(rows, [
            ["name", (c) => c.name],
            ["status", (c) => cycleStatus(c)],
            ["start", (c) => day(c.start_date)],
            ["end", (c) => day(c.end_date)],
            ["id", (c) => c.id],
          ]),
        );
      },
    },
    get: {
      summary: "Show a cycle and its work items",
      args: "<project> <cycle>",
      minArgs: 2,
      maxArgs: 2,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        const items = await ctx.c.listAll(ctx.c.ws(`projects/${project.id}/work-items/`), {
          cycle_id: cycle.id,
          expand: "state",
        });
        emit(ctx, { ...cycle, work_items: items }, () =>
          [
            `${cycle.name}  (${cycleStatus(cycle)}, ${day(cycle.start_date) || "?"} -> ${day(cycle.end_date) || "?"})  ${cycle.id}`,
            cycle.description ? cycle.description : "",
            items.length
              ? table(items, [
                  ["id", (i) => i.identifier],
                  ["state", itemState],
                  ["name", (i) => i.name],
                ])
              : "(no work items)",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      },
    },
    create: {
      summary: "Create a cycle (skipped when the name exists); --items fills it, even for past dates",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        name: { type: "string", desc: "Cycle name", required: true },
        start: { type: "string", desc: "Start date YYYY-MM-DD" },
        end: { type: "string", desc: "End date YYYY-MM-DD" },
        description: { type: "string", desc: "Description" },
        timezone: { type: "string", desc: "IANA time zone for the dates, e.g. Europe/London" },
        items: { type: "list", desc: "Work items to add (PROJ-123, repeatable or comma-separated)" },
        "allow-ended": { type: "boolean", desc: "Existing ended cycle: clear its dates, add the items, restore them" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const o = ctx.opts;
        const name = String(o.name);
        let cycle = (await ctx.r.list(project.id, "cycles")).find((c) => c.name.toLowerCase() === name.toLowerCase());
        const dates = {
          start_date: o.start !== undefined ? toDateTime(o.start) : undefined,
          end_date: o.end !== undefined ? toDateTime(o.end) : undefined,
        };
        const ids = o.items ? await ctx.r.workItemIds(o.items, project.id) : [];
        if (cycle) {
          ctx.log(`[ok] cycle ${cycle.name} already exists (${cycle.id})`);
          if (ids.length) assertCycleOpen(cycle, Boolean(o["allow-ended"]));
        } else {
          // Plane refuses new items in a cycle whose end date has passed: create it undated, fill it, then date it.
          const pastWithItems = ids.length && dates.end_date && Date.parse(dates.end_date) < Date.now();
          /** @type {Record<string, unknown>} */
          const body = { name, description: o.description, timezone: o.timezone, project_id: project.id };
          if (!pastWithItems) Object.assign(body, dates);
          cycle = await ctx.c.write("POST", ctx.c.ws(`projects/${project.id}/cycles/`), body, `create cycle ${name}`);
          cycle ??= { id: "<new-cycle-id>", name };
          try {
            if (ids.length) await changeCycleItems(ctx, project, cycle, { add: ids }, false);
          } finally {
            if (pastWithItems) {
              await ctx.c.write(
                "PATCH",
                ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`),
                dates,
                `set the dates of ${name}`,
              );
            }
          }
          if (!ctx.c.dryRun) emit(ctx, cycle, () => `[ok] created cycle ${name} (${cycle?.id})`);
          return;
        }
        if (ids.length) await changeCycleItems(ctx, project, cycle, { add: ids }, Boolean(o["allow-ended"]));
        // An undated cycle (e.g. left by a run cut short) takes the given dates; a dated one keeps its own.
        const given = Object.fromEntries(Object.entries(dates).filter(([, v]) => v !== undefined));
        if (Object.keys(given).length) {
          if (!cycle.start_date && !cycle.end_date) {
            await ctx.c.write(
              "PATCH",
              ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`),
              given,
              `set the dates of ${cycle.name}`,
            );
          } else if (Object.entries(given).some(([k, v]) => Date.parse(String(v)) !== Date.parse(String(cycle[k])))) {
            ctx.log(`[warn] cycle ${cycle.name} keeps its dates; change them with: cycles update`);
          }
        }
      },
    },
    update: {
      summary: "Update a cycle's name, dates or description",
      args: "<project> <cycle>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      opts: {
        name: { type: "string", desc: "New name" },
        start: { type: "string", desc: "Start date YYYY-MM-DD (none to clear)" },
        end: { type: "string", desc: "End date YYYY-MM-DD (none to clear)" },
        description: { type: "string", desc: "Description" },
        timezone: { type: "string", desc: "IANA time zone" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        const o = ctx.opts;
        /** @type {Record<string, unknown>} */
        const body = {};
        if (o.name !== undefined) body.name = o.name;
        if (o.description !== undefined) body.description = o.description;
        if (o.timezone !== undefined) body.timezone = o.timezone;
        if (o.start !== undefined) body.start_date = toDateTime(o.start);
        if (o.end !== undefined) body.end_date = toDateTime(o.end);
        if (!Object.keys(body).length) throw new UsageError("nothing to update");
        const res = await ctx.c.write(
          "PATCH",
          ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`),
          body,
          `update cycle ${cycle.name}`,
        );
        if (res) emit(ctx, res, () => `[ok] updated cycle ${cycle.name}`);
      },
    },
    "add-items": {
      summary: "Add work items to a cycle",
      args: "<project> <cycle> <work-item>...",
      write: true,
      minArgs: 3,
      opts: { "allow-ended": { type: "boolean", desc: "Ended cycle: clear its dates, add, restore them" } },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        assertCycleOpen(cycle, Boolean(ctx.opts["allow-ended"]));
        const ids = await ctx.r.workItemIds(ctx.args.slice(2), project.id);
        const res = await changeCycleItems(ctx, project, cycle, { add: ids }, Boolean(ctx.opts["allow-ended"]));
        if (res) emit(ctx, res, () => `[ok] added ${ids.length} work item(s) to ${cycle.name}`);
      },
    },
    "remove-items": {
      summary: "Remove work items from a cycle",
      args: "<project> <cycle> <work-item>...",
      write: true,
      minArgs: 3,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        const ids = await ctx.r.workItemIds(ctx.args.slice(2), project.id);
        const res = await changeCycleItems(ctx, project, cycle, { remove: ids }, false);
        if (res) emit(ctx, res, () => `[ok] removed ${ids.length} work item(s) from ${cycle.name}`);
      },
    },
    archive: {
      summary: "Archive a cycle (it must have ended)",
      args: "<project> <cycle>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/archive/`),
          undefined,
          `archive cycle ${cycle.name}`,
        );
        if (!ctx.c.dryRun) ctx.log(`[ok] archived cycle ${cycle.name}`);
      },
    },
    delete: {
      summary: "Delete a cycle (needs --yes; its work items stay)",
      args: "<project> <cycle>",
      write: true,
      minArgs: 2,
      maxArgs: 2,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const cycle = await ctx.r.named(project.id, "cycles", ctx.args[1]);
        if (!ctx.globals.yes && !ctx.c.dryRun) throw new UsageError(`deleting cycle ${cycle.name} is permanent: add --yes`);
        await ctx.c.write(
          "DELETE",
          ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`),
          undefined,
          `delete cycle ${cycle.name}`,
        );
        if (!ctx.c.dryRun) ctx.log(`[ok] deleted cycle ${cycle.name}`);
      },
    },
  },

  modules: {
    list: {
      summary: "List a project's modules",
      args: "<project>",
      minArgs: 1,
      maxArgs: 1,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const rows = await ctx.r.list(project.id, "modules");
        emit(ctx, rows, () =>
          table(rows, [
            ["name", (m) => m.name],
            ["status", (m) => m.status],
            ["start", (m) => day(m.start_date)],
            ["target", (m) => day(m.target_date)],
            ["id", (m) => m.id],
          ]),
        );
      },
    },
    create: {
      summary: "Create a module (skipped when the name exists)",
      args: "<project>",
      write: true,
      minArgs: 1,
      maxArgs: 1,
      opts: {
        name: { type: "string", desc: "Module name", required: true },
        status: { type: "string", desc: MODULE_STATUSES.join(", "), choices: MODULE_STATUSES },
        start: { type: "string", desc: "Start date YYYY-MM-DD" },
        target: { type: "string", desc: "Target date YYYY-MM-DD" },
        description: { type: "string", desc: "Description" },
      },
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const o = ctx.opts;
        const name = String(o.name);
        const existing = (await ctx.r.list(project.id, "modules")).find((m) => m.name.toLowerCase() === name.toLowerCase());
        if (existing) return void ctx.log(`[ok] module ${existing.name} already exists (${existing.id})`);
        /** @type {Record<string, unknown>} */
        const body = { name, status: o.status, description: o.description };
        if (o.start !== undefined) body.start_date = toDate(o.start);
        if (o.target !== undefined) body.target_date = toDate(o.target);
        const res = await ctx.c.write("POST", ctx.c.ws(`projects/${project.id}/modules/`), body, `create module ${name}`);
        if (res) emit(ctx, res, () => `[ok] created module ${res.name} (${res.id})`);
      },
    },
    "add-items": {
      summary: "Add work items to a module",
      args: "<project> <module> <work-item>...",
      write: true,
      minArgs: 3,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const mod = await ctx.r.named(project.id, "modules", ctx.args[1]);
        const ids = await ctx.r.workItemIds(ctx.args.slice(2), project.id);
        const res = await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/modules/${mod.id}/work-items/`),
          { add: ids },
          `add to module ${mod.name}`,
        );
        if (res) emit(ctx, res, () => `[ok] added ${ids.length} work item(s) to ${mod.name}`);
      },
    },
    "remove-items": {
      summary: "Remove work items from a module",
      args: "<project> <module> <work-item>...",
      write: true,
      minArgs: 3,
      async run(ctx) {
        const project = await ctx.r.project(ctx.args[0]);
        const mod = await ctx.r.named(project.id, "modules", ctx.args[1]);
        const ids = await ctx.r.workItemIds(ctx.args.slice(2), project.id);
        const res = await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${project.id}/modules/${mod.id}/work-items/`),
          { remove: ids },
          `remove from module ${mod.name}`,
        );
        if (res) emit(ctx, res, () => `[ok] removed ${ids.length} work item(s) from ${mod.name}`);
      },
    },
  },

  raw: {
    "": {
      summary: "Send any API request (path relative to the workspace, or starting with /api/)",
      args: "<METHOD> <path>",
      minArgs: 2,
      maxArgs: 2,
      opts: {
        data: { type: "string", desc: "JSON request body" },
        "data-file": { type: "string", desc: "Read the JSON body from a file (- for stdin)" },
        query: { type: "list", desc: "Query parameter key=value (repeatable)", noSplit: true },
        all: { type: "boolean", desc: "GET every page of a list endpoint" },
      },
      async run(ctx) {
        const method = ctx.args[0].toUpperCase();
        if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new UsageError(`unsupported method ${method}`);
        let path = ctx.args[1].replace(/\{(slug|workspace)\}/g, encodeURIComponent(ctx.c.workspace));
        if (!path.startsWith("/api/")) path = ctx.c.ws(path);
        /** @type {Query} */
        const query = {};
        for (const pair of ctx.opts.query ?? []) {
          const eq = pair.indexOf("=");
          if (eq < 1) throw new UsageError(`--query takes key=value, got ${pair}`);
          query[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
        let body;
        const rawBody =
          ctx.opts.data ??
          (ctx.opts["data-file"] !== undefined
            ? readFileSync(ctx.opts["data-file"] === "-" ? 0 : ctx.opts["data-file"], "utf8")
            : undefined);
        if (rawBody !== undefined) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            throw new UsageError("--data is not valid JSON");
          }
        }
        let res;
        if (method === "GET") res = ctx.opts.all ? await ctx.c.listAll(path, query) : await ctx.c.get(path, query);
        else if (ctx.c.dryRun)
          return void ctx.log(`[dry-run] ${method} ${path} ${body === undefined ? "" : JSON.stringify(body)}`);
        else res = await ctx.c.request(method, path, { query, body });
        ctx.out(JSON.stringify(res, null, 2));
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

const BIN = "plane-so-skill";

/** @param {Record<string, OptSpec>} opts */
function optionLines(opts) {
  return Object.entries(opts).map(([name, o]) => {
    const flag = `--${name}${o.type === "boolean" ? "" : o.type === "list" ? " <value>..." : " <value>"}`;
    return `  ${flag.padEnd(28)} ${o.desc}${o.required ? " (required)" : ""}`;
  });
}

export function mainHelp() {
  const lines = [
    `${BIN} ${VERSION}: Plane (plane.so) from the command line, for people and coding agents.`,
    "",
    `Usage: ${BIN} <command> [subcommand] [args] [options]`,
    "",
    "Commands:",
  ];
  for (const [group, subs] of Object.entries(COMMANDS)) {
    for (const [sub, cmd] of Object.entries(subs)) {
      const name = [group, sub].filter(Boolean).join(" ");
      lines.push(`  ${`${name} ${cmd.args ?? ""}`.trimEnd().padEnd(44)} ${cmd.summary}`);
    }
  }
  lines.push(
    "",
    "Global options:",
    ...optionLines(GLOBAL_OPTS),
    "",
    "Environment: PLANE_API_KEY (or PLANE_TOKEN), PLANE_WORKSPACE_SLUG, PLANE_API_URL (default https://api.plane.so),",
    "PLANE_AGENT_NAME (default --agent for the agent commands).",
    "Projects are given by identifier (ENG), name or id; work items by PROJ-123; states, labels, cycles and",
    "modules by name or id. Run any command with --help for its options.",
    "Exit codes: 0 ok, 1 API error, 2 usage error, 3 nothing to do (agent next/claim: no ready work item, or",
    "another agent holds the claim).",
  );
  return lines.join("\n");
}

/** @param {string} group @param {string} sub @param {Command} cmd */
export function commandHelp(group, sub, cmd) {
  const name = [group, sub].filter(Boolean).join(" ");
  const lines = [`${`Usage: ${BIN} ${name} ${cmd.args ?? ""}`.trimEnd()} [options]`, "", cmd.summary];
  if (cmd.opts && Object.keys(cmd.opts).length) lines.push("", "Options:", ...optionLines(cmd.opts));
  lines.push("", "Global options: --json --dry-run --yes --env-file --workspace --api-url");
  return lines.join("\n");
}

/** @param {string} group */
function groupHelp(group) {
  const subs = COMMANDS[group];
  return [
    `Usage: ${BIN} ${group} <subcommand> [options]`,
    "",
    ...Object.entries(subs).map(([sub, cmd]) => `  ${`${sub} ${cmd.args ?? ""}`.trimEnd().padEnd(40)} ${cmd.summary}`),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Runs the CLI. Returns the exit code: 0 ok, 1 API error, 2 usage error.
 * @param {string[]} argv arguments after the program name
 * @param {{env?: Record<string, string | undefined>, out?: (s: string) => void, err?: (s: string) => void,
 *   fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>}} [io]
 */
export async function main(argv, io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));
  try {
    // 1. Find <command> [subcommand], skipping global options (and the values of string ones).
    /** @type {number[]} */
    const picked = [];
    let group = "";
    let sub = "";
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i];
      if (token === "--") break;
      if (token.startsWith("-")) {
        const name = token.replace(/^-+/, "").split("=")[0];
        if (GLOBAL_OPTS[name]?.type === "string" && !token.includes("=")) i++;
        continue;
      }
      if (!group) {
        group = token;
        picked.push(i);
        if (!COMMANDS[group]) throw new UsageError(`unknown command ${group}`);
        if (COMMANDS[group][""]) break;
      } else {
        sub = token;
        picked.push(i);
        break;
      }
    }
    const rest = argv.filter((_, i) => !picked.includes(i));
    if (!group) {
      const { opts } = parseTokens(rest, GLOBAL_OPTS);
      out(opts.version ? VERSION : mainHelp());
      return 0;
    }
    const subs = COMMANDS[group];
    const cmd = subs[sub];
    if (!cmd) {
      const { opts } = parseTokens(rest, GLOBAL_OPTS);
      if (!sub || opts.help) {
        out(groupHelp(group));
        return sub ? 0 : 2;
      }
      throw new UsageError(`unknown subcommand ${group} ${sub}; try: ${BIN} ${group} --help`);
    }

    // 2. Parse the command's options.
    const { positionals, opts } = parseTokens(rest, { ...GLOBAL_OPTS, ...(cmd.opts ?? {}) });
    if (opts.help) {
      out(commandHelp(group, sub, cmd));
      return 0;
    }
    if (opts.version) {
      out(VERSION);
      return 0;
    }
    const name = [group, sub].filter(Boolean).join(" ");
    if (positionals.length < (cmd.minArgs ?? 0) || positionals.length > (cmd.maxArgs ?? Number.POSITIVE_INFINITY)) {
      throw new UsageError(`usage: ${BIN} ${name} ${cmd.args ?? ""}`.trimEnd());
    }
    for (const [key, spec] of Object.entries(cmd.opts ?? {})) {
      if (spec.required && opts[key] === undefined) throw new UsageError(`${name} needs --${key}`);
    }

    // 3. Configure and run.
    const env = io.env ?? process.env;
    const config = resolveConfig({ envFile: opts["env-file"], workspace: opts.workspace, apiUrl: opts["api-url"] }, env, err);
    const client = new PlaneClient({ ...config, dryRun: Boolean(opts["dry-run"]), fetch: io.fetch, sleep: io.sleep, log: err });
    /** @type {Record<string, any>} */
    const globals = {};
    /** @type {Record<string, any>} */
    const own = {};
    for (const [key, value] of Object.entries(opts)) (key in GLOBAL_OPTS ? globals : own)[key] = value;
    await cmd.run({
      json: Boolean(opts.json),
      out,
      log: err,
      c: client,
      r: new Resolver(client),
      args: positionals,
      opts: own,
      globals,
      env,
    });
    return 0;
  } catch (e) {
    if (e instanceof NothingToDo) {
      err(`nothing to do: ${e.message}`);
      return 3;
    }
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
      return 2;
    }
    if (e instanceof PlaneError) {
      err(`error: ${e.message}`);
      return 1;
    }
    err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** True when this file is the program being run (also through an npm/bunx bin symlink). */
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  // `plane ... | head` closes stdout early: exit quietly instead of crashing on EPIPE.
  process.stdout.on("error", (e) => {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw e;
  });
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

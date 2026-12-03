#!/usr/bin/env node
// @ts-check
/**
 * plane-so-skill: a zero-dependency CLI for the Plane REST API v2 (Plane Cloud or self-hosted).
 *
 * Projects, states, labels, members, work items, comments, cycles and modules, plus a `raw` escape hatch.
 * Runs on Node.js >= 20 and Bun with no install step, so the same file serves as the npm/bunx binary,
 * the Claude Code plugin skill script and a copied standalone skill.
 *
 * Configuration (real environment variables win over the .env file):
 *   PLANE_API_KEY (or PLANE_TOKEN)  personal access token (Plane: Profile settings -> Personal access tokens)
 *   PLANE_WORKSPACE_SLUG            the slug in https://app.plane.so/<slug>/
 *   PLANE_API_URL                   default https://api.plane.so (self-hosted: your instance URL)
 * The .env file is --env-file PATH, else $PLANE_ENV_FILE, else ./.env when present. Only PLANE_* keys are read.
 *
 * Every write supports --dry-run (reads still run, so names resolve, but nothing is sent).
 * The token is never printed.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
export const DEFAULT_API_URL = "https://api.plane.so";
const USER_AGENT = `plane-so-skill/${VERSION}`;
const MAX_ATTEMPTS = 6;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER_RE = /^[A-Za-z0-9]{1,12}-\d+$/;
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
  return String(body ?? "").slice(0, 500) || "(empty body)";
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

/** Plane HTML -> readable text (for terminal output only). @param {string | null | undefined} html */
export function htmlToText(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|pre|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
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
    let q = { per_page: 100, ...query };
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
 *   args: string[], opts: Record<string, any>, globals: Record<string, any>}} Ctx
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
    try {
      return await ctx.c.write("POST", path, change, `add ${change.add.length} work item(s) to ${cycle.name}`);
    } finally {
      await ctx.c.write("PATCH", cyclePath, dates, `restore the dates of ${cycle.name}`);
    }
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
        "state-group": { type: "string", desc: STATE_GROUPS.join(", "), choices: STATE_GROUPS },
        priority: { type: "string", desc: PRIORITIES.join(", "), choices: PRIORITIES },
        assignee: { type: "string", desc: "User id or me" },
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
        const query = { expand: "state", search: o.search, priority: o.priority, state_group: o["state-group"] };
        if (o.state) query.state_id = (await ctx.r.named(project.id, "states", o.state)).id;
        if (o.label) query.label_id = (await ctx.r.named(project.id, "labels", o.label)).id;
        if (o.cycle) query.cycle_id = (await ctx.r.named(project.id, "cycles", o.cycle)).id;
        if (o.module) query.module_id = (await ctx.r.named(project.id, "modules", o.module)).id;
        if (o.assignee) query.assignee_id = o.assignee === "me" ? (await ctx.r.me()).id : o.assignee;
        if (o.parent) query.parent_id = isUuid(o.parent) ? o.parent : (await ctx.r.workItem(o.parent)).id;
        if (o.archived) query.archived = "only";
        const limit = o.limit === 0 ? Number.POSITIVE_INFINITY : (o.limit ?? 100);
        const rows = await ctx.c.listAll(ctx.c.ws(`projects/${project.id}/work-items/`), query, limit);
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
        const item = await ctx.r.workItem(ctx.args[0], ctx.opts.project, {
          expand: "state,labels,assignees,cycle,modules,parent",
        });
        const comments = ctx.opts.comments
          ? await ctx.c.listAll(ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/comments/`), { expand: "actor" })
          : undefined;
        emit(ctx, comments ? { ...item, comments } : item, () => {
          const lines = [
            `${item.identifier}  ${item.name}`,
            `state: ${itemState(item)}   priority: ${item.priority}   id: ${item.id}`,
          ];
          if (item.assignees?.length)
            lines.push(`assignees: ${item.assignees.map((/** @type {any} */ a) => a.display_name ?? a.email).join(", ")}`);
          if (item.labels?.length) lines.push(`labels: ${item.labels.map((/** @type {any} */ l) => l.name).join(", ")}`);
          if (item.cycle) lines.push(`cycle: ${item.cycle.name}`);
          if (item.modules?.length) lines.push(`modules: ${item.modules.map((/** @type {any} */ m) => m.name).join(", ")}`);
          if (item.parent) lines.push(`parent: ${item.parent.identifier ?? item.parent.id} ${item.parent.name ?? ""}`);
          if (item.start_date || item.target_date)
            lines.push(`dates: ${day(item.start_date) || "?"} -> ${day(item.target_date) || "?"}`);
          if (item.completed_at) lines.push(`completed: ${item.completed_at}`);
          const text = htmlToText(item.description_html);
          if (text) lines.push("", text);
          for (const c of comments ?? []) {
            lines.push("", `--- ${c.actor?.display_name ?? c.actor_id ?? "?"} ${day(c.created_at)}`, htmlToText(c.comment_html));
          }
          return lines.join("\n");
        });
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
          const [existing] = await ctx.c.listAll(
            ctx.c.ws(`projects/${project.id}/work-items/`),
            { external_id: o["external-id"], external_source: o["external-source"] },
            1,
          );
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
        const rows = await ctx.c.listAll(ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/comments/`), {
          expand: "actor",
        });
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
        const res = await ctx.c.write(
          "POST",
          ctx.c.ws(`projects/${item.project_id}/work-items/${item.id}/comments/`),
          { comment_html: html },
          `comment on ${item.identifier}`,
        );
        if (res) emit(ctx, res, () => `[ok] commented on ${item.identifier}`);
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
        } else {
          // Plane refuses new items in a cycle whose end date has passed: create it undated, fill it, then date it.
          const pastWithItems = ids.length && dates.end_date && Date.parse(dates.end_date) < Date.now();
          /** @type {Record<string, unknown>} */
          const body = { name, description: o.description, timezone: o.timezone, project_id: project.id };
          if (!pastWithItems) Object.assign(body, dates);
          cycle = await ctx.c.write("POST", ctx.c.ws(`projects/${project.id}/cycles/`), body, `create cycle ${name}`);
          cycle ??= { id: "<new-cycle-id>", name };
          if (ids.length) await changeCycleItems(ctx, project, cycle, { add: ids }, false);
          if (pastWithItems) {
            await ctx.c.write("PATCH", ctx.c.ws(`projects/${project.id}/cycles/${cycle.id}/`), dates, `set the dates of ${name}`);
          }
          if (!ctx.c.dryRun) emit(ctx, cycle, () => `[ok] created cycle ${name} (${cycle?.id})`);
          return;
        }
        if (ids.length) await changeCycleItems(ctx, project, cycle, { add: ids }, true);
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
    "Environment: PLANE_API_KEY (or PLANE_TOKEN), PLANE_WORKSPACE_SLUG, PLANE_API_URL (default https://api.plane.so).",
    "Projects are given by identifier (ENG), name or id; work items by PROJ-123; states, labels, cycles and",
    "modules by name or id. Run any command with --help for its options.",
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
    });
    return 0;
  } catch (e) {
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
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

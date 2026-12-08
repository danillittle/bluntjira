import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { normalizeJiraUrl } from "./jira-url.js";
import { log } from "./logger.js";

// Only messages constructed while loading the configuration may be printed by the CLI.
export class ConfigError extends Error {}

// Just the call signature, so test doubles need not implement the rest of `typeof fetch`.
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const nonEmptyString = z.string().refine((value) => value.trim().length > 0);

// Source: https://zod.dev/api#transforms
const jiraUrl = nonEmptyString.transform((value, ctx) => {
  const url = normalizeJiraUrl(value);
  if (url === undefined) {
    ctx.addIssue({ code: "custom", message: "Invalid Jira URL" });
    return z.NEVER;
  }
  return url;
});

const envSchema = z.object({
  JIRA_URL: jiraUrl,
  // Goes into an HTTP header: printable ASCII without spaces, so it can neither break nor inject headers.
  JIRA_TOKEN: z.string().regex(/^[\x21-\x7e]+$/),
});

interface JiraClientOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type JiraErrorKind = "http" | "network" | "timeout" | "format" | "redirect" | "cancelled" | "cooldown";
const retryableStatuses = new Set([429, 502, 503, 504]);
const authCooldownMs = 5 * 60_000;

// Seraph marks a login-level denial such as a CAPTCHA challenge; a plain 403 is a permission error on one resource.
function authenticationDenied(response: Response): boolean {
  return response.headers.has("X-Authentication-Denied-Reason")
    || /AUTHENTICATION_DENIED|AUTHENTICATED_FAILED/.test(response.headers.get("X-Seraph-LoginReason") ?? "");
}

function pausesRequests(response: Response): boolean {
  return response.status === 401 || (response.status === 403 && authenticationDenied(response));
}

export class JiraRequestError extends Error {
  constructor(
    message: string,
    readonly kind: JiraErrorKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = "JiraRequestError";
  }
}

const jiraErrorSchema = z.object({
  errorMessages: z.array(z.string()).optional(),
  errors: z.record(z.string(), z.string()).optional(),
});

export class JiraClient {
  readonly #config: JiraConfig;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #activeRequests = new Set<AbortController>();
  #closed = false;
  readonly #now: () => number;
  readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
  #authBlockedUntil = 0;
  #authStatus: number | undefined;

  constructor(config: JiraConfig, options: JiraClientOptions = {}) {
    this.#config = config;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    this.#wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  close(): void {
    this.#closed = true;
    for (const controller of this.#activeRequests) controller.abort();
  }

  getProjects(): Promise<unknown> {
    return this.#request("/project");
  }

  getIssue(issueKey: string, fields?: string[]): Promise<unknown> {
    const query = fields === undefined ? "" : `?${new URLSearchParams({ fields: fields.join(",") })}`;
    return this.#request(`/issue/${encodeURIComponent(issueKey)}${query}`);
  }

  searchIssues(input: {
    jql: string;
    fields?: string[] | undefined;
    startAt: number;
    maxResults: number;
  }): Promise<unknown> {
    return this.#request("/search", { method: "POST", body: input });
  }

  createIssue(fields: Record<string, unknown>): Promise<unknown> {
    return this.#request("/issue", { method: "POST", body: { fields }, write: true });
  }

  updateIssue(issueKey: string, fields: Record<string, unknown>): Promise<unknown> {
    return this.#request(`/issue/${encodeURIComponent(issueKey)}`, {
      method: "PUT", body: { fields }, write: true,
    });
  }

  // Jira 9+ removed the expand-based createmeta; issue types and their fields are separate paged lists.
  getCreateMeta(projectKey: string, issueTypeId: string | undefined, startAt: number, maxResults: number): Promise<unknown> {
    const query = new URLSearchParams({ startAt: String(startAt), maxResults: String(maxResults) });
    const typePath = issueTypeId === undefined ? "" : `/${encodeURIComponent(issueTypeId)}`;
    return this.#request(`/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes${typePath}?${query}`);
  }

  /** Jira Server/DC identifies users by name; null unassigns, "-1" picks the project default. */
  assignIssue(issueKey: string, assignee: string | null): Promise<unknown> {
    return this.#request(`/issue/${encodeURIComponent(issueKey)}/assignee`, {
      method: "PUT", body: { name: assignee }, write: true,
    });
  }

  linkIssues(type: string, inwardIssue: string, outwardIssue: string): Promise<unknown> {
    return this.#request("/issueLink", {
      method: "POST",
      body: { type: { name: type }, inwardIssue: { key: inwardIssue }, outwardIssue: { key: outwardIssue } },
      write: true,
    });
  }

  getComments(issueKey: string, startAt: number, maxResults: number): Promise<unknown> {
    const query = new URLSearchParams({ startAt: String(startAt), maxResults: String(maxResults) });
    return this.#request(`/issue/${encodeURIComponent(issueKey)}/comment?${query}`);
  }

  addComment(issueKey: string, body: string): Promise<unknown> {
    return this.#request(`/issue/${encodeURIComponent(issueKey)}/comment`, {
      method: "POST", body: { body }, write: true,
    });
  }

  getTransitions(issueKey: string): Promise<unknown> {
    return this.#request(`/issue/${encodeURIComponent(issueKey)}/transitions?expand=transitions.fields`);
  }

  transitionIssue(issueKey: string, transitionId: string, fields?: Record<string, unknown>): Promise<unknown> {
    return this.#request(`/issue/${encodeURIComponent(issueKey)}/transitions`, {
      method: "POST",
      body: { transition: { id: transitionId }, ...(fields === undefined ? {} : { fields }) },
      write: true,
    });
  }

  #safeText(value: string): string {
    // Redact before truncating: a partial credential must not survive the limit.
    value = value.replaceAll(this.#config.token, "[REDACTED]");
    // Replace ASCII control characters only; preserve non-ASCII error text.
    return value.replace(/(?=\p{ASCII})\p{Cc}/gu, " ").slice(0, 4096);
  }

  #httpError(response: Response, text: string): JiraRequestError {
    let message = `Jira HTTP ${response.status}`;
    try {
      const parsed = jiraErrorSchema.safeParse(JSON.parse(text));
      if (parsed.success) {
        const details = [
          ...parsed.data.errorMessages ?? [],
          ...Object.entries(parsed.data.errors ?? {}).map(([key, value]) => `${key}: ${value}`),
        ];
        if (details.length > 0) message += `: ${details.join("; ")}`;
      }
    } catch {
      // HTML login pages and malformed JSON are never returned to the client.
    }
    const retryAfter = response.headers.get("Retry-After");
    if (retryableStatuses.has(response.status) && retryAfter) message += `; Retry-After: ${retryAfter}`;
    const paused = `Requests paused for ${authCooldownMs / 1000} seconds.`;
    if (response.status === 401) {
      message += `; Jira rejected the personal access token (expired or revoked). Put a new token into JIRA_TOKEN and restart the MCP server. ${paused}`;
    } else if (pausesRequests(response)) {
      message += `; Jira requires a CAPTCHA: log in to Jira in a browser. ${paused}`;
    }
    return new JiraRequestError(this.#safeText(message), "http", response.status);
  }

  #assertAvailable(): void {
    if (this.#closed) throw new JiraRequestError("Jira client is closed", "cancelled");
    const remaining = this.#authBlockedUntil - this.#now();
    if (remaining > 0) {
      throw new JiraRequestError(
        `Jira requests paused for ${Math.ceil(remaining / 1000)} seconds after HTTP ${this.#authStatus}. Check credentials, permissions and CAPTCHA; no HTTP request was sent.`,
        "cooldown", this.#authStatus,
      );
    }
  }

  #retryDelay(attempt: number, response: Response): number {
    const backoff = 1000 * 2 ** attempt + Math.floor(Math.random() * 251);
    const value = response.headers.get("Retry-After");
    if (value === null) return backoff;
    const retryAfter = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - this.#now();
    return Number.isNaN(retryAfter) ? backoff : Math.max(backoff, retryAfter);
  }

  async #request(path: string, options: {
    method?: "GET" | "POST" | "PUT";
    body?: unknown;
    write?: boolean;
  } = {}): Promise<unknown> {
    this.#assertAvailable();
    const controller = new AbortController();
    this.#activeRequests.add(controller);
    const deadline = this.#now() + this.#timeoutMs;
    const method = options.method ?? "GET";
    // Query strings are left out: they carry JQL and issue data.
    const target = path.split("?")[0];
    const startedAt = this.#now();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      for (let attempt = 0; ;) {
        this.#assertAvailable();
        controller.signal.throwIfAborted();
        const response = await this.#fetch(`${this.#config.url}/rest/api/2${path}`, {
          method: options.method ?? "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.#config.token}`,
            ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          redirect: "manual",
          signal: controller.signal,
        });
        log(response.ok ? "info" : "warn", "jira.response", {
          method, path: target, status: response.status, attempt: attempt + 1, ms: this.#now() - startedAt,
        });
        // Pause immediately on headers, even if reading the error body later fails.
        if (pausesRequests(response)) {
          this.#authStatus = response.status;
          this.#authBlockedUntil = this.#now() + authCooldownMs;
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw new JiraRequestError("Jira redirect refused; check JIRA_URL", "redirect", response.status);
        }
        // One timeout covers all attempts, response bodies and backoff waits.
        const text = await response.text();
        if (!response.ok) {
          const failure = this.#httpError(response, text);
          if (options.write || !retryableStatuses.has(response.status) || attempt >= 2) throw failure;
          const waitMs = this.#retryDelay(attempt, response);
          attempt++;
          log("warn", "jira.retry", { method, path: target, status: response.status, attempt, waitMs });
          // Never retry earlier than Retry-After to fit our time budget.
          if (waitMs >= deadline - this.#now()) throw failure;
          await this.#wait(waitMs, controller.signal);
          continue;
        }
        if (text.trim() === "") return { success: true };
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new JiraRequestError("Jira returned an invalid JSON response", "format");
        }
      }
    } catch (error: unknown) {
      // Never attach a cause: transport errors may contain URLs or credentials.
      const failure = error instanceof JiraRequestError ? error
        : this.#closed ? new JiraRequestError("Jira request cancelled", "cancelled")
          : controller.signal.aborted ? new JiraRequestError("Jira request timed out", "timeout")
            : new JiraRequestError("Unable to reach Jira", "network");
      log("error", "jira.request_failed", {
        method, path: target, kind: failure.kind, status: failure.status, ms: this.#now() - startedAt,
      });
      // POST is not sufficient to infer writes: JQL search is a read-only POST.
      if (options.write && (failure.kind === "network" || failure.kind === "timeout"
        || failure.kind === "format" || failure.kind === "cancelled" || (failure.status ?? 0) >= 500)) {
        throw new JiraRequestError(
          `${failure.message}. Write outcome is unknown; check Jira before retrying.`,
          failure.kind, failure.status,
        );
      }
      throw failure;
    } finally {
      this.#activeRequests.delete(controller);
      clearTimeout(timeout);
    }
  }
}

export interface JiraConfig {
  readonly url: string;
  readonly token: string;
}

/** Validate the MCP client's environment variables; never include their values in errors. */
export function loadJiraConfig(env: unknown): JiraConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Raw Zod issues can include input values. Expose only known setting names.
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new ConfigError(`Missing or invalid environment variables: ${names.join(", ")}. Set them in the MCP server config of your AI client.`);
  }
  return { url: result.data.JIRA_URL, token: result.data.JIRA_TOKEN };
}

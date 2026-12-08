import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { log } from "./logger.js";
import { JiraRequestError, nonEmptyString, type JiraClient } from "./jira-client.js";

// Dot segments are not Jira identifiers and must not normalize into a different REST path.
const identifier = nonEmptyString.refine((value) => value !== "." && value !== "..");
const issueKey = identifier.describe("Issue key like PROJ-123, or numeric id.");
// An empty list would send `fields=` and silently return Jira's defaults.
const fieldNames = z.array(nonEmptyString).min(1).optional()
  .describe('Jira field ids to return, e.g. ["summary","status","customfield_10010"]; "*all" returns everything.');
// Compact by default: unrestricted search returns every navigable field of every issue.
const searchFields = z.array(nonEmptyString).min(1)
  .default(["summary", "status", "assignee", "issuetype", "priority"])
  .describe('Jira field ids to return per issue; default is a compact set, use ["*all"] for everything.');
const pagination = {
  startAt: z.number().int().min(0).default(0).describe("Zero-based index of the first result."),
  maxResults: z.number().int().min(1).max(100).default(50).describe("Page size, 1-100."),
};
const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const writeAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
// Additive writes: nothing existing is overwritten.
const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const jsonFields = z.record(z.string(), z.json());
const createFields = z.object({
  project: z.object({ key: identifier.optional(), id: identifier.optional() }).catchall(z.json())
    .refine((value) => value.key !== undefined || value.id !== undefined, "Project key or id is required"),
  summary: nonEmptyString,
  issuetype: z.object({ id: identifier.optional(), name: nonEmptyString.optional() }).catchall(z.json())
    .refine((value) => value.id !== undefined || value.name !== undefined, "Issue type id or name is required"),
}).catchall(z.json());
const updateFields = jsonFields
  .refine((value) => Object.keys(value).length > 0, "At least one field is required")
  .refine((value) => !Object.hasOwn(value, "status"), "Use transition_issue to change status");

// Large results (e.g. ["*all"] fields for 100 issues) would flood the client's context.
const maxResultLength = 100_000;

async function toolResult(tool: string, operation: () => Promise<unknown>): Promise<CallToolResult> {
  const startedAt = Date.now();
  try {
    const text = JSON.stringify(await operation());
    log("info", "tool.ok", { tool, ms: Date.now() - startedAt, chars: text.length });
    if (text.length <= maxResultLength) return { content: [{ type: "text", text }] };
    return { content: [{ type: "text", text: `${text.slice(0, maxResultLength)}\n[Truncated: the result has ${text.length} characters. Request fewer fields or a smaller maxResults.]` }] };
  } catch (error: unknown) {
    const message = error instanceof JiraRequestError ? error.message : "Jira request failed";
    // Jira's error text can quote JQL and field values, so only the kind is logged.
    log("error", "tool.error", { tool, ms: Date.now() - startedAt, kind: error instanceof JiraRequestError ? error.kind : "unknown" });
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

// Contracts: https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/docs/server.md
// Jira REST v2 (targets Jira Data Center 11.3): https://docs.atlassian.com/software/jira/docs/api/REST/11.3.0/
export function registerTools(server: McpServer, jira: JiraClient): void {
  server.registerTool("get_projects", {
    description: "List Jira projects visible to the configured user.",
    inputSchema: z.strictObject({}),
    annotations: readAnnotations,
  }, () => toolResult("get_projects", () => jira.getProjects()));

  server.registerTool("get_issue", {
    description: "Read a Jira issue by key or numeric ID, optionally selecting fields.",
    inputSchema: z.strictObject({ issueKey, fields: fieldNames }),
    annotations: readAnnotations,
  }, ({ issueKey, fields }) => toolResult("get_issue", () => jira.getIssue(issueKey, fields)));

  server.registerTool("search_issues", {
    description: "Search Jira with JQL. Returns one page and Jira pagination metadata; no automatic page traversal.",
    inputSchema: z.strictObject({
      jql: nonEmptyString.describe('JQL query, e.g. project = TEST AND status = "In Progress" ORDER BY updated DESC'),
      fields: searchFields,
      ...pagination,
    }),
    annotations: readAnnotations,
  }, (input) => toolResult("search_issues", () => jira.searchIssues(input)));

  server.registerTool("create_issue", {
    description: "Create a Jira issue using fields: project (key or id), summary, issuetype (id or name), plus custom fields required by the project. Writes to Jira; do not blindly retry an unknown outcome.",
    inputSchema: z.strictObject({ fields: createFields }),
    annotations: createAnnotations,
  }, ({ fields }) => toolResult("create_issue", () => jira.createIssue(fields)));

  server.registerTool("update_issue", {
    description: "Update issue fields, preserving custom fields and null values. Use transition_issue for status changes. Writes to Jira.",
    inputSchema: z.strictObject({ issueKey, fields: updateFields }),
    annotations: writeAnnotations,
  }, ({ issueKey, fields }) => toolResult("update_issue", () => jira.updateIssue(issueKey, fields)));

  server.registerTool("get_create_meta", {
    description: "Without issueTypeId: list a project's issue types. With issueTypeId: list that type's create fields (required flag, allowed values). Call before create_issue to learn required custom fields. One page; check isLast.",
    inputSchema: z.strictObject({ projectKey: identifier, issueTypeId: identifier.optional(), ...pagination }),
    annotations: readAnnotations,
  }, ({ projectKey, issueTypeId, startAt, maxResults }) =>
    toolResult("get_create_meta", () => jira.getCreateMeta(projectKey, issueTypeId, startAt, maxResults)));

  server.registerTool("assign_issue", {
    description: "Assign an issue to a user by Jira username. Pass null to unassign, \"-1\" for the project default assignee. Writes to Jira.",
    inputSchema: z.strictObject({ issueKey, assignee: nonEmptyString.nullable() }),
    annotations: { ...writeAnnotations, idempotentHint: true },
  }, ({ issueKey, assignee }) => toolResult("assign_issue", () => jira.assignIssue(issueKey, assignee)));

  server.registerTool("link_issues", {
    description: "Link two issues. type is a link type name such as \"Blocks\" or \"Relates\"; inwardIssue/outwardIssue are issue keys. Writes to Jira.",
    inputSchema: z.strictObject({ type: nonEmptyString, inwardIssue: identifier, outwardIssue: identifier }),
    annotations: createAnnotations,
  }, ({ type, inwardIssue, outwardIssue }) => toolResult("link_issues", () => jira.linkIssues(type, inwardIssue, outwardIssue)));

  server.registerTool("get_comments", {
    description: "Read one page of issue comments with Jira pagination metadata. Text is returned unchanged.",
    inputSchema: z.strictObject({ issueKey, ...pagination }),
    annotations: readAnnotations,
  }, ({ issueKey, startAt, maxResults }) => toolResult("get_comments", () => jira.getComments(issueKey, startAt, maxResults)));

  server.registerTool("add_comment", {
    description: "Add a comment as a REST API v2 text string (Jira wiki markup, not ADF). Writes to Jira.",
    inputSchema: z.strictObject({ issueKey, body: nonEmptyString }),
    annotations: createAnnotations,
  }, ({ issueKey, body }) => toolResult("add_comment", () => jira.addComment(issueKey, body)));

  server.registerTool("get_transitions", {
    description: "List transitions available to the current user, including required transition field metadata.",
    inputSchema: z.strictObject({ issueKey }),
    annotations: readAnnotations,
  }, ({ issueKey }) => toolResult("get_transitions", () => jira.getTransitions(issueKey)));

  server.registerTool("transition_issue", {
    description: "Change status using a transitionId from get_transitions. Include fields required by the transition screen. Writes to Jira; never directly updates status.",
    inputSchema: z.strictObject({ issueKey, transitionId: identifier, fields: jsonFields.optional() }),
    annotations: writeAnnotations,
  }, ({ issueKey, transitionId, fields }) => toolResult("transition_issue", () => jira.transitionIssue(issueKey, transitionId, fields)));
}

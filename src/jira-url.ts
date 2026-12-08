// URL parsing normalizes the path; keep Jira's context path when appending REST paths.
export function normalizeJiraUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  // Check the raw value: an empty "?" or "#" leaves url.search and url.hash empty.
  if (url.protocol !== "https:" || url.username || url.password || value.includes("?") || value.includes("#")) {
    return undefined;
  }
  return url.href.replace(/\/+$/, "");
}

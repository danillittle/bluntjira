import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

type Level = "info" | "warn" | "error";

const maxLogBytes = 5 * 1024 * 1024;
let logFile: string | undefined;
let logBytes = 0;
let maxBytes = maxLogBytes;

export function logPath(): string {
  return process.env.BLUNTJIRA_LOG_FILE || path.join(homedir(), ".bluntjira", "logs", "bluntjira.log");
}

/** Start writing logs; until called (e.g. in tests) logging is a no-op. Failures never affect the server. */
export function initLogger(filePath = logPath(), limit = maxLogBytes): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      logBytes = statSync(filePath).size;
    } catch {
      logBytes = 0; // No log file yet.
    }
    maxBytes = limit;
    logFile = filePath;
    rotateIfFull();
  } catch {
    logFile = undefined;
  }
}

/** One JSON line per event. Callers must pass only non-sensitive fields: no credentials, cookies, JQL or request bodies. */
export function log(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  if (!logFile) return;
  try {
    const line = `${JSON.stringify({ time: new Date().toISOString(), level, event, ...fields })}\n`;
    appendFileSync(logFile, line, { mode: 0o600 });
    logBytes += Buffer.byteLength(line);
    // Checked on every write: a long-running server must not grow the log past the limit until restart.
    rotateIfFull();
  } catch {
    // stdout is the MCP channel and stderr is noisy for clients; a broken log must stay silent.
  }
}

function rotateIfFull(): void {
  if (!logFile || logBytes <= maxBytes) return;
  renameSync(logFile, `${logFile}.1`);
  logBytes = 0;
}

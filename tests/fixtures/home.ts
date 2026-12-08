import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

// The server writes logs under HOME; keep them out of the real home directory.
export async function createHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "bluntjira-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

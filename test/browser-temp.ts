import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function browserTemp(runner: "e2e" | "soak") {
  const prefix = runner === "soak" ? "cookie-sync-soak-" : "cookie-sync-";
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

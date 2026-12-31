import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

for (const runner of ["e2e", "soak"]) {
  test(`${runner} does not bypass TMPDIR`, () => {
    const source = readFileSync(join(import.meta.dir, "..", runner + ".ts"), "utf8");
    expect(source.includes("/tmp/")).toBe(false);
    expect(source).toContain(`env.tmp = browserTemp("${runner}")`);

    // Set TMPDIR before Bun starts, without changing the environment of other tests.
    const parent = mkdtempSync(join(tmpdir(), "custom root-"));
    try {
      const result = Bun.spawnSync([process.execPath, "-e",
        `import { browserTemp } from "./browser-temp.ts"; console.log(browserTemp("${runner}"))`], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, TMPDIR: parent + "/" },
      });
      expect(result.exitCode).toBe(0);
      const dir = result.stdout.toString().trim();
      expect(dirname(dir)).toBe(realpathSync(parent));
      expect(basename(dir)).toMatch(runner === "soak" ? /^cookie-sync-soak-\w+$/ : /^cookie-sync-\w+$/);
      expect(statSync(dir).isDirectory()).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
}

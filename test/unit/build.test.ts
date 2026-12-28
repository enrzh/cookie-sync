import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { GECKO_ID, MIN_FIREFOX, firefoxManifest } from "../../scripts/build-firefox.ts";

const chrome = await Bun.file(new URL("../../extension/manifest.json", import.meta.url)).json();

describe("manifests", () => {
  test("Chrome manifest stays Chrome-only", () => {
    expect(chrome.background).toEqual({ service_worker: "background.js", type: "module" });
    expect(chrome.minimum_chrome_version).toBe("120");
    expect(chrome).not.toHaveProperty("browser_specific_settings");
    expect(chrome.incognito).toBe("not_allowed");
  });
  test("Firefox manifest: event page, gecko id, same everything else", () => {
    const f = firefoxManifest(chrome);
    expect(f.background).toEqual({ scripts: ["background.js"], type: "module" });
    expect(f.browser_specific_settings.gecko.id).toBe(GECKO_ID);
    expect(f.browser_specific_settings.gecko.strict_min_version).toBe(MIN_FIREFOX);
    expect(f).not.toHaveProperty("minimum_chrome_version");
    const { background: _a, minimum_chrome_version: _b, ...same } = chrome;
    const { background: _c, browser_specific_settings: _d, ...ffSame } = f;
    expect(ffSame).toEqual(same);
  });
});

test("Firefox build packages the extension and leaves Chrome sources unchanged", () => {
  const root = join(import.meta.dir, "../..");
  const source = join(root, "extension");
  const files = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  const snapshot = () => files(source).map(path => {
    const file = join(source, path);
    return [path, statSync(file).isDirectory() ? null : readFileSync(file)];
  });
  const work = mkdtempSync(join(tmpdir(), "cookie-sync-firefox-"));
  try {
    const out = join(work, "firefox");
    const before = snapshot();
    const build = Bun.spawnSync([process.execPath, join(root, "scripts/build-firefox.ts"), out], {
      stderr: "inherit",
    });
    expect(build.exitCode).toBe(0);
    expect(snapshot()).toEqual(before);

    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    const { background, minimum_chrome_version: _minimum, ...shared } = chrome;
    expect(manifest).toEqual({
      ...shared,
      background: { scripts: [background.service_worker], type: background.type },
      browser_specific_settings: {
        gecko: {
          id: GECKO_ID,
          strict_min_version: MIN_FIREFOX,
          data_collection_permissions: { required: ["websiteContent", "authenticationInfo"] },
        },
      },
    });

    const assets = new Set([
      ...manifest.background.scripts, "lib.js", "popup.js", manifest.action.default_popup, "popup.css",
      ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
    ]);
    for (const path of assets) {
      expect(readFileSync(join(out, path)), path).toEqual(readFileSync(join(source, path)));
    }
    const names = files(out).map(path => basename(path));
    expect(names).not.toContain("icon.svg");
    expect(names).not.toContain(".DS_Store");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

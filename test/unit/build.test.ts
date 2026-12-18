import { describe, expect, test } from "bun:test";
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

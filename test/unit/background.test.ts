import { expect, test } from "bun:test";

// Exercise the popup's real message listener with an empty, unconfigured extension.
for (const scheme of ["chrome-extension", "moz-extension"]) {
  test(`${scheme} checks site access and clears only the requested site's cookies`, async () => {
    const firefox = scheme === "moz-extension";
    const storeId = firefox ? "firefox-default" : "0";
    const partitionKey = { topLevelSite: "https://top.test", hasCrossSiteAncestor: true };
    const cookie = { name: "sample", domain: ".app.example.test", path: "/app", secure: true, storeId };
    const queries: unknown[] = [], removals: unknown[] = [], permissions: unknown[] = [];
    let granted = false, isolated = false;
    const noop = () => {};
    const event = { addListener: noop };
    let listener: Function;
    const chrome = {
      runtime: { id: "fixture", getURL: () => `${scheme}://fixture/`, onStartup: event, onInstalled: event,
        onMessage: { addListener(fn: Function) { listener = fn; } } },
      storage: { local: { get: async () => ({}) } },
      action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
      alarms: { get: async () => ({}), onAlarm: event },
      permissions: { onAdded: event, onRemoved: event, contains: async details => {
        permissions.push(details);
        return granted;
      } },
      cookies: {
        onChanged: event,
        getAll: async details => {
          queries.push(details);
          if (details.domain === "fpi-check.invalid") {
            if (isolated) throw new Error("firstPartyDomain required");
            return [];
          }
          return [cookie, { ...cookie, partitionKey }, { ...cookie, domain: "other.test" }];
        },
        remove: async details => { removals.push(details); return details; },
      },
    };
    const send = (action: string) => new Promise<any>((resolve, reject) => {
      const open = listener({ do: action, site: "example.test" }, { id: chrome.runtime.id },
        reply => reply.error ? reject(new Error(reply.error)) : resolve(reply.ok));
      if (open !== true) reject(new Error("Async response channel closed"));
    });

    const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
    Object.defineProperty(globalThis, "chrome", { configurable: true, value: chrome });
    try {
      // Separate module instances: the extension detects the browser at import time.
      await import(`../../extension/background.js?${scheme}`);
      expect(await send("status")).toMatchObject({ access: !firefox, needsGrant: firefox });
      expect(queries).toEqual([]);
      if (firefox) {
        expect(permissions).toContainEqual({ origins: ["<all_urls>"] });
        granted = isolated = true;
        expect(await send("status")).toMatchObject({ access: false, needsGrant: false });
        isolated = false;
        expect(await send("status")).toMatchObject({ access: true, needsGrant: false, accessMsg: "" });
        expect(queries.splice(0)).toEqual([{ domain: "fpi-check.invalid" }, { domain: "fpi-check.invalid" }]);
      } else {
        expect(permissions).toEqual([]);
      }

      expect(await send("siteInfo")).toEqual({ count: 2 });
      // With no configuration, active() returns the empty key and the popup reports a local clear.
      expect(await send("clearSite")).toEqual({ removed: 2, failed: 0, synced: "", paused: false });
      const query = { domain: "example.test", partitionKey: {}, ...(firefox ? { firstPartyDomain: null } : {}) };
      expect(queries).toStrictEqual([query, query]);
      const target = { url: "https://app.example.test/app", name: "sample", storeId, ...(firefox ? { firstPartyDomain: "" } : {}) };
      expect(removals).toStrictEqual([target, { ...target, partitionKey }]);
    } finally {
      if (previous) Object.defineProperty(globalThis, "chrome", previous);
      else Reflect.deleteProperty(globalThis, "chrome");
    }
  });
}

import { afterEach, expect, test } from "bun:test";
import { exportSettings, parseSettings } from "../../extension/lib.js";

// The background's real handlers, on an unconfigured extension with its storage in memory.
const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
afterEach(() => { if (previous) Object.defineProperty(globalThis, "chrome", previous); else Reflect.deleteProperty(globalThis, "chrome"); });
let instance = 0;
async function background(stored: Record<string, any>) {
  const noop = () => {}, event = { addListener: noop };
  let listener!: Function;
  const chrome = {
    runtime: { id: "fixture", getURL: () => "chrome-extension://fixture/", onStartup: event, onInstalled: event, onMessage: { addListener(f: Function) { listener = f; } } },
    storage: { local: { get: async () => structuredClone(stored), set: async (o: object) => { Object.assign(stored, structuredClone(o)); } } },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    alarms: { get: async () => ({}), onAlarm: event },
    permissions: { onAdded: event, onRemoved: event },
    cookies: { onChanged: event },
  };
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: chrome });
  await import(`../../extension/background.js?sites${++instance}`);
  return (m: object) => new Promise<any>((ok, no) => listener(m, { id: "fixture" }, (r: any) => r.error ? no(new Error(r.error)) : ok(r.ok)));
}
const backup = (o: object) => JSON.stringify({ format: "cookie-sync-settings", version: 1, mass: "restore", excludeAdded: [], excludeRemoved: [], ...o });

for (const replace of [false, true]) test(`import stores exactly the sites its preview shows (${replace ? "replace" : "add"})`, async () => {
  const stored: Record<string, any> = { excludeAdd: [], excludeOff: [] }, send = await background(stored);
  const text = backup({ excludeAdded: ["www.www.shop.test", "shop.test.."] }), preview = parseSettings(text).exclude;
  const s = await send({ do: "import", text, replace });
  expect(s.exclude).toEqual(preview);
  expect(stored.excludeAdd).toEqual(["shop.test"]);
  // saving the shown list again, as Save and Never sync do, changes nothing either
  expect((await send({ do: "exclude", list: s.exclude })).exclude).toEqual(preview);
});

test("a cookie is not stored as a site, and the message names it", async () => {
  const stored: Record<string, any> = { excludeAdd: ["mine.test"], excludeOff: [] }, send = await background(stored), before = await send({ do: "status" });
  await expect(send({ do: "exclude", list: [...before.exclude, "", "new.test", "synthetic=fixture"] })).rejects.toThrow(/synthetic=fixture.*isn't a website/);
  await expect(send({ do: "import", text: backup({ excludeAdded: ["synthetic=fixture"] }), replace: true })).rejects.toThrow(/Entry 1/);
  expect(await send({ do: "status" })).toEqual(before);
  expect(stored).toEqual({ excludeAdd: ["mine.test"], excludeOff: [] });
});

test("entries an older version stored are normalised, and don't block later changes", async () => {
  const send = await background({ excludeAdd: ["synthetic=fixture", "www.shop.test", "mine.test"], excludeOff: ["ing.de"] });
  const s = await send({ do: "status" });
  expect(s).toMatchObject({ excludeAdded: ["shop.test", "mine.test"], excludeRemoved: ["ing.de"] });
  expect(exportSettings(s)).not.toContain("synthetic");
  expect((await send({ do: "exclude", list: [...s.exclude, "here.test"] })).excludeAdded).toEqual(["shop.test", "mine.test", "here.test"]);
});

import { expect, test } from "bun:test";

// The background's real import handler, on an unconfigured extension with its storage in memory.
test("import: a bad backup changes nothing, adding keeps the own list, replacing takes the backup's", async () => {
  const stored: Record<string, any> = { excludeAdd: ["mine.test"], excludeOff: ["paypal.com"], mass: "away", away: { id: 1 } };
  const noop = () => {}, event = { addListener: noop };
  let listener!: Function, writes = 0;
  const chrome = {
    runtime: { id: "fixture", getURL: () => "chrome-extension://fixture/", onStartup: event, onInstalled: event, onMessage: { addListener(f: Function) { listener = f; } } },
    storage: { local: { get: async () => structuredClone(stored), set: async (o: object) => { writes++; Object.assign(stored, structuredClone(o)); } } },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    alarms: { get: async () => ({}), onAlarm: event },
    permissions: { onAdded: event, onRemoved: event },
    cookies: { onChanged: event },
  };
  const send = (m: object) => new Promise<any>((ok, no) => listener(m, { id: "fixture" }, (r: any) => r.error ? no(new Error(r.error)) : ok(r.ok)));
  const text = (o: object) => JSON.stringify({ format: "cookie-sync-settings", version: 1, mass: "all", excludeAdded: ["theirs.test"], excludeRemoved: ["ing.de"], ...o });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: chrome });
  try {
    await import("../../extension/background.js?import");
    const before = await send({ do: "status" }), disk = structuredClone(stored);
    // the last one is valid up to its final entry
    for (const bad of [undefined, "{", "{}", text({ mass: "no" }), text({ excludeRemoved: ["dkb.de", null] })])
      for (const replace of [false, true]) await expect(send({ do: "import", text: bad, replace })).rejects.toThrow();
    expect(await send({ do: "status" })).toEqual(before);
    expect(stored).toEqual(disk);
    expect(writes).toBe(0);

    const added = await send({ do: "import", text: text({}), replace: false });
    expect(added.exclude).toEqual(expect.arrayContaining([...before.exclude, "theirs.test"]));
    expect(added.excludeRemoved).toEqual([]);   // protected in the backup, so protected here too
    expect(added.mass).toBe("away");
    expect(stored.away).toEqual({ id: 1 });

    const replaced = await send({ do: "import", text: text({}), replace: true });
    expect(replaced).toMatchObject({ excludeAdded: ["theirs.test"], excludeRemoved: ["ing.de"], mass: "all" });
    expect(stored).toMatchObject({ excludeAdd: ["theirs.test"], excludeOff: ["ing.de"], mass: "all", away: {} });
    expect(writes).toBe(2);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

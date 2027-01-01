import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_EXCLUDE, MAX_BACKUP, ago, exportSettings, filterSites, parseSettings, rebaseList, since, sitesIn, statusOf } from "../../extension/lib.js";

const backup = (o: object = {}) => JSON.stringify({ format: "cookie-sync-settings", version: 1, mass: "restore", excludeAdded: [], excludeRemoved: [], ...o });

describe("search", () => {
  const list = ["paypal.com", "ing.de", "shop.test", "pay.test"];
  test("part of a name, any case, spaces around it", () => {
    expect(filterSites(list, " PAY ")).toEqual(["paypal.com", "pay.test"]);
    expect(filterSites(list, "nothing")).toEqual([]);
    expect(filterSites(list, "  ")).toEqual(list);
  });
  test("an address finds the entry that covers it, not a look-alike", () => {
    expect(filterSites(list, "https://login.ing.de/start?x=1")).toEqual(["ing.de"]);
    expect(filterSites(list, "trading.de")).toEqual([]);
  });
});

describe("unsaved edits", () => {
  test("a list that changed meanwhile is merged into them", () => {
    expect(rebaseList("a.test\nmine.test\n", ["a.test", "b.test"], ["b.test", "c.test"])).toBe("mine.test\nc.test");
    expect(rebaseList("www.c.test", ["a.test"], ["a.test", "c.test"])).toBe("www.c.test");
  });
});

describe("backup", () => {
  test("round trip keeps additions, removed built-in sites and the mode", () => {
    const text = exportSettings({ mass: "away", excludeAdded: ["one.test"], excludeRemoved: ["paypal.com"] });
    const b = parseSettings(text);
    expect(b.mass).toBe("away");
    expect([...b.exclude].sort()).toEqual([...DEFAULT_EXCLUDE.filter(x => x !== "paypal.com"), "one.test"].sort());
  });
  test("contains nothing but the settings", () => {
    const text = exportSettings({ mass: "all", excludeAdded: [], excludeRemoved: [], server: "https://secret.test", key: "secret" } as any);
    expect(Object.keys(JSON.parse(text))).toEqual(["format", "version", "mass", "excludeAdded", "excludeRemoved"]);
    expect(text).not.toContain("secret");
  });
  test("entries are normalised; a byte order mark is accepted; an added site wins over a removed one", () => {
    const { exclude } = parseSettings("\uFEFF" + backup({ excludeAdded: ["https://www.One.test/x", "one.test", "paypal.com"], excludeRemoved: ["paypal.com"] }));
    expect(exclude.filter(x => x === "one.test")).toHaveLength(1);
    expect(exclude).toContain("paypal.com");
  });
  test("never exports what isn't a website", () => {
    const text = exportSettings({ mass: "all", excludeAdded: ["synthetic=fixture", "www.www.shop.test"], excludeRemoved: ["a b", "ing.de"] });
    expect(JSON.parse(text)).toMatchObject({ excludeAdded: ["shop.test"], excludeRemoved: ["ing.de"] });
  });
  for (const [name, text, message] of [
    ["empty", " ", /Paste/], ["cut off", backup().slice(0, -5), /valid JSON/], ["not JSON", "one.test", /valid JSON/],
    ["null", "null", /settings backup/], ["a list", "[]", /settings backup/], ["another file", "{}", /settings backup/],
    ["a later version", backup({ version: 2 }), /another version/], ["a wrong mode", backup({ mass: "toString" }), /mass/],
    ["no list", backup({ excludeAdded: undefined }), /excludeAdded/], ["text for a list", backup({ excludeRemoved: "a.test" }), /excludeRemoved/],
    ["a number as site", backup({ excludeAdded: ["a.test", 5] }), /Entry 2/], ["an empty site", backup({ excludeAdded: ["https://"] }), /Entry 1/],
    ["two sites in one entry", backup({ excludeAdded: ["a.test\nb.test"] }), /Entry 1/],
    ["a cookie as site", backup({ excludeAdded: ["a.test", "synthetic=fixture"] }), /Entry 2/], ["a cookie as removed site", backup({ excludeRemoved: ["synthetic=fixture"] }), /Entry 1/],
    ["too large", " ".repeat(MAX_BACKUP) + "{}", /too large/],
  ] as [string, string, RegExp][]) test(`refuses ${name}`, () => expect(() => parseSettings(text)).toThrow(message));
});

describe("status", () => {
  const now = Date.UTC(2027, 0, 1, 12), min = 60_000;
  const s = { configured: true, access: true, joined: true, paused: false, error: "", pending: 0, lastOk: now - 5 * min, recvAt: now };
  const of = (o: object) => statusOf({ ...s, ...o }, now);
  test("in sync, with the last sync and what is waiting", () => {
    expect(of({})).toEqual({ kind: "ok", title: "In sync", detail: "Last sync 5 min ago.", receiving: "live" });
    expect(of({ pending: 1 }).detail).toBe("Last sync 5 min ago. 1 change waiting to be sent.");
    expect(of({ lastOk: now }).detail).toBe("Last sync just now.");
  });
  test("paused wins over an old error", () => {
    expect(of({ paused: true, error: "x", pending: 2 })).toEqual({ kind: "paused", title: "Paused",
      detail: "Nothing is sent or received. Last sync 5 min ago. 2 changes waiting to be sent.", receiving: "paused" });
  });
  test("an error says what happens next", () => {
    expect(of({ error: "x" })).toMatchObject({ kind: "err", title: "Not syncing", detail: "Last sync 5 min ago. Trying again automatically.", receiving: "stopped" });
    expect(of({ error: "x", access: false, lastOk: 0 }).detail).toBe("Not synced yet. See the message below.");
  });
  test("connecting, and silence of more than two minutes", () => {
    expect(of({ joined: false, lastOk: 0, recvAt: 0 })).toMatchObject({ kind: "busy", title: "Connecting…", receiving: "not yet" });
    expect(of({ recvAt: now - 2 * min })).toMatchObject({ kind: "ok" });
    expect(of({ recvAt: now - 3 * min })).toMatchObject({ kind: "busy", title: "Not receiving: reconnecting…", receiving: "no answer for 3 min" });
  });
  test("not set up", () => {
    expect(statusOf({ configured: false }, now)).toMatchObject({ kind: "", title: "Not set up in this browser" });
    expect(statusOf({ configured: false, error: "bad code" }, now)).toMatchObject({ kind: "err", title: "bad code" });
  });
  test("times", () => {
    expect([0, now - 30_000, now - 3 * 3600_000].map(t => ago(t, now))).toEqual(["never", "now", "3 h"]);
    expect(since(0, now)).toBe("never");
    expect(since(now - 3 * 3600_000, now)).toBe("3 h ago");
    expect(since(now - 3 * 86400_000, now)).toStartWith("on ");
  });
});

// The test page makes up any element asked for, so a wrong id would only show in a real browser.
test("every element popup.js uses is in popup.html, once", async () => {
  const file = (f: string) => Bun.file(new URL("../../extension/" + f, import.meta.url)).text();
  const js = await file("popup.js"), ids = [...(await file("popup.html")).matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  expect(new Set(ids).size).toBe(ids.length);
  for (const [, id] of js.matchAll(/(?:\$|\bon|\btext)\("([^"]+)"/g)) expect(ids, id).toContain(id);
});

// --- the popup itself, on a small stand-in for its page ---------------------------
class El {
  value = ""; textContent = ""; className = ""; hidden = false; disabled = false;
  options = ["restore", "away", "all"].map(value => ({ value, text: "mode " + value }));
  children: El[] = []; on: Record<string, Function> = {}; files: any[] = [];
  addEventListener(t: string, f: Function) { this.on[t] = f; }
  fire(t: string) { return this.on[t]?.({ currentTarget: this }); }
  append(...c: El[]) { this.children.push(...c); }
  replaceChildren(...c: El[]) { this.children = c; }
  setAttribute() {} focus() {} blur() {}
}
const restore: (() => void)[] = [];
afterEach(() => { while (restore.length) restore.pop()!(); });
let instance = 0;
async function popup(status: any = {}) {
  const state = { configured: true, access: true, joined: true, paused: false, error: "", pending: 0, count: 1, lastOk: Date.now(), recvAt: Date.now(),
    mass: "restore", exclude: ["one.test", "two.test", "other.example"], excludeAdded: ["one.test"], excludeRemoved: [], ...status };
  const sent: any[] = [], els = new Map<string, El>();
  let tick!: () => void, copied = "";
  const get = (id: string) => els.get(id) ?? (els.set(id, new El()), els.get(id)!);
  const globals = {
    chrome: { tabs: { query: async () => [{ url: "about:blank" }] }, runtime: { sendMessage: async (m: any) => {
      if (m.do !== "status") sent.push(m);
      if (m.do === "exclude") state.exclude = m.list.filter(Boolean);
      if (m.do === "mass") state.mass = m.mode;
      return { ok: { ...state, exclude: [...state.exclude] } };
    } } },
    document: { getElementById: get, createElement: () => new El() },
    location: { protocol: "chrome-extension:", search: "" },
    navigator: { clipboard: { writeText: async (t: string) => { copied = t; } } },
    setInterval(f: () => void) { tick = f; },
  };
  for (const [k, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value });
    restore.push(() => old ? Object.defineProperty(globalThis, k, old) : Reflect.deleteProperty(globalThis, k));
  }
  await import(`../../extension/popup.js?settings${++instance}`);
  return { get, state, sent, copied: () => copied, refresh: async () => { tick(); await Bun.sleep(0); },
    type: (id: string, v: string) => { get(id).value = v; return get(id).fire("input"); } };
}

test("searching and removing a match keeps the other sites and is stored only by Save", async () => {
  const p = await popup();
  p.type("search", "two");
  expect(p.get("found").textContent).toBe("1 of 3 sites");
  expect(p.get("matches").children.map(li => li.children[0].textContent)).toEqual(["two.test"]);
  expect(p.get("exclude").value).toBe("one.test\ntwo.test\nother.example");
  p.get("matches").children[0].children[1].fire("click");
  expect(p.get("found").textContent).toBe("No site on the list matches");
  expect(p.get("unsaved").hidden).toBe(false);
  await p.refresh();
  expect(p.get("exclude").value).toBe("one.test\nother.example");
  expect(p.sent).toEqual([]);
  await p.get("save").fire("click");
  expect(p.sent).toEqual([{ do: "exclude", list: ["one.test", "other.example"] }]);
  expect(p.get("unsaved").hidden).toBe(true);
  p.type("search", "");
  expect([p.get("exclude").hidden, p.get("matches").hidden]).toEqual([false, true]);
});

test("unsaved edits survive a refresh that brings a changed list", async () => {
  const p = await popup();
  p.type("exclude", p.get("exclude").value + "\nmine.test");
  p.state.exclude.push("new.test");
  await p.refresh();
  expect(p.get("exclude").value.split("\n")).toEqual(["one.test", "two.test", "other.example", "mine.test", "new.test"]);
});

test("import asks first, shows the difference and sends the checked text", async () => {
  const p = await popup(), text = backup({ mass: "all", excludeAdded: ["fresh.test"], excludeRemoved: DEFAULT_EXCLUDE });
  p.type("backup", "{broken");
  await p.get("import").fire("click");
  expect(p.get("msg").textContent).toMatch(/valid JSON/);
  expect(p.get("backup").value).toBe("{broken");
  p.type("backup", text);
  await p.get("import").fire("click");
  expect(p.get("import-confirm").hidden).toBe(false);
  expect(p.get("import-text").textContent).toMatch(/fresh\.test[^]*removes one\.test, two\.test, other\.example[^]*mode all/);
  expect(p.sent).toEqual([]);
  await p.get("import-replace").fire("click");
  expect(p.sent).toEqual([{ do: "import", text, replace: true }]);
  expect(p.get("import-confirm").hidden).toBe(true);
});

// "Replace" with this backup sets "all", which deletes in every browser: the question must say so if it isn't set already.
for (const [name, change] of [
  ["picked in this popup", async p => { p.get("mass").value = "restore"; const done = p.get("mass").fire("change"); expect(p.get("import-confirm").hidden).toBe(true); await done; }],
  ["changed elsewhere", async p => { p.state.mass = "restore"; await p.refresh(); }],
  ["list changed elsewhere", async p => { p.state.exclude.push("new.test"); await p.refresh(); }],
] as [string, (p: Awaited<ReturnType<typeof popup>>) => Promise<void>][]) test(`an open import question is dropped when the settings change: ${name}`, async () => {
  const p = await popup({ mass: "all" }), text = backup({ mass: "all", excludeAdded: ["fresh.test"] });
  p.type("backup", text);
  await p.get("import").fire("click");
  expect(p.get("import-text").textContent).not.toContain("mode all");
  await p.refresh();
  expect(p.get("import-confirm").hidden).toBe(false);   // nothing changed: it stays
  await change(p);
  expect(p.get("import-confirm").hidden).toBe(true);
  for (const id of ["import-replace", "import-add"]) await p.get(id).fire("click");
  expect(p.sent.filter(m => m.do === "import")).toEqual([]);
  expect(p.get("backup").value).toBe(text);
  await p.get("import").fire("click");   // asked again, against the settings as they are now
  expect(p.get("import-confirm").hidden).toBe(false);
  if (p.state.mass === "restore") expect(p.get("import-text").textContent).toContain("mode all");
});

test("export copies a backup that can be imported", async () => {
  const p = await popup({ mass: "away", excludeRemoved: ["paypal.com"] });
  await p.get("export").fire("click");
  expect(p.copied()).toBe(p.get("backup").value);
  expect(parseSettings(p.copied())).toMatchObject({ mass: "away" });
});

test("the status line follows the state", async () => {
  const p = await popup();
  const line = () => [p.get("state").className, p.get("msg").textContent, p.get("s-error-l").hidden];
  expect(line()).toEqual(["state ok", "In sync", true]);
  expect(p.get("msg-detail").textContent).toBe("Last sync just now.");
  Object.assign(p.state, { error: "Can't reach the server", errorAt: Date.now() }); await p.refresh();
  expect(line()).toEqual(["state err", "Not syncing", false]);
  expect(p.get("s-error").textContent).toBe("Can't reach the server (just now)");
  p.state.paused = true; await p.refresh();
  expect(line().slice(0, 2)).toEqual(["state paused", "Paused"]);
});

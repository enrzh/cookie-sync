import { describe, expect, test } from "bun:test";
import * as L from "../../extension/lib.js";

// Golden vectors produced by v1.0.0. If these change, existing browsers and servers stop understanding each other.
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"; // bytes 0..31
const C = { name: "sid", value: "abc", domain: ".example.com", hostOnly: false, path: "/", secure: true, httpOnly: true, sameSite: "lax", expirationDate: 2000000000 };
const V1 = {
  token: "tQ6Rb_bAVZIvVbOWXYv2FNXPBxIPmss_iIw38kCpR54",
  id: "hPx2PF9SqJa3j7JYoSqUK3xd3BfuJ7laiTahPCJOQ1M",
  hash: "0BPbPB5NDfP2-GzUSC3MjTYL8CVe58nDbkIoddornJI",
  sealed: "UdogBlwVDPwfHqnLkSXUIe_hWmnMBWrOn8333mppgEWV3OsKZivb1_4r5_b_YTdR0gIlHZFTsIcM3HCLuHD5ikfQ2k1NBrUo6e64biv4SHNAKMDSMYW9gtsdTGG1cv9_w1gMFi8LuVpT7Cqu7bP3T872xb2_Dd_lx9V6sr4dZcaVjFM5KDoiKrYeG5MqoR8DJA2iDnt-btmR-rQ5DU8GhFl-XCKnlsnyK74S80XNXtr1mrZxdmhWP_mIWVl9",
};

describe("crypto (compatible with v1.0.0)", () => {
  test("auth token, record id and value hash are unchanged", async () => {
    const b = await L.box(KEY);
    expect(b.token).toBe(V1.token);
    expect(await b.id(C)).toBe(V1.id);
    expect(await b.hash(C)).toBe(V1.hash);
  });
  test("opens a record sealed by v1.0.0", async () => {
    const b = await L.box(KEY);
    expect(await b.open(V1.id, V1.sealed)).toEqual({ c: C });
  });
  test("seal/open round trip, fresh IV each time", async () => {
    const b = await L.box(KEY);
    const x = await b.seal("id1", { c: C }), y = await b.seal("id1", { c: C });
    expect(x).not.toBe(y);
    expect(await b.open("id1", x)).toEqual({ c: C });
  });
  test("ciphertext is bound to its id and key", async () => {
    const b = await L.box(KEY), other = await L.box(L.newKey());
    const x = await b.seal("id1", { c: C });
    await expect(b.open("id2", x)).rejects.toThrow();
    await expect(other.open("id1", x)).rejects.toThrow();
    const u = L.unb64(x); u[20] ^= 1;
    await expect(b.open("id1", L.b64(u))).rejects.toThrow();
  });
  test("hash ignores expiry, id ignores value", async () => {
    const b = await L.box(KEY);
    expect(await b.hash({ ...C, expirationDate: 1 })).toBe(V1.hash);
    expect(await b.id({ ...C, value: "other" })).toBe(V1.id);
    expect(await b.hash({ ...C, value: "other" })).not.toBe(V1.hash);
  });
  test("keys", async () => {
    const k = L.newKey();
    expect(k).toMatch(/^[\w-]{43}$/);
    expect(L.unb64(k).length).toBe(32);
    await expect(L.box("AAAA")).rejects.toThrow("Invalid code");
  });
});

describe("helpers", () => {
  test("b64 is url-safe without padding", () => {
    const u = new Uint8Array([251, 255, 191, 0]);
    expect(L.b64(u)).toBe("-_-_AA");
    expect([...L.unb64("-_-_AA")]).toEqual([...u]);
  });
  test("site", () => {
    expect(L.site(".www.example.com")).toBe("example.com");
    expect(L.site("a.b.example.co.uk")).toBe("example.co.uk");
    expect(L.site("203.0.113.7")).toBe("203.0.113.7");
    expect(L.site("localhost")).toBe("localhost");
  });
  test("excluded matches the site and its subdomains only", () => {
    expect(L.excluded(".accounts.google.com", ["google.com"])).toBe(true);
    expect(L.excluded("google.com", ["google.com"])).toBe(true);
    expect(L.excluded("notgoogle.com", ["google.com"])).toBe(false);
  });
  test("skipName", () => {
    for (const n of ["_ga", "_ga_XYZ", "cf_clearance", "__cf_bm", "IDE"]) expect(L.skipName(n)).toBe(true);
    for (const n of ["sid", "session", "IDENTITY"]) expect(L.skipName(n)).toBe(false);
  });
  test("pick/ident/setArgs", () => {
    const p = L.pick({ ...C, storeId: "0", session: false, extra: 1 });
    expect(p).toEqual(C);
    expect(L.ident(C)).toBe(JSON.stringify([".example.com", "/", "sid", "", false]));
    expect(L.setArgs({ ...C, hostOnly: true })).not.toHaveProperty("domain");
    expect(L.setArgs(C)).toMatchObject({ url: "https://example.com/", domain: ".example.com" });
    const part = L.pick({ ...C, partitionKey: { topLevelSite: "https://top.test", hasCrossSiteAncestor: true } });
    expect(L.ident(part)).toBe(JSON.stringify([".example.com", "/", "sid", "https://top.test", true]));
  });
  test("unchanged tolerates small expiry drift only", () => {
    const now = 1_000_000;
    expect(L.unchanged(undefined, "h", 0)).toBe(false);
    expect(L.unchanged({ h: "h" }, "h", undefined)).toBe(true);
    expect(L.unchanged({ h: "h", e: now + 86400 }, "h", now + 86400 + 200, now)).toBe(true);
    expect(L.unchanged({ h: "h", e: now + 3600 }, "h", now + 7200, now)).toBe(false);
    expect(L.unchanged({ h: "h" }, "h", now + 10)).toBe(false);
    expect(L.unchanged({ h: "x" }, "h", 0)).toBe(false);
  });
  describe("unchanged expiry boundaries", () => {
    const now = 1_000_000;
    test("short lifetimes allow up to 300 seconds in either direction", () => {
      const exp = now + 1_000;
      expect(L.unchanged({ h: "h", e: exp - 300 }, "h", exp, now)).toBe(true);
      expect(L.unchanged({ h: "h", e: exp - 301 }, "h", exp, now)).toBe(false);
      expect(L.unchanged({ h: "h", e: exp + 300 }, "h", exp, now)).toBe(true);
      expect(L.unchanged({ h: "h", e: exp + 301 }, "h", exp, now)).toBe(false);
    });
    test("long lifetimes allow up to 10% of the new remaining lifetime in either direction", () => {
      const exp = now + 6_000;
      expect(L.unchanged({ h: "h", e: exp - 600 }, "h", exp, now)).toBe(true);
      expect(L.unchanged({ h: "h", e: exp - 601 }, "h", exp, now)).toBe(false);
      expect(L.unchanged({ h: "h", e: exp + 600 }, "h", exp, now)).toBe(true);
      expect(L.unchanged({ h: "h", e: exp + 601 }, "h", exp, now)).toBe(false);
    });
    test("switching from persistent to session requires a sync", () => {
      expect(L.unchanged({ h: "h", e: now + 10 }, "h", undefined, now)).toBe(false);
    });
  });
  test("localWins counts HttpOnly cookies", () => {
    expect(L.localWins([{ httpOnly: true }, { httpOnly: true }], [{ httpOnly: true }])).toBe(true);
    expect(L.localWins([{ httpOnly: true }], [{ httpOnly: true }])).toBe(false);
  });
  test("localWins ignores non-HttpOnly cookies even when they change which side has more", () => {
    const httpOnly = { httpOnly: true }, regular = { httpOnly: false };
    const shorter = [httpOnly, httpOnly], longer = [httpOnly, regular, regular];
    expect(L.localWins(shorter, longer)).toBe(true);
    expect(L.localWins(longer, shorter)).toBe(false);
    expect(L.localWins(longer, [httpOnly])).toBe(false);
  });
  test("parseCode", () => {
    const k = "A".repeat(43);
    expect(L.parseCode(` https://s.example.com:8443/sync/#${k} `)).toEqual({ server: "https://s.example.com:8443/sync", key: k });
    expect(() => L.parseCode("https://s.example.com#short")).toThrow();
    expect(() => L.parseCode("ftp://s.example.com#" + k)).toThrow();
  });
  test("normalizeServer", () => {
    expect(L.normalizeServer(" https://sync.example.com/ ")).toBe("https://sync.example.com");
    expect(L.normalizeServer("http://198.51.100.2:8092")).toBe("http://198.51.100.2:8092");
    expect(L.normalizeServer("https://example.com/cookie-sync/")).toBe("https://example.com/cookie-sync");
    for (const bad of ["", "sync.example.com", "ftp://x.example", "https://u:p@x.example", "https://x.example/#a", "https://x.example/?a=1"])
      expect(() => L.normalizeServer(bad)).toThrow();
  });
  test("cleanSite", () => {
    expect(L.cleanSite(" https://www.Example.com/login?x ")).toBe("example.com");
    expect(L.cleanSite(".shop.example.com:8080")).toBe("shop.example.com");
    expect(L.cleanSite("www.www.example.com")).toBe("www.example.com");
    expect(L.cleanSite("   ")).toBe("");
  });
  test("cleanSite strips leading dots before a single www prefix", () => {
    expect(L.cleanSite(".www.example.com")).toBe("example.com");
    expect(L.cleanSite("..www.Example.com:443/x")).toBe("example.com");
  });
});

describe("siteName", () => {
  test("normalising again changes nothing", () => {
    for (const x of ["www.www.shop.test", "www..shop.test", "shop.test..", "shop.test /x", "https://www.www.Shop.test:8443/a?b=c#d", " .www.shop.test. ", "www\u3002shop.test"]) {
      expect(L.siteName(x), x).toBe("shop.test");
      expect(L.siteName(L.siteName(x)), x).toBe("shop.test");
    }
  });
  test("accepts host names, IPv4 addresses and international names", () => {
    for (const x of [...L.DEFAULT_EXCLUDE, "intranet", "a-b.test", "xn--mller-kva.test", "my_app.shop.test", "192.0.2.1", "a".repeat(63) + ".test"]) expect(L.siteName(x), x).toBe(x);
    expect(L.siteName("https://Müller.test/")).toBe("xn--mller-kva.test");   // as cookies name it
  });
  test("refuses everything else", () => {
    for (const x of ["", " ", "https://", "synthetic=fixture", "synthetic=fixture.test", "synthetic:fixture", "session_id", "a b.test", "a\tb.test", "a\0.test", "a\u007f.test", "ü=b.test", "ü b.test", "ü\t.test",
      "a\nb.test", "a;b.test", "a,b.test", "a%20b.test", "user@shop.test", "https://user:pw@shop.test/", "a..test", "-a.test", "a-.test", "*.test", "1.2.3", "999.1.1.1", "[::1]",
      "a".repeat(64) + ".test", "a.".repeat(127) + "test", "www.".repeat(200_000) + "a.test", null, undefined, {}]) expect(L.siteName(x), String(x).slice(0, 80)).toBe("");
  });
  // new URL() reads 010.0.0.1 as octal, so as 8.0.0.1: another address than the one typed.
  const DOTS = [".", "\u3002", "\uff0e", "\uff61"];
  test("refuses octal, hex and short IPv4 addresses, whatever dots and digits they are written with", () => {
    for (const dot of DOTS) for (const ip of ["010.0.0.1", "0177.0.0.1", "127.0.0.01", "0x7f.0.0.1", "0x7f.0x0.0x0.0x1", "0x7f.1", "0x7f.0x1", "127.1", "127.0.0.0x1", "127.0.0.0x", "256.0.0.1"])
      for (const x of [ip.replaceAll(".", dot), ip.replace(".", dot), `http://${ip.replaceAll(".", dot)}:80/x`, ip.replaceAll(".", dot) + dot])
        expect(L.siteName(x), JSON.stringify(x)).toBe("");
    for (const x of ["0x7f000001", "\uff10x7f000001", "\uff10\uff11\uff10.0.0.1", "010\u00ad.0.0.1", "\u200b010.0.0.1", "\uff12130706433", "\u00fc.test\\x"]) expect(L.siteName(x), JSON.stringify(x)).toBe("");
  });
  test("reads other dots and digits in a canonical address or name as the usual ones", () => {
    for (const dot of DOTS) {
      for (const x of ["127.0.0.1", "8.0.0.1", "shop.test", "0x7f.test"]) for (const y of [x.replaceAll(".", dot), x.replace(".", dot), x.replaceAll(".", dot) + dot])
        expect(L.siteName(y), JSON.stringify(y)).toBe(x);
      expect(L.siteName(`M\u00fcller${dot}test`)).toBe("xn--mller-kva.test");
    }
    expect(L.siteName("\uff11\uff12\uff17.0.0.1")).toBe("127.0.0.1");
  });
});

describe("exclusion list", () => {
  test("defaults plus additions minus removals", () => {
    expect(L.effectiveExclude()).toEqual(L.DEFAULT_EXCLUDE);
    const e = L.effectiveExclude(["example.com"], ["google.com"]);
    expect(e).toContain("example.com");
    expect(e).not.toContain("google.com");
  });
  test("split is the inverse of effective", () => {
    const list = [...L.DEFAULT_EXCLUDE.filter(x => x !== "paypal.com"), "https://www.Example.com/", "example.com", ""];
    const { add, off } = L.splitExclude(list);
    expect(add).toEqual(["example.com"]);
    expect(off).toEqual(["paypal.com"]);
    expect(new Set(L.effectiveExclude(add, off))).toEqual(new Set([...L.DEFAULT_EXCLUDE.filter(x => x !== "paypal.com"), "example.com"]));
  });
  test("editing dotted www entries keeps a default and protects one custom domain across saves", () => {
    const edited = L.DEFAULT_EXCLUDE.map(x => x === "paypal.com" ? "..www.PayPal.com" : x);
    const first = L.splitExclude([...edited, ".www.Example.com", "example.com"]);
    expect(first).toEqual({ add: ["example.com"], off: [] });

    const effective = L.effectiveExclude(first.add, first.off);
    for (const domain of ["paypal.com", "example.com"]) {
      expect(effective).toContain(domain);
      expect(L.excluded(`shop.${domain}`, effective)).toBe(true);
      expect(L.excluded(`not${domain}`, effective)).toBe(false);
    }

    const second = L.splitExclude(effective);
    expect(second).toEqual(first);
    expect(L.effectiveExclude(second.add, second.off)).toEqual(effective);
  });
  test("a v1.0.0 stored list migrates without change, and later defaults apply to it", () => {
    const { add, off } = L.splitExclude(L.V1_DEFAULT_EXCLUDE, L.V1_DEFAULT_EXCLUDE);
    expect(add).toEqual([]); expect(off).toEqual([]);
    expect(L.effectiveExclude(add, off)).toEqual(L.DEFAULT_EXCLUDE);
    const custom = L.splitExclude([...L.V1_DEFAULT_EXCLUDE.filter(x => x !== "paypal.com"), "custom.example"], L.V1_DEFAULT_EXCLUDE);
    expect(custom).toEqual({ add: ["custom.example"], off: ["paypal.com"] });
    expect(L.effectiveExclude(custom.add, custom.off)).toContain("firefox.com");
  });
  test("the v1 default list is frozen; Mozilla accounts are excluded by default", () => {
    expect(L.V1_DEFAULT_EXCLUDE.length).toBe(23);
    expect(L.V1_DEFAULT_EXCLUDE.every(x => L.DEFAULT_EXCLUDE.includes(x))).toBe(true);
    for (const d of ["accounts.firefox.com", "addons.mozilla.org", "www.mozilla.com"]) expect(L.excluded(d, L.DEFAULT_EXCLUDE)).toBe(true);
  });
});

describe("Firefox", () => {
  const ff = { name: "sid", value: "abc", domain: ".example.com", hostOnly: false, path: "/", secure: true, httpOnly: true, sameSite: "lax",
    session: false, firstPartyDomain: "", partitionKey: null, expirationDate: 2000000000.5, storeId: "firefox-default" };
  test("a Firefox cookie gives the same record id and record fields as the same cookie in Chrome", async () => {
    const b = await L.box(KEY);
    expect(await b.id(ff)).toBe(V1.id);
    expect(L.pick(ff)).toEqual({ ...C, expirationDate: 2000000000.5 });
    expect(await b.hash(ff)).toBe(V1.hash);
  });
  test("cookies that stay in Firefox", () => {
    expect(L.firefoxLocal(ff)).toBe(false);
    expect(L.firefoxLocal(L.pick(ff))).toBe(false);
    expect(L.firefoxLocal({ ...ff, storeId: "firefox-container-1" })).toBe(true);
    expect(L.firefoxLocal({ ...ff, storeId: "firefox-private" })).toBe(true);
    expect(L.firefoxLocal({ ...ff, firstPartyDomain: "example.com" })).toBe(true);
    expect(L.firefoxLocal({ ...ff, partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: true } })).toBe(true);
    expect(L.firefoxLocal(L.pick({ ...C, partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: false } }))).toBe(true);
  });
  test("set arguments carry no property Firefox or Chrome rejects", () => {
    expect(Object.keys(L.setArgs(L.pick(ff))).sort()).toEqual(["domain", "expirationDate", "httpOnly", "name", "path", "sameSite", "secure", "url", "value"]);
  });
});

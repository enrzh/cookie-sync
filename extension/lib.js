// Pure helpers: crypto, cookie identity, filters. No chrome.* here.
// Wire format, key derivation and record layout are frozen: browsers on older versions must keep syncing.

// Google binds sessions to the device and manages Chrome's own sign-in; copying them logs you out everywhere.
// The default list of v1.0.0 and v1.1.0. Frozen: a v1.0.0 install stored the full list, and is migrated against this one.
export const V1_DEFAULT_EXCLUDE = [
  "google.com", "google.de", "youtube.com", "gmail.com", "apple.com", "icloud.com",
  "paypal.com", "trading212.com", "elster.de", "sparkasse.de", "ing.de", "dkb.de", "n26.com",
  "commerzbank.de", "deutsche-bank.de", "postbank.de", "comdirect.de", "consorsbank.de",
  "revolut.com", "wise.com", "volksbank.de", "localhost", "127.0.0.1",
];
// Mozilla accounts sign Firefox itself in (Firefox Sync), as Google does for Chrome.
export const DEFAULT_EXCLUDE = [...V1_DEFAULT_EXCLUDE, "firefox.com", "mozilla.org", "mozilla.com"];

// Tracking cookies, and bot-check cookies that are only valid for the browser that earned them.
const SKIP = /^(_ga|_gid|_gat|_gcl_|_fbp|_fbc|__utm|_hj|_clck|_clsk|__gads|__gpi|IDE$|cf_clearance|__cf_bm|_cfuvid|cf_chl|datadome|_abck|bm_|ak_bmsc|_px|aws-waf-token|incap_ses|visid_incap|nlbi_|reese84)/i;
export const skipName = n => SKIP.test(n);

const SECOND = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go"]);
export function site(domain) {
  const d = domain.replace(/^\./, "").toLowerCase();
  if (/^[\d.]+$/.test(d) || d.includes(":")) return d;
  const p = d.split(".");
  const n = p.length > 2 && p.at(-1).length === 2 && SECOND.has(p.at(-2)) ? 3 : 2;
  return p.slice(-n).join(".");
}
/** "https://www.Example.com/x" -> "example.com"; "" for junk. */
export const cleanSite = x => String(x).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/:?#].*$/, "")
  .replace(/^\.+/, "").replace(/^www\./, "").replace(/\.$/, "");
const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(?!$)|$)){4}$/;
/** The one form in which a site is stored, compared, shown and exported: cleanSite until nothing changes any more (so
 *  doing it again changes nothing), then checked. "" if it isn't a host name. International names become punycode, as in cookies. */
export function siteName(x) {
  if (typeof x !== "string") return "";
  // The host may be followed by a port only: "name:value" and "user:password@host" are no sites.
  if (!/^[^:@]*(:\d+)?$/.test(x.trim().replace(/^[a-z]+:\/\//i, "").replace(/[/?#][^]*$/, ""))) return "";
  let s = cleanSite(x), last;
  if (s.length > 1000) return "";   // no host name, and the loop below would take long
  do {
    last = s; s = cleanSite(s);
    // ".x" keeps URL from reading the name as an IPv4 address: it would turn 010。0.0.1 (octal) into 8.0.0.1.
    if (/[^\0-\x7f]/.test(s) && !/[\s\0-\x1f\\]/.test(s)) try { s = new URL(`http://${s}.x`).hostname.slice(0, -2); } catch { return ""; }
  } while (s !== last);
  const labels = s.split("."), domain = labels.slice(-2).join(".");
  // Underscores occur in host names below a registered domain, never in the domain itself.
  const ok = s.length <= 253 && labels.every(l => /^[a-z\d_-]{1,63}$/.test(l) && !/^-|-$/.test(l)) && !domain.includes("_");
  // A last label that is a number, also a hex one, makes the whole an IPv4 address: only the usual notation is taken.
  return ok && (IPV4.test(s) || !/^(\d+|0x[\da-f]*)$/.test(labels.at(-1))) ? s : "";
}
/** Effective list = defaults the user didn't remove + the user's own additions. */
export const effectiveExclude = (add = [], off = []) =>
  [...new Set([...DEFAULT_EXCLUDE.filter(x => !off.includes(x)), ...add])];
/** Split an edited list into what it adds to and removes from the defaults (`base`: the defaults it was made from). */
export function splitExclude(list, base = DEFAULT_EXCLUDE) {
  const l = [...new Set(list.map(siteName).filter(Boolean))];
  return { add: l.filter(x => !base.includes(x)), off: base.filter(x => !l.includes(x)) };
}
export const excluded = (domain, list) => {
  const d = domain.replace(/^\./, "").toLowerCase();
  return list.some(x => d === x || d.endsWith("." + x));
};

// --- popup: search, backup, status -------------------------------------------
/** The sites in an edited list, one per line, as they would be stored. */
export const sitesIn = text => [...new Set(String(text).split("\n").map(siteName).filter(Boolean))];
/** Sites matching a search. A full address also finds the entry that covers it: "https://login.ing.de/x" -> "ing.de". */
export function filterSites(list, query) {
  const q = siteName(query) || cleanSite(query) || String(query).trim().toLowerCase();
  return q ? list.filter(x => x.includes(q) || excluded(q, [x])) : list;
}
/** An unsaved edit of the list, carried over to a list that changed meanwhile from `old` to `now`. */
export function rebaseList(text, old, now) {
  const gone = old.filter(x => !now.includes(x)), have = sitesIn(text);
  const lines = text.split("\n").filter(l => !gone.includes(siteName(l)));
  const more = now.filter(x => !old.includes(x) && !have.includes(x));
  while (more.length && lines.length && !lines.at(-1).trim()) lines.pop();
  return [...lines, ...more].join("\n");
}

export const MASS_MODES = ["restore", "away", "all"];
const BACKUP = "cookie-sync-settings";
export const MAX_BACKUP = 1_000_000;   // characters
/** Settings as JSON. Never the sync code, the server or cookies. Additions and removals are kept apart, so that built-in
 *  sites added by a later version still apply after an import. */
export const exportSettings = ({ mass, excludeAdded, excludeRemoved }) =>
  JSON.stringify({ format: BACKUP, version: 1, mass, excludeAdded: sitesIn(excludeAdded.join("\n")), excludeRemoved: sitesIn(excludeRemoved.join("\n")) }, null, 2) + "\n";
/** Checks a whole backup and returns { mass, exclude } (the effective list), or throws: nothing is taken from a bad one. */
export function parseSettings(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Paste a settings backup first");
  if (text.length > MAX_BACKUP) throw new Error("This backup is too large");
  let o;
  try { o = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new Error("This isn't valid JSON. Nothing was changed."); }
  if (o?.format !== BACKUP) throw new Error("This isn't a Cookie Sync settings backup. Nothing was changed.");
  if (o.version !== 1) throw new Error("This backup is from another version of Cookie Sync. Nothing was changed.");
  if (!MASS_MODES.includes(o.mass)) throw new Error('The backup has an invalid "mass" setting. Nothing was changed.');
  const sites = key => {
    if (!Array.isArray(o[key])) throw new Error(`The backup has no valid "${key}" list. Nothing was changed.`);
    return o[key].map((x, i) => {
      const s = /[\r\n]/.test(x) ? "" : siteName(x);
      if (!s) throw new Error(`Entry ${i + 1} of "${key}" isn't a website. Nothing was changed.`);
      return s;
    });
  };
  return { mass: o.mass, exclude: effectiveExclude(sites("excludeAdded"), sites("excludeRemoved")) };
}

/** "never", "now", "5 min", "3 h" or a date. */
export const ago = (t, now = Date.now()) => {
  if (!t) return "never";
  const s = Math.round((now - t) / 1000);
  return s < 60 ? "now" : s < 3600 ? Math.round(s / 60) + " min" : s < 86400 ? Math.round(s / 3600) + " h" : new Date(t).toLocaleDateString();
};
/** The same within a sentence: "just now", "5 min ago", "on 1/2/2027". */
export const since = (t, now = Date.now()) => {
  const a = ago(t, now);
  return a === "never" ? a : a === "now" ? "just now" : now - t < 86_399_500 ? a + " ago" : "on " + a;
};
/** What the popup says about syncing. kind: ok, paused, err, busy or "" (not set up). */
export function statusOf(s, now = Date.now()) {
  if (!s.configured) return { kind: s.error ? "err" : "", title: s.error || "Not set up in this browser", detail: "", receiving: "" };
  // Receiving runs as one long poll after the other (an answer at least every 20 s), so a long silence means it is stuck.
  const quiet = s.joined && !s.paused && !s.error && !!s.recvAt && now - s.recvAt > 120_000;
  const last = s.lastOk ? `Last sync ${since(s.lastOk, now)}.` : "Not synced yet.";
  const waiting = s.pending ? ` ${s.pending} ${s.pending === 1 ? "change" : "changes"} waiting to be sent.` : "";
  const receiving = s.paused ? "paused" : s.error ? "stopped" : !s.recvAt ? "not yet" : quiet ? `no answer for ${ago(s.recvAt, now)}` : "live";
  const is = (kind, title, detail) => ({ kind, title, detail, receiving });
  if (s.paused) return is("paused", "Paused", `Nothing is sent or received. ${last}${waiting}`);
  if (s.error) return is("err", "Not syncing", `${last}${waiting} ${s.access === false ? "See the message below." : "Trying again automatically."}`);
  if (!s.joined) return is("busy", "Connecting…", last);
  if (quiet) return is("busy", "Not receiving: reconnecting…", last + waiting);
  return is("ok", "In sync", last + waiting);
}

export const pick = c => {
  const o = { name: c.name, value: c.value, domain: c.domain, hostOnly: c.hostOnly, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite };
  if (c.expirationDate) o.expirationDate = c.expirationDate;
  if (c.partitionKey?.topLevelSite) o.partitionKey = c.partitionKey;
  return o;
};
/** Firefox cookies that stay in Firefox: other cookie stores (containers, private windows), first-party isolated cookies,
 *  and partitioned cookies (Total Cookie Protection partitions every third-party cookie; Chrome has no counterpart, and
 *  Firefox can't recreate Chrome's partition keys exactly, so the record ids would differ). Works on cookies and records. */
export const firefoxLocal = c => !!(c.partitionKey || c.firstPartyDomain || (c.storeId && c.storeId !== "firefox-default"));
export const ident = c => JSON.stringify([c.domain, c.path, c.name, c.partitionKey?.topLevelSite ?? "",
  c.partitionKey?.hasCrossSiteAncestor ?? false]);
export const urlOf = c => `${c.secure ? "https" : "http"}://${c.domain.replace(/^\./, "")}${c.path}`;
export const setArgs = c => {
  const { hostOnly, domain, ...o } = c;
  return { ...o, url: urlOf(c), ...(hostOnly ? {} : { domain }) };
};

/** Same login as last synced? Small expiry extensions are noise, larger ones matter for sliding sessions. */
export function unchanged(known, h, exp, now = Date.now() / 1000) {
  if (!known || known.h !== h) return false;
  if (!known.e !== !exp) return false;
  return !exp || Math.abs(exp - known.e) <= Math.max(300, 0.1 * Math.abs(exp - now));
}

/** On joining, a site present on both sides is taken whole from one side: mixing two sessions breaks both. */
export function localWins(local, remote) {
  const n = l => l.filter(c => c.httpOnly).length;
  return n(local) > n(remote);
}

const te = new TextEncoder(), td = new TextDecoder();
export const b64 = u => { let s = ""; for (const x of new Uint8Array(u)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
export const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
export const newKey = () => b64(crypto.getRandomValues(new Uint8Array(32)));

export async function box(key) {
  const raw = unb64(key);
  if (raw.length !== 32) throw new Error("Invalid code");
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits", "deriveKey"]);
  const p = info => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode("cookie-sync/" + info) });
  const token = b64(await crypto.subtle.deriveBits(p("auth"), base, 256));
  const enc = await crypto.subtle.deriveKey(p("enc"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const mac = await crypto.subtle.deriveKey(p("id"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  const hmac = async s => b64(await crypto.subtle.sign("HMAC", mac, te.encode(s)));
  return {
    token,
    id: c => hmac("id:" + ident(c)),
    hash: c => { const { expirationDate, ...o } = pick(c); return hmac("v:" + JSON.stringify(o)); },
    async seal(id, obj) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(id) }, enc, te.encode(JSON.stringify(obj))));
      const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
      return b64(out);
    },
    async open(id, data) {
      const u = unb64(data);
      return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.slice(0, 12), additionalData: te.encode(id) }, enc, u.slice(12))));
    },
  };
}
/** Validates a server address typed by the user; returns it without trailing slash. */
export function normalizeServer(s) {
  let u;
  try { u = new URL(String(s).trim()); } catch { throw new Error("Enter the server address, e.g. https://sync.example.com"); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash)
    throw new Error("The server address must be a plain http(s):// URL");
  return (u.origin + u.pathname).replace(/\/+$/, "");
}
export function parseCode(s) {
  const m = /^(https?:\/\/[^#\s]+?)\/?#([\w-]{43})$/.exec(s.trim());
  if (!m) throw new Error("That isn't a valid sync code");
  return { server: m[1], key: m[2] };
}

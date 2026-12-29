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
/** Effective list = defaults the user didn't remove + the user's own additions. */
export const effectiveExclude = (add = [], off = []) =>
  [...new Set([...DEFAULT_EXCLUDE.filter(x => !off.includes(x)), ...add])];
/** Split an edited list into what it adds to and removes from the defaults (`base`: the defaults it was made from). */
export function splitExclude(list, base = DEFAULT_EXCLUDE) {
  const l = [...new Set(list.map(cleanSite).filter(Boolean))];
  return { add: l.filter(x => !base.includes(x)), off: base.filter(x => !l.includes(x)) };
}
export const excluded = (domain, list) => {
  const d = domain.replace(/^\./, "").toLowerCase();
  return list.some(x => d === x || d.endsWith("." + x));
};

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

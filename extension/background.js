import { DEFAULT_EXCLUDE, V1_DEFAULT_EXCLUDE, box, cleanSite, effectiveExclude, excluded, firefoxLocal, localWins, newKey, normalizeServer, parseCode, pick, setArgs, site, skipName, splitExclude, unchanged, urlOf } from "./lib.js";

const GAP = 120_000;        // offline longer than this: other browsers' newer logins win
const DELETE_HOLD = 3_000;  // wait before sharing deletions, so "clear browsing data" can be recognised
const MASS_SITES = 5;
// The same files run as Chrome's service worker and as Firefox's event page (see scripts/build-firefox.ts).
const FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const ALL = { origins: ["<all_urls>"] };
const NO_ACCESS = "Cookie Sync has no access to websites. Open the popup and press Allow access.";
const FPI = "First-party isolation is on in this Firefox (privacy.firstparty.isolate). Cookie Sync can't sync cookies there.";

// --- state -------------------------------------------------------------------
// known: id -> {h,e} last synced state (h "x" = deleted); pending: id -> {t,c|null,d,h,e}
// Storage keys of v1.0.0 keep their meaning; v1.1.0 only adds excludeAdd, excludeOff and errorAt; v1.2.0 adds none.
// There is no default server: a configured install always has `server` stored, since every save() writes all of S.
let S, B, gen = 0;   // gen changes on connect/leave, so a long poll of an old session is dropped
let access = true, accessMsg = "";  // Firefox: host permission for all sites, which the user can take away
const ready = (async () => {
  const stored = await chrome.storage.local.get(null);
  S = { server: "", key: "", paused: false, exclude: DEFAULT_EXCLUDE, seq: 0, known: {}, pending: {},
    joined: false, lastOk: 0, error: "", errorAt: 0, note: "", lastT: 0, ...stored };
  if (!Array.isArray(S.excludeAdd) || !Array.isArray(S.excludeOff)) {   // v1.0.0 stored only the full list, made from its defaults
    const { add, off } = Array.isArray(stored.exclude) ? splitExclude(stored.exclude, V1_DEFAULT_EXCLUDE) : { add: [], off: [] };
    S.excludeAdd = add; S.excludeOff = off;
  }
  S.exclude = effectiveExclude(S.excludeAdd, S.excludeOff);   // new defaults of later versions apply too
  if (S.key) try { B = await box(S.key); } catch (e) { S.key = ""; S.error = "Stored sync code is invalid; join again"; }
  const e = accessMsg = await accessError();
  access = !e;
  if (e && S.key) S.error = e;
})();
const save = () => chrome.storage.local.set(S);
let chain = ready;
const lock = fn => { const r = chain.then(fn); chain = r.catch(e => console.error(e)); return r; };
const tick = () => (S.lastT = Math.max(Date.now(), S.lastT + 1));
const on = () => S.key && !S.paused;
const active = () => on() && access;
const wanted = c => !skipName(c.name) && !excluded(c.domain, S.exclude) && !(FIREFOX && firefoxLocal(c));
const alive = c => !c.expirationDate || c.expirationDate > Date.now() / 1000;
// Firefox: only the default store; firstPartyDomain null asks for all, so first-party isolation shows as an error, not as "no cookies".
const allCookies = async () => (await chrome.cookies.getAll(FIREFOX ? { firstPartyDomain: null } : { partitionKey: {} })).filter(wanted).map(pick);
// Chrome keeps the behaviour of 1.1.0: with site access limited to some sites, those sites still sync.
async function accessError() {
  if (!FIREFOX) return "";
  if (!(await chrome.permissions.contains(ALL))) return NO_ACCESS;
  if (await chrome.cookies.getAll({ domain: "fpi-check.invalid" }).then(() => false, () => true)) return FPI;
  return "";
}
// Without access the cookie calls quietly do nothing, so sync stops and says why; when access comes back, catch up.
async function checkAccess() {
  const e = accessMsg = await accessError(), was = access;
  access = !e;
  if (e && S.key && S.error !== e) await lock(() => failed(new Error(e)));
  if (access && !was) {
    if (S.error === NO_ACCESS || S.error === FPI) await lock(async () => { S.error = ""; await save(); badge(); });
    start();
  }
}

// --- local changes -----------------------------------------------------------
// Sites the user just cleared with the popup's button: their deletions are meant, so they skip the wait and the
// "clear browsing data" guard below.
const clearing = new Map();   // site -> until (ms)
const cleared = domain => (clearing.get(site(domain)) ?? 0) > Date.now();
chrome.cookies.onChanged.addListener(({ cookie, removed, cause }) => {
  if (removed && cause !== "explicit" && cause !== "expired_overwrite") return;
  const sure = removed && cleared(cookie.domain);
  lock(async () => {
    if (!active() || !S.joined || !wanted(cookie)) return;
    const c = pick(cookie), id = await B.id(c);
    if (removed) {
      const prev = S.pending[id], k = S.known[id];
      if (prev && !k) delete S.pending[id];           // never left this browser
      else if (!k || k.h === "x") return;
      else S.pending[id] = { t: tick(), c: null, d: c, h: "x", ...(sure ? { sure } : {}) };
    } else {
      const h = await B.hash(c);
      if (unchanged(S.known[id], h, c.expirationDate)) delete S.pending[id];
      else S.pending[id] = { t: tick(), c, h, e: c.expirationDate };
    }
    await save();
    schedule(sure ? 300 : removed ? DELETE_HOLD + 100 : 800);
  });
});
let timer, due = Infinity;
function schedule(ms) {
  const at = Date.now() + ms;
  if (at >= due) return;
  clearTimeout(timer); due = at;
  timer = setTimeout(() => { due = Infinity; push(); }, ms);
}

// --- network -----------------------------------------------------------------
const MESSAGES = { "unknown key": "The server doesn't know this sync code", "server full": "The server accepts no new sync spaces (see MAX_SPACES)",
  unauthorized: "The server refused the sync code" };
async function call(body, key = B, server = S.server, stop) {
  let r;
  const signal = stop ? AbortSignal.any([AbortSignal.timeout(28_000), stop]) : AbortSignal.timeout(28_000);
  try {
    r = await fetch(server + "/v1/sync", { method: "POST", body: JSON.stringify(body), cache: "no-store", credentials: "omit",
      headers: { authorization: "Bearer " + key.token, "content-type": "application/json" }, signal });
  } catch (e) { throw new Error(e?.name === "TimeoutError" ? "Server did not answer in time" : `Can't reach the server (${server})`); }
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))).error;
    throw new Error(MESSAGES[e] ?? e ?? "Server error (HTTP " + r.status + ")");
  }
  return r.json();
}
async function pullAll(since, key = B, server = S.server, create = false) {
  const rows = []; let r;
  do { r = await call({ since, create }, key, server); rows.push(...r.changes); since = r.seq; } while (r.more);
  return { rows, seq: since };
}
const openRows = async rows => (await Promise.all(rows.map(async r => {
  try { return { id: r.id, t: r.t, ...(await B.open(r.id, r.data)) }; } catch { return null; }
}))).filter(Boolean);

async function write(id, c, d) {
  delete S.pending[id];
  S.known[id] = c ? { h: await B.hash(c), e: c.expirationDate } : { h: "x" };
  // A browser may refuse a cookie, also by throwing at once (unknown property or value): skip it, never stall the sync on it.
  const run = f => Promise.resolve().then(f).catch(() => {});
  if (c && alive(c)) await run(() => chrome.cookies.set(setArgs(c)));
  else if (!c) await run(() => chrome.cookies.remove({ url: urlOf(d), name: d.name, ...(d.partitionKey ? { partitionKey: d.partitionKey } : {}) }));
}
async function apply(recs, remoteWins = false) {
  if (remoteWins) {
    const sites = new Set(recs.map(r => site((r.c ?? r.d).domain)));
    for (const [id, p] of Object.entries(S.pending)) if (sites.has(site((p.c ?? p.d).domain))) delete S.pending[id];
  }
  for (const { id, t, c, d } of recs) {
    if (!wanted(c ?? d) || S.pending[id]?.t >= t) continue;
    const k = S.known[id];
    if (c ? unchanged(k, await B.hash(c), c.expirationDate) : k?.h === "x") continue;
    await write(id, c, d);
  }
}

async function ok() { S.lastOk = Date.now(); S.error = ""; await save(); badge(); }
async function failed(e) { S.error = String(e?.message ?? e); S.errorAt = Date.now(); await save(); badge(); }
function badge() {
  const err = S.error && on(), off = S.key && S.paused;
  chrome.action.setBadgeText({ text: err ? "!" : off ? "off" : "" });
  chrome.action.setBadgeBackgroundColor({ color: err ? "#c33" : "#777" });
  chrome.action.setTitle({ title: err ? "Cookie Sync: " + S.error : off ? "Cookie Sync: paused" : "Cookie Sync" });
}

// Coming back from sleep: take the others' logins first, only then share ours.
async function catchUp() {
  if (Date.now() - S.lastOk < GAP) return;
  const { rows, seq } = await pullAll(S.seq);
  await apply(await openRows(rows), true);
  S.seq = seq; await ok();
}

const push = () => lock(async () => {
  if (!active() || !S.joined) return;
  try {
    await catchUp();
    const now = Date.now(), all = Object.entries(S.pending);
    const dels = all.filter(([, p]) => !p.c && !p.sure);
    const n = new Set(dels.map(([, p]) => site(p.d.domain))).size;
    if (n >= MASS_SITES) {   // looks like "clear browsing data": keep it in this browser
      for (const [id] of dels) { delete S.pending[id]; delete S.known[id]; }
      S.note = `Cookies of ${n} sites were cleared here; the other browsers kept theirs.`;
    }
    const send = Object.entries(S.pending).filter(([, p]) => p.c || p.sure || now - p.t >= DELETE_HOLD);
    for (let i = 0; i < send.length; i += 300) {
      const part = send.slice(i, i + 300);
      await call({ since: Number.MAX_SAFE_INTEGER, changes: await Promise.all(part.map(async ([id, p]) =>
        ({ id, t: p.t, data: await B.seal(id, p.c ? { c: p.c } : { c: null, d: { ...p.d, value: "" } }) }))) });
      for (const [id, p] of part) { S.known[id] = { h: p.h, e: p.e }; delete S.pending[id]; }
    }
    if (Object.keys(S.pending).length) schedule(DELETE_HOLD);
    await ok();
    if (!polling) poll();   // the server answers again: receive again too, right away
  } catch (e) { await failed(e); }
});

// Receiving: one long poll after the other. After a failure (server down or restarting) it tries again in a few seconds,
// not only at the next alarm, so both directions resume soon after the server is back. A loop that has made no
// progress for a while (a request that never settles) is replaced by a fresh one rather than trusted forever.
let polling = null, polledAt = 0, retry;
const STUCK = 90_000, RETRY = 5_000;
async function poll() {
  if (polling && Date.now() - polledAt < STUCK) return;
  polling?.abort();
  const run = polling = new AbortController();
  polledAt = Date.now(); clearTimeout(retry);
  let again = false;
  try {
    for (;;) {
      await ready;
      if (!active() || !S.joined || run.signal.aborted) return;
      polledAt = Date.now();
      await lock(catchUp);
      const g = gen, r = await call({ since: S.seq, wait: true }, B, S.server, run.signal);
      await lock(async () => {
        if (g !== gen || !active() || run.signal.aborted) return;
        await apply(await openRows(r.changes));
        S.seq = r.seq; await ok();
      });
      if (Object.keys(S.pending).length) schedule(0);
    }
  } catch (e) { if (!run.signal.aborted) { again = true; await lock(() => failed(e)); } }
  finally {
    if (polling === run) polling = null;
    if (again) retry = setTimeout(poll, RETRY);   // the alarm restarts it too, also after the worker was stopped
  }
}

// --- joining and browser start ----------------------------------------------
async function reconcile(first, create) {
  const { rows, seq } = await pullAll(0, B, S.server, create);
  const recs = await openRows(rows), local = await allCookies();
  const group = (l, f) => { const m = new Map(); for (const x of l) { const k = site(f(x)); m.has(k) ? m.get(k).push(x) : m.set(k, [x]); } return m; };
  const R = group(recs.filter(r => wanted(r.c ?? r.d)), r => (r.c ?? r.d).domain), L = group(local, c => c.domain);
  for (const name of new Set([...R.keys(), ...L.keys()])) {
    const rs = R.get(name) ?? [], ls = L.get(name) ?? [];
    const live = rs.filter(r => r.c && alive(r.c));
    const mine = new Map(); for (const c of ls) mine.set(await B.id(c), c);
    if (!live.length || (first && localWins(ls, live.map(r => r.c)))) {
      for (const [id, c] of mine) {
        const gone = rs.find(r => r.id === id && !r.c);
        if (gone && !first) { await write(id, null, gone.d); continue; }  // logged out elsewhere while we were closed
        S.pending[id] = { t: tick(), c, h: await B.hash(c), e: c.expirationDate };
      }
      for (const r of live) if (!mine.has(r.id)) S.pending[r.id] = { t: tick(), c: null, d: r.c, h: "x", sure: true };
      continue;
    }
    for (const r of rs) {
      if (r.c && !first && !r.c.expirationDate && !mine.has(r.id)) continue; // closing the browser ended it here
      if (!first && S.pending[r.id]?.t >= r.t) continue;  // changed here after that, but not sent before the browser closed
      if (!r.c && !mine.has(r.id)) { S.known[r.id] = { h: "x" }; continue; }
      await write(r.id, r.c, r.d);
    }
    const ids = new Set(rs.map(r => r.id));
    for (const [id, c] of mine) if (!ids.has(id)) {
      if (first) await write(id, null, c);
      else S.pending[id] = { t: tick(), c, h: await B.hash(c), e: c.expirationDate };
    }
  }
  S.seq = seq; S.joined = true; await ok();
}
const start = () => lock(async () => { if (active()) try { await reconcile(!S.joined, false); } catch (e) { await failed(e); } })
  .then(push).then(poll);

chrome.runtime.onStartup.addListener(start);
chrome.permissions.onAdded.addListener(() => ready.then(checkAccess));
chrome.permissions.onRemoved.addListener(() => ready.then(checkAccess));
chrome.runtime.onInstalled.addListener(start);
// Re-creating an existing alarm restarts its countdown, so only create it when missing.
chrome.alarms.get("poll").then(a => a || chrome.alarms.create("poll", { periodInMinutes: 0.5 }));
chrome.alarms.onAlarm.addListener(async () => {
  await ready;
  if (active() && !S.joined) return start();
  if (Object.keys(S.pending).length) schedule(0);
  poll();
});
ready.then(() => { badge(); poll(); });

// --- popup -------------------------------------------------------------------
const view = () => ({ access, accessMsg, needsGrant: accessMsg === NO_ACCESS, server: S.server, configured: !!S.key, joined: S.joined, paused: S.paused, exclude: S.exclude, lastOk: S.lastOk,
  error: S.error, errorAt: S.errorAt, note: S.note, count: Object.values(S.known).filter(k => k.h !== "x").length,
  pending: Object.keys(S.pending).length, excludeAdded: S.excludeAdd, excludeRemoved: S.excludeOff });
async function connect({ server, key }, create) {
  if (!access) throw new Error(accessMsg || NO_ACCESS);
  const b = await box(key);
  await call({ since: Number.MAX_SAFE_INTEGER, create }, b, server);   // throws if wrong or unreachable
  Object.assign(S, { server, key, paused: false, joined: false, seq: 0, known: {}, pending: {}, error: "", note: "" }); B = b; gen++;
  await save(); await reconcile(true, create);
}
// --- clear one site (popup) ---------------------------------------------------
// All cookies of a site in this browser, synced or not (tracking and excluded ones too), including partitioned ones.
// Firefox: the default cookie store only, as everywhere else; firstPartyDomain null includes first-party-isolated ones.
const checkSite = x => {
  const s = cleanSite(x ?? "");
  if (!s || site(s) !== s || (!s.includes(".") && s !== "localhost")) throw new Error("Not a website");
  return s;
};
const siteCookies = async s => (await chrome.cookies.getAll({ domain: s, partitionKey: {}, ...(FIREFOX ? { firstPartyDomain: null } : {}) }))
  .filter(c => site(c.domain) === s);
const removeArgs = c => ({ url: urlOf(c), name: c.name, storeId: c.storeId, ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
  ...(FIREFOX ? { firstPartyDomain: c.firstPartyDomain ?? "" } : {}) });
async function clearSite(s) {
  const list = await siteCookies(s);
  clearing.set(s, Date.now() + 15_000);
  let removed = 0, failed = 0;
  for (const c of list) {
    try { (await chrome.cookies.remove(removeArgs(c))) ? removed++ : failed++; } catch { failed++; }
  }
  const synced = active() && S.joined && !excluded(s, S.exclude);
  return { removed, failed, synced, paused: !!S.key && S.paused && !excluded(s, S.exclude) };
}
const handlers = {
  siteInfo: async ({ site: x }) => ({ count: (await siteCookies(checkSite(x))).length }),
  clearSite: ({ site: x }) => clearSite(checkSite(x)),
  status: () => checkAccess().then(view),
  create: ({ server }) => lock(() => connect({ server: normalizeServer(server), key: newKey() }, true)).then(push).then(() => { poll(); return view(); }),
  join: ({ code }) => lock(() => connect(parseCode(code), false)).then(push).then(() => { poll(); return view(); }),
  code: () => `${S.server}#${S.key}`,
  pause: ({ on }) => lock(async () => { S.paused = on; await save(); badge(); }).then(() => { if (!on) start(); return view(); }),
  exclude: ({ list }) => lock(async () => {
    if (!Array.isArray(list)) throw new Error("bad list");
    const old = S.exclude, { add, off } = splitExclude(list);
    S.excludeAdd = add; S.excludeOff = off; S.exclude = effectiveExclude(add, off);
    for (const [id, p] of Object.entries(S.pending)) if (!wanted(p.c ?? p.d)) delete S.pending[id];   // newly excluded: don't send
    await save(); return old.some(x => !S.exclude.includes(x));
  }).then(more => { if (more) start(); return view(); }),
  dismiss: () => lock(async () => { S.note = ""; await save(); return view(); }),
  leave: () => lock(async () => { Object.assign(S, { key: "", joined: false, seq: 0, known: {}, pending: {}, error: "", note: "" }); B = null; gen++; await save(); badge(); return view(); }),
};
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(handlers, m?.do)) return;
  ready.then(() => handlers[m.do](m)).then(v => reply({ ok: v }), e => reply({ error: String(e.message ?? e) }));
  return true;
});

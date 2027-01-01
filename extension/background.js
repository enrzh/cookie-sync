import { DEFAULT_EXCLUDE, MASS_MODES, V1_DEFAULT_EXCLUDE, box, cleanSite, effectiveExclude, excluded, firefoxLocal, localWins, newKey, normalizeServer, parseCode, parseSettings, pick, setArgs, site, siteName, skipName, splitExclude, unchanged, urlOf } from "./lib.js";

const GAP = 120_000;        // offline longer than this: other browsers' newer logins win
const DELETE_HOLD = 3_000;  // wait before sharing deletions, so "clear browsing data" can be recognised
const MASS_SITES = 5;
const BURST = 10_000;      // deletions closer together than this count as one clean-up
// The same files run as Chrome's service worker and as Firefox's event page (see scripts/build-firefox.ts).
const FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const ALL = { origins: ["<all_urls>"] };
const NO_ACCESS = "Cookie Sync has no access to websites. Open the popup and press Allow access.";
const FPI = "First-party isolation is on in this Firefox (privacy.firstparty.isolate). Cookie Sync can't sync cookies there.";

// --- state -------------------------------------------------------------------
// known: id -> {h,e} last synced state (h "x" = deleted); pending: id -> {t,c|null,d,h,e}
// Storage keys of v1.0.0 keep their meaning; v1.1.0 only adds excludeAdd, excludeOff and errorAt; v1.2.0 adds none;
// later: lastT (highest change time seen), redo (a comparison with the server is due), recvAt (last answer to a poll),
// mass (what clearing many sites at once does: restore, away or all) and away (ids kept away from this browser).
// There is no default server: a configured install always has `server` stored, since save() writes every part of S that
// differs from what is stored.
let S, B, gen = 0;
const savedAs = {};   // key -> mark() of what storage holds
function mark(v) {
  const s = JSON.stringify(v) ?? "";
  let a = 2166136261, b = 5381;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; }
  return `${s.length}:${a >>> 0}:${b >>> 0}`;
}   // gen changes on connect/leave, so a long poll of an old session is dropped
let access = true, accessMsg = "";  // Firefox: host permission for all sites, which the user can take away
const ready = (async () => {
  const stored = await chrome.storage.local.get(null);
  S = { server: "", key: "", paused: false, exclude: DEFAULT_EXCLUDE, seq: 0, known: {}, pending: {},
    joined: false, lastOk: 0, error: "", errorAt: 0, note: "", lastT: 0, redo: false, recvAt: 0, mass: "restore", away: {}, ...stored };
  if (!Array.isArray(S.excludeAdd) || !Array.isArray(S.excludeOff)) {   // v1.0.0 stored only the full list, made from its defaults
    const { add, off } = Array.isArray(stored.exclude) ? splitExclude(stored.exclude, V1_DEFAULT_EXCLUDE) : { add: [], off: [] };
    S.excludeAdd = add; S.excludeOff = off;
  }
  S.excludeAdd = [...new Set(S.excludeAdd.map(siteName).filter(Boolean))];   // versions up to 1.5.0 stored entries unchecked
  for (const [k, v] of Object.entries(stored)) savedAs[k] = mark(v);
  S.exclude = effectiveExclude(S.excludeAdd, S.excludeOff);   // new defaults of later versions apply too
  if (S.key) try { B = await box(S.key); } catch (e) { S.key = ""; S.error = "Stored sync code is invalid; join again"; }
  const e = accessMsg = await accessError();
  access = !e;
  if (e && S.key) S.error = e;
})();
// Only the parts of S that changed since they were last stored are written. Writing all of it at every server answer
// (every 20 s) rewrote the whole list of known cookies, megabytes with many cookies, while usually only seq and a time changed.
// mark() is a fingerprint (length and two 32-bit hashes of the JSON), cheap next to writing the data out.
async function save() {
  const out = {}, marks = {};
  for (const [k, v] of Object.entries(S)) { const m = mark(v); if (savedAs[k] !== m) { out[k] = v; marks[k] = m; } }
  if (!Object.keys(out).length) return;
  Object.assign(savedAs, marks);   // before the write: a save started meanwhile compares against what this one writes
  try { await chrome.storage.local.set(out); } catch (e) { for (const k in marks) delete savedAs[k]; throw e; }
}
// Cookie events come in bursts (a login sets dozens, a page load hundreds): writing all of S for each one made bursts
// slow. They are saved together a moment later instead. Lost in between (worker stopped), the next start's comparison
// with the server still finds the change.
let saving;
const saveSoon = () => { saving ??= setTimeout(() => { saving = null; lock(save); }, 250); };
/** @type {Promise<unknown>} */ let chain = ready;
/** Runs fn after everything queued before it. @template T @param {() => T | Promise<T>} fn @returns {Promise<T>} */
const lock = fn => { const r = chain.then(fn); chain = r.catch(e => console.error(e)); return r; };
const tick = () => (S.lastT = Math.max(Date.now(), S.lastT + 1));
// Timestamps also count past every change this browser has taken in, so its own later change wins even if its clock is behind
// (the server keeps the record with the higher timestamp and silently drops the other). Absurd future times are ignored.
const saw = t => { if (t > S.lastT && t < Date.now() + 86_400_000) S.lastT = t; };
const on = () => S.key && !S.paused;
const active = () => on() && access;
const wanted = c => !skipName(c.name) && !excluded(c.domain, S.exclude) && !(FIREFOX && firefoxLocal(c));
const alive = c => !c.expirationDate || c.expirationDate > Date.now() / 1000;
// Firefox: only the default store; firstPartyDomain null asks for all, so first-party isolation shows as an error, not as "no cookies".
/** @type {any} */ const ALL_COOKIES = FIREFOX ? { firstPartyDomain: null } : { partitionKey: {} };   // firstPartyDomain: Firefox only
const allCookies = async () => (await chrome.cookies.getAll(ALL_COOKIES)).filter(wanted).map(pick);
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
  const at = Date.now();   // when it happened, not when its turn in the queue comes
  if (removed && cause !== "explicit" && cause !== "expired_overwrite") return;
  const sure = removed && cleared(cookie.domain);
  lock(async () => {
    if (!active() || !S.joined || !wanted(cookie)) return;
    const c = pick(cookie), id = await B.id(c);
    if (removed) {
      const prev = S.pending[id], k = S.known[id];
      if (prev && !k) delete S.pending[id];           // never left this browser
      else if (!k || k.h === "x") return;
      else S.pending[id] = { t: tick(), c: null, d: c, h: "x", at, ...(sure ? { sure } : {}) };   // at: hold and grouping run on this clock; t may be ahead
    } else {
      delete S.away[id];   // signed in here again: this cookie syncs again
      const h = await B.hash(c);
      if (unchanged(S.known[id], h, c.expirationDate)) delete S.pending[id];
      else S.pending[id] = { t: tick(), c, h, e: c.expirationDate };
    }
    saveSoon();
    schedule(sure ? 300 : removed ? DELETE_HOLD + 100 : 200);   // changes that come together still go in one request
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
  // Cleared here with "keep them away" chosen: the others' copy is noted as seen but not put back into this browser.
  if (c && S.away[id]) { S.known[id] = { h: await B.hash(c), e: c.expirationDate }; return; }
  // A cookie that ran out before it got here is a deletion: the older one must not stay in this browser only.
  if (c && !alive(c)) { d = c; c = null; }
  // A browser may refuse a cookie, also by throwing at once (unknown property or value): skip it, never stall the sync on it.
  const run = f => Promise.resolve().then(f).catch(() => null);
  if (c) {
    const h = await B.hash(c);
    // Only a cookie the browser took counts as synced. Claimed anyway, the older cookie still here would later look like
    // a change made here (see keep) and be sent back to every browser.
    if (await run(() => chrome.cookies.set(setArgs(c)))) S.known[id] = { h, e: c.expirationDate };
  } else {
    S.known[id] = { h: "x" };
    // cookies.remove() takes the cookies of that name the URL would get: in Chrome all of them, also the parent domain's
    // and those of other paths, which would then be shared as deletions too. Expiring exactly this cookie takes only it.
    const pk = d.partitionKey ? { partitionKey: d.partitionKey } : {};
    await run(() => chrome.cookies.set({ ...setArgs({ ...d, value: "" }), expirationDate: 1 }));
    const left = await Promise.resolve().then(() => chrome.cookies.getAll({ url: urlOf(d), name: d.name, ...pk })).catch(() => []);
    if (left.some(x => x.domain === d.domain && x.path === d.path)) await run(() => chrome.cookies.remove({ url: urlOf(d), name: d.name, ...pk }));
  }
}
/** Applies records; with remoteWins, returns this browser's unsent changes on the sites they touch (dropped from pending). */
async function apply(recs, remoteWins = false) {
  const fresh = [];   // what this browser doesn't have yet (not its own changes coming back)
  for (const r of recs) {
    if (!wanted(r.c ?? r.d)) continue;
    const k = S.known[r.id];
    if (!(r.c ? unchanged(k, await B.hash(r.c), r.c.expirationDate) : k?.h === "x")) fresh.push(r);
  }
  const back = new Map();
  if (remoteWins) {
    const sites = new Set(fresh.map(r => site((r.c ?? r.d).domain)));
    for (const [id, p] of Object.entries(S.pending)) if (sites.has(site((p.c ?? p.d).domain))) { back.set(id, p); delete S.pending[id]; }
  }
  for (const { id, t, c, d } of fresh) {
    back.delete(id);
    saw(t);
    if (S.pending[id]?.t > t) continue;   // on a tie the server keeps the record it got first: this one
    await write(id, c, d);
  }
  return back;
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
  const back = await apply(await openRows(rows), true);
  // What this browser changed meanwhile on those sites follows the others too: it takes the server's copy of each such
  // cookie. Left as it was, the change would neither be sent nor undone, and this browser would differ from all others.
  if (back.size) {
    const srv = new Map((await openRows((await pullAll(0)).rows)).map(r => [r.id, r]));
    for (const [id, p] of back) {
      const r = srv.get(id);
      if (r) await write(id, r.c, r.d);
      else S.pending[id] = p;   // a cookie the others never had: share it
    }
  }
  S.seq = seq; await ok();
}

const push = () => lock(async () => {
  if (!active() || !S.joined) return;
  try {
    await catchUp();
    const now = Date.now(), all = Object.entries(S.pending);
    // Deletions that came in together (each within BURST of the previous one) are one clean-up. Spread over many sites,
    // that looks like "clear browsing data": keep it in this browser. Sign-outs one after another, also while offline,
    // are separate and shared. A group still coming in is held back as a whole.
    const at = p => p.at ?? p.t, held = new Set(), groups = [];
    for (const d of all.filter(([, p]) => !p.c && !p.sure).sort((x, y) => at(x[1]) - at(y[1]))) {
      const g = groups.at(-1);
      if (g && at(d[1]) - at(g.at(-1)[1]) <= BURST) g.push(d); else groups.push([d]);
    }
    for (const g of groups) {
      const n = new Set(g.map(([, p]) => site(p.d.domain))).size;
      if (n >= MASS_SITES && S.mass !== "all") {   // "all": shared like any sign-out
        for (const [id] of g) { delete S.pending[id]; delete S.known[id]; if (S.mass === "away") S.away[id] = 1; }
        S.note = `Cookies of ${n} sites were cleared here; the other browsers kept theirs` +
          (S.mass === "away" ? " and they stay away from this browser until you sign in here again." : ". They come back here at the next browser start.");
      } else if (now - at(g.at(-1)[1]) < DELETE_HOLD) for (const [id] of g) held.add(id);
    }
    const send = Object.entries(S.pending).filter(([id, p]) => p.c || p.sure || !held.has(id) && now - at(p) >= DELETE_HOLD);
    for (let i = 0; i < send.length; i += 300) {
      const part = send.slice(i, i + 300);
      const r = await call({ since: Number.MAX_SAFE_INTEGER, changes: await Promise.all(part.map(async ([id, p]) =>
        ({ id, t: p.t, data: await B.seal(id, p.c ? { c: p.c } : { c: null, d: { ...p.d, value: "" } }) }))) });
      for (const [id, p] of part) { S.known[id] = { h: p.h, e: p.e }; delete S.pending[id]; }
      // The server keeps at most MAX_ROWS records and drops new ones beyond that (it says how many; older servers say nothing).
      if (r.full) S.note = `The server is full (MAX_ROWS): ${r.full} new cookies were not synced. Raise MAX_ROWS on the server, or reset it (see README).`;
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
        S.seq = r.seq; S.recvAt = Date.now(); await ok();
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
// Changed here while nothing watched (sync paused, add-on not loaded) and not elsewhere since it was last synced: the
// local cookie is the newer one, so it is kept and shared rather than replaced by the older synced copy.
async function keep(r, c) {
  const k = S.known[r.id], h = await B.hash(c);
  if (!k || k.h === h || k.h !== (r.c ? await B.hash(r.c) : "x")) return false;
  S.pending[r.id] = { t: tick(), c, h, e: c.expirationDate };
  return true;
}
async function reconcile(first, create) {
  const { rows, seq } = await pullAll(0, B, S.server, create);
  const recs = await openRows(rows), local = await allCookies();
  for (const r of recs) saw(r.t);
  const group = (l, f) => { const m = new Map(); for (const x of l) { const k = site(f(x)); m.has(k) ? m.get(k).push(x) : m.set(k, [x]); } return m; };
  const R = group(recs.filter(r => wanted(r.c ?? r.d)), r => (r.c ?? r.d).domain), L = group(local, c => c.domain);
  const drop = [];   // on joining: the others' cookies of sites taken whole from this browser
  for (const name of new Set([...R.keys(), ...L.keys()])) {
    const rs = R.get(name) ?? [], ls = L.get(name) ?? [];
    const live = rs.filter(r => r.c && alive(r.c));
    const mine = new Map(); for (const c of ls) mine.set(await B.id(c), c);
    if (!live.length || (first && localWins(ls, live.map(r => r.c)))) {
      for (const [id, c] of mine) {
        const gone = rs.find(r => r.id === id && !r.c);
        // logged out elsewhere while we were closed (unless it was already gone here and has come back since)
        if (gone && !first && S.known[id]?.h !== "x") { await write(id, null, gone.d); continue; }
        S.pending[id] = { t: tick(), c, h: await B.hash(c), e: c.expirationDate };
      }
      for (const r of live) if (!mine.has(r.id)) drop.push(r);
      continue;
    }
    for (const r of rs) {
      // A session cookie this browser had in this version is gone because closing the browser ended it: not brought back.
      // One it never had (a login in another browser while this one was closed) is taken like any other cookie.
      if (r.c && !first && !r.c.expirationDate && !mine.has(r.id) && S.known[r.id]?.h === await B.hash(r.c)) continue;
      if (!first && S.pending[r.id]?.t > r.t) continue;  // changed here after that, but not sent before the browser closed
      if (!r.c && !mine.has(r.id)) { S.known[r.id] = { h: "x" }; continue; }
      if (r.c && alive(r.c) && mine.has(r.id)) {   // already the same here: rewriting thousands of cookies at every start is slow
        const l = mine.get(r.id), h = await B.hash(r.c);
        if (unchanged({ h: await B.hash(l), e: l.expirationDate }, h, r.c.expirationDate)) { delete S.pending[r.id]; S.known[r.id] = { h, e: r.c.expirationDate }; continue; }
      }
      if (!first && mine.has(r.id) && await keep(r, mine.get(r.id))) continue;
      await write(r.id, r.c, r.d);
    }
    const ids = new Set(rs.map(r => r.id));
    for (const [id, c] of mine) if (!ids.has(id)) {
      if (first) await write(id, null, c);
      else S.pending[id] = { t: tick(), c, h: await B.hash(c), e: c.expirationDate };
    }
  }
  // A join that would delete the others' cookies on many sites is more likely a browser that visited them signed out
  // (anonymous HttpOnly cookies count as "signed in") than one signed in everywhere: as with "clear browsing data",
  // nothing is deleted elsewhere then; this browser takes those cookies too.
  const n = new Set(drop.map(r => site(r.c.domain))).size;
  if (n >= MASS_SITES) {
    for (const r of drop) await write(r.id, r.c, r.d);
    S.note = `On joining, ${n} sites had cookies here and in the other browsers; both sets were kept, nothing was signed out.`;
  } else for (const r of drop) S.pending[r.id] = { t: tick(), c: null, d: r.c, h: "x", sure: true };
  S.seq = seq; S.joined = true; S.redo = false; await ok();
}
// Browser start, resume, sites back in sync: compare with the server. If that fails, the alarm tries again (redo).
// redo is saved first: a worker stopped in the middle of the comparison does it again at the next alarm.
const start = () => lock(async () => { if (active()) try { S.redo = true; await save(); await reconcile(!S.joined, false); } catch (e) { await failed(e); } })
  .then(push).then(poll);

chrome.runtime.onStartup.addListener(start);
chrome.permissions.onAdded.addListener(() => ready.then(checkAccess));
chrome.permissions.onRemoved.addListener(() => ready.then(checkAccess));
chrome.runtime.onInstalled.addListener(start);
// Re-creating an existing alarm restarts its countdown, so only create it when missing.
chrome.alarms.get("poll").then(a => { if (!a) chrome.alarms.create("poll", { periodInMinutes: 0.5 }); });
chrome.alarms.onAlarm.addListener(async () => {
  await ready;
  if (active() && (!S.joined || S.redo)) return start();   // also retries a comparison that failed (server unreachable)
  if (Object.keys(S.pending).length) schedule(0);
  poll();
});
ready.then(() => { badge(); poll(); });

// --- popup -------------------------------------------------------------------
const view = () => ({ mass: S.mass, access, accessMsg, needsGrant: accessMsg === NO_ACCESS, server: S.server, configured: !!S.key, joined: S.joined, paused: S.paused, exclude: S.exclude, lastOk: S.lastOk, recvAt: S.recvAt,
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
// --- settings (popup) ----------------------------------------------------------
// Both change S only; the caller saves. setExclude returns whether sites are back in sync, which needs a start().
function setExclude(list) {
  const old = S.exclude, { add, off } = splitExclude(list);
  S.excludeAdd = add; S.excludeOff = off; S.exclude = effectiveExclude(add, off);
  for (const [id, p] of Object.entries(S.pending)) if (!wanted(p.c ?? p.d)) delete S.pending[id];   // newly excluded: don't send
  const more = old.some(x => !S.exclude.includes(x));
  if (more) S.redo = true;   // sites back in sync: compare them with the server (again, if that fails now)
  return more;
}
function setMass(mode) {
  S.mass = mode; if (mode !== "away") S.away = {};   // no longer kept away: they come back at the next comparison
}
const handlers = {
  siteInfo: async ({ site: x }) => ({ count: (await siteCookies(checkSite(x))).length }),
  clearSite: ({ site: x }) => clearSite(checkSite(x)),
  status: () => checkAccess().then(view),
  create: ({ server }) => lock(() => connect({ server: normalizeServer(server), key: newKey() }, true)).then(push).then(() => { poll(); return view(); }),
  join: ({ code }) => lock(() => connect(parseCode(code), false)).then(push).then(() => { poll(); return view(); }),
  code: () => `${S.server}#${S.key}`,
  pause: ({ on }) => lock(async () => { S.paused = on; if (!on) S.redo = true; await save(); badge(); }).then(() => { if (!on) start(); return view(); }),
  exclude: async ({ list }) => {   // checked outside lock(), which would log the refused text
    if (!Array.isArray(list)) throw new Error("bad list");
    const bad = list.find(x => String(x).trim() && !siteName(x));
    if (bad !== undefined) throw new Error(`"${String(bad).trim().slice(0, 60)}" isn't a website. Nothing was changed.`);
    const more = await lock(async () => { const r = setExclude(list); await save(); return r; });
    if (more) start();
    return view();
  },
  // A backup of the settings: its sites are added to the list here or, with replace, list and settings become the backup's.
  import: async ({ text, replace }) => {
    const b = parseSettings(text);   // throws before anything is changed
    const more = await lock(async () => {
      const r = setExclude(replace === true ? b.exclude : [...S.exclude, ...b.exclude]);
      if (replace === true) setMass(b.mass);
      await save(); return r;
    });
    if (more) start();
    return view();
  },
  dismiss: () => lock(async () => { S.note = ""; await save(); return view(); }),
  mass: ({ mode }) => lock(async () => {
    if (!MASS_MODES.includes(mode)) throw new Error("bad mode");
    setMass(mode);
    await save(); return view();
  }),
  leave: () => lock(async () => { Object.assign(S, { key: "", joined: false, seq: 0, known: {}, pending: {}, away: {}, error: "", note: "" }); B = null; gen++; await save(); badge(); return view(); }),
};
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(handlers, m?.do)) return;
  ready.then(() => handlers[m.do](m)).then(v => reply({ ok: v }), e => reply({ error: String(e.message ?? e) }));
  return true;
});

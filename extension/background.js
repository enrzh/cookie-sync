import { DEFAULT_EXCLUDE, box, effectiveExclude, excluded, localWins, newKey, normalizeServer, parseCode, pick, setArgs, site, skipName, splitExclude, unchanged, urlOf } from "./lib.js";

const GAP = 120_000;        // offline longer than this: other browsers' newer logins win
const DELETE_HOLD = 3_000;  // wait before sharing deletions, so "clear browsing data" can be recognised
const MASS_SITES = 5;

// --- state -------------------------------------------------------------------
// known: id -> {h,e} last synced state (h "x" = deleted); pending: id -> {t,c|null,d,h,e}
// Storage keys of v1.0.0 keep their meaning; v1.1.0 only adds excludeAdd, excludeOff and errorAt.
// There is no default server: a configured install always has `server` stored, since every save() writes all of S.
let S, B, gen = 0;   // gen changes on connect/leave, so a long poll of an old session is dropped
const ready = (async () => {
  S = { server: "", key: "", paused: false, exclude: DEFAULT_EXCLUDE, seq: 0, known: {}, pending: {},
    joined: false, lastOk: 0, error: "", errorAt: 0, note: "", lastT: 0, ...(await chrome.storage.local.get(null)) };
  if (!Array.isArray(S.excludeAdd) || !Array.isArray(S.excludeOff)) {   // v1.0.0 stored only the full list
    const { add, off } = splitExclude(Array.isArray(S.exclude) ? S.exclude : DEFAULT_EXCLUDE);
    S.excludeAdd = add; S.excludeOff = off;
  }
  S.exclude = effectiveExclude(S.excludeAdd, S.excludeOff);   // new defaults of later versions apply too
  if (S.key) try { B = await box(S.key); } catch (e) { S.key = ""; S.error = "Stored sync code is invalid; join again"; }
})();
const save = () => chrome.storage.local.set(S);
let chain = ready;
const lock = fn => { const r = chain.then(fn); chain = r.catch(e => console.error(e)); return r; };
const tick = () => (S.lastT = Math.max(Date.now(), S.lastT + 1));
const active = () => S.key && !S.paused;
const wanted = c => !skipName(c.name) && !excluded(c.domain, S.exclude);
const alive = c => !c.expirationDate || c.expirationDate > Date.now() / 1000;
const allCookies = async () => (await chrome.cookies.getAll({ partitionKey: {} })).filter(wanted).map(pick);

// --- local changes -----------------------------------------------------------
chrome.cookies.onChanged.addListener(({ cookie, removed, cause }) => {
  if (removed && cause !== "explicit" && cause !== "expired_overwrite") return;
  lock(async () => {
    if (!active() || !S.joined || !wanted(cookie)) return;
    const c = pick(cookie), id = await B.id(c);
    if (removed) {
      const prev = S.pending[id], k = S.known[id];
      if (prev && !k) delete S.pending[id];           // never left this browser
      else if (!k || k.h === "x") return;
      else S.pending[id] = { t: tick(), c: null, d: c, h: "x" };
    } else {
      const h = await B.hash(c);
      if (unchanged(S.known[id], h, c.expirationDate)) delete S.pending[id];
      else S.pending[id] = { t: tick(), c, h, e: c.expirationDate };
    }
    await save();
    schedule(removed ? DELETE_HOLD + 100 : 800);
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
async function call(body, key = B, server = S.server) {
  let r;
  try {
    r = await fetch(server + "/v1/sync", { method: "POST", body: JSON.stringify(body), cache: "no-store", credentials: "omit",
      headers: { authorization: "Bearer " + key.token, "content-type": "application/json" }, signal: AbortSignal.timeout(28_000) });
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
  if (c && alive(c)) await chrome.cookies.set(setArgs(c)).catch(() => {});
  else if (!c) await chrome.cookies.remove({ url: urlOf(d), name: d.name, ...(d.partitionKey ? { partitionKey: d.partitionKey } : {}) }).catch(() => {});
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
  const err = S.error && active(), off = S.key && S.paused;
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
  } catch (e) { await failed(e); }
});

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      await ready;
      if (!active() || !S.joined) return;
      await lock(catchUp);
      const g = gen, r = await call({ since: S.seq, wait: true });
      await lock(async () => {
        if (g !== gen || !active()) return;
        await apply(await openRows(r.changes));
        S.seq = r.seq; await ok();
      });
      if (Object.keys(S.pending).length) schedule(0);
    }
  } catch (e) { await lock(() => failed(e)); }
  finally { polling = false; }   // the alarm restarts it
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
const view = () => ({ server: S.server, configured: !!S.key, joined: S.joined, paused: S.paused, exclude: S.exclude, lastOk: S.lastOk,
  error: S.error, errorAt: S.errorAt, note: S.note, count: Object.values(S.known).filter(k => k.h !== "x").length,
  pending: Object.keys(S.pending).length, excludeAdded: S.excludeAdd, excludeRemoved: S.excludeOff });
async function connect({ server, key }, create) {
  const b = await box(key);
  await call({ since: Number.MAX_SAFE_INTEGER, create }, b, server);   // throws if wrong or unreachable
  Object.assign(S, { server, key, paused: false, joined: false, seq: 0, known: {}, pending: {}, error: "", note: "" }); B = b; gen++;
  await save(); await reconcile(true, create);
}
const handlers = {
  status: () => view(),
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

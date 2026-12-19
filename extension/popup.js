import { DEFAULT_EXCLUDE, site } from "./lib.js";
/** @param {string} id @returns {any} the element (inputs, buttons, selects) */
const $ = id => document.getElementById(id);
const send = async (what, o = {}) => {
  const r = await chrome.runtime.sendMessage({ do: what, ...o });
  if (!r) throw new Error("The extension didn't answer; try again");
  if (r.error) throw new Error(r.error);
  return r.ok;
};
// A message the user caused (Copied, an error) stays a few seconds before the status refresh may replace it.
let held = 0;
const say = (t, kind = "", hold = 0) => { $("msg").textContent = t; $("msg").className = kind; held = hold ? Date.now() + hold : 0; };
const ago = t => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "now" : s < 3600 ? Math.round(s / 60) + " min" : s < 86400 ? Math.round(s / 3600) + " h" : new Date(t).toLocaleDateString();
};
const plural = (n, one, more = one + "s") => `${n} ${n === 1 ? one : more}`;

let v, here, tab, info;
function show(s) {
  v = s; $("setup").hidden = s.configured; $("main").hidden = !s.configured;
  $("access").hidden = !!s.access; $("grant").hidden = !s.needsGrant;
  $("access-text").textContent = s.needsGrant ? "Cookie Sync needs access to all websites to read and write their cookies. Nothing is synced until you allow it." : s.accessMsg ?? "";
  showSite();
  const free = Date.now() > held;
  if (!s.configured) {
    if (!$("server").value && s.server) $("server").value = s.server;
    if (free) say(s.error || "Not set up in this browser", s.error ? "err" : "");
    return;
  }
  $("pause").textContent = s.paused ? "Resume sync" : "Pause sync";
  if (document.activeElement !== $("exclude")) $("exclude").value = s.exclude.join("\n");
  if (s.mass) $("mass").value = s.mass;
  $("defaults").hidden = !s.excludeRemoved?.length;
  $("s-server").textContent = s.server;
  $("s-last").textContent = ago(s.lastOk);
  // Receiving runs as one long poll after the other (an answer at least every 20 s), so a long silence means it is stuck.
  const quiet = s.joined && !s.paused && !s.error && Date.now() - (s.recvAt || 0) > 120_000;
  $("s-recv").textContent = s.paused ? "paused" : !s.recvAt ? "not yet" : quiet ? `no answer for ${ago(s.recvAt)}` : "live";
  $("s-count").textContent = s.count.toLocaleString();
  $("s-pending").textContent = s.pending;
  $("s-error").textContent = s.error ? `${s.error} (${ago(s.errorAt)}${s.errorAt && Date.now() - s.errorAt >= 60_000 ? " ago" : ""})` : "";
  $("s-error-l").hidden = !s.error;
  $("note").hidden = !s.note; $("note-text").textContent = s.note;
  if (free) {
    if (s.paused) say("Paused: nothing is sent or received", "paused");
    else if (s.error) say("Not syncing", "err");
    else if (!s.joined) say("Connecting…", "busy");
    else if (quiet && s.recvAt) say("Not receiving: reconnecting…", "busy");
    else say("In sync", "ok");
  }
}

// --- this site -----------------------------------------------------------------
const neverSynced = () => v?.exclude?.some(x => here === x || here.endsWith("." + x));
function showSite() {
  if (!here) return;
  $("site").hidden = false;
  $("site-name").textContent = here; $("site-avatar").textContent = here[0];
  const ex = neverSynced(), synced = v?.configured && !ex;
  const n = info?.count;
  $("site-meta").textContent = n == null ? "" :
    (n ? plural(n, "cookie") : "No cookies") + (v?.configured ? (ex ? " · never synced" : v.paused ? " · sync paused" : " · synced") : "");
  $("clear").disabled = !n;
  $("here").hidden = !v?.configured;
  $("here").textContent = ex ? "Sync this site" : "Never sync";
  $("here").title = ex ? `Remove ${here} from the sites that are never synced` : `Stop syncing ${here} in this browser`;
  $("clear-text").textContent = !n ? "" :
    `Delete ${plural(n, "cookie")} of ${here}? This signs you out there` +
    (synced && !v.paused ? " in this browser and in your other synced browsers." :
      synced ? " in this browser; your other browsers follow when you resume sync." : " in this browser only.");
}
const refreshSite = async () => { if (here) { info = await send("siteInfo", { site: here }); showSite(); } };

// --- buttons -------------------------------------------------------------------
// Firefox shows its permission prompt only for a call made directly in the click handler, so nothing may be awaited before it.
const grant = () => chrome.permissions.request({ origins: ["<all_urls>"] });
const on = (id, f) => $(id).addEventListener("click", async e => {
  const b = /** @type {HTMLButtonElement} */ (e.currentTarget); b.disabled = true;
  try { await f(); } catch (x) { say(x.message, "err", 5000); } finally { b.disabled = false; showSite(); }
});
on("grant", async () => { if (!(await grant())) throw new Error("Access was not allowed"); show(await send("status")); });
on("create", async () => { say("Uploading…", "busy", 60_000); held = 0; show(await send("create", { server: $("server").value.trim() })); });
on("join", async () => { say("Joining…", "busy", 60_000); const code = $("code").value; $("code").value = ""; held = 0; show(await send("join", { code })); });
on("copy", async () => { await navigator.clipboard.writeText(await send("code")); say("Copied. Paste it in your other browser.", "ok", 4000); });
on("pause", async () => { held = 0; show(await send("pause", { on: !v.paused })); });
$("mass").addEventListener("change", async () => { try { show(await send("mass", { mode: $("mass").value })); say("Saved", "ok", 2500); } catch (e) { say(e.message, "err", 5000); } });
on("save", async () => { $("exclude").blur(); show(await send("exclude", { list: $("exclude").value.split("\n") })); await refreshSite(); });
on("defaults", async () => { show(await send("exclude", { list: [...new Set([...v.exclude, ...DEFAULT_EXCLUDE])] })); await refreshSite(); });
on("here", async () => {
  const list = neverSynced() ? v.exclude.filter(x => !(here === x || here.endsWith("." + x))) : [...v.exclude, here];
  show(await send("exclude", { list }));
});
on("dismiss", async () => show(await send("dismiss")));
on("clear", async () => { await refreshSite(); $("cleared").hidden = true; $("clear-confirm").hidden = !info?.count; $("site-actions").hidden = !!info?.count; });
on("clear-cancel", async () => { $("clear-confirm").hidden = true; $("site-actions").hidden = false; });
on("clear-go", async () => {
  const r = await send("clearSite", { site: here });
  $("clear-confirm").hidden = true; $("site-actions").hidden = false;
  $("cleared-text").textContent = `Deleted ${plural(r.removed, "cookie")} of ${here}` +
    (r.synced ? ". Your other browsers follow within seconds." : r.paused ? ". Your other browsers follow when you resume sync." : ".") +
    (r.failed ? ` ${r.failed} could not be deleted.` : "");
  $("cleared").hidden = false;
  await refreshSite();
});
on("reload", async () => { await chrome.tabs.reload(tab.id); window.close(); });

// Firefox may not show confirm() in a toolbar popup, so there the button asks for a second press instead.
const FIREFOX = location.protocol === "moz-extension:";
let armed = 0;
on("leave", async () => {
  if (FIREFOX && Date.now() - armed > 5000) {
    armed = Date.now(); $("leave").textContent = "Press again to disconnect (logins stay as they are)";
    return setTimeout(() => { $("leave").textContent = "Disconnect this browser"; }, 5000);
  }
  if (FIREFOX || confirm("Stop syncing in this browser? Its logins stay as they are.")) { armed = 0; held = 0; show(await send("leave")); }
});

// popup.html?tab=<id> shows the popup for that tab (the tests open the popup as a tab of its own).
const forTab = +new URLSearchParams(location.search).get("tab");
[tab] = forTab ? [await chrome.tabs.get(forTab)] : await chrome.tabs.query({ active: true, currentWindow: true });
try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol) && u.hostname) here = site(u.hostname); } catch {}
const refresh = () => send("status").then(show, e => say(e.message, "err"));
await refresh(); refreshSite().catch(() => {});
setInterval(() => { if (v?.configured || v?.access === false) refresh(); }, 2000);

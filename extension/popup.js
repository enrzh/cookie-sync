import { DEFAULT_EXCLUDE, MAX_BACKUP, ago, exportSettings, filterSites, parseSettings, rebaseList, since, site, siteName, sitesIn, statusOf } from "./lib.js";
/** @param {string} id @returns {any} the element (inputs, buttons, selects) */
const $ = id => document.getElementById(id);
const send = async (what, o = {}) => {
  const r = await chrome.runtime.sendMessage({ do: what, ...o });
  if (!r) throw new Error("The extension didn't answer; try again");
  if (r.error) throw new Error(r.error);
  return r.ok;
};
const FIREFOX = location.protocol === "moz-extension:";
// A message the user caused (Copied, an error) stays a few seconds before the status refresh may replace it.
let held = 0;
const text = (id, t) => { if ($(id).textContent !== t) $(id).textContent = t; };   // unchanged text isn't read out again
const say = (t, kind = "", hold = 0, detail = "") => {
  text("msg", t); text("msg-detail", detail); $("msg-detail").hidden = !detail;
  $("state").className = "state " + kind; held = hold ? Date.now() + hold : 0;
};
const plural = (n, one, more = one + "s") => `${n} ${n === 1 ? one : more}`;

let v, here, tab, info;
function show(s) {
  if (v && s.mass !== v.mass) closeImport();   // its text compared the backup with the old setting
  v = s; $("setup").hidden = s.configured; $("main").hidden = !s.configured;
  $("access").hidden = !!s.access; $("grant").hidden = !s.needsGrant;
  $("access-text").textContent = s.needsGrant ? "Cookie Sync needs access to all websites to read and write their cookies. Nothing is synced until you allow it." : s.accessMsg ?? "";
  showSite();
  const free = Date.now() > held, st = statusOf(s);
  if (!s.configured) {
    if (!$("server").value && s.server) $("server").value = s.server;
    if (free) say(st.title, st.kind);
    return;
  }
  $("pause").textContent = s.paused ? "Resume sync" : "Pause sync";
  showList(s.exclude);
  if (s.mass) $("mass").value = s.mass;
  $("defaults").hidden = !s.excludeRemoved?.length;
  $("s-server").textContent = s.server;
  $("s-last").textContent = ago(s.lastOk); $("s-last").title = s.lastOk ? new Date(s.lastOk).toLocaleString() : "";
  $("s-recv").textContent = st.receiving;
  $("s-count").textContent = s.count.toLocaleString();
  $("s-pending").textContent = s.pending;
  $("s-error").textContent = s.error ? s.error + (s.errorAt ? ` (${since(s.errorAt)})` : "") : "";
  $("s-error-l").hidden = !s.error;
  $("note").hidden = !s.note; $("note-text").textContent = s.note;
  if (free) say(st.title, st.kind, 0, st.detail);
}

// --- never-synced list -----------------------------------------------------------
// The text field always holds the whole list, also while searching: Save stores what is in it. Edits stay until saved;
// when the stored list changes meanwhile (Never sync, an import), only that change is carried over into them.
let listed;   // the stored list as last put into the field
const edited = () => listed !== undefined && $("exclude").value !== listed.join("\n");
function showList(list) {
  const t = list.join("\n");
  if (listed?.join("\n") !== t) {
    $("exclude").value = edited() ? rebaseList($("exclude").value, listed, list) : t;
    listed = [...list];
    closeImport();   // its text compared the backup with the old list
  }
  showMatches();
}
let drawn = "";
function showMatches() {
  const q = $("search").value?.trim(), all = q ? sitesIn($("exclude").value) : [], hits = filterSites(all, q ?? "");
  $("unsaved").hidden = !edited();
  $("exclude").hidden = !!q; $("found").hidden = !q; $("matches").hidden = !hits.length;
  text("found", !q ? "" : hits.length ? `${hits.length} of ${plural(all.length, "site")}` : "No site on the list matches");
  const key = hits.join("\n");
  if (key === drawn) return;   // the refresh must not take the focus from a button
  drawn = key;
  $("matches").replaceChildren(...hits.map(x => {
    const li = document.createElement("li"), name = document.createElement("span"), b = document.createElement("button");
    name.textContent = x; b.textContent = "Remove"; b.setAttribute("aria-label", `Remove ${x} from the list`);
    b.addEventListener("click", () => {
      $("exclude").value = $("exclude").value.split("\n").filter(l => siteName(l) !== x).join("\n");
      showMatches(); $("search").focus();
    });
    li.append(name, b);
    return li;
  }));
}
$("search").addEventListener("input", showMatches);
$("exclude").addEventListener("input", showMatches);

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
$("mass").addEventListener("change", async () => { closeImport(); try { show(await send("mass", { mode: $("mass").value })); say("Saved", "ok", 2500); } catch (e) { say(e.message, "err", 5000); } });
on("save", async () => {
  const sent = $("exclude").value, s = await send("exclude", { list: sent.split("\n") });
  if ($("exclude").value === sent) listed = undefined;   // saved: show it as stored
  show(s); say("Saved", "ok", 2500); await refreshSite();
});
on("defaults", async () => { show(await send("exclude", { list: [...new Set([...v.exclude, ...DEFAULT_EXCLUDE])] })); await refreshSite(); });
on("here", async () => {
  const list = neverSynced() ? v.exclude.filter(x => !(here === x || here.endsWith("." + x))) : [...v.exclude, here];
  show(await send("exclude", { list }));
});
// --- backup ----------------------------------------------------------------------
// Firefox closes a toolbar popup when a file dialog opens, so there a backup is only copied and pasted.
$("file").hidden = $("download").hidden = FIREFOX;
let checked = "";   // the backup the question is about
const closeImport = () => { checked = ""; $("import-confirm").hidden = true; };
const names = l => l.slice(0, 20).join(", ") + (l.length > 20 ? ` and ${l.length - 20} more` : "");
function askImport() {
  closeImport();
  const t = $("backup").value, b = parseSettings(t);
  const more = b.exclude.filter(x => !v.exclude.includes(x)), less = v.exclude.filter(x => !b.exclude.includes(x));
  const mode = b.mass === v.mass ? "" : [...$("mass").options].find(o => o.value === b.mass)?.text;
  $("import-text").textContent = [
    `The backup has ${plural(b.exclude.length, "site")}.`,
    more.length ? `New here: ${names(more)}.` : "All of them are on your list already.",
    less.length ? `Replace also removes ${names(less)}: synced again from then on.` : "",
    mode ? `Replace also sets "When browsing data is cleared" to: ${mode}.` : "",
  ].filter(Boolean).join("\n");
  $("import-add").disabled = !more.length; $("import-replace").disabled = !more.length && !less.length && !mode;
  checked = t; $("import-confirm").hidden = false;
}
async function runImport(replace) {
  if (!checked) return;   // nothing was asked, or the question no longer holds
  const s = await send("import", { text: checked, replace });
  closeImport(); $("backup").value = ""; $("file").value = "";
  show(s); say("Settings imported", "ok", 4000); await refreshSite();
}
$("backup").addEventListener("input", closeImport);
$("file").addEventListener("change", async () => {
  try {
    const f = $("file").files[0];
    if (!f) return;
    closeImport();
    if (f.size > MAX_BACKUP * 4) throw new Error("This backup is too large");
    $("backup").value = await f.text(); askImport();
  } catch (e) { say(e.message, "err", 5000); }
});
on("export", async () => {
  const t = exportSettings(await send("status"));
  closeImport(); $("backup").value = t;
  await navigator.clipboard.writeText(t); say("Settings copied", "ok", 4000);
});
on("download", async () => {
  const a = document.createElement("a");
  a.href = "data:application/json;charset=utf-8," + encodeURIComponent(exportSettings(await send("status")));
  a.download = "cookie-sync-settings.json"; a.click();
});
on("import", async () => askImport());
on("import-cancel", async () => closeImport());
on("import-add", () => runImport(false));
on("import-replace", () => runImport(true));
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

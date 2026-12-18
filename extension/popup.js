import { DEFAULT_EXCLUDE, site } from "./lib.js";
const $ = id => document.getElementById(id);
const send = async (what, o = {}) => {
  const r = await chrome.runtime.sendMessage({ do: what, ...o });
  if (!r) throw new Error("The extension didn't answer; try again");
  if (r.error) throw new Error(r.error);
  return r.ok;
};
const say = (t, err) => { $("msg").textContent = t; $("msg").className = err ? "err" : ""; };
const ago = t => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : new Date(t).toLocaleString();
};
let v, here;
function show(s) {
  v = s; $("setup").hidden = s.configured; $("main").hidden = !s.configured;
  $("access").hidden = !!s.access; $("grant").hidden = !s.needsGrant;
  $("access-text").textContent = s.needsGrant ? "Cookie Sync needs access to all websites to read and write their cookies. Nothing is synced until you allow it." : s.accessMsg ?? "";
  if (!s.configured) { if (!$("server").value && s.server) $("server").value = s.server; return say(s.error ? s.error : "", !!s.error); }
  $("pause").textContent = s.paused ? "Resume sync" : "Pause sync";
  if (document.activeElement !== $("exclude")) $("exclude").value = s.exclude.join("\n");
  $("defaults").hidden = !s.excludeRemoved?.length;
  $("here").hidden = !here || s.exclude.includes(here); $("here").textContent = `Never sync ${here}`;
  $("s-server").textContent = s.server;
  $("s-last").textContent = ago(s.lastOk);
  $("s-count").textContent = s.count;
  $("s-pending").textContent = s.pending;
  $("s-error").textContent = s.error ? `${s.error} (${ago(s.errorAt)})` : "";
  $("s-error").hidden = $("s-error-l").hidden = !s.error;
  $("note").hidden = !s.note; $("note-text").textContent = s.note;
  say(s.paused ? "Paused: nothing is sent or received" : s.error ? "Not syncing" : !s.joined ? "Connecting…" : "In sync", s.error && !s.paused);
}
// Firefox shows its permission prompt only for a call made directly in the click handler, so nothing may be awaited before it.
const grant = () => chrome.permissions.request({ origins: ["<all_urls>"] });
const on = (id, f) => $(id).addEventListener("click", async e => { e.target.disabled = true; try { await f(); } catch (x) { say(x.message, true); } finally { e.target.disabled = false; } });
on("grant", async () => { if (!(await grant())) throw new Error("Access was not allowed"); show(await send("status")); });
on("create", async () => { say("Uploading…"); show(await send("create", { server: $("server").value.trim() })); });
on("join", async () => { say("Joining…"); const code = $("code").value; $("code").value = ""; show(await send("join", { code })); });
on("copy", async () => { await navigator.clipboard.writeText(await send("code")); say("Copied. Paste it in your other browser."); });
on("pause", async () => show(await send("pause", { on: !v.paused })));
on("save", async () => { $("exclude").blur(); show(await send("exclude", { list: $("exclude").value.split("\n") })); });
on("defaults", async () => show(await send("exclude", { list: [...new Set([...v.exclude, ...DEFAULT_EXCLUDE])] })));
on("here", async () => show(await send("exclude", { list: [...v.exclude, here] })));
on("dismiss", async () => show(await send("dismiss")));
// Firefox may not show confirm() in a toolbar popup, so there the button asks for a second press instead.
const FIREFOX = location.protocol === "moz-extension:";
let armed = 0;
on("leave", async () => {
  if (FIREFOX && Date.now() - armed > 5000) {
    armed = Date.now(); $("leave").textContent = "Press again to disconnect (logins stay as they are)";
    return setTimeout(() => { $("leave").textContent = "Disconnect this browser"; }, 5000);
  }
  if (FIREFOX || confirm("Stop syncing in this browser? Its logins stay as they are.")) { armed = 0; show(await send("leave")); }
});
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
try { const u = new URL(tab.url); if (/^http/.test(u.protocol)) here = site(u.hostname); } catch {}
const refresh = () => send("status").then(show, e => say(e.message, true));
refresh(); setInterval(() => { if (v?.configured || v?.access === false) refresh(); }, 2000);

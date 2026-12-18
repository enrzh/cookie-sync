// Real browsers for the end-to-end and soak tests: Chrome for Testing through the DevTools protocol, Firefox through
// WebDriver BiDi. Shared by test/e2e.ts and test/soak.ts.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const root = join(import.meta.dir, "..");
const bdir = join(homedir(), ".agent-browser/browsers");
export const chromeBin = process.env.CHROME ?? [...new Bun.Glob("**/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing").scanSync({ cwd: bdir, absolute: true })][0];
export const firefoxBin = process.env.FIREFOX === "none" ? "" : process.env.FIREFOX ??
  ["/Applications/Firefox.app/Contents/MacOS/firefox"].find(f => existsSync(f)) ?? Bun.which("firefox") ?? "";
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** A browser that never answers fails the call after 2 minutes instead of hanging the test. */
const late = (cb: Map<number, any>, id: number, method: string, no: (e: Error) => void) =>
  setTimeout(() => { if (cb.delete(id)) no(new Error(method + ": no answer in 120 s")); }, 120_000).unref?.();
export const until = async (f: () => Promise<boolean>, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(250); } return false; };
/** Where profiles go, and every process started, so the caller can kill them all. */
export const env = { tmp: "", procs: [] as any[] };

export class Browser {
  id = 0; cb = new Map<number, any>(); ws!: WebSocket; ext: string; page!: string; tab!: string; proc: any;
  constructor(public name: string, public port: number, public dir = root + "/extension") {
    this.ext = [...new Bun.CryptoHasher("sha256").update(dir).digest("hex").slice(0, 32)].map(x => String.fromCharCode(97 + parseInt(x, 16))).join("");
  }
  async launch() {
    this.proc = Bun.spawn([chromeBin, `--user-data-dir=${env.tmp}/${this.name}`, `--remote-debugging-port=${this.port}`, `--load-extension=${this.dir}`, "--headless=new",
      "--no-first-run", "--use-mock-keychain", "--host-resolver-rules=MAP *.test 127.0.0.1", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    env.procs.push(this.proc);
    let v: any; await until(async () => !!(v = await fetch(`http://127.0.0.1:${this.port}/json/version`).then(r => r.json()).catch(() => null)));
    this.ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise(r => (this.ws.onopen = r));
    this.ws.onmessage = e => { const m = JSON.parse(e.data as string); if (m.id) { this.cb.get(m.id)?.(m); this.cb.delete(m.id); } };
    await until(async () => { const t = (await this.cmd("Target.getTargets")).targetInfos.find((t: any) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${this.ext}/`)); return !!t; }) || console.log("extension worker not seen");
    this.page = await this.open(`chrome-extension://${this.ext}/popup.html`); this.tab = await this.open("about:blank");
  }
  cmd(method: string, params: any = {}, sessionId?: string): Promise<any> { const id = ++this.id; return new Promise((ok, no) => { this.cb.set(id, (m: any) => m.error ? no(new Error(method + ": " + m.error.message)) : ok(m.result)); this.ws.send(JSON.stringify({ id, method, params, sessionId })); late(this.cb, id, method, no); }); }
  async open(u: string) { const { targetId } = await this.cmd("Target.createTarget", { url: u }); await sleep(500); return (await this.cmd("Target.attachToTarget", { targetId, flatten: true })).sessionId; }
  async js(x: string, s = this.page) { const r = await this.cmd("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }, s); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; }
  msg(o: any) { return this.js(`chrome.runtime.sendMessage(${JSON.stringify(o)})`); }
  async go(u: string) { await this.cmd("Page.navigate", { url: u }, this.tab); await sleep(400); return this.js("document.body.innerText", this.tab); }
  get(name: string) { return this.js(`chrome.cookies.getAll({partitionKey:{}}).then(l=>l.filter(c=>c.name===${JSON.stringify(name)}))`); }
  set(o: any) { return this.js(`chrome.cookies.set(${JSON.stringify(o)})`); }
  async close() { await this.cmd("Browser.close").catch(() => {}); await this.proc.exited; }
  store(k: string | null = null) { return this.js(`chrome.storage.local.get(${JSON.stringify(k)})`); }
  badge() { return this.js("chrome.action.getBadgeText({})"); }
  /** Evaluates in the extension's service worker (woken first). */
  async sw(x: string) {
    await this.msg({ do: "status" });
    const t = (await this.cmd("Target.getTargets")).targetInfos.find((t: any) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${this.ext}/`));
    return this.js(x, (await this.cmd("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId);
  }
}
/** A copy of the extension whose clock the test can move: `await browser.sw("globalThis.clockOffset = -600000")`. */
export function clockCopy(src: string, dest: string) {
  cpSync(src, dest, { recursive: true });
  writeFileSync(join(dest, "clock.js"), "const now = Date.now;\nDate.now = () => now() + (globalThis.clockOffset ?? 0);\n");
  writeFileSync(join(dest, "background.js"), `import "./clock.js";\n` + readFileSync(join(dest, "background.js"), "utf8"));
  return dest;
}
/** A proxy to the sync server that can be unplugged, to take one browser offline. */
export class Plug {
  srv: any = null;
  constructor(public port: number, public target: string) { this.up(); }
  get url() { return `http://127.0.0.1:${this.port}`; }
  up() {
    const target = this.target;
    this.srv = Bun.serve({ port: this.port, hostname: "127.0.0.1", idleTimeout: 60, async fetch(q) {
      try { return await fetch(target + new URL(q.url).pathname, { method: q.method, headers: q.headers, body: q.method === "POST" ? await q.arrayBuffer() : undefined, signal: q.signal }); }
      catch { return new Response("upstream down", { status: 502 }); }
    } });
  }
  down() { this.srv?.stop(true); this.srv = null; }
}

// Firefox through WebDriver BiDi (no Node, no geckodriver). The extension is installed as a temporary add-on, like
// about:debugging does. Extension pages can't be opened through BiDi, so the popup is opened as a tab from the browser
// chrome, which needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS. Hosts are resolved with network.dns.localDomains, so list them here.
export const FF_UUID = "3c7b5f2e-6d1a-4b8e-9f00-c00c1e5f1fe0";
export const L_GECKO = "cookie-sync@enrzh.github.io";
const FF_HOSTS = ["fa", "fb", "fc", "fd", "fi", "fj", "fk", "fl", "c1", "cf1", "cf2"].map(h => h + ".test");
export class Firefox {
  id = 0; cb = new Map<number, any>(); ws!: WebSocket; page!: string; tab!: string; proc: any; prof: string;
  constructor(public name: string, public port: number, public dir: string, public hosts = FF_HOSTS) { this.prof = `${env.tmp}/${name}`; }
  async launch(install = true) {
    if (!existsSync(this.prof)) {
      mkdirSync(this.prof);
      const pref = (k: string, v: unknown) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`;
      writeFileSync(join(this.prof, "user.js"), [
        pref("extensions.webextensions.uuids", JSON.stringify({ [L_GECKO]: FF_UUID })),
        pref("network.dns.localDomains", this.hosts.join(",")), pref("network.proxy.type", 0),
        pref("dom.security.https_first", false), pref("dom.security.https_first_schemeless", false),
        pref("extensions.webextOptionalPermissionPrompts", false),   // permissions.request still needs a real click
        pref("privacy.userContext.enabled", true), pref("browser.shell.checkDefaultBrowser", false),
      ].join("\n"));
    }
    this.proc = Bun.spawn([firefoxBin, "--headless", "--no-remote", "--profile", this.prof, `--remote-debugging-port=${this.port}`],
      { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }, stdout: "ignore", stderr: "ignore" });
    env.procs.push(this.proc);
    await until(async () => {
      try { const ws = new WebSocket(`ws://127.0.0.1:${this.port}/session`); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; }); this.ws = ws; return true; }
      catch { return false; }
    }, 30000);
    this.ws.onmessage = e => { const m = JSON.parse(e.data as string); if (m.id) { this.cb.get(m.id)?.(m); this.cb.delete(m.id); } };
    await this.cmd("session.new", { capabilities: {} });
    if (install) await this.install();
  }
  async install() {
    await this.cmd("webExtension.install", { extensionData: { type: "path", path: this.dir } });
    await this.chrome(`gBrowser.selectedTab = gBrowser.addTab("moz-extension://${FF_UUID}/popup.html", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }), 1`);
    await until(async () => !!(this.page = (await this.cmd("browsingContext.getTree", {})).contexts.find((c: any) => c.url.startsWith("moz-extension:"))?.context));
    await until(() => this.js("document.readyState === 'complete'").catch(() => false));
    this.tab = (await this.cmd("browsingContext.create", { type: "tab", background: true })).context;
  }
  cmd(method: string, params: any = {}): Promise<any> { const id = ++this.id; return new Promise((ok, no) => { this.cb.set(id, (m: any) => m.type === "error" ? no(new Error(method + ": " + m.message)) : ok(m.result)); this.ws.send(JSON.stringify({ id, method, params })); late(this.cb, id, method, no); }); }
  async eval(x: string, target: any) {
    const r = await this.cmd("script.evaluate", { expression: `(async () => JSON.stringify(await (${x})))()`, target, awaitPromise: true });
    if (r.type === "exception") throw new Error(r.exceptionDetails.text);
    return r.result.type === "string" ? JSON.parse(r.result.value) : undefined;
  }
  js(x: string, ctx = this.page) { return this.eval(x, { context: ctx }); }
  async chrome(x: string) { return this.eval(x, { context: (await this.cmd("browsingContext.getTree", { "moz:scope": "chrome" })).contexts[0].context }); }
  addon() { return this.chrome(`AddonManager.getAddonByID(${JSON.stringify(L_GECKO)}).then(a => a && { temporary: a.temporarilyInstalled, active: a.isActive, warnings: WebExtensionPolicy.getByID(a.id)?.extension.warnings ?? [] })`); }
  msg(o: any) { return this.js(`chrome.runtime.sendMessage(${JSON.stringify(o)})`); }
  async go(u: string) { await this.cmd("browsingContext.navigate", { context: this.tab, url: u, wait: "complete" }); return this.js("document.body.innerText", this.tab); }
  get(name: string, all = false) { return this.js(`chrome.cookies.getAll(${all ? "{partitionKey:{}}" : "{}"}).then(l=>l.filter(c=>c.name===${JSON.stringify(name)}))`); }
  set(o: any) { return this.js(`chrome.cookies.set(${JSON.stringify(o)})`); }
  store(k: string | null = null) { return this.js(`chrome.storage.local.get(${JSON.stringify(k)})`); }
  badge() { return this.js("chrome.action.getBadgeText({})"); }
  // A real click, so the page handles user input (permissions.request needs it). BiDi input refuses extension pages,
  // so the mouse events are sent from the browser window to the tab's <browser> element, as Firefox's own tests do.
  async click(id: string) {
    await this.chrome(`gBrowser.selectedTab = gBrowser.tabs.find(t => t.linkedBrowser.currentURI.spec.startsWith("moz-extension:")), 1`);
    await sleep(300);
    const r = await this.js(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.getElementById(${JSON.stringify(id)}).getBoundingClientRect())`);
    await this.chrome(`(async b => { const r = b.getBoundingClientRect(), u = window.windowUtils, d = window.devicePixelRatio;
      const x = (window.mozInnerScreenX + r.left + ${r.x}) * d, y = (window.mozInnerScreenY + r.top + ${r.y}) * d;
      for (const m of [u.NATIVE_MOUSE_MESSAGE_MOVE, u.NATIVE_MOUSE_MESSAGE_BUTTON_DOWN, u.NATIVE_MOUSE_MESSAGE_BUTTON_UP])
        { u.sendNativeMouseEvent(x, y, m, 0, 0, b, null); await new Promise(ok => setTimeout(ok, 100)); }   // headless never calls an observer
      return 1; })(gBrowser.selectedBrowser)`);
  }
  async close() { await this.cmd("browser.close").catch(() => {}); await Promise.race([this.proc.exited, sleep(10000)]); this.proc.kill(); await this.proc.exited; }
}
let ffExt = "";
/** The Firefox build of the extension (built once per run into the temp dir). */
export const buildFirefox = () =>
  ffExt || (Bun.spawnSync(["bun", join(root, "scripts/build-firefox.ts"), (ffExt = join(env.tmp, "ext-firefox"))], { stdout: "ignore", stderr: "inherit" }), ffExt);

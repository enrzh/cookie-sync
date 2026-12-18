// The sync server the tests run: the Rust server in server/, built once per test run with
// `cargo build --release` (a no-op when it is up to date), or the binary in SERVER_BIN.
// A TypeScript server of an older release (OLD_SERVER, SERVER_TS) runs with Bun: serverCmd("…/server.ts").
import { join } from "node:path";

const root = join(import.meta.dir, "..");
let built = "";

export function serverCmd(file?: string): string[] {
  if (file) return file.endsWith(".ts") ? ["bun", file] : [file];
  if (process.env.SERVER_BIN) return [process.env.SERVER_BIN];
  if (!built) {
    const r = Bun.spawnSync(["cargo", "build", "--release", "--message-format=json-render-diagnostics", "--manifest-path", join(root, "server/Cargo.toml")],
      { stdout: "pipe", stderr: "inherit" });
    if (r.exitCode !== 0) throw new Error("cargo build --release failed");
    for (const line of r.stdout.toString().split("\n")) {
      const m = line.startsWith("{") ? JSON.parse(line) : null;
      if (m?.reason === "compiler-artifact" && m.target?.kind?.includes("bin") && m.executable) built = m.executable;
    }
    if (!built) throw new Error("cargo did not report the server binary");
  }
  return [built];
}

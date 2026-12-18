// Builds the Firefox version of the extension from the same sources as the Chrome one.
//   bun scripts/build-firefox.ts [out-dir] [--zip file.zip]
// Only manifest.json differs. Chrome lists "'background.scripts' requires manifest version of 2 or lower." as an error on
// the extension card when that key is present, so `extension/manifest.json` stays as Chrome needs it and this writes Firefox's.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2), z = args.indexOf("--zip");
const zip = z >= 0 ? resolve(args.splice(z, 2)[1]) : "";
const out = resolve(args[0] ?? join(root, "dist/firefox"));

export const GECKO_ID = "cookie-sync@enrzh.github.io";
// 140: first release with sameSite "unspecified" in the cookies API (Chrome writes it into records) and with
// built-in data collection consent. It is also an ESR.
export const MIN_FIREFOX = "140.0";

export function firefoxManifest(m: any) {
  const { minimum_chrome_version, background, ...rest } = m;
  return {
    ...rest,
    background: { scripts: [background.service_worker], type: background.type },
    browser_specific_settings: {
      gecko: {
        id: GECKO_ID,
        strict_min_version: MIN_FIREFOX,
        // Cookies (website content, including sign-in sessions) leave the browser, encrypted, to the user's own server.
        data_collection_permissions: { required: ["websiteContent", "authenticationInfo"] },
      },
    },
  };
}

if (import.meta.main) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(root, "extension"), out, { recursive: true, filter: f => !/(\.DS_Store|icon\.svg)$/.test(f) });
  const m = firefoxManifest(await Bun.file(join(root, "extension/manifest.json")).json());
  writeFileSync(join(out, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
  if (zip) {
    rmSync(zip, { force: true });
    const p = Bun.spawnSync(["zip", "-qr", "-X", zip, "."], { cwd: out, stderr: "inherit" });
    if (p.exitCode) throw new Error("zip failed");
  }
  console.log(`Firefox extension ${m.version} in ${out}${zip ? ` and ${zip}` : ""}`);
}

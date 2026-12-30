// Builds the online site in ./site: the page plus data.json, encrypted with SITE_PASSCODE.
// previous.json (the last data.json) carries the state from one run to the next.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seal, unseal } from "./vault.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const fromSecret = (s) => JSON.parse(gunzipSync(Buffer.from(s, "base64")).toString("utf8"));

export async function exportSite({ snap, doRefresh, view, translations, flags, hidden, icons, log }) {
  const passcode = process.env.SITE_PASSCODE || "";
  if (passcode.length < 14) throw new Error("SITE_PASSCODE harus minimal 14 karakter");

  let salt;
  const previous = join(DIR, "previous.json");
  if (existsSync(previous)) try {
    const old = await unseal(JSON.parse(readFileSync(previous, "utf8")), passcode);
    Object.assign(snap, old.data.state);
    Object.assign(translations, old.data.tr);
    salt = old.salt;
  } catch { log("Data lama tidak bisa dibuka (passcode diganti?), mulai dari awal"); }

  // Uploaded from the PC: translations already made there, the origin flags and the removed listings.
  if (process.env.SITE_SEED) for (const [k, v] of Object.entries(fromSecret(process.env.SITE_SEED))) translations[k] ??= v;
  if (process.env.SITE_FLAGS) Object.assign(flags, fromSecret(process.env.SITE_FLAGS));
  if (process.env.SITE_HIDDEN) Object.assign(hidden, fromSecret(process.env.SITE_HIDDEN));

  if (process.env.SITE_ICONS) Object.assign(icons, fromSecret(process.env.SITE_ICONS));

  await doRefresh();
  // the page gets the Worker's address and token only inside the encrypted data
  const cloud = process.env.CLOUD ? JSON.parse(process.env.CLOUD) : undefined;
  const box = await seal({ view: { ...view(), cloud }, state: snap, tr: translations }, passcode, salt);
  mkdirSync(join(DIR, "site"), { recursive: true });
  writeFileSync(join(DIR, "site", "data.json"), JSON.stringify(box));
  const page = readFileSync(join(DIR, "index.html"), "utf8").replace("<head>", "<head>\n<script>window.ONLINE = true;</script>");
  writeFileSync(join(DIR, "site", "index.html"), page);
  log(`Situs dibuat (${Math.round(box.data.length / 1024)} KB terenkripsi)`);
}

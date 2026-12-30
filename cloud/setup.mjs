// Run on this PC to (re)deploy the Cloudflare collector:  node cloud/setup.mjs
// Creates the KV store once, uploads the product filters, deploys the Worker, and gives the Worker and the
// GitHub repo the same random token. The token is kept in cloud/cloud.json and is never printed.
// Run it again after changing a watcher's product words.
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { norm } from "../rules.mjs";
import { loadProducts } from "../config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), DIR = join(HERE, "..");
const read = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
const run = (cmd, input) => execSync(cmd, { cwd: HERE, input, encoding: "utf8", env: { ...process.env, WRANGLER_HIDE_BANNER: "true" }, stdio: ["pipe", "pipe", "pipe"] });
const wrangler = (args, input) => run("npx --yes wrangler " + args, input);

const secretFile = join(HERE, "cloud.json");
const cloud = existsSync(secretFile) ? read(secretFile) : { token: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url") };
const save = () => writeFileSync(secretFile, JSON.stringify(cloud));

if (!cloud.kv) {
  const out = wrangler("kv namespace create apg71-radar");
  cloud.kv = (out.match(/[0-9a-f]{32}/) || [])[0];
  if (!cloud.kv) throw new Error("ID KV tidak terbaca:\n" + out);
  save();
}
writeFileSync(join(HERE, "wrangler.toml"), `name = "apg71-yahoo"
main = "worker.mjs"
compatibility_date = "2026-10-01"
workers_dev = true

[triggers]
crons = ["*/2 * * * *"]

[[durable_objects.bindings]]
name = "RUNNER"
class_name = "Runner"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Runner"]

[[kv_namespaces]]
binding = "KV"
id = "${cloud.kv}"
`);

const config = loadProducts().map(({ key, name, yahoo }) => ({ key, name, yahoo }));
const tmp = join(HERE, "config.tmp.json");
writeFileSync(tmp, JSON.stringify(config));
try { wrangler("kv key put config --path config.tmp.json --binding KV --remote"); }
finally { unlinkSync(tmp); }
console.log("kata kunci per produk:", config.map((p) => p.yahoo.keywords.length).join(", "));

const out = wrangler("deploy");
cloud.url = (out.match(/https:\/\/[\w.-]+\.workers\.dev/) || [cloud.url])[0];
if (!cloud.url) throw new Error("alamat Worker tidak terbaca:\n" + out);
save();
wrangler("secret put TOKEN", cloud.token);

const { repo } = read(join(DIR, "online.json"));
run(`gh secret set CLOUD --repo ${repo}`, JSON.stringify({ url: cloud.url, token: cloud.token }));
console.log("Worker terpasang, rahasia CLOUD terkirim ke GitHub.");

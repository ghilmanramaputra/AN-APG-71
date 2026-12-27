// PC only: after a flag or a removal changes, copy it to a secret of the repo so the online page
// gets it at its next build. Does nothing without online.json ({ "repo": "owner/name" }).
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FILE = join(dirname(fileURLToPath(import.meta.url)), "online.json");
const timers = {};

export function syncSecret(name, value, log) {
  if (!existsSync(FILE)) return;
  clearTimeout(timers[name]); // several clicks in a row are sent once
  timers[name] = setTimeout(() => {
    const { repo } = JSON.parse(readFileSync(FILE, "utf8").replace(/^﻿/, ""));
    const gh = spawn("gh", ["secret", "set", name, "--repo", repo], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    gh.on("error", (e) => log(`Perubahan belum terkirim ke versi online: ${e.message}`));
    gh.on("exit", (code) => log(code ? "Perubahan belum terkirim ke versi online" : "Perubahan terkirim ke versi online"));
    gh.stdin.end(gzipSync(JSON.stringify(value)).toString("base64"));
  }, 20000);
}

// PC only: after a flag changes, copy the flags to the repo's SITE_FLAGS secret so the online page
// gets them at its next build. Does nothing without online.json ({ "repo": "owner/name" }).
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FILE = join(dirname(fileURLToPath(import.meta.url)), "online.json");
let timer = null;

export function syncFlags(flags, log) {
  if (!existsSync(FILE)) return;
  clearTimeout(timer); // several clicks in a row are sent once
  timer = setTimeout(() => {
    const { repo } = JSON.parse(readFileSync(FILE, "utf8").replace(/^﻿/, ""));
    const gh = spawn("gh", ["secret", "set", "SITE_FLAGS", "--repo", repo], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    gh.on("error", (e) => log(`Tanda belum terkirim ke versi online: ${e.message}`));
    gh.on("exit", (code) => log(code ? "Tanda belum terkirim ke versi online" : "Tanda terkirim ke versi online"));
    gh.stdin.end(gzipSync(JSON.stringify(flags)).toString("base64"));
  }, 20000);
}

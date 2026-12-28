// Two things kept apart from the listing snapshot:
//   translations.json  Japanese title -> Indonesian (cache, safe to delete)
//   flags.json         listing id -> "jp" | "ph", set by hand in the page (your data, keep it)

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const load = (name) => {
  const file = join(DIR, name);
  // A broken flags.json must stop the app rather than be overwritten with an empty one.
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) : {};
};
const save = (name, data) => {
  writeFileSync(join(DIR, name + ".tmp"), JSON.stringify(data, null, 1));
  renameSync(join(DIR, name + ".tmp"), join(DIR, name));
};

// ---------- manual origin flags ----------
export const flags = load("flags.json");
export function setFlag(id, origin) {
  if (origin) flags[id] = origin;
  else delete flags[id];
  save("flags.json", flags);
}

// ---------- listings removed by hand ----------
// hidden.json: listing id -> when it was removed. Removed listings are not shown or looked up again.
export const hidden = load("hidden.json");
export function setHidden(id, on) {
  if (on) hidden[id] = Date.now();
  else delete hidden[id];
  save("hidden.json", hidden);
}

// icons.json: product key -> address of the listing photo used as its round icon.
export const icons = load("icons.json");

// ---------- translation ----------
// MyMemory's free public API: no key, a few thousand characters a day. Only listing titles are sent.
// Each title is translated once and cached; until then the page shows the Japanese title.
export const translations = load("translations.json");
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/;

async function myMemory(text, fix) {
  // The car's name is put in Latin letters first, so it is not "translated".
  let q = text.replace(/\s+/g, " ").trim();
  for (const [from, to] of fix) q = q.split(from).join(` ${to} `);
  q = q.slice(0, 160);
  const res = await fetch("https://api.mymemory.translated.net/get?langpair=ja|id&q=" + encodeURIComponent(q), { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.quotaFinished || Number(j.responseStatus) !== 200) throw new Error("kuota harian habis atau layanan menolak");
  return j.responseData.translatedText;
}

let running = null;
export function translate(names, log, fix = []) {
  return (running ||= doTranslate(names, log, fix).finally(() => { running = null; }));
}
// names in order of importance: when the daily quota runs out, the rest waits.
async function doTranslate(names, log, fix) {
  const todo = [...new Set(names)].filter((n) => JAPANESE.test(n) && !translations[n]);
  let done = 0;
  try {
    for (const name of todo) {
      const out = (await myMemory(name, fix)).trim();
      if (out) { translations[name] = out; save("translations.json", translations); done++; }
      await new Promise((r) => setTimeout(r, 700));
    }
  } catch (e) {
    log(`Terjemahan berhenti (${e.message}), sisanya dicoba lagi pada pengambilan berikutnya`);
  }
  if (done) log(`${done} judul diterjemahkan, ${todo.length - done} menunggu`);
}

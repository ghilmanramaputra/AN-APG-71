// Which products are searched, read from the watchers' configs. Used by server.mjs and cloud/setup.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { norm } from "./rules.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
// Searched products, the main one first. Each run fetches the main one plus ONE of the others in turn,
// so the sites never get every product at once. To add one, list its key here.
const ENABLED = ["bb", "vg", "p1", "p2"];

// On this PC they are read from the watchers' own config files (their paths are in paths.json), so
// there is one list to maintain. Online they come from the WATCH_CONFIG secret.
function readConfigs() {
  if (process.env.WATCH_CONFIG) return JSON.parse(Buffer.from(process.env.WATCH_CONFIG.trim(), "base64").toString("utf8"));
  const paths = readJson(join(DIR, "paths.json"));
  return { mercari: readJson(paths.mercari), yahoo: readJson(paths.yahoo), more: paths.more && readJson(paths.more) };
}
const make = (c) => ({
  keywords: c.keywords, era: c.era,
  kana: [...c.keywords, ...c.mustMatch].filter((w) => !/^[\x20-\x7e]+$/.test(w)),
  words: [...c.keywords, ...c.mustMatch],
  must: c.mustMatch.map(norm), exclude: (c.exclude || []).map(norm),
  partExclude: (c.lowExclude || c.partExclude || []).map(norm),
  partKeep: (c.lowKeep || c.partKeep || []).map(norm),
  partWord: norm(c.lowPartWord || c.partWord || ""), wholeWord: norm(c.lowWholeWord || c.wholeWord || ""),
  drop: (c.drop || []).map(norm), // a title with one of these is another product: not listed at all
});

// The Yahoo config only covers the main product; the others use their Mercari entry everywhere.
export function loadProducts() {
  const { mercari: m, yahoo: y, more } = readConfigs();
  const list = m.products || [m];
  // Products of the third watcher: its own excludes remove a listing (Premium series, other cars);
  // what counts as a part follows the second product's rules.
  const parts = list[1] || {};
  for (const p of more?.products || []) list.push({
    key: p.key, name: p.name, keywords: p.keywords, mustMatch: p.mustMatch,
    drop: [...(more.excludeAll || []), ...(p.exclude || [])],
    lowExclude: parts.lowExclude, lowKeep: parts.lowKeep, lowPartWord: parts.lowPartWord, lowWholeWord: parts.lowWholeWord,
  });
  return ENABLED.map((key, n) => {
    const c = list.find((p, i) => p.key === key || (i === 0 && !p.key && n === 0));
    return c && { key, name: c.name || c.productName, mercari: make(c), yahoo: make(n === 0 ? y : c) };
  }).filter(Boolean);
}

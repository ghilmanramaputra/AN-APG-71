// Listing radar: Mercari, Yahoo Auctions, Yahoo Flea Market.
// Node 22, no dependencies. It only DISPLAYS listings; ntfy notifications stay with the existing
// watchers, which this app does not touch.
//
// Gentle on the sites: the page only reads the stored snapshot. The sites are contacted by one timer
// (every REFRESH_MIN) or the refresh button (at most once per MANUAL_MIN), requests to one host are
// 1.5-3 s apart, and HTTP 403/429 pauses that host (30 minutes, doubling up to 6 hours).

import { createServer } from "node:http";
import { exec } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { flags, setFlag, translations, translate } from "./extras.mjs";
import { exportSite } from "./export.mjs";
import { syncFlags } from "./sync.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4815);
const REFRESH_MIN = 20;
const MANUAL_MIN = 10;
const SNAPSHOT = join(DIR, "snapshot.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[${new Date().toLocaleString("id-ID")}] ${m}`);

// ---------- filters ----------
// On this PC they are read from the watchers' own config files (their paths are in paths.json), so
// there is one list to maintain. Online they come from the WATCH_CONFIG secret.
function readConfigs() {
  if (process.env.WATCH_CONFIG) return JSON.parse(Buffer.from(process.env.WATCH_CONFIG.trim(), "base64").toString("utf8"));
  const paths = readJson(join(DIR, "paths.json"));
  return { mercari: readJson(paths.mercari), yahoo: readJson(paths.yahoo) };
}
const norm = (s) => (s || "").normalize("NFKC").toLowerCase().replace(/[\s\-_.・]/g, "");

function loadFilters() {
  const { mercari: m, yahoo: y } = readConfigs();
  const first = (m.products || [m])[0];
  const make = (c) => ({
    name: c.productName || c.name || "", keywords: c.keywords, era: c.era,
    must: c.mustMatch.map(norm), exclude: (c.exclude || []).map(norm),
    partExclude: (c.lowExclude || c.partExclude || []).map(norm),
    partKeep: (c.lowKeep || c.partKeep || []).map(norm),
    partWord: norm(c.lowPartWord || c.partWord || ""), wholeWord: norm(c.lowWholeWord || c.wholeWord || ""),
  });
  return { mercari: make(first), yahoo: make(y) };
}

const mentions = (f, name) => f.must.some((x) => norm(name).includes(x));
// Complete car only: same rule as the watchers.
function isWhole(f, name) {
  let n = norm(name);
  if (f.exclude.some((x) => n.includes(x))) return false;
  for (const k of f.partKeep) n = n.split(k).join("");
  if (f.partExclude.some((x) => n.includes(x))) return false;
  if (f.partWord && n.includes(f.partWord) && !(f.wholeWord && n.includes(f.wholeWord))) return false;
  return true;
}

function era(f, name) { // { label, origin: "jp" (1997) | "ph" (re-issue) | "unknown" }
  const E = f.era;
  if (!E) return { label: "", origin: "unknown" };
  const n = (name || "").normalize("NFKC");
  const hasOld = E.old.codes.some((c) => n.includes(c)), hasNew = E.reissue.codes.some((c) => n.includes(c));
  let old = hasOld && !hasNew, reissue = hasNew && !hasOld;
  if (!hasOld && !hasNew) {
    const o = /当時物|当時もの/.test(n), r = /再販|復刻/.test(n);
    old = o && !r; reissue = r && !o;
  }
  if (old) return { label: E.old.label, origin: "jp" };
  if (reissue) return { label: E.reissue.label, origin: "ph" };
  return { label: E.unknownLabel || "", origin: "unknown" };
}

// ---------- snapshot ----------
// { sources: { mercari|auction|flea: { items, at, error } }, cool: { host: {until, backoff} },
//   seen: { id: firstSeenMs }, rate: {sell, asOf, at, src}, triedAt }
let snap = { sources: {}, cool: {}, seen: {}, rate: null, triedAt: 0 };
if (existsSync(SNAPSHOT)) try { snap = { ...snap, ...readJson(SNAPSHOT) }; } catch (e) { log(`snapshot rusak, diabaikan: ${e.message}`); }

// ---------- polite requests ----------
class Cooldown extends Error {}
const lastHit = new Map();
async function politeFetch(url, init = {}) {
  const host = new URL(url).host;
  const c = snap.cool[host] || { until: 0, backoff: 0 };
  const hm = (t) => new Date(t).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
  if (Date.now() < c.until) throw new Cooldown(`Dijeda sampai ${hm(c.until)} karena situs menolak permintaan`);
  const wait = (lastHit.get(host) || 0) + 1500 + Math.random() * 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (res.status === 403 || res.status === 429) {
    const backoff = Math.min(c.backoff ? c.backoff * 2 : 30 * 60000, 6 * 3600000);
    snap.cool[host] = { backoff, until: Date.now() + backoff };
    throw new Cooldown(`HTTP ${res.status}: dijeda sampai ${hm(Date.now() + backoff)}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  delete snap.cool[host];
  return res;
}

function nextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("data listing tidak ditemukan di halaman");
  return JSON.parse(m[1]);
}

// ---------- Mercari ----------
const MERCARI_API = "https://api.mercari.jp/v2/entities:search";
const b64u = (b) => Buffer.from(b).toString("base64url");
async function makeDpop(url, method) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y } };
  const payload = { iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID(), htu: url, htm: method, uuid: crypto.randomUUID() };
  const input = b64u(JSON.stringify(header)) + "." + b64u(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, new TextEncoder().encode(input));
  return input + "." + b64u(sig);
}

// Newest first, up to 3 pages of 120, so older listings that are still on sale are not cut off.
// A page without a single matching title ends the paging: no wasted requests to Mercari.
async function searchMercari(keyword, wanted) {
  const all = [];
  let pageToken = "";
  for (let page = 0; page < 3; page++) {
    const { items, next } = await searchMercariPage(keyword, pageToken);
    all.push(...items);
    if (!next || !items.some((it) => wanted(it.name))) break;
    pageToken = next;
  }
  return all;
}

async function searchMercariPage(keyword, pageToken) {
  const body = {
    userId: "", pageSize: 120, pageToken,
    searchSessionId: crypto.randomUUID().replace(/-/g, ""),
    indexRouting: "INDEX_ROUTING_UNSPECIFIED", thumbnailTypes: [],
    searchCondition: {
      keyword, excludeKeyword: "", sort: "SORT_CREATED_TIME", order: "ORDER_DESC", status: ["STATUS_ON_SALE"],
      sizeId: [], categoryId: [], brandId: [], sellerId: [], priceMin: 0, priceMax: 0,
      itemConditionId: [], shippingPayerId: [], shippingFromArea: [], shippingMethod: [],
      colorId: [], hasCoupon: false, attributes: [], itemTypes: [], skuIds: [],
    },
    defaultDatasets: ["DATASET_TYPE_MERCARI", "DATASET_TYPE_BEYOND"], serviceFrom: "suruga",
    withItemBrand: true, withItemSize: false, withItemPromotions: true, withItemSizes: true, withShopname: false,
  };
  const res = await politeFetch(MERCARI_API, {
    method: "POST",
    headers: {
      DPoP: await makeDpop(MERCARI_API, "POST"), "X-Platform": "web",
      "Content-Type": "application/json; charset=utf-8", Accept: "application/json", "User-Agent": UA,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  const items = (json.items || []).map((it) => ({
    id: it.id,
    name: it.name,
    price: Number(it.price),
    url: it.itemType === "ITEM_TYPE_BEYOND" ? `https://jp.mercari.com/shops/product/${it.id}` : `https://jp.mercari.com/item/${it.id}`,
    thumb: it.thumbnails && it.thumbnails[0],
    listed: Number(it.created || 0) * 1000,
    ship: it.shippingPayerId === "2" ? true : it.shippingPayerId === "1" ? false : null, // 2 = seller pays
  }));
  return { items, next: (json.meta && json.meta.nextPageToken) || "" };
}

// ---------- Yahoo Auctions ----------
const fleaUrl = (id) => `https://paypayfleamarket.yahoo.co.jp/item/${id}`;
async function searchAuction(keyword) {
  const res = await politeFetch(`https://auctions.yahoo.co.jp/search/search?p=${encodeURIComponent(keyword)}&s1=new&o1=d&n=100`,
    { headers: { "User-Agent": UA, "Accept-Language": "ja" } });
  const listing = nextData(await res.text())?.props?.pageProps?.initialState?.search?.items?.listing;
  if (!listing || !Array.isArray(listing.items)) throw new Error("format halaman berubah");
  return listing.items.map((it) => {
    const id = String(it.auctionId);
    // Flea market items also show up in auction search; they only open on the flea market site.
    const flea = !!(it.isFleamarketItem || (it.seller && it.seller.type === "FLEAMARKET"));
    return {
      id, name: it.title, price: Number(it.price), flea,
      url: flea ? fleaUrl(id) : `https://auctions.yahoo.co.jp/jp/auction/${id}`,
      thumb: it.imageUrl,
      auction: !flea && !it.isFixedPrice,
      buyNow: it.buyNowPrice ? Number(it.buyNowPrice) : 0,
      bids: Number(it.bidCount || 0),
      end: flea ? 0 : Date.parse(it.endTime || "") || 0, // a flea item's end time is a year out
      listed: Date.parse(it.startTime || "") || 0,
      ship: flea || !!it.isFreeShipping,
      shipFee: !flea && !it.isFreeShipping ? Number(it.currentPriceShippingFee || 0) : 0,
    };
  });
}

// ---------- Yahoo Flea Market ----------
async function searchFlea(keyword) {
  const res = await politeFetch(`https://paypayfleamarket.yahoo.co.jp/search/${encodeURIComponent(keyword)}?open=1`,
    { headers: { "User-Agent": UA, "Accept-Language": "ja" } });
  const items = nextData(await res.text())?.props?.initialState?.searchState?.search?.result?.items;
  if (!Array.isArray(items)) throw new Error("format halaman berubah");
  return items.filter((it) => it.itemStatus === "OPEN").map((it) => ({
    id: String(it.id), name: it.title, price: Number(it.price), flea: true,
    url: fleaUrl(it.id), thumb: it.thumbnailImageUrl, listed: Date.parse(it.openTime || "") || 0,
    ship: true, // Yahoo!Flea Market: the seller always pays the shipping
  }));
}

// ---------- rupiah ----------
async function refreshRate() {
  if (snap.rate && snap.rate.src === "bca" && Date.now() - snap.rate.at < 3600 * 1000) return;
  try {
    const res = await fetch("https://www.bca.co.id/id/informasi/kurs", { headers: { "User-Agent": UA, "Accept-Language": "id" }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`BCA HTTP ${res.status}`);
    const html = await res.text();
    const row = html.match(/<tr[^>]*code="JPY"[\s\S]*?rate-type="BankNotes-sell">\s*<p>\s*([\d.,]+)\s*<\/p>/);
    const sell = row ? Number(row[1].replace(/\./g, "").replace(",", ".")) : 0;
    if (!(sell > 20 && sell < 1000)) throw new Error("kurs JPY tidak terbaca");
    const when = html.match(/<span>Bank Notes<\/span>\s*<br\s*\/?>\s*<span[^>]*>([^<]+)<\/span>/);
    snap.rate = { sell, asOf: when ? when[1].trim() : "", at: Date.now(), src: "bca" };
    return;
  } catch (e) { log(`Kurs BCA gagal: ${e.message}`); }
  if (snap.rate) return; // keep the last known rate
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/JPY", { signal: AbortSignal.timeout(15000) });
    const v = Number(((await r.json()).rates || {}).IDR);
    if (v > 20 && v < 1000) snap.rate = { sell: v, asOf: "", at: 0, src: "market" };
  } catch {}
  snap.rate ||= { sell: 116, asOf: "", at: 0, src: "fixed" }; // prices are always shown in rupiah
}

// ---------- collect ----------
let running = null;
function refresh() {
  return (running ||= doRefresh().finally(() => { running = null; }));
}
async function doRefresh() {
  snap.triedAt = Date.now();
  const filters = loadFilters();
  await refreshRate();

  const runSource = async (key, keywords, search) => {
    const byId = new Map();
    try {
      const f = key === "mercari" ? filters.mercari : filters.yahoo;
      for (const kw of keywords) for (const it of await search(kw, (name) => mentions(f, name))) byId.set(it.id, it);
      snap.sources[key] = { items: [...byId.values()], at: Date.now(), error: "" };
    } catch (e) {
      // keep the previous good list and say why it is old
      snap.sources[key] = { items: [], at: 0, ...snap.sources[key], error: e.message };
      log(`${key}: ${e.message}`);
    }
  };
  await Promise.all([
    runSource("mercari", filters.mercari.keywords, searchMercari),
    runSource("auction", filters.yahoo.keywords, searchAuction),
    runSource("flea", filters.yahoo.keywords, searchFlea),
  ]);

  const now = Date.now();
  const firstRun = !Object.keys(snap.seen).length;
  for (const s of Object.values(snap.sources)) for (const it of s.items) snap.seen[it.id] ??= firstRun ? 0 : now;
  writeFileSync(SNAPSHOT, JSON.stringify(snap));
  await translateTitles();
  log(Object.entries(snap.sources).map(([k, s]) => `${k} ${s.items.length}${s.error ? " (lama)" : ""}`).join(", "));
}

function translateTitles() {
  const { keywords } = loadFilters().yahoo;
  const latin = keywords.find((k) => /^[\x20-\x7e]+$/.test(k));
  const fix = latin ? keywords.filter((k) => k !== latin && !/^[\x20-\x7e]+$/.test(k)).map((k) => [k, latin]) : [];
  return translate(view().items.sort((a, b) => b.whole - a.whole || b.listed - a.listed).map((i) => i.name), log, fix);
}

// What the page gets: only listings that name the car, merged by ID, with filter verdict and era.
function view() {
  const filters = loadFilters();
  const byId = new Map();
  for (const key of ["mercari", "flea", "auction"]) {
    const f = key === "mercari" ? filters.mercari : filters.yahoo;
    for (const it of snap.sources[key]?.items || []) {
      if (byId.has(it.id) || !mentions(f, it.name)) continue;
      const source = key === "mercari" ? "mercari" : it.flea ? "flea" : "auction";
      const firstSeen = snap.seen[it.id] || 0;
      byId.set(it.id, { ...it, source, whole: isWhole(f, it.name), era: era(f, it.name).label, origin: flags[it.id] || era(f, it.name).origin, auto: era(f, it.name).origin, flag: flags[it.id] || "", nameId: translations[it.name] || "", firstSeen });
    }
  }
  return {
    title: filters.yahoo.name,
    items: [...byId.values()],
    sources: Object.fromEntries(Object.entries(snap.sources).map(([k, s]) => [k, { at: s.at, error: s.error }])),
    rate: snap.rate,
    nextManual: snap.triedAt + MANUAL_MIN * 60000,
    refreshing: !!running,
  };
}

// ---------- web server (this PC only) ----------
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const server = createServer(async (req, res) => {
  const send = (code, type, body) => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
  try {
    if (!HOSTS.has(req.headers.host)) return send(403, "text/plain", "forbidden");
    const path = req.url.split("?")[0];
    if (path === "/") return send(200, "text/html; charset=utf-8", readFileSync(join(DIR, "index.html")));
    if (path === "/api/listings") return send(200, "application/json", JSON.stringify(view()));
    // POSTs only from this page itself
    if (req.method === "POST" && req.headers.origin && !HOSTS.has(new URL(req.headers.origin).host)) return send(403, "text/plain", "forbidden");
    if (path === "/api/flag" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) if ((body += chunk).length > 500) return send(413, "text/plain", "too large");
      const { id, origin } = JSON.parse(body);
      if (!/^[A-Za-z0-9]{5,40}$/.test(id) || !["jp", "ph", ""].includes(origin)) return send(400, "text/plain", "bad flag");
      setFlag(id, origin);
      syncFlags(flags, log);
      return send(200, "application/json", JSON.stringify(view()));
    }
    if (path === "/api/refresh" && req.method === "POST") {
      if (running || Date.now() >= snap.triedAt + MANUAL_MIN * 60000) await refresh();
      return send(200, "application/json", JSON.stringify(view()));
    }
    send(404, "text/plain", "not found");
  } catch (e) {
    log(`ERROR: ${e.message}`);
    send(500, "text/plain", e.message);
  }
});
// --open (used by Start.bat) shows the page in the browser once the server is reachable.
const openPage = () => { if (process.argv.includes("--open")) exec(`start "" http://localhost:${PORT}`); };
server.on("error", (e) => {
  if (e.code !== "EADDRINUSE") throw e;
  log(`Web app sudah berjalan: http://localhost:${PORT}`);
  openPage();
  setTimeout(() => process.exit(0), 1500);
});
// --export (GitHub Actions): collect once, write the encrypted site, exit.
if (process.argv.includes("--export")) {
  const masks = Object.values(loadFilters()).flatMap((f) => [f.name, ...f.keywords]);
  if (process.env.GITHUB_ACTIONS) for (const v of masks) if (v && v.length > 3) console.log(`::add-mask::${v}`);
  await exportSite({ snap, doRefresh, view, translations, flags, log });
} else server.listen(PORT, "127.0.0.1", () => {
  log(`Buka http://localhost:${PORT}`);
  openPage();
  translateTitles().catch((e) => log(`ERROR: ${e.message}`)); // titles already in the snapshot
  const tick = () => refresh().catch((e) => log(`ERROR: ${e.message}`)).finally(() => setTimeout(tick, REFRESH_MIN * 60000 + Math.random() * 60000));
  // A restart does not refetch a snapshot that is still fresh.
  setTimeout(tick, Math.max(0, snap.triedAt + REFRESH_MIN * 60000 - Date.now()));
});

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
import { flags, setFlag, hidden, setHidden, translations, translate, icons } from "./extras.mjs";
import { exportSite } from "./export.mjs";
import { syncSecret } from "./sync.mjs";
import { UA, norm, mentions, isWhole, era, yearOf, isBundle, nextData, detail, auctionSearchUrl, fleaSearchUrl, shippingUrl,
  parseAuctionSearch, parseFleaSearch, parseAuctionDetail, parseFleaDetail, parseShipping } from "./rules.mjs";
import { loadProducts } from "./config.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4815);
const REFRESH_MIN = 30;
const MANUAL_MIN = 10;
const SNAPSHOT = join(DIR, "snapshot.json");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[${new Date().toLocaleString("id-ID")}] ${m}`);

// ---------- snapshot ----------
// { stock: { productKey: { mercari|auction|flea: { items, at, error } } }, slot, cool: { host: {until, backoff} },
//   seen: { id: firstSeenMs }, rate: {sell, asOf, at, src}, triedAt }
let snap = { stock: {}, slot: 0, ship: {}, detail: {}, sold: {}, cool: {}, seen: {}, rate: null, triedAt: 0 };
if (existsSync(SNAPSHOT)) try { snap = { ...snap, ...readJson(SNAPSHOT) }; } catch (e) { log(`snapshot rusak, diabaikan: ${e.message}`); }
delete snap.lots; // left over from the removed set tab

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

// ---------- Yahoo Auctions and Flea Market ----------
async function searchAuction(keyword) {
  const res = await politeFetch(auctionSearchUrl(keyword), { headers: PAGE });
  return parseAuctionSearch(await res.text());
}

async function searchFlea(keyword) {
  let res;
  try {
    res = await politeFetch(fleaSearchUrl(keyword), { headers: PAGE });
  } catch (e) {
    if (e.message === "HTTP 404") return []; // the flea market answers 404 when a search has no results
    throw e;
  }
  return parseFleaSearch(await res.text());
}

// Online only: Yahoo listings are collected by a Worker on Cloudflare (cloud/worker.mjs). CLOUD is
// { url, token }. If the Worker does not answer or its data is old, Yahoo is asked directly as before.
const CLOUD = process.env.CLOUD ? JSON.parse(process.env.CLOUD) : null;
async function cloudStock() {
  if (!CLOUD) return null;
  try {
    const res = await fetch(CLOUD.url + "/listings", { headers: { Authorization: "Bearer " + CLOUD.token }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const { slots, ship } = await res.json();
    // one missing or old page would drop listings, so then everything is asked from here instead
    if (!slots.length || slots.some((s) => !s.at || Date.now() - s.at > 3 * 3600000)) throw new Error("datanya belum lengkap atau sudah lama");
    const stock = {};
    for (const s of slots) {
      const entry = ((stock[s.p] ||= {})[s.site] ||= { byId: new Map(), at: s.at, error: "" });
      entry.at = Math.min(entry.at, s.at);
      entry.error ||= s.error || "";
      for (const it of s.items) entry.byId.set(it.id, it);
    }
    for (const [id, d] of Object.entries(ship)) if (d.fee) snap.ship[id] = { included: false, fee: d.fee, v: SHIP_VERSION, at: d.at };
    return stock;
  } catch (e) {
    log(`Cloudflare tidak menjawab (${e.message}), Yahoo diambil langsung`);
    return null;
  }
}

// ---------- finished auctions (market price) ----------
// Yahoo keeps about half a year of finished auctions. Read once a day per product: the price it ended at
// is the market price. Flea market sales are left out.
const SOLD_EVERY = 24 * 3600000;
const SOLD_KEEP = 180 * 86400000;
const SOLD_MAX = 150; // per product, the latest ones

async function searchSold(keyword) {
  const res = await politeFetch(`https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${encodeURIComponent(keyword)}&s1=end&o1=d&n=100`,
    { headers: { "User-Agent": UA, "Accept-Language": "ja" } });
  const items = nextData(await res.text())?.props?.pageProps?.initialState?.search?.items?.listing?.items;
  if (!Array.isArray(items)) throw new Error("format halaman lelang selesai berubah");
  return items.filter((it) => !it.isFleamarketItem).map((it) => ({
    id: String(it.auctionId), name: it.title, price: Number(it.price), bids: Number(it.bidCount || 0),
    end: Date.parse(it.endTime || "") || 0, thumb: it.imageUrl, ship: !!it.isFreeShipping,
  }));
}

async function fillSold(products) {
  for (const p of products) {
    const old = snap.sold[p.key];
    if (old && Date.now() - old.at < SOLD_EVERY) continue;
    try {
      const byId = new Map((old?.items || []).map((it) => [it.id, it]));
      for (const kw of p.yahoo.keywords) for (const it of await searchSold(kw)) byId.set(it.id, it);
      const items = [...byId.values()].filter((it) => mentions(p.yahoo, it.name) && it.end > Date.now() - SOLD_KEEP)
        .sort((a, b) => b.end - a.end).slice(0, SOLD_MAX);
      snap.sold[p.key] = { items, at: Date.now() };
      log(`terjual ${p.key}: ${items.length}`);
    } catch (e) { log(`terjual ${p.key}: ${e.message}`); }
  }
}

// A finished auction's own page says "free" or nothing; the fee to Tokyo is looked up like the others.
function soldShipping(it) {
  if (it.ship) return { ship: true, shipFee: 0 };
  const d = snap.ship[it.id];
  return { ship: false, shipFee: d?.fee || 0, shipChecked: !!d };
}
function soldView(products) {
  const byId = new Map();
  for (const p of products) for (const it of snap.sold[p.key]?.items || []) {
    if (byId.has(it.id)) continue;
    const named = products.filter((q) => mentions(q.yahoo, it.name));
    if (!named.length || !named.some((q) => isWhole(q.yahoo, it.name))) continue; // parts are not a car's price
    byId.set(it.id, {
      ...it, url: `https://auctions.yahoo.co.jp/jp/auction/${it.id}`, products: named.map((q) => q.key),
      ...soldShipping(it), bundle: isBundle(it.name, named.length), unbuilt: /未組立|未組み立て|未組立て|未開封|未使用|新品/.test(it.name),
      nameId: translations[it.name] || "", hidden: !!hidden[it.id],
    });
  }
  return [...byId.values()];
}

// ---------- item details ----------
// Search results have one small photo, no description and often no shipping fee. Each listing's own
// page or API is read once for those, a few per run.
const DETAIL_PER_ROUND = 30; // at most this many extra requests per run; the rest wait for the next one
const SHIP_KEEP = 7 * 86400000;
const SHIP_VERSION = 2; // raise when the reading of a fee changes, so stored answers are read again
const DETAIL_VERSION = 1;
const isShop = (it) => it.url.includes("/shops/product/");
const PAGE = { "User-Agent": UA, "Accept-Language": "ja" };

async function mercariApi(url, query) {
  const res = await politeFetch(url + query, { headers: { DPoP: await makeDpop(url, "GET"), "X-Platform": "web", "User-Agent": UA } });
  return res.json();
}

// One request answers both for a Mercari Shops product.
async function shopProduct(it) {
  const d = (await mercariApi(`https://api.mercari.jp/v1/marketplaces/shops/products/${it.id}`, "?view=FULL")).productDetail;
  if (!d?.shippingPayer) throw new Error("format detail Mercari Shops berubah");
  const info = detail(d.photos, d.description, d.condition?.displayName);
  if (d.shippingPayer.code === "SELLER") return { ship: { included: true }, detail: info };
  const c = d.shippingFeeConfig || {};
  // Shops set fees per prefecture (Tokyo) or per region (Kanto). A fee of 0 there is free shipping.
  const tokyo = (c.fees || []).find((x) => /_(TOKYO|KANTO)$/.test(x.destinationId));
  const min = Number(c.minFeePrice || 0), max = Number(c.maxFeePrice || 0);
  if (!tokyo && !max) return { ship: { unknown: true }, detail: info };
  const fee = Number(tokyo ? tokyo.price : min || max);
  return { ship: { included: fee === 0, fee, min, max }, detail: info };
}

async function mercariDetail(it) {
  const d = (await mercariApi("https://api.mercari.jp/items/get", `?id=${it.id}`)).data;
  if (!d?.photos) throw new Error("format detail Mercari berubah");
  return { detail: detail(d.photos, d.description, d.item_condition?.name) };
}

async function auctionDetail(it) {
  return { detail: parseAuctionDetail(await (await politeFetch(it.url, { headers: PAGE })).text()) };
}

async function fleaDetail(it) {
  return { detail: parseFleaDetail(await (await politeFetch(it.url, { headers: PAGE })).text()) };
}

async function auctionShipping(it) {
  const res = await politeFetch(shippingUrl(it.id), { headers: PAGE });
  return { ship: { included: false, fee: parseShipping(await res.json()) } };
}

async function fillDetails() {
  const products = loadProducts(), listed = new Map();
  const sold = new Set(Object.values(snap.sold).flatMap((s) => s.items.map((it) => it.id)));
  for (const stock of Object.values(snap.stock)) for (const s of Object.values(stock)) for (const it of s.items) listed.set(it.id, it);
  for (const store of [snap.ship, snap.detail]) for (const id of Object.keys(store)) if (!listed.has(id) && !sold.has(id)) delete store[id];

  const jobs = [];
  const soldJobs = soldView(products).filter((it) => !it.hidden && !it.ship && !it.shipChecked).sort((a, b) => b.end - a.end);
  for (const it of listed.values()) {
    if (hidden[it.id]) continue; // removed by hand: no more requests for it
    const whole = products.some((p) => isWhole(p.mercari, it.name)) ? 1 : 0;
    const d = snap.ship[it.id];
    const fresh = d?.v === SHIP_VERSION && Date.now() - d.at < SHIP_KEEP;
    const noDetail = snap.detail[it.id]?.v !== DETAIL_VERSION;
    const add = (get, fee) => jobs.push({ it, get, fee, whole });
    if (it.url.includes("mercari.com")) {
      if (isShop(it)) { if (!fresh || noDetail) add(shopProduct, fresh ? 0 : 1); }
      else if (noDetail) add(mercariDetail, 0);
      continue;
    }
    if (cloudUsed) continue;
    // an auction part that already has a fee from the search is not worth a fee request
    if (!it.flea && it.ship === false && !fresh && (!it.shipFee || products.some((p) => isWhole(p.yahoo, it.name)))) add(auctionShipping, 1);
    if (noDetail) add(it.flea ? fleaDetail : auctionDetail, 0);
  }
  // whole cars first, their shipping fee before their photos, then the newest
  jobs.sort((a, b) => b.whole - a.whole || b.fee - a.fee || b.it.listed - a.it.listed);

  let done = 0, failed = 0, tried = 0;
  for (const { it, get, fee } of jobs) {
    if (tried >= DETAIL_PER_ROUND) break;
    const keep = (r) => {
      if (r.ship) snap.ship[it.id] = { ...r.ship, v: SHIP_VERSION, at: Date.now() };
      if (r.detail) snap.detail[it.id] = { ...r.detail, v: DETAIL_VERSION };
    };
    try { keep(await get(it)); done++; tried++; }
    catch (e) {
      if (e instanceof Cooldown) continue; // that site is paused, the others can go on
      tried++;
      if (e.message === "HTTP 404") keep({ ...(fee ? { ship: {} } : {}), detail: detail() }); // sold or removed
      else { failed++; log(`detail: ${e.message}`); }
    }
  }
  if (jobs.length) log(`detail: ${done} dicek, ${failed} gagal, ${jobs.length - done} menunggu`);

  // fees of finished auctions, with their own small cap; a final price never changes, so once is enough
  let got = 0;
  for (const it of soldJobs.slice(0, DETAIL_PER_ROUND)) {
    try { snap.ship[it.id] = { ...(await auctionShipping(it)).ship, v: SHIP_VERSION, at: Date.now() }; got++; }
    catch (e) {
      if (e instanceof Cooldown) break;
      if (e.message === "HTTP 404") snap.ship[it.id] = { v: SHIP_VERSION, at: Date.now() };
      else log(`ongkir terjual: ${e.message}`);
    }
  }
  if (soldJobs.length) log(`ongkir terjual: ${got} dicek, ${soldJobs.length - got} menunggu`);
}

// The stored listing with what its detail said.
function withShipping(it) {
  const d = snap.ship[it.id];
  if (d?.unknown) return { ...it, ship: null, shipChecked: true };
  if (!d || d.included === undefined) return it;
  if (d.included) return { ...it, ship: true, shipFee: 0, shipMax: d.max || 0, shipChecked: true };
  return { ...it, ship: false, shipFee: d.fee || it.shipFee || 0, shipMin: d.min || 0, shipMax: d.max || 0, shipChecked: true };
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
const SITES = { mercari: searchMercari, auction: searchAuction, flea: searchFlea };
let cloudUsed = false;
const thisRound = (products) => {
  const [main, ...others] = products;
  return others.length ? [main, others[snap.slot % others.length]] : [main];
};

async function doRefresh() {
  snap.triedAt = Date.now();
  delete snap.sources; // layout from before there were several products
  const picked = thisRound(loadProducts());
  snap.slot = (snap.slot || 0) + 1;
  await refreshRate();

  const cloud = await cloudStock();
  cloudUsed = !!cloud;
  if (cloud) for (const [key, sites] of Object.entries(cloud)) for (const [site, s] of Object.entries(sites)) {
    (snap.stock[key] ||= {})[site] = { items: [...s.byId.values()], at: s.at, error: s.error };
  }

  // The three sites run side by side; within one site, one request after another.
  await Promise.all(Object.entries(SITES).filter(([site]) => !cloud || site === "mercari").map(async ([site, search]) => {
    for (const p of picked) {
      const f = site === "mercari" ? p.mercari : p.yahoo;
      const stock = (snap.stock[p.key] ||= {});
      try {
        const byId = new Map();
        for (const kw of f.keywords) for (const it of await search(kw, (name) => mentions(f, name))) byId.set(it.id, it);
        stock[site] = { items: [...byId.values()].filter((it) => mentions(f, it.name)), at: Date.now(), error: "" };
      } catch (e) {
        // keep the previous good list and say why it is old
        stock[site] = { items: [], at: 0, ...stock[site], error: e.message };
        log(`${p.key} ${site}: ${e.message}`);
      }
    }
  }));

  await fillSold(loadProducts());
  await fillDetails();

  const now = Date.now();
  const firstRun = !Object.keys(snap.seen).length;
  for (const stock of Object.values(snap.stock)) for (const s of Object.values(stock)) for (const it of s.items) snap.seen[it.id] ??= firstRun ? 0 : now;
  writeFileSync(SNAPSHOT, JSON.stringify(snap));
  await translateTitles();
  log(picked.map((p) => `${p.key}: ` + Object.entries(snap.stock[p.key]).map(([k, s]) => `${k} ${s.items.length}${s.error ? " (lama)" : ""}`).join(", ")).join(" | "));
}

function translateTitles() {
  // each car's Japanese name is put in Latin letters first, longest spelling first
  const fix = loadProducts().flatMap((p) => p.yahoo.kana.map((k) => [k, p.name])).sort((a, b) => b[0].length - a[0].length);
  const v = view(); // what is on sale first, finished auctions with what is left of the daily quota
  return translate([...v.items.filter((i) => !i.hidden).sort((a, b) => b.whole - a.whole || b.listed - a.listed), ...v.sold.filter((i) => !i.hidden)].map((i) => i.name), log, fix);
}

// What the page gets: listings merged by ID, each with the products it names, filter verdict and era.
function view() {
  const products = loadProducts();
  const byId = new Map();
  for (const site of ["mercari", "flea", "auction"]) {
    for (const p of products) {
      for (const it of snap.stock[p.key]?.[site]?.items || []) {
        if (byId.has(it.id)) continue;
        const source = site === "mercari" ? "mercari" : it.flea ? "flea" : "auction";
        const filterOf = (q) => (source === "mercari" ? q.mercari : q.yahoo);
        const named = products.filter((q) => mentions(filterOf(q), it.name));
        if (!named.length) continue;
        const f = filterOf(named[0]);
        const { label, origin: auto } = era(f, it.name);
        const info = snap.detail[it.id];
        byId.set(it.id, {
          ...withShipping(it), photos: info?.photos || [], desc: info?.desc || "", cond: info?.cond || "",
          checked: snap.stock[p.key][site].at, bundle: isBundle(it.name, named.length), hidden: !!hidden[it.id], source, shop: isShop(it), products: named.map((q) => q.key),
          whole: named.some((q) => isWhole(filterOf(q), it.name)),
          era: label, auto, autoYear: yearOf(label), years: { jp: yearOf(f.era?.old?.label), ph: yearOf(f.era?.reissue?.label) },
          origin: flags[it.id] || auto, flag: flags[it.id] || "", nameId: translations[it.name] || "", firstSeen: snap.seen[it.id] || 0,
        });
      }
    }
  }
  return {
    items: [...byId.values()],
    sold: soldView(products),
    products: products.map((p) => {
      const sites = Object.entries(snap.stock[p.key] || {});
      return {
        key: p.key, name: p.name, icon: icons[p.key] || "",
        at: sites.length ? Math.min(...sites.map(([, s]) => s.at)) : 0,
        errors: sites.filter(([, s]) => s.error).map(([site, s]) => ({ site, error: s.error })),
      };
    }),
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
      syncSecret("SITE_FLAGS", flags, log);
      return send(200, "application/json", JSON.stringify(view()));
    }
    if (path === "/api/hide" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) if ((body += chunk).length > 500) return send(413, "text/plain", "too large");
      const { id, hide } = JSON.parse(body);
      if (!/^[A-Za-z0-9]{5,40}$/.test(id) || typeof hide !== "boolean") return send(400, "text/plain", "bad request");
      setHidden(id, hide);
      syncSecret("SITE_HIDDEN", hidden, log);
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
  const masks = loadProducts().flatMap((p) => [p.name, ...p.mercari.words, ...p.yahoo.words]);
  if (process.env.GITHUB_ACTIONS) for (const v of masks) if (v && v.length > 3) console.log(`::add-mask::${v}`);
  // --no-fetch seals the stored snapshot without contacting any site (for testing)
  const collect = process.argv.includes("--no-fetch") ? async () => {} : doRefresh;
  await exportSite({ snap, doRefresh: collect, view, translations, flags, hidden, icons, log });
} else server.listen(PORT, "127.0.0.1", () => {
  log(`Buka http://localhost:${PORT}`);
  openPage();
  translateTitles().catch((e) => log(`ERROR: ${e.message}`)); // titles already in the snapshot
  const tick = () => refresh().catch((e) => log(`ERROR: ${e.message}`)).finally(() => setTimeout(tick, REFRESH_MIN * 60000 + Math.random() * 60000));
  // A restart does not refetch a snapshot that is still fresh.
  setTimeout(tick, Math.max(0, snap.triedAt + REFRESH_MIN * 60000 - Date.now()));
});

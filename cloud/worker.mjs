// Yahoo collector on Cloudflare (free plan). One small job per tick so it stays within 10 ms of CPU:
// three ticks in four search one Yahoo page each, the fourth looks up one auction's shipping fee.
// Listing details are read only when a card is opened. Mercari stays with GitHub.
// Product words come from the KV key "config", so none of them are in this code.
import { UA, mentions, isWhole, era, yearOf, isBundle, auctionSearchUrl, fleaSearchUrl, shippingUrl, auctionUrl, fleaUrl,
  parseAuctionSearch, parseFleaSearch, parseAuctionDetail, parseFleaDetail, parseShipping } from "../rules.mjs";

const TICK = 2 * 60000; // same as the cron schedule
const ORIGINS = ["https://ghilmanramaputra.github.io", "http://localhost:4816"];
const HEADERS = { "User-Agent": UA, "Accept-Language": "ja" };

// 403 or 429 pauses all Yahoo requests: 30 minutes, doubling up to 6 hours.
async function paused(env) {
  const c = await env.KV.get("cool", "json");
  return c && Date.now() < c.until ? c : null;
}
async function ask(env, url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(25000) });
  if (res.status === 403 || res.status === 429) {
    const old = await env.KV.get("cool", "json");
    const recent = old && Date.now() - old.until < 86400000;
    const backoff = Math.min(recent ? old.backoff * 2 : 30 * 60000, 6 * 3600000);
    await env.KV.put("cool", JSON.stringify({ backoff, until: Date.now() + backoff }));
  }
  if (!res.ok) throw Object.assign(new Error("HTTP " + res.status), { status: res.status });
  return res;
}

const slotsOf = (cfg) => cfg.flatMap((p) => ["auction", "flea"].flatMap((site) => p.yahoo.keywords.map((kw) => ({ p: p.key, site, kw }))));

// Every other search is for the main product (the first), so it is refreshed about twice as often.
function turn(slots, main, j) {
  const first = slots.map((s, i) => i).filter((i) => slots[i].p === main), others = slots.map((s, i) => i).filter((i) => slots[i].p !== main);
  const list = j % 2 && others.length ? others : first;
  return list[Math.floor(j / (others.length ? 2 : 1)) % list.length];
}

// The extra fields are what the page needs to show a listing the last GitHub build did not know yet.
function describe(cfg, it) {
  const named = cfg.filter((q) => mentions(q.yahoo, it.name));
  const f = named[0].yahoo, { label, origin } = era(f, it.name);
  return {
    ...it, source: it.flea ? "flea" : "auction", products: named.map((q) => q.key),
    whole: named.some((q) => isWhole(q.yahoo, it.name)), bundle: isBundle(it.name, named.length),
    era: label, auto: origin, autoYear: yearOf(label), years: { jp: yearOf(f.era?.old?.label), ph: yearOf(f.era?.reissue?.label) },
  };
}

async function searchTick(env, cfg, slot, n) {
  const key = "s:" + n;
  let entry;
  try {
    let items = [];
    try {
      const html = await (await ask(env, slot.site === "flea" ? fleaSearchUrl(slot.kw) : auctionSearchUrl(slot.kw))).text();
      items = slot.site === "flea" ? parseFleaSearch(html) : parseAuctionSearch(html);
    } catch (e) {
      if (!(slot.site === "flea" && e.status === 404)) throw e; // 404 there means no results
    }
    const f = cfg.find((p) => p.key === slot.p).yahoo;
    entry = { p: slot.p, site: slot.site, at: Date.now(), error: "", items: items.filter((it) => mentions(f, it.name)).map((it) => describe(cfg, it)) };
  } catch (e) {
    // keep the previous good list and say why it is old
    const old = await env.KV.get(key, "json");
    entry = { p: slot.p, site: slot.site, at: 0, items: [], ...old, error: e.message };
    console.log("search " + n + ": " + e.message);
  }
  await env.KV.put(key, JSON.stringify(entry));
}

async function shipTick(env, cfg) {
  const keys = slotsOf(cfg).map((_, n) => "s:" + n);
  const stored = await env.KV.get(keys, "json");
  const ship = (await env.KV.get("ship", "json")) || {};
  const items = [...stored.values()].flatMap((s) => s?.items || []);
  const todo = items.filter((it) => it.source === "auction" && !it.ship && (!it.shipFee || it.whole) && !(Date.now() - ship[it.id]?.at < 7 * 86400000))
    .sort((a, b) => b.whole - a.whole || b.listed - a.listed)[0];
  if (!todo) return;
  let fee = 0;
  try { fee = parseShipping(await (await ask(env, shippingUrl(todo.id))).json()); }
  catch (e) { if (e.status !== 404) { console.log("ship: " + e.message); return; } } // 404: sold or removed
  const known = new Set(items.map((it) => it.id));
  for (const id of Object.keys(ship)) if (!known.has(id)) delete ship[id];
  ship[todo.id] = { fee, at: Date.now() };
  await env.KV.put("ship", JSON.stringify(ship));
}

async function listingDetail(env, id, kind) {
  const saved = await env.KV.get("d:" + id);
  if (saved) return saved;
  if (await paused(env)) throw new Error("Yahoo sedang dijeda");
  const html = await (await ask(env, kind === "flea" ? fleaUrl(id) : auctionUrl(id))).text();
  const out = JSON.stringify(kind === "flea" ? parseFleaDetail(html) : parseAuctionDetail(html));
  await env.KV.put("d:" + id, out, { expirationTtl: 30 * 86400 });
  return out;
}

async function tick(env, time) {
  const cfg = await env.KV.get("config", "json");
  if (!cfg || (await paused(env))) return;
  const n = Math.floor(time / TICK);
  if (n % 4 === 3) return shipTick(env, cfg);
  const slots = slotsOf(cfg), i = turn(slots, cfg[0].key, n - Math.floor(n / 4));
  await searchTick(env, cfg, slots[i], i);
}

// Cron Triggers may run anywhere in the world, and Yahoo Japan refuses some regions (Europe). The work is
// therefore done by a Durable Object that lives in Asia-Pacific.
export class Runner {
  constructor(state, env) { this.env = env; }
  async fetch(req) {
    await tick(this.env, Number(new URL(req.url).searchParams.get("t")));
    const trace = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text();
    console.log("colo " + (trace.match(/colo=(\w+)/) || [])[1]);
    return new Response("ok");
  }
}

export default {
  async scheduled(event, env) {
    const runner = env.RUNNER.get(env.RUNNER.idFromName("asia"), { locationHint: "apac" });
    await runner.fetch("https://runner/?t=" + event.scheduledTime);
  },

  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "Access-Control-Allow-Headers": "Authorization", "Access-Control-Max-Age": "86400", Vary: "Origin", "Cache-Control": "no-store" };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!env.TOKEN || req.headers.get("Authorization") !== "Bearer " + env.TOKEN) return new Response("not found", { status: 404, headers: cors });
    const json = (body, status = 200) => new Response(body, { status, headers: { ...cors, "Content-Type": "application/json" } });
    try {
      if (url.pathname === "/listings") {
        const cfg = (await env.KV.get("config", "json")) || [];
        const slots = slotsOf(cfg), keys = slots.map((_, n) => "s:" + n);
        // the stored text is joined as it is, without reading it again
        const stored = keys.length ? await env.KV.get(keys) : new Map();
        const ship = (await env.KV.get("ship")) || "{}";
        return json(`{"slots":[${keys.map((k, i) => stored.get(k) || JSON.stringify({ p: slots[i].p, site: slots[i].site, at: 0, items: [] })).join(",")}],"ship":${ship}}`);
      }
      const id = url.searchParams.get("id") || "", kind = url.searchParams.get("k");
      if (url.pathname === "/detail" && /^[A-Za-z0-9]{5,40}$/.test(id) && (kind === "auction" || kind === "flea")) return json(await listingDetail(env, id, kind));
      return json('{"error":"not found"}', 404);
    } catch (e) {
      return json(JSON.stringify({ error: e.message }), 502);
    }
  },
};

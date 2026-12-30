// Rules shared by the radar (server.mjs) and the Yahoo collector on Cloudflare (cloud/worker.mjs):
// which titles belong to a product, and how Yahoo's pages are read. No files and no network in here.

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

export const norm = (s) => (s || "").normalize("NFKC").toLowerCase().replace(/[\s\-_.・]/g, "");

export const mentions = (f, name) => {
  const n = norm(name);
  return f.must.some((x) => n.includes(x)) && !f.drop.some((x) => n.includes(x));
};
// Complete car only: same rule as the watchers.
export function isWhole(f, name) {
  let n = norm(name);
  if (f.exclude.some((x) => n.includes(x))) return false;
  for (const k of f.partKeep) n = n.split(k).join("");
  if (f.partExclude.some((x) => n.includes(x))) return false;
  if (f.partWord && n.includes(f.partWord) && !(f.wholeWord && n.includes(f.wholeWord))) return false;
  return true;
}

export const yearOf = (label) => (String(label || "").match(/(19|20)\d\d/) || [""])[0];
export function era(f, name) { // { label, origin: "jp" (original or Japanese special edition) | "ph" (re-issue) | "unknown" }
  const E = f.era;
  if (!E) return { label: "", origin: "unknown" };
  const n = (name || "").normalize("NFKC");
  const any = (xs) => (xs || []).some((c) => n.includes(c));
  for (const v of E.variants || []) if (any(v.codes) || any(v.words)) return { label: v.label, origin: "jp" };
  const hasOld = any(E.old?.codes), hasNew = any(E.reissue?.codes);
  let old = hasOld && !hasNew, reissue = hasNew && !hasOld;
  if (!hasOld && !hasNew) {
    const o = /当時物|当時もの/.test(n), r = /再販|復刻/.test(n);
    old = o && !r; reissue = r && !o;
  }
  if (old && E.old) return { label: E.old.label, origin: "jp" };
  if (reissue && E.reissue) return { label: E.reissue.label, origin: "ph" };
  return { label: E.unknownLabel || "", origin: "unknown" };
}

// Several items sold as one lot say nothing about the price of one.
const BUNDLE = /セット|まとめ|大量|[2-9２-９]\s*(台|点|個|種|箱)/;
// "body set", "sticker set" and the like are one item, not a lot
export const isBundle = (name, cars) => cars > 1 || BUNDLE.test(name.replace(/(ボディ|ステッカー|シール|パーツ|ホイール|タイヤ|ギヤ|ギア|ローラー|デカール|メッキ)[&＆・]?セット/g, ""));

export function nextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("data listing tidak ditemukan di halaman");
  return JSON.parse(m[1]);
}

// ---------- Yahoo addresses ----------
export const fleaUrl = (id) => `https://paypayfleamarket.yahoo.co.jp/item/${id}`;
export const auctionUrl = (id) => `https://auctions.yahoo.co.jp/jp/auction/${id}`;
export const auctionSearchUrl = (kw) => `https://auctions.yahoo.co.jp/search/search?p=${encodeURIComponent(kw)}&s1=new&o1=d&n=100`;
export const fleaSearchUrl = (kw) => `https://paypayfleamarket.yahoo.co.jp/search/${encodeURIComponent(kw)}?open=1`;
export const shippingUrl = (id) => `https://auctions.yahoo.co.jp/web/api/itempage/v1/shipments/auction/items/${id}?aid=${id}&prefCode=13`;

// ---------- Yahoo pages ----------
export function parseAuctionSearch(html) {
  const listing = nextData(html)?.props?.pageProps?.initialState?.search?.items?.listing;
  if (!listing || !Array.isArray(listing.items)) throw new Error("format halaman berubah");
  return listing.items.map((it) => {
    const id = String(it.auctionId);
    // Flea market items also show up in auction search; they only open on the flea market site.
    const flea = !!(it.isFleamarketItem || (it.seller && it.seller.type === "FLEAMARKET"));
    return {
      id, name: it.title, price: Number(it.price), flea,
      url: flea ? fleaUrl(id) : auctionUrl(id),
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

export function parseFleaSearch(html) {
  const items = nextData(html)?.props?.initialState?.searchState?.search?.result?.items;
  if (!Array.isArray(items)) throw new Error("format halaman berubah");
  return items.filter((it) => it.itemStatus === "OPEN").map((it) => ({
    id: String(it.id), name: it.title, price: Number(it.price), flea: true,
    url: fleaUrl(it.id), thumb: it.thumbnailImageUrl, listed: Date.parse(it.openTime || "") || 0,
    ship: true, // Yahoo!Flea Market: the seller always pays the shipping
  }));
}

export const detail = (photos, desc, cond) => ({
  photos: (photos || []).filter((u) => /^https:\/\//.test(u || "")).slice(0, 20),
  desc: String(desc || "").replace(/\r/g, "").trim().slice(0, 2000),
  cond: String(cond || ""),
});

export function parseAuctionDetail(html) {
  const props = nextData(html)?.props;
  const d = (props?.pageProps?.initialState || props?.initialState)?.item?.detail?.item;
  if (!d?.img) throw new Error("format halaman lelang berubah");
  return detail(d.img.map((x) => x.image), [].concat(d.description || []).join("\n"), d.conditionName);
}

export function parseFleaDetail(html) {
  const d = nextData(html)?.props?.initialState?.itemsState?.items?.item;
  if (!d?.images) throw new Error("format halaman flea berubah");
  return detail(d.images.map((x) => x.url), d.description, d.condition?.text);
}

// The cheapest fee to Tokyo, 0 if the page names none.
export function parseShipping(json) {
  if (!Array.isArray(json?.methods)) throw new Error("format ongkir Yahoo berubah");
  const prices = json.methods.map((m) => Number(m.shippingPrice ?? m.aucShippingPrices?.[0]?.price ?? 0)).filter((v) => v > 0);
  return prices.length ? Math.min(...prices) : 0;
}

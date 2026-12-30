// 代購開單：貼官網網址 → 抓商品名稱、價格、角色庫存、重量，加上即時匯率
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const CH = ["KOYA", "RJ", "SHOOKY", "MANG", "CHIMMY", "TATA", "COOKY"];
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

function charOf(s: string): string | null {
  const u = (s || "").toUpperCase();
  return CH.find((c) => new RegExp("(^|[^A-Z])" + c + "([^A-Z]|$)").test(u)) || null;
}
function baseTitle(s: string): string {
  let t = " " + (s || "") + " ";
  for (const c of CH) t = t.replace(new RegExp("(^|[^A-Za-z])" + c + "(?=[^A-Za-z]|$)", "gi"), "$1");
  return t.replace(/\s+/g, " ").trim();
}
// 從網頁文字找重量；有好幾個角色各自的重量時，取最重的（運費寧可抓寬一點）
function weightFrom(html: string): number | null {
  const t = (html || "").replace(/<[^>]+>/g, " ");
  const re = /(무게|중량|重量|重さ|weight)[^0-9<]{0,30}(\d+(?:\.\d+)?)\s*(g|kg)(?![a-z])/gi;
  let best: number | null = null;
  for (const m of t.matchAll(re)) {
    const n = parseFloat(m[2]);
    const g = Math.round(m[3].toLowerCase() === "kg" ? n * 1000 : n);
    if (g > 0 && g < 20000 && (best === null || g > best)) best = g;
  }
  return best;
}
// 從網頁文字找官方尺寸（제품크기: 200*230 (mm)、製品サイズ W100 × D50 × H130(mm)），換成公分；好幾個時取最大的
function sizeFrom(html: string): { text: string; dims: number[] } | null {
  const t = (html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&times;/g, "×");
  const re = /(제품\s*크기|제품\s*사이즈|사이즈|크기|製品サイズ|商品サイズ|サイズ|寸法|size)\s*[:：]?\s*([^\n]{0,80}?)(mm|cm|㎜|㎝|ｍｍ|ｃｍ)/gi;
  let best: { text: string; dims: number[] } | null = null, bestV = 0;
  for (const m of t.matchAll(re)) {
    const nums = (m[2].match(/\d+(?:\.\d+)?/g) || []).map(Number).filter((n) => n > 0);
    if (nums.length < 2 || nums.length > 3) continue;
    const mm = /mm|㎜|ｍｍ/i.test(m[3]);
    const dims = nums.map((n) => Math.round((mm ? n / 10 : n) * 10) / 10);
    if (dims.some((d) => d > 200)) continue;
    const v = dims.reduce((x, y) => x * y, 1);
    if (v > bestV) { bestV = v; best = { text: (m[2] + m[3]).replace(/\s+/g, " ").trim(), dims }; }
  }
  return best;
}
async function getText(u: string, cur: string) {
  const country = cur === "JPY" ? "JP" : "KR";
  u += (u.includes("?") ? "&" : "?") + `currency=${cur}&country=${country}`;
  const r = await fetch(u, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return await r.text();
}
async function getJSON(u: string, cur = "") {
  const h: Record<string, string> = { "User-Agent": UA, "Accept": "application/json" };
  if (cur) {
    const country = cur === "JPY" ? "JP" : "KR";
    u += (u.includes("?") ? "&" : "?") + `currency=${cur}&country=${country}`;
  }
  const r = await fetch(u, { headers: h });
  if (!r.ok) throw new Error("HTTP " + r.status + " " + u);
  return await r.json();
}
async function rateTWD(cur: string): Promise<number | null> {
  try {
    const j = await getJSON("https://open.er-api.com/v6/latest/" + cur);
    return j?.rates?.TWD ?? null;
  } catch { return null; }
}

async function shopify(u: URL) {
  const m = u.pathname.match(/\/products\/([^/?#]+)/);
  if (!m) throw new Error("網址裡找不到商品（/products/...）");
  const origin = u.origin, handle = decodeURIComponent(m[1]).replace(/\.js(on)?$/, "");
  const currency = u.hostname.endsWith(".jp") ? "JPY" : "KRW";
  const p = await getJSON(`${origin}/products/${encodeURIComponent(handle)}.js?v=${Date.now()}`, currency);
  const url = `${origin}/products/${handle}`;
  // 先用商品說明裡寫的重量；沒寫才用出貨重量（可能含包裝）
  let page = "";
  try { page = await getText(url, currency); } catch { /* 略過 */ }
  let weight: number | null = weightFrom(p.description || "");
  let weightNote = weight ? "官網" : "";
  if (!weight && page) { weight = weightFrom(page); if (weight) weightNote = "官網"; }
  const size = sizeFrom(p.description || "") || sizeFrom(page);
  if (!weight) for (const v of p.variants || []) if (v.weight) { weight = Math.round(v.weight); weightNote = "出貨重量（含包裝，僅供參考）"; break; }

  const items: { char: string; available: boolean; url: string; price: number }[] = [];
  const multi = (p.variants || []).length > 1;
  if (multi) {
    for (const v of p.variants) {
      const c = charOf(v.title || v.option1 || "") || (v.title || "").trim();
      items.push({ char: c, available: !!v.available, url, price: (v.price ?? p.price) / 100 });
    }
  } else {
    const c = charOf(p.title);
    const base = baseTitle(p.title);
    items.push({ char: c || "單一款", available: !!p.available, url, price: p.price / 100 });
    if (c) {
      // 同款其他角色是分開的商品頁：日本官網用相鄰編號找，韓國官網把網址裡的角色名換掉找
      const cands: string[] = [];
      if (/^\d+$/.test(handle)) {
        const n = parseInt(handle, 10);
        for (let d = -10; d <= 10; d++) if (d) cands.push(String(n + d));
      } else if (handle.toLowerCase().includes(c.toLowerCase())) {
        for (const o of CH) if (o !== c) cands.push(handle.toLowerCase().replace(c.toLowerCase(), o.toLowerCase()));
      }
      const found = await Promise.all(cands.map(async (h) => {
        try {
          const pj = await getJSON(`${origin}/products/${h}.js?v=${Date.now()}`, currency);
          const rc = charOf(pj.title);
          if (!rc || baseTitle(pj.title) !== base) return null;
          return { char: rc, available: !!pj.available, url: `${origin}/products/${h}`, price: pj.price / 100 };
        } catch { return null; }
      }));
      for (const f of found) if (f && !items.some((i) => i.char === f.char)) items.push(f);
    }
  }
  items.sort((a, b) => (CH.indexOf(a.char) + 99) % 99 - (CH.indexOf(b.char) + 99) % 99);
  return {
    title: p.title, name: baseTitle(p.title) || p.title, currency, url,
    price: p.price / 100,
    compare: p.compare_at_price ? p.compare_at_price / 100 : null,
    weight, weightNote, size, items,
  };
}

// ---- Cafe24 商店（ipipop、monopoly）：每個角色是分開的商品頁，用站內搜尋找同款其他角色 ----
const KO: Record<string, string> = { "코야": "KOYA", "알제이": "RJ", "슈키": "SHOOKY", "망": "MANG", "치미": "CHIMMY", "타타": "TATA", "쿠키": "COOKY" };
function cafeChar(t: string): string | null {
  const c = charOf(t);
  if (c) return c;
  for (const [k, v] of Object.entries(KO)) if (new RegExp("[-\\s(（]" + k + "[\\s)）]*$").test(t)) return v;
  return null;
}
function cafeBase(t: string): string {
  let s = (t || "").replace(/\s*-\s*ipipop\s*$/i, "").replace(/\s*-\s*monopoly.*$/i, "");
  s = s.replace(new RegExp("\\s*[-–]?\\s*(" + Object.keys(KO).join("|") + ")?\\s*[(（]?\\s*(" + CH.join("|") + ")\\s*[)）]?\\s*$", "i"), "");
  s = s.replace(new RegExp("\\s*[-–]\\s*(" + Object.keys(KO).join("|") + ")\\s*$"), "");
  return s.replace(/\s+/g, " ").trim();
}
const unent = (s: string) => (s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
async function cafeText(u: string) {
  const r = await fetch(u, { headers: { "User-Agent": UA, "Accept-Language": "ko-KR,ko;q=0.9" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return await r.text();
}
function cafePrice(html: string): number | null {
  const m = html.match(/property="product:sale_price:amount"\s+content="([\d.]+)"/) || html.match(/property="product:price:amount"\s+content="([\d.]+)"/)
    || html.match(/product_price\s*=\s*['"]?([\d.]+)/) || html.replace(/<[^>]+>/g, " ").match(/판매가[\s\S]{0,80}?([\d,]+)\s*원/);
  return m ? Math.round(parseFloat(m[1].replace(/,/g, ""))) : null;
}
async function cafe24(u: URL) {
  const origin = u.origin;
  const page = await cafeText(u.href);
  const og = page.match(/property="og:title"\s+content="([^"]*)"/);
  const tt = page.match(/<title>([^<]*)<\/title>/);
  const title = unent(og ? og[1] : tt ? tt[1] : "").replace(/\s*-\s*(ipipop|monopoly)[^-]*$/i, "");
  if (!title) throw new Error("讀不到商品名稱");
  const price = cafePrice(page);
  if (!price) throw new Error("讀不到價格");
  const base = cafeBase(title), c0 = cafeChar(title);
  const noM = u.pathname.match(/\/(\d+)\/?(category|$)/) || u.search.match(/product_no=(\d+)/);
  const myNo = noM ? noM[1] : "";
  const items: { char: string; available: boolean; url: string; price: number }[] = [];
  // 站內搜尋同款（去掉 BT21 和角色名）
  const kw = base.replace(/^BT21\s*/i, "").trim() || base;
  const tries = [kw, kw.split(" ").sort((a, b) => b.length - a.length)[0]];
  for (const k of tries) {
    if (!k) continue;
    let sh = "";
    try { sh = await cafeText(`${origin}/product/search.html?keyword=${encodeURIComponent(k)}`); } catch { continue; }
    const chunks = sh.split(/id="anchorBoxId_/).slice(1);
    for (const ch of chunks) {
      const no = (ch.match(/^(\d+)/) || [])[1] || "";
      const href = (ch.match(/href="(\/product\/[^"]+)"/) || [])[1];
      const name = unent((ch.match(/alt="([^"]+)"/) || [])[1] || (ch.match(/<a[^>]*\/product\/[^>]*>\s*(?:<[^>]+>\s*)*([^<]{3,})</) || [])[1] || "");
      if (!href || !name || cafeBase(name) !== base) continue;
      const c = cafeChar(name) || "單一款";
      if (items.some((i) => i.char === c)) continue;
      const pm = ch.replace(/<[^>]+>/g, " ").match(/([\d,]{3,})\s*원/);
      const sold = /품절|sold\s*out|soldout|icon_sold/i.test(ch);
      items.push({ char: c, available: !sold, url: origin + href, price: pm ? parseInt(pm[1].replace(/,/g, ""), 10) : price });
      if (no && no === myNo) items[items.length - 1].url = u.href;
    }
    if (items.length) break;
  }
  if (!items.length || !items.some((i) => i.char === (c0 || "單一款"))) {
    const sold = /class="[^"]*\bsoldout\b[^"]*"(?![^>]*displaynone)|>\s*품절\s*</.test(page) && !/BUY IT NOW|구매하기|바로구매/.test(page.replace(/displaynone[^>]*>[^<]*/g, ""));
    items.unshift({ char: c0 || "單一款", available: !sold, url: u.href, price });
  }
  items.sort((a, b) => (CH.indexOf(a.char) + 99) % 99 - (CH.indexOf(b.char) + 99) % 99);
  const weight = weightFrom(page), size = sizeFrom(page);
  return { title, name: base || title, currency: "KRW", url: u.href, price, compare: null, weight, weightNote: weight ? "官網" : "", size, items };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    let link = "";
    if (req.method === "POST") link = (await req.json())?.url || "";
    else link = new URL(req.url).searchParams.get("url") || "";
    if (!/^https:\/\//.test(link)) return json({ ok: false, error: "請貼 https:// 開頭的網址" }, 400);
    const u = new URL(link.trim());
    const host = u.hostname.replace(/^www\./, "").replace(/^m\./, "");
    let d;
    if (/linefriendssquare\.(com|jp)$/.test(host)) d = await shopify(u);
    else if (/(^|\.)(ipipop\.com|monopoly\.co\.kr)$/.test(host)) {
      if (!/\/product\//.test(u.pathname)) return json({ ok: false, error: "請貼商品頁的網址（網址裡要有 /product/）" });
      d = await cafe24(u);
    } else return json({ ok: false, error: "目前支援 LINE FRIENDS SQUARE（韓國、日本）、ipipop、monopoly，其他網站請手動填" });
    const rate = await rateTWD(d.currency);
    return json({ ok: true, ...d, rate });
  } catch (e) {
    return json({ ok: false, error: "抓不到資料：" + (e instanceof Error ? e.message : String(e)) });
  }
});

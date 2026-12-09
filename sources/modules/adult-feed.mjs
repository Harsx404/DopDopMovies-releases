// After Dark discovery sources: Eporner (tube with a public, tagged JSON API —
// the backbone of the unified feed's categories and recommendations) and
// WatchHentai (hentai series with genres and episode MP4s).
//
// DopDop source addon. The backend serves these at /adult/<source>/<action>
// and pipes media through /adult-media, which only opens hosts listed in
// mediaHosts below.

import https from "node:https";
import zlib from "node:zlib";

let UA, dnsFetch, cachedFetch;
let EP_BASE = "https://www.eporner.com";
let WH_BASE = "https://watchhentai.net";

export function setup(rt, config = {}) {
  ({ UA, dnsFetch, cachedFetch } = rt);
  if (config.eporner) EP_BASE = config.eporner.replace(/\/+$/, "");
  if (config.watchhentai) WH_BASE = config.watchhentai.replace(/\/+$/, "");
}

/** Hosts /adult-media may stream from, with the referer each wants. */
export function mediaReferer(host) {
  if (/(^|\.)eporner\.com$/i.test(host)) return `${EP_BASE}/`;
  if (/(^|\.)userfiles\.net$/i.test(host) || /(^|\.)watchhentai\.net$/i.test(host)) return `${WH_BASE}/`;
  return null;
}

const media = (url) => `/adult-media?url=${encodeURIComponent(url)}`;
const cache = (key, ttl, fn) => (cachedFetch ? cachedFetch(key, ttl, fn) : fn());

async function text(url, referer) {
  const headers = { "User-Agent": UA, Accept: "text/html,application/json", "Accept-Language": "en-US,en;q=0.9", ...(referer ? { Referer: referer } : {}) };
  // Hosts seen resetting the TLS handshake go straight to the no-SNI path.
  if (resetHosts.has(new URL(url).hostname)) return noSniText(url, headers);
  try {
    const r = await dnsFetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { http: true });
    return await r.text();
  } catch (e) {
    if (e.http) throw e;
    // Some ISPs block by the TLS server name (connection reset), not DNS.
    const host = new URL(url).hostname;
    const body = await noSniText(url, headers).catch(() => { throw e; });
    resetHosts.add(host);
    return body;
  }
}

const resetHosts = new Set();
const ipCache = new Map();

async function dohIp(host) {
  if (ipCache.has(host)) return ipCache.get(host);
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(8000) });
  const ip = (await r.json()).Answer?.find((a) => a.type === 1)?.data;
  if (!ip) throw new Error(`no address for ${host}`);
  ipCache.set(host, ip);
  return ip;
}

/** GET straight to the host's IP with no SNI in the TLS hello; follows redirects. */
async function noSniText(url, headers, hops = 0) {
  const u = new URL(url);
  const ip = await dohIp(u.hostname);
  const res = await new Promise((resolve, reject) => {
    const req = https.request({
      host: ip, port: 443, path: u.pathname + u.search, method: "GET", servername: "", rejectUnauthorized: false,
      headers: { ...headers, Host: u.hostname, "Accept-Encoding": "gzip" }, timeout: 20000,
    }, resolve);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
  if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 4) {
    res.resume();
    return noSniText(new URL(res.headers.location, url).toString(), headers, hops + 1);
  }
  const chunks = [];
  for await (const c of res) chunks.push(c);
  let buf = Buffer.concat(chunks);
  if (res.headers["content-encoding"] === "gzip") buf = zlib.gunzipSync(buf);
  if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
  return buf.toString("utf8");
}

const decode = (s = "") => s.replace(/&#8230;/g, "…").replace(/&#0?39;|&#8217;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#8211;/g, "–").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();

// ---------------------------------------------------------------- Eporner

const EP_ORDERS = new Set(["latest", "longest", "shortest", "top-rated", "most-popular", "top-weekly", "top-monthly"]);

/** Keyword list → short, de-duplicated, lower-case tags. */
function epTags(keywords = "") {
  const seen = new Set();
  return keywords.split(",").map((k) => k.trim().toLowerCase()).filter((k) => k && k.length <= 24 && !k.includes("|") && !k.includes(".") && !seen.has(k) && seen.add(k)).slice(0, 16);
}

/**
 * Search or browse. `q` empty = everything; `order` one of EP_ORDERS.
 * Returns the unified card shape the After Dark feed uses.
 */
export async function epSearch({ q = "", order = "top-weekly", page = 1, perPage = 40 } = {}) {
  const params = new URLSearchParams({
    query: q || "all", per_page: String(Math.min(60, perPage)), page: String(Math.max(1, page)),
    thumbsize: "big", order: EP_ORDERS.has(order) ? order : "top-weekly", gay: "0", lq: "0", format: "json",
  });
  const data = await cache(`ep:${params}`, 15 * 60_000, async () => JSON.parse(await text(`${EP_BASE}/api/v2/video/search/?${params}`)));
  return {
    page: data.page, pages: data.total_pages,
    videos: (data.videos || []).map((v) => ({
      id: v.id,
      title: decode(v.title),
      // Thumbs go through the media pipe too: the CDN is DNS-blocked on some ISPs.
      thumb: v.default_thumb?.src && media(v.default_thumb.src),
      thumbs: (v.thumbs || []).map((t) => media(t.src)).slice(0, 10),
      duration: v.length_min,
      seconds: v.length_sec,
      views: v.views,
      rating: Number(v.rate) || undefined,
      added: v.added,
      tags: epTags(v.keywords),
    })),
  };
}

/** Video id → MP4 qualities, best first, piped through /adult-media. */
export async function epStream(id) {
  if (!/^[\w-]{5,20}$/.test(id)) throw new Error("Bad id");
  const page = await text(`${EP_BASE}/video-${id}/x/`, `${EP_BASE}/`);
  const hash = page.match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/)?.[1];
  if (!hash) throw new Error("Eporner: video unavailable");
  const poster = page.match(/EP\.video\.player\.poster\s*=\s*'([^']+)'/)?.[1];
  // The page hash is four hex words; the API wants each in base 36.
  const h = [0, 8, 16, 24].map((i) => parseInt(hash.slice(i, i + 8), 16).toString(36)).join("");
  const params = new URLSearchParams({ hash: h, domain: new URL(EP_BASE).host, fallback: "false", embed: "false", supportedFormats: "mp4" });
  const data = JSON.parse(await text(`${EP_BASE}/xhr/video/${id}?${params}`, `${EP_BASE}/video-${id}/x/`));
  if (!data.available) throw new Error(data.message || "Eporner: video unavailable");
  const qualities = Object.values(data.sources?.mp4 || {})
    .map((s) => ({ label: s.labelShort, height: parseInt(s.labelShort, 10) || 0, url: media(s.src) }))
    .filter((s) => s.height)
    .sort((a, b) => b.height - a.height);
  if (!qualities.length) throw new Error("Eporner: no MP4 sources");
  // 720p first by default — 1080p is often slow to start through the relay.
  const pick = qualities.find((q) => q.height <= 720) || qualities[0];
  return { mp4Url: pick.url, qualities, poster: poster && media(poster) };
}

// ---------------------------------------------------------------- WatchHentai

/** Series cards from a listing / search page. */
function whCards(html) {
  return html.split(/<article /).slice(1).map((a) => {
    const href = a.match(/href="(https?:\/\/[^"]+\/series\/([^"/]+)\/)"/);
    if (!href) return null;
    const title = decode(a.match(/<img[^>]+alt="([^"]*)"/)?.[1] || a.match(/<h3><a[^>]*>([^<]*)/)?.[1] || "");
    const cover = a.match(/data-src="([^"]+)"/)?.[1] || a.match(/<img[^>]+src="(https?:[^"]+)"/)?.[1];
    const year = a.match(/buttonyear"><span[^>]*>(\d{4})/)?.[1];
    const censored = a.match(/buttoncensured"><span[^>]*>([A-Z]+)/)?.[1];
    return { slug: href[2], title, cover, year: year ? Number(year) : undefined, uncensored: censored ? censored !== "CEN" : undefined };
  }).filter((c) => c && c.title);
}

const dedupe = (cards) => { const seen = new Set(); return cards.filter((c) => !seen.has(c.slug) && seen.add(c.slug)); };

/** Genre slugs and names, from the home page's genre menu. */
export function whGenres() {
  return cache("wh:genres", 12 * 3600_000, async () => {
    const html = await text(`${WH_BASE}/`);
    const seen = new Map();
    for (const m of html.matchAll(/href="https?:\/\/[^"]+\/genre\/([\w-]+)\/"[^>]*>([^<]+)</g)) if (!seen.has(m[1])) seen.set(m[1], decode(m[2]).replace(/\s+Hentai$/i, ""));
    return { genres: [...seen].map(([slug, name]) => ({ slug, name })) };
  });
}

/** Browse: newest series, one genre, or a search. */
export async function whBrowse({ q = "", genre = "", page = 1 } = {}) {
  const p = Math.max(1, Number(page) || 1);
  let path;
  if (q) path = `/${p > 1 ? `page/${p}/` : ""}?s=${encodeURIComponent(q)}`;
  else if (genre) { if (!/^[\w-]+$/.test(genre)) throw new Error("Bad genre"); path = `/genre/${genre}/${p > 1 ? `page/${p}/` : ""}`; }
  else path = `/series/${p > 1 ? `page/${p}/` : ""}`;
  const html = await cache(`wh:${path}`, 30 * 60_000, () => text(WH_BASE + path));
  return { series: dedupe(whCards(html)) };
}

/** Series page → genres, synopsis and episodes. */
export async function whSeries(slug) {
  if (!/^[\w-]+$/.test(slug)) throw new Error("Bad slug");
  const html = await cache(`wh:series:${slug}`, 30 * 60_000, () => text(`${WH_BASE}/series/${slug}/`));
  const title = decode(html.match(/<h1[^>]*>([^<]+)/)?.[1] || "");
  const cover = html.match(/<img itemprop="image" src="([^"]+)"/)?.[1] || html.match(/property="og:image" content="([^"]+)"/)?.[1];
  const genres = [...new Set([...(html.match(/class="sgeneros">([\s\S]*?)<\/div>/)?.[1] || "").matchAll(/>([^<]+)<\/a>/g)].map((m) => decode(m[1])))];
  const description = decode((html.match(/tv-single-synopsis__body">([\s\S]*?)<\/div>/)?.[1] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
  const episodes = [...new Map([...html.matchAll(/href='(https?:\/\/[^']+\/videos\/([\w-]+)\/)'[^>]*title='([^']*)'/g)].map((m) => [m[2], m])).values()]
    .map((m) => ({ slug: m[2], number: Number(m[3].match(/Episode\s*(\d+)/i)?.[1]) || 0, thumb: undefined }))
    .sort((a, b) => a.number - b.number)
    .map((e, i) => ({ ...e, number: e.number || i + 1 }));
  return { slug, title, cover, genres, description, episodes };
}

function whDecode(s = "") {
  const x = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  let r = "";
  for (let i = 0; i < x.length; i++) r += String.fromCharCode(x[i] ^ ((13 + (i % 17)) & 255));
  return Buffer.from(r.split("").reverse().join(""), "base64").toString();
}

/** Episode slug → MP4. The player page carries the file in plain text. */
export async function whStream(episode) {
  if (!/^[\w-]+$/.test(episode)) throw new Error("Bad episode");
  const page = await text(`${WH_BASE}/videos/${episode}/`, `${WH_BASE}/`);
  const player = page.match(/data-primary-player-url="([^"]+)"/)?.[1] || page.match(/data-alternate-player-url="([^"]+)"/)?.[1];
  if (!player) throw new Error("WatchHentai: no player on this episode");
  const html = await text(new URL(player, WH_BASE).href, `${WH_BASE}/videos/${episode}/`);
  // The player's source list is obfuscated (whDecodeMediaUrl): base64url → XOR with a
  // rolling key → reversed → base64. Plain .mp4 URLs in the page are a fallback only;
  // some of them 404.
  let ranked = [];
  try {
    const list = JSON.parse(html.match(/whJwSources\s*=\s*(\[[\s\S]*?\]);/)?.[1] || "[]");
    ranked = list.map((s) => ({ u: whDecode(s.file), h: parseInt(s.label, 10) || 720 })).filter((s) => /^https:\/\/[^"'\s]+\.mp4/.test(s.u));
  } catch { /* fall through */ }
  if (!ranked.length) {
    const files = [...new Set([...html.matchAll(/https?:\/\/[^"'\s\\]+\.mp4/g)].map((m) => m[0]))];
    ranked = files.map((u) => ({ u, h: Number(u.match(/[_-](\d{3,4})p\.mp4/)?.[1]) || 720 }));
  }
  if (!ranked.length) throw new Error("WatchHentai: no video file");
  ranked.sort((a, b) => b.h - a.h);
  // 1080p first: 1440p files are large and slow to start through the relay.
  const best = ranked.find((r) => r.h <= 1080) || ranked[0];
  ranked = [best, ...ranked.filter((r) => r !== best)];
  const poster = html.match(/"image"\s*:\s*"([^"]+)"/)?.[1]?.replace(/\\\//g, "/");
  return { mp4Url: media(ranked[0].u), qualities: ranked.map((r) => ({ label: `${r.h}p`, height: r.h, url: media(r.u) })), poster };
}

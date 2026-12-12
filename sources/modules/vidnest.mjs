// VidNest — two embed sites under one name, each with its own backends.
//
//  site "pro" (vidnest.pro, the player vidcore.org embeds since VidZen died):
//    GET /api/stream/v1/{tv/id/s/e|movie/id}?source=<key> with x-player-key.
//    sources[0].link is AES-GCM (fixed key, 12-byte IV prefix, base64url).
//    Keys: j5wq "Raven" (VidRock CDN, 1080p), vidly "Nova" (films 1080p),
//    q7mv "Comet" (720p), f3xr "Zenith" (DASH only — skipped).
//
//  site "fun" (vidnest.fun):
//    GET <api>/<backend>/{tv|movie}/id[/s/e]?_n=<nonce>. Answers
//    {v:2,d,n}: AES-GCM with key SHA-256(`${n}|${secret}`).
//    Backends: flixhq "Beta" (up to 4K), rogflix "Filxer", ophim "Lamda".
//
// Backends are tried in order; the first whose playlist answers wins.
// DopDop source addon. Hosts and keys live in index.json, not here.

let UA, dnsFetch, PRO, FUN;

export function setup(rt, config) {
  ({ UA, dnsFetch } = rt);
  PRO = config.pro;
  FUN = config.fun;
}

const subtle = () => globalThis.crypto.subtle;
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const hex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
const qName = (h, w = 0) => (h = Math.max(h, Math.round(w * 9 / 16)), h >= 2000 ? "2160p" : h >= 1400 ? "1440p" : h >= 1000 ? "1080p" : h >= 650 ? "720p" : h >= 450 ? "480p" : `${h}p`);

async function gcm(keyBytes, payload) {
  const key = await subtle().importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const b = unb64(payload);
  return new TextDecoder().decode(await subtle().decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, key, b.slice(12)));
}

export const decryptProLink = (link, keyHex = PRO.key) => gcm(hex(keyHex), link);

export async function decryptFun(body, secret = FUN.secret) {
  if (!(body && body.v === 2 && body.d)) return body;
  const k = new Uint8Array(await subtle().digest("SHA-256", new TextEncoder().encode(`${body.n}|${secret}`)));
  const t = await gcm(k, body.d);
  try { return JSON.parse(t); } catch { return t; }
}

const path = (req) => (req.type === "tv" ? `tv/${req.id}/${req.season || 1}/${req.episode || 1}` : `movie/${req.id}`);
const nonce = () => { const b = new Uint8Array(16); globalThis.crypto.getRandomValues(b); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };

// Turn a playable master/media playlist into per-quality /api/hls entries.
export function qualities(url, text, referer, label) {
  const hls = (pick) => {
    const p = new URLSearchParams({ url });
    if (referer) p.set("referer", referer);
    if (pick) p.set("pick", String(pick));
    return `/api/hls?${p}`;
  };
  const out = [];
  const seen = new Set();
  const variants = [...text.matchAll(/#EXT-X-STREAM-INF:[^\n]*RESOLUTION=(\d+)x(\d+)/g)]
    .map((m) => ({ w: +m[1], h: +m[2] }))
    .sort((a, b) => b.h - a.h);
  for (const v of variants) {
    const q = qName(v.h, v.w);
    if (seen.has(q)) continue;
    seen.add(q);
    out.push({ quality: q, type: "hls", url: hls(v.h) });
  }
  out.push({ quality: variants.length ? "auto" : (/^\d+p$/.test(label || "") ? label : "auto"), type: "hls", url: hls() });
  return out;
}

async function playlist(url, referer) {
  const r = await dnsFetch(url, { headers: { "User-Agent": UA, Referer: referer }, signal: AbortSignal.timeout(12000) });
  const text = await r.text();
  if (!r.ok || !text.trimStart().startsWith("#EXTM3U")) throw new Error(`playlist HTTP ${r.status}`);
  return text;
}

async function proStream(req, key) {
  const p = path(req);
  const q = key && key !== "vidly" ? `?source=${encodeURIComponent(key)}` : "";
  const r = await dnsFetch(`${PRO.base}/api/stream/v1/${p}${q}`, {
    headers: { "User-Agent": UA, "x-player-key": PRO.playerKey, Referer: `${PRO.base}/${p}` },
    signal: AbortSignal.timeout(15000),
  });
  const j = JSON.parse(await r.text().catch(() => "null") || "null");
  const s = j?.sources?.[0];
  if (!r.ok || !j?.result || !s) throw new Error(j?.message || `HTTP ${r.status}`);
  const url = s.link ? await decryptProLink(s.link) : s.url;
  if (!url || /dash-mpd|\.mpd(\?|$)/.test(url)) throw new Error("DASH only");
  const subtitles = (s.tracks || []).filter((t) => t?.file).map((t) => ({ url: t.file, lang: t.label || "und", label: t.label || "Sub" }));
  return { url, referer: `${PRO.base}/`, subtitles };
}

async function funStream(req, backend) {
  const kind = req.type === "tv" ? "tv" : "movie";
  const tail = req.type === "tv" ? `${req.id}/${req.season || 1}/${req.episode || 1}` : `${req.id}`;
  const r = await dnsFetch(`${FUN.api}/${backend}/${kind}/${tail}?_n=${nonce()}`, {
    headers: { "User-Agent": UA, Referer: `${FUN.site}/`, Origin: FUN.site },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const d = await decryptFun(JSON.parse(await r.text()));
  const list = Array.isArray(d?.streams) ? d.streams : d?.url ? [d] : [];
  const pick = list.find((x) => x?.url && x.type !== "mp4" && !/\.(mkv|mp4)(\?|$)/i.test(x.url));
  if (!pick) throw new Error("no HLS stream");
  const subtitles = (d.subtitles || []).filter((t) => t?.url || t?.file).map((t) => ({ url: t.url || t.file, lang: t.lang || t.language || t.label || "und", label: t.label || t.lang || "Sub" }));
  return { url: pick.url, referer: `${FUN.site}/`, label: pick.quality, subtitles };
}

export async function resolve(req, ctx = {}) {
  const params = ctx.params || {};
  const site = params.site === "fun" ? "fun" : "pro";
  const order = params.servers || (site === "pro" ? PRO.servers : FUN.servers);
  let lastErr;
  for (const key of order) {
    try {
      const s = site === "pro" ? await proStream(req, key) : await funStream(req, key);
      const text = await playlist(s.url, s.referer);
      return { verified: true, cdn: new URL(s.url).hostname, qualities: qualities(s.url, text, s.referer, s.label), subtitles: s.subtitles };
    } catch (e) {
      lastErr = e;
      console.log(`  vidnest ${site} ${key}: ${String(e?.message || e).slice(0, 80)}`);
    }
  }
  throw new Error(`VidNest: ${lastErr?.message || "no servers"}`);
}

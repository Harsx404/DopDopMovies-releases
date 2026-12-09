// KissKH — Asian dramas (Korean, Chinese, Thai, Japanese) with many subtitle languages.
//
// DopDop source addon. Loaded by src/lib/source-pack.mjs: setup() runs once with the app
// runtime and this module's config from index.json; resolve() runs per play. Hosts live in
// index.json.
//
// The site has a JSON API: search by title → drama (episode list) → episode (HLS playlist)
// and subtitles. The episode and subtitle calls need a `kkey` the site's player makes: an
// AES-128-CBC encryption of a "|"-joined string with a fixed key and IV, rebuilt here. No
// site scripts are executed.

import crypto from "node:crypto";

let UA, dnsFetch, cachedFetch, BASES, APP;

export function setup(rt, config) {
  ({ UA, dnsFetch, cachedFetch } = rt);
  BASES = (config.bases?.length ? config.bases : ["https://kisskh.do", "https://kisskh.ovh", "https://kisskh.co"]).map((b) => b.replace(/\/+$/, ""));
  // Values the site's player sends; a site update can change them without a new module.
  APP = {
    ver: config.appVer || "2.8.10",
    platform: config.platformVer || 4830201,
    name: config.appName || "kisskh",
    videoGuid: config.videoGuid || "62f176f3bb1b5b8e70e39932ad34a0c7",
    subGuid: config.subGuid || "VgV52sWhwvBSf8BsM3BRY9weWiiCbtGp",
    key: config.key || "4f6bdaa39e2f8cb07f5e722d9edef314",
    iv: config.iv || "01504af356e619cf2e42bba68c3f70f9",
  };
}

// --- kkey ---
function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h << 5) - h + s.charCodeAt(i);
  return h;
}

export function kkey(id, guid, app = APP) {
  const n = app.name;
  const parts = ["", id, null, "mg3c3b04ba", app.ver, guid, app.platform, n.slice(0, 48), n.toLowerCase().slice(0, 48), n.slice(0, 48), n, n, n, "00", ""];
  parts.splice(1, 0, hash(parts.join("|")));
  const c = crypto.createCipheriv("aes-128-cbc", Buffer.from(app.key, "hex"), Buffer.from(app.iv, "hex"));
  return Buffer.concat([c.update(parts.join("|"), "latin1"), c.final()]).toString("hex").toUpperCase();
}

// --- API ---
// One request at a time per call path is plenty; a 429 pauses the host for a minute and the
// next mirror is used meanwhile.
const pausedUntil = new Map();
async function api(path) {
  let last;
  for (const base of BASES) {
    if ((pausedUntil.get(base) ?? 0) > Date.now()) continue;
    try {
      const r = await dnsFetch(base + path, {
        headers: { "User-Agent": UA, Referer: `${base}/`, Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 429) { pausedUntil.set(base, Date.now() + 60_000); throw new Error("HTTP 429"); }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return { data: JSON.parse(await r.text()), base };
    } catch (e) { last = e; }
  }
  throw new Error(`KissKH: ${last?.message || "all mirrors are resting after too many requests"}`);
}

const cached = (key, ttl, fn) => (cachedFetch ? cachedFetch(key, ttl, fn) : fn());

const norm = (s) => String(s || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

/** The drama names a search result goes by: "Main - Alt - Alt" lists several. */
const names = (title) => String(title || "").split(/\s+-\s+/).map(norm).filter(Boolean);

/** A search hit's season: "Title Season 2", "Title 2", "Title: Season 2". */
function seasonOf(name, wanted) {
  if (name === wanted) return 1;
  if (!name.startsWith(wanted + " ")) return null;
  const rest = name.slice(wanted.length + 1);
  const m = rest.match(/^(?:season\s*)?(\d{1,2})$/) || rest.match(/^season\s*(\d{1,2})\b/);
  if (m) return Number(m[1]);
  if (/^\d{4}$/.test(rest)) return 1; // "With You (2020)" style year tag
  return null;
}

export function pickDrama(hits, title, season = 1, year) {
  const wanted = norm(title);
  const scored = [];
  for (const h of hits || []) {
    for (const n of names(h.title)) {
      const s = seasonOf(n, wanted);
      if (s !== season) continue;
      let score = 10;
      if (n === wanted) score += 5;
      if (year && new RegExp(`\\b${year}\\b`).test(h.title)) score += 3;
      scored.push({ h, score });
      break;
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.h || null;
}

async function findDrama(title, season, year) {
  const hits = await cached(`kisskh:search:${norm(title)}`, 6 * 3600_000, async () => (await api(`/api/DramaList/Search?q=${encodeURIComponent(title)}&type=0`)).data);
  return pickDrama(hits, title, season, year);
}

const drama = (id) => cached(`kisskh:drama:${id}`, 30 * 60_000, async () => (await api(`/api/DramaList/Drama/${id}?isq=false`)).data);

const proxied = (url, extra = {}) => `/api/hls?${new URLSearchParams({ url, ...extra })}`;

export async function resolve(req) {
  const title = req.title || req.q;
  if (!title) throw new Error("KissKH: needs a title");
  const season = req.type === "tv" ? Number(req.season) || 1 : 1;
  const number = req.type === "tv" ? Number(req.episode) || 1 : 1;

  const hit = await findDrama(title, season, req.year);
  if (!hit) throw new Error(`KissKH: "${title}"${season > 1 ? ` season ${season}` : ""} not found`);
  const info = await drama(hit.id);
  const ep = (info.episodes || []).find((e) => Number(e.number) === number);
  if (!ep) throw new Error(`KissKH: episode ${number} not out yet`);

  const [video, subs] = await Promise.all([
    api(`/api/DramaList/Episode/${ep.id}.png?err=false&ts=null&time=null&kkey=${kkey(ep.id, APP.videoGuid)}`),
    api(`/api/Sub/${ep.id}?kkey=${kkey(ep.id, APP.subGuid)}`).catch(() => ({ data: [] })),
  ]);
  const url = video.data?.Video;
  if (!/^https?:\/\//.test(url || "")) throw new Error("KissKH: no stream for this episode");
  const referer = `${video.base}/`;

  // Some subtitle files are served encrypted (.txt/.txt1); only plain SRT/VTT are offered.
  const subtitles = (Array.isArray(subs.data) ? subs.data : [])
    .filter((s) => /^https?:\/\/.+\.(srt|vtt)(\?|$)/i.test(s?.src || ""))
    .sort((a, b) => Number(!!b.default) - Number(!!a.default))
    .map((s) => ({ url: proxied(s.src, { referer }), lang: s.land || "und", label: s.label || s.land || "Subtitles", type: /\.vtt/i.test(s.src) ? "vtt" : "srt" }));

  return {
    provider: "kisskh",
    cdn: new URL(url).hostname,
    verified: true,
    qualities: [{ quality: "auto", type: /\.mp4(\?|$)/i.test(url) ? "mp4" : "hls", url: proxied(url, { referer }) }],
    subtitles,
    title: info.title,
    episode: number,
  };
}

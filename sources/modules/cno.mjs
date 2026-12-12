// Cno.to — own HLS vault ("Server 21" family) first, vidfast/cinesrc embeds
// captured through the desktop app's bridge window when a title has no own
// stream yet (fresh releases).
//
// DopDop source addon. Loaded by src/lib/source-pack.mjs: setup() runs once
// with the app runtime and this module's config from index.json; resolve()
// runs per play. Hosts and endpoints live in index.json, not here.

let UA, dnsFetch, dnsFetchStream, resolveUrl, captureStream, CNO_BASE;

export function setup(rt, config) {
  ({ UA, dnsFetch, dnsFetchStream, resolveUrl, captureStream } = rt);
  CNO_BASE = config.base;
}

const API_HEADERS = () => ({ "User-Agent": UA, Accept: "application/json", Referer: `${CNO_BASE}/` });

// --- Stream gate ---
// /api/s/<family>/ URLs only answer with a g= token from /api/s/21/pass.js —
// an obfuscated script the server generates per request. It reads a fixed
// browser profile (typeof userAgent, documentElement.nodeType, a video
// element's tagName, ...) and calls window[callback] with the token, so a
// stub window decodes it without a browser. Token shape and expiry handling
// mirror the site's own loader: base36 expiry in the first segment, refresh
// when under an hour remains.
const GATE_RE = /^[0-9a-z]{6,8}\.[\w-]{12}\.[\w-]{16}$/;
let gate = { token: "", ends: 0 };

function runGateScript(js, cbName) {
  const win = {
    document: {
      nodeType: 9,
      documentElement: { nodeName: "HTML", nodeType: 1 },
      createElement: (tag) => ({ childNodes: { length: 0 }, nodeType: 1, tagName: String(tag).toUpperCase(), canPlayType: function () { return ""; } }),
      head: { appendChild() {} },
    },
    navigator: { userAgent: UA },
    setTimeout: function () {}, clearTimeout: function () {},
  };
  win.self = win;
  let token = "";
  win[cbName] = (t) => { token = typeof t === "string" ? t : ""; };
  new Function("window", js)(win);
  return token;
}

async function gateToken() {
  if (gate.token && gate.ends - Date.now() > 3600e3) return gate.token;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cb = `__p${Math.random().toString(36).slice(2, 12)}`;
    const r = await dnsFetch(`${CNO_BASE}/api/s/21/pass.js?c=${cb}&_=${Date.now().toString(36)}`, {
      headers: API_HEADERS(), signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) continue;
    const token = runGateScript(await r.text(), cb);
    if (!GATE_RE.test(token)) continue;
    gate = { token, ends: parseInt(token.split(".")[0], 36) * 1000 };
    return token;
  }
  throw new Error("Cno: stream gate refused");
}

// --- Playlist handling ---
// Label by the larger of height and width/(16/9): wide films (1920x800) are 1080p, not 720p.
const qName = (h, w = 0) => (h = Math.max(h, Math.round(w * 9 / 16)), h >= 2000 ? "2160p" : h >= 1400 ? "1440p" : h >= 1000 ? "1080p" : h >= 650 ? "720p" : h >= 450 ? "480p" : h >= 300 ? "360p" : `${h}p`);

function masterVariants(text) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const res = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
    const bw = lines[i].match(/BANDWIDTH=(\d+)/);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
    if (j < lines.length && res) variants.push({ w: parseInt(res[1], 10), h: parseInt(res[2], 10), bw: bw ? parseInt(bw[1], 10) : 0 });
  }
  return variants.sort((a, b) => b.h - a.h || b.bw - a.bw);
}

// A stream counts as playable when its playlist answers with a real media
// playlist and the first segment delivers bytes.
async function playable(url, referer) {
  const headers = { "User-Agent": UA, ...(referer ? { Referer: referer } : {}) };
  let mediaUrl = url, text = "";
  for (let depth = 0; depth < 3; depth++) {
    const r = await dnsFetch(mediaUrl, { headers, signal: AbortSignal.timeout(12000) });
    text = await r.text();
    if (!r.ok || !text.trimStart().startsWith("#EXTM3U")) throw new Error(`invalid playlist (HTTP ${r.status})`);
    if (!text.includes("#EXT-X-STREAM-INF")) break;
    const next = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#"));
    if (!next) throw new Error("empty master playlist");
    mediaUrl = resolveUrl(mediaUrl, next);
  }
  const first = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#"));
  const init = text.match(/#EXT-X-MAP:.*?URI="([^"]+)"/)?.[1];
  for (const target of [init, first].filter(Boolean)) {
    const abs = resolveUrl(mediaUrl, target);
    const options = { headers: { ...headers, Range: "bytes=0-1023" }, signal: AbortSignal.timeout(12000) };
    if (dnsFetchStream) {
      const r = await dnsFetchStream(abs, options);
      try {
        if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`segment HTTP ${r.statusCode}`);
        let ok = false;
        for await (const chunk of r.stream) { if (chunk.length) { ok = true; break; } }
        if (!ok) throw new Error("empty segment");
      } finally { r.stream.destroy(); }
    } else {
      const r = await dnsFetch(abs, options);
      if (!r.ok) throw new Error(`segment HTTP ${r.status}`);
    }
  }
  return mediaUrl;
}

// Playlists and segments route through /api/hls: the vault only serves
// requests whose Origin is cno.to (or absent), and the embed CDNs want their
// own referer — the proxy derives both from this param.
function proxyUrl(url, referer, pick) {
  const params = new URLSearchParams({ url });
  if (referer) params.set("referer", referer);
  if (pick) params.set("pick", String(pick));
  return `/api/hls?${params}`;
}

function qualitiesFromMaster(masterUrl, masterText, referer) {
  const qualities = [];
  const seen = new Set();
  const add = (quality, pick) => {
    if (seen.has(quality)) return;
    seen.add(quality);
    qualities.push({ quality, url: proxyUrl(masterUrl, referer, pick), cdn: new URL(masterUrl).hostname });
  };
  if (masterText.includes("#EXT-X-STREAM-INF")) {
    for (const v of masterVariants(masterText)) add(qName(v.h, v.w), v.h);
    add("auto");
  } else {
    add("auto");
  }
  return qualities;
}

// cno.to proxies OpenSubtitles: a ranked file list per title, files converted
// to VTT on fetch. The file route is slow (upstream fetch + convert), so the
// list is capped to the two highest-ranked files per language.
async function subtitles(type, id, season, episode) {
  try {
    const base = type === "tv" ? `tv/${id}/${season || 1}/${episode || 1}` : `movie/${id}`;
    const r = await dnsFetch(`${CNO_BASE}/api/subs/list/${base}`, { headers: API_HEADERS(), signal: AbortSignal.timeout(10000) });
    if (!r.ok) return [];
    const files = JSON.parse(await r.text()).files;
    if (!Array.isArray(files)) return [];
    const perLang = new Map();
    const out = [];
    for (const f of files) {
      if (!f?.id) continue;
      const n = perLang.get(f.lang) || 0;
      if (n >= 2 || out.length >= 24) continue;
      perLang.set(f.lang, n + 1);
      out.push({
        url: proxyUrl(`${CNO_BASE}/api/subs/file/${base}/${f.id}.vtt`, `${CNO_BASE}/`),
        lang: f.lang || "und",
        label: f.release ? `${f.label} · ${f.release}` : f.label || f.lang || "Subtitles",
      });
    }
    return out;
  } catch { return []; }
}

async function resolveCno(type, id, season, episode) {
  const apiPath = type === "tv" ? `/api/tv/${id}/episode/${season || 1}/${episode || 1}` : `/api/movie/${id}`;
  const r = await dnsFetch(CNO_BASE + apiPath, { headers: API_HEADERS(), signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`Cno: HTTP ${r.status}`);
  const data = JSON.parse(await r.text());
  const sources = Array.isArray(data.sources) ? data.sources : [];
  if (!sources.length) throw new Error("Cno: no sources for this title");

  // Own vault stream ("Server 21" family) — plain HLS once the gate token is on.
  const own = sources.find((s) => s.kind === "hls" && s.own && /^\/api\/s\/\d+\//.test(s.url || ""));
  if (own) {
    const g = await gateToken();
    const sep = own.url.includes("?") ? "&" : "?";
    const pr = await dnsFetch(`${CNO_BASE}${own.url}${sep}g=${g}`, {
      headers: { "User-Agent": UA, Accept: "*/*", Referer: `${CNO_BASE}/` }, signal: AbortSignal.timeout(12000),
    });
    const text = await pr.text();
    if (!pr.ok || !text.trimStart().startsWith("#EXTM3U")) throw new Error(`Cno vault: HTTP ${pr.status}`);
    // The master names absolute vault URLs; verify the best rendition plays.
    const best = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#"));
    const mediaUrl = best ? resolveUrl(`${CNO_BASE}${own.url}`, best) : `${CNO_BASE}${own.url}`;
    await playable(mediaUrl, `${CNO_BASE}/`);
    return {
      cdn: new URL(mediaUrl).hostname,
      qualities: qualitiesFromMaster(`${CNO_BASE}${own.url}${sep}g=${g}`, text, `${CNO_BASE}/`),
      verified: true,
      subtitles: await subtitles(type, id, season, episode),
      provider: "cno",
    };
  }

  // No own stream yet (fresh releases) — run the site's embed (vidfast first)
  // in the desktop app's capture window and take the playlist it requests.
  const embed = sources.find((s) => s.kind === "embed" && /vidfast\./.test(s.url || ""))
    || sources.find((s) => s.kind === "embed" && s.url);
  if (!embed) throw new Error("Cno: no playable source on this title");
  if (!captureStream) throw new Error("Cno: this title needs the DopDop desktop app");
  const watchPage = type === "tv" ? `${CNO_BASE}/watch/show/${id}/${season || 1}/${episode || 1}` : `${CNO_BASE}/watch/${id}`;
  const captured = await captureStream(embed.url, watchPage);
  if (!captured?.url) throw new Error("Cno: no stream appeared in the player");
  const embedReferer = (() => { try { return new URL(captured.referer || embed.url).origin + "/"; } catch { return undefined; } })();
  const cr = await dnsFetch(captured.url, { headers: { "User-Agent": UA, ...(embedReferer ? { Referer: embedReferer } : {}) }, signal: AbortSignal.timeout(12000) });
  const masterText = await cr.text();
  if (!cr.ok || !masterText.trimStart().startsWith("#EXTM3U")) throw new Error(`Cno embed: HTTP ${cr.status}`);
  await playable(captured.url, embedReferer);
  return {
    cdn: new URL(captured.url).hostname,
    qualities: qualitiesFromMaster(captured.url, masterText, embedReferer),
    verified: true,
    subtitles: await subtitles(type, id, season, episode),
    provider: "cno-embed",
  };
}

export async function resolve(req) {
  return resolveCno(req.type, req.id, req.season, req.episode);
}

// Exported for tests.
export { runGateScript, masterVariants, GATE_RE };

// Videasy / Vidy (Miami, Boise, Chicago, Phoenix, Austin, Vyse) — encrypted-HLS city endpoints, with VidZen as fallback.
//
// DopDop source addon. Loaded by src/lib/source-pack.mjs: setup() runs once
// with the app runtime and this module's config from index.json; resolve()
// runs per play. Hosts and endpoints live in index.json, not here.

let UA, dnsFetch, dnsFetchStream, plainFetch, getHeadersForHost, resolveUrl, VIDEASY_APIS, VIDEASY_ENDPOINTS, VIDEASY_CITIES, VIDZEN_API, VIDZEN_REFERER, VIDZEN_SERVERS;

const ACCEPT_LANG = "en-US,en;q=0.9";

export function setup(rt, config) {
  ({ UA, dnsFetch, dnsFetchStream, getHeadersForHost, resolveUrl } = rt);
  plainFetch = rt.fetch;
  // apis: tried in order. "city" = /<city>/sources (current vidy.st backend),
  // "legacy" = <endpoint>/sources-with-title (old speedracelight backend).
  VIDEASY_APIS = config.apis;
  VIDEASY_ENDPOINTS = { legacy: config.legacyEndpoints || {} };
  // City order per source: cities behind a dead CDN fail the playback check
  // and fall through to the next, like the official player's server list.
  VIDEASY_CITIES = config.cities;
  VIDZEN_API = config.vidzen.api;
  VIDZEN_REFERER = config.vidzen.referer;
  VIDZEN_SERVERS = config.vidzen.servers || ["hyperion", "polaris", "callisto", "orion", "ceres", "mars"];
}

// A stream counts as playing when its first segment answers. Only the first kilobyte is read:
// a whole segment is megabytes, and the check was waiting for all of it.
async function firstBytes(url, headers) {
  const options = { headers: { ...headers, Range: "bytes=0-1023" } };
  if (dnsFetchStream) {
    const r = await dnsFetchStream(url, options).catch(() => null);
    if (r) {
      try {
        if (r.statusCode >= 200 && r.statusCode < 300) {
          for await (const chunk of r.stream) if (chunk.length) return true;
        }
      } finally { r.stream.destroy(); }
    }
  } else {
    const r = await dnsFetch(url, options).catch(() => null);
    if (r?.ok) return true;
  }
  // CDN edges differ by route: one answers 403 over DoH while the ISP-resolved
  // edge serves the same request (and the other way round on another day).
  if (!plainFetch) return false;
  const r = await plainFetch(url, { ...options, signal: AbortSignal.timeout(10000) }).catch(() => null);
  try { return !!r?.ok; } finally { r?.body?.cancel?.().catch?.(() => {}); }
}

// Playlist fetch over DoH, then the ordinary route when DoH is refused.
async function fetchEither(url, init) {
  const r = await dnsFetch(url, init).catch((e) => { if (!plainFetch) throw e; return null; });
  if (r?.ok || !plainFetch) return r;
  const p = await plainFetch(url, { ...init, signal: AbortSignal.timeout(10000) }).catch(() => null);
  return p?.ok ? p : r || p;
}

// --- Videasy decryption functions ---
const Hl = [1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580];

const _f = [1732584193,4023233417,2562383102,271733878];

const Js = 61, Sf = 8, ms = 2654435769, Ys = [109,118,109,49];

function ci(l){l>>>=0;l^=l>>>16;l=Math.imul(l,2246822507)>>>0;l^=l>>>13;l=Math.imul(l,3266489909)>>>0;l^=l>>>16;return l>>>0;}

function ps(l,o){l>>>=0;o&=31;if(o===0)return l>>>0;return((l<<o)|(l>>>(32-o)))>>>0;}

function bf(l){return(l*(l+1)&1)===0;}

function If(l){return(l*(l+1)&1)===1;}

function Af(l){let o=_f[0]>>>0;for(let e=0;e<l.length;e++)o=ps((o^Math.imul(l.charCodeAt(e),Hl[e&15]))>>>0,5);return ci(o);}

function wf(l){const o=new Array(256);for(let i=0;i<256;i++)o[i]=i;let e=0;for(let i=0;i<256;i++){e=(e+o[i]+l.charCodeAt(i%l.length))&255;const r=o[i];o[i]=o[e];o[e]=r;}return o;}

function vf(l){let o=2166136261;for(let e=0;e<l.length;e++)o=Math.imul(o^l.charCodeAt(e),16777619)>>>0;return ci(o);}

function Nf(l,o,e){return(((l^o)>>>0)|((l&o&e)>>>0))>>>0;}

function Rf(l,o){if(If(l.length))return{S:wf(l),acc:Af(l)};const e=new Array(Js);let i=ci(vf(l)^ci((o>>>0)^ms))>>>0;for(let r=0;r<Sf;r++){if(bf(r)){const n=i%Js;i=ps((i+ms)>>>0,7+(r&7));e[n]=(i^ci(i))>>>0;i=ci((i+n)>>>0);}else{e[r]=Hl[r&15];}}return{S:e,acc:ci(i^2779096485)>>>0};}

function Cf(s,o){const e=s.S;let i=s.acc;const r=i%Js;const n=0-+(r in e);const u=e[r]>>>0;const d=Math.imul(ms,o+1)>>>0;let g=Nf(i,(u^d)>>>0,n);g=(ps((g+i)>>>0,r&31)^ps(i,Math.imul(r,7)&31))>>>0;i=ci((g+ms)>>>0);e[r]=i>>>0;s.acc=i;return i>>>0;}

function xf(l,o,e){const s=Rf(l,o);const r=new Uint8Array(e);let n=0;for(let u=0;u<e;){const d=Cf(s,n++);r[u++]=d&255;if(u<e)r[u++]=(d>>>8)&255;if(u<e)r[u++]=(d>>>16)&255;if(u<e)r[u++]=(d>>>24)&255;}return r;}

function Df(l){const o=l.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(l.length/4)*4,"=");const e=Buffer.from(o,"base64");const i=new Uint8Array(e.length);for(let r=0;r<e.length;r++)i[r]=e[r];return i;}

function Pf(l,o,e){const i=Df(l);const r=xf(o,e,i.length);for(let n=0;n<i.length;n++)i[n]^=r[n];for(let n=0;n<Ys.length;n++){if(i[n]!==Ys[n])throw new Error("decrypt failed");}return new TextDecoder("utf-8").decode(i.subarray(Ys.length));}

// VidZen — /api/sources returns tokenized master playlists (relative /api/stream/... paths)
// plus a sourcePool keyed by server name; pool entries carry their own subtitles.
// /api/sources needs a short-lived per-title token, which the embed page
// carries in its server-rendered props as "apiToken".
async function vidzenToken(pagePath) {
  const r = await dnsFetch(`${VIDZEN_API}/${pagePath}`, { headers: { "User-Agent": UA, Referer: VIDZEN_REFERER } });
  if (!r.ok) throw new Error(`VidZen page: HTTP ${r.status}`);
  const m = (await r.text()).match(/apiToken\\?"\s*:\s*\\?"([A-Za-z0-9._-]+)/);
  if (!m) throw new Error("VidZen: no token");
  return m[1];
}

async function vidzenStreams(base, server, token, referer) {
  const r = await dnsFetch(`${base}&server=${server}&token=${encodeURIComponent(token)}`, { headers: { "User-Agent": UA, Referer: referer } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = JSON.parse(await r.text());
  const pools = Object.values(data.sourcePool || {});
  const raw = [...(Array.isArray(data.sources) ? data.sources : []),
    ...pools.flatMap((p) => (p && Array.isArray(p.sources) ? p.sources : []))];
  const seen = new Set();
  const streams = [];
  for (const s of raw) {
    // The player can't play DASH (some servers hand out HEVC .mpd only).
    if (!s || !s.url || s.type === "dash") continue;
    const abs = s.url.startsWith("/") ? VIDZEN_API + s.url : s.url;
    if (!/^https?:\/\//.test(abs) || seen.has(abs)) continue;
    seen.add(abs);
    streams.push({ quality: s.quality || s.server || "auto", url: abs });
  }
  if (!streams.length) throw new Error(data.error || "no sources");

  // Playback check — manifest + first segment.
  const first = streams[0].url;
  const host = new URL(first).hostname;
  const sr = await dnsFetch(first, { headers: getHeadersForHost(host) });
  const st = await sr.text();
  let valid = st.includes("#EXTM3U");
  if (valid) {
    const segLine = st.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (segLine) {
      try {
        if (!(await firstBytes(resolveUrl(first, segLine), getHeadersForHost(host)))) valid = false;
      } catch { valid = false; }
    }
  }
  if (!valid) throw new Error(`stream failed playback check (CDN ${host})`);
  return { data, pools, streams, host };
}

// Servers race in parallel; the first in preference order that plays wins.
async function resolveVidZen(tmdbId, type, season, episode, servers = VIDZEN_SERVERS) {
  const pagePath = type === "tv" ? `tv/${tmdbId}/${season || 1}/${episode || 1}` : `movie/${tmdbId}`;
  const token = await vidzenToken(pagePath);
  let base = `${VIDZEN_API}/api/sources?type=${type}&id=${tmdbId}`;
  if (type === "tv") base += `&season=${season || 1}&episode=${episode || 1}`;
  const referer = `${VIDZEN_API}/${pagePath}`;
  const pending = servers.map((server) => Promise.race([
    vidzenStreams(base, server, token, referer),
    new Promise((_, rej) => setTimeout(() => rej(new Error("deadline")), servers.length === 1 ? 22000 : 15000)),
  ]).then((v) => ({ v }), (e) => { console.log(`  vidzen ${server}: ${String(e?.message || e).slice(0, 60)}`); return { e }; }));
  let found = null, lastErr = null;
  for (const p of pending) {
    const r = await p;
    if (r.v) { found = r.v; break; }
    lastErr = r.e;
  }
  if (!found) throw new Error(`VidZen: ${lastErr?.message || "no sources"}`);
  const { data, pools, streams, host } = found;

  const subtitles = [];
  for (const s of [...(data.subtitles || []), ...pools.flatMap((p) => (p && p.subtitles) || [])]) {
    const u = s && (s.url || s.file);
    if (u) subtitles.push({ url: u, lang: s.lang || s.language || s.label || "und", label: s.label || s.lang || "Sub" });
  }
  return {
    cdn: host,
    qualities: streams.map((s) => ({ quality: s.quality, url: s.url, cdn: new URL(s.url).hostname })),
    verified: true,
    subtitles,
    provider: "vidzen",
  };
}

// Videasy/Vidy encrypted-HLS API. The service rebranded vidking → videasy →
// vidy.st; the live backend is api.wecollege.net (speedracelight is dead).
// City endpoints differ by audio: miami/boise may carry 4K, delhi = Hindi,
// munich/berlin = German, paris = French, cancun = Spanish, rest = original.
async function resolveVideasy(provider, tmdbId, type, season, episode, hint = {}) {
  let lastErr = null;
  for (const base of VIDEASY_APIS) {
    try {
      return await resolveVideasyVia(base, provider, tmdbId, type, season, episode, hint);
    } catch (e) {
      lastErr = e;
      console.log(`  videasy ${provider} via ${base.api}: ${e.message.slice(0, 70)}`);
    }
  }
  throw lastErr;
}

// Videasy servers ask the same service, which limits how often it's asked. They share a
// title's seed for a little while, and after "too many requests" leave it alone for a few minutes
// instead of asking again on every play.
const SEED_TTL_MS = 2 * 60_000;
const LIMIT_PAUSE_MS = 5 * 60_000;
const seeds = new Map();
const limitedUntil = new Map();
const refusedUntil = new Map();
const REFUSED = "Videasy unavailable: the service is refusing this app";
async function seedFor(base, tmdbId, fresh = false) {
  if ((limitedUntil.get(base.api) ?? 0) > Date.now()) throw new Error("rate limited");
  if ((refusedUntil.get(base.api) ?? 0) > Date.now()) throw new Error(REFUSED);
  const key = `${base.api}|${tmdbId}`;
  const hit = seeds.get(key);
  if (!fresh && hit && Date.now() - hit.at < SEED_TTL_MS) return hit.seed;
  const pending = dnsFetch(`${base.api}/seed?mediaId=${tmdbId}`, {
    headers: {
      "User-Agent": UA, Referer: base.referer, Origin: base.origin,
      Accept: "application/json", "Accept-Language": ACCEPT_LANG,
    },
    // The seed has taken 11-40s on a bad day; past 15s give up and let the
    // fallback answer inside the player's budget.
    signal: AbortSignal.timeout(15000),
  }).then(async (r) => {
    if (r.status === 429) { limitedUntil.set(base.api, Date.now() + LIMIT_PAUSE_MS); throw new Error("rate limited"); }
    if (r.status === 403) { refusedUntil.set(base.api, Date.now() + LIMIT_PAUSE_MS); throw new Error(REFUSED); }
    const seed = JSON.parse(await r.text()).seed;
    if (!seed) throw new Error("no seed");
    return seed;
  });
  seeds.set(key, { at: Date.now(), seed: pending });
  pending.catch(() => { if (seeds.get(key)?.seed === pending) seeds.delete(key); });
  if (seeds.size > 300) seeds.delete(seeds.keys().next().value);
  return pending;
}

// Title details for the sources call. Every server asks for the same title at once, and the
// details host stalls when asked several times in parallel (seen: 40s timeouts), so one
// request per title is shared and kept. When it is slow the app's own title and year stand in.
const META_TTL_MS = 6 * 3600_000;
const metas = new Map();
function metaFor(base, type, tmdbId) {
  const key = `${base.db}|${type}|${tmdbId}`;
  const hit = metas.get(key);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.meta;
  const get = (path) => dnsFetch(`${base.db}/3/${type}/${tmdbId}${path}?api_key=test`, {
    headers: { "User-Agent": UA, Referer: base.referer, "Accept-Language": ACCEPT_LANG }, signal: AbortSignal.timeout(8000),
  }).then(async (r) => (r.ok ? JSON.parse(await r.text()) : null));
  // TV details carry no imdb_id; some cities (Austin) refuse a request without one.
  const meta = Promise.all([get(""), type === "tv" ? get("/external_ids").catch(() => null) : null])
    .then(([m, ext]) => (m && ext?.imdb_id && !m.imdb_id ? { ...m, imdb_id: ext.imdb_id } : m));
  metas.set(key, { at: Date.now(), meta });
  meta.then((m) => { if (!m) metas.delete(key); }, () => metas.delete(key));
  if (metas.size > 300) metas.delete(metas.keys().next().value);
  return meta;
}

async function resolveVideasyVia(base, provider, tmdbId, type, season, episode, hint = {}) {
  const endpoints = base.fmt === "city"
    ? (VIDEASY_CITIES[provider] || ["miami", "boise"]).map((c) => `${c}/sources`)
    : [VIDEASY_ENDPOINTS.legacy[provider] || "cdn/sources-with-title"];

  // Title details and the seed don't depend on each other: ask for both at once.
  const [meta, firstSeed] = await Promise.all([
    metaFor(base, type, tmdbId).catch(() => null),
    seedFor(base, tmdbId),
  ]);
  let title = hint.title || "Unknown", year = hint.year ? String(hint.year) : "2000", imdbId = "", totalSeasons = "";
  if (meta) {
    title = meta.title || meta.name || title;
    year = (meta.release_date || meta.first_air_date || year).slice(0, 4);
    imdbId = meta.imdb_id || "";
    totalSeasons = meta.number_of_seasons ? String(meta.number_of_seasons) : "";
  }

  let seed = firstSeed;

  // The official client encodeURIComponent()s the title before handing it to
  // the params serializer — it goes out double-encoded on the wire.
  const params = new URLSearchParams({
    title: encodeURIComponent(title), mediaType: type, year,
    episodeId: String(episode || 1), seasonId: String(season || 1),
    tmdbId: String(tmdbId), imdbId, enc: "2", seed,
  });
  if (totalSeasons) params.set("totalSeasons", totalSeasons);

  // One city per server now (no race to lose), so it can take a little longer.
  const CITY_DEADLINE_MS = endpoints.length === 1 ? 20000 : 12000;
  const tryCity = async (endpoint) => {
    const p = new URLSearchParams(params);
    const srcHeaders = {
      "User-Agent": UA, Referer: base.referer, Origin: base.origin,
      Accept: "*/*", "Accept-Language": ACCEPT_LANG,
    };
    let r = await dnsFetch(`${base.api}/${endpoint}?${p}`, { headers: srcHeaders });
    let text = await r.text();

    // Retry with fresh seed on 401/500
    if (r.status === 401 || r.status === 500) {
      p.set("seed", await seedFor(base, tmdbId, true));
      r = await dnsFetch(`${base.api}/${endpoint}?${p}`, { headers: srcHeaders });
      text = await r.text();
    }

    if (r.status === 429) limitedUntil.set(base.api, Date.now() + LIMIT_PAUSE_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status} — ${text.slice(0, 80)}`);

    const data = JSON.parse(Pf(text, p.get("seed"), parseInt(tmdbId)));
    if (!data.sources || data.sources.length === 0) throw new Error("no sources");

    // Playback check: fetch the manifest and first segment so a CDN that
    // serves the playlist but 403s segments fails over to the next city.
    const first = data.sources[0].url;
    const firstHost = new URL(first).hostname;
    const streamHeaders = { "User-Agent": UA, Referer: base.referer, Origin: base.origin };
    try {
      const mr = await fetchEither(first, { headers: streamHeaders });
      const mText = await mr.text();
      const segLine = mText.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
      const segOk = !segLine || await firstBytes(resolveUrl(first, segLine), streamHeaders);
      if (!mText.includes("#EXTM3U") || !segOk) throw new Error("bad stream");
    } catch {
      throw new Error(`stream failed playback check (CDN ${firstHost})`);
    }

    return {
      cdn: firstHost,
      qualities: data.sources.map(s => ({
        quality: s.quality || "auto",
        url: s.url,
        cdn: new URL(s.url).hostname,
      })),
      verified: true,
      subtitles: data.subtitles,
      referer: base.referer,
      headers: { Referer: base.referer, Origin: base.origin },
      provider: `videasy-${endpoint.split("/")[0]}`,
    };
  };

  // All cities fire in parallel, but we await them in preference order — a dead
  // first-choice city caps at CITY_DEADLINE_MS while later ones are already done.
  const pending = endpoints.map((endpoint) =>
    Promise.race([
      tryCity(endpoint),
      new Promise((_, rej) => setTimeout(() => rej(new Error("deadline")), CITY_DEADLINE_MS)),
    ]).then(
      (v) => { console.log(`  videasy ${provider} ${endpoint}: ok`); return { v }; },
      (e) => { console.log(`  videasy ${provider} ${endpoint}: ${String(e && e.message || e).slice(0, 70)}`); return { e }; },
    )
  );
  let lastErr = null;
  for (const p of pending) {
    const r = await p;
    if (r.v) return r.v;
    lastErr = r.e;
  }
  throw lastErr || new Error("Videasy: no sources");
}

export async function resolve(req, { source, params }) {
  const { id, type, season, episode } = req;
  if (params.only === "vidzen") return resolveVidZen(id, type, season, episode, params.server ? [params.server] : VIDZEN_SERVERS);
  const viaVideasy = resolveVideasy(source, id, type, season, episode, { title: req.title, year: req.year });
  if (params.fallback !== "vidzen") return viaVideasy;
  return viaVideasy.catch((e) => {
    console.log("  videasy upstream down, vidzen fallback:", e.message.slice(0, 60));
    return resolveVidZen(id, type, season, episode);
  });
}

// VidZen alone, for sources that fall back to another module.
export { resolveVidZen };

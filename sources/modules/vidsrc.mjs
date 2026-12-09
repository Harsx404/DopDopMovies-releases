// VidSrc — embed player URL from vsembed's lookup API.
//
// DopDop source addon. Loaded by src/lib/source-pack.mjs: setup() runs once
// with the app runtime and this module's config from index.json; resolve()
// runs per play. Hosts and endpoints live in index.json, not here.

let UA, dnsFetch, VIDSRC_APIS, VIDSRC_API_REFERER;

export function setup(rt, config) {
  ({ UA, dnsFetch } = rt);
  // `apis` lists mirrors in order; `api` is the older single-host form.
  VIDSRC_APIS = (config.apis?.length ? config.apis : [config.api]).filter(Boolean).map((a) => a.replace(/\/+$/, ""));
  VIDSRC_API_REFERER = config.apiReferer;
}

async function lookup(api, tmdbId, type, season, episode) {
  let url = `${api}/vs_src.php?type=${type}&id=${tmdbId}`;
  if (type === "tv") url += `&s=${season}&e=${episode}`;
  // The lookup stalls on roughly one call in three; a second try answers fast.
  const get = () => Promise.race([
    dnsFetch(url, { headers: { "User-Agent": UA, Referer: VIDSRC_API_REFERER } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("VidSrc: timed out")), 8000)),
  ]);
  const r = await get().catch(get);
  if (!r.ok) throw new Error(`VidSrc: HTTP ${r.status}`);
  const data = JSON.parse(await r.text());
  if (!data.src) throw new Error("VidSrc: no src in response");
  return data.src;
}

async function resolveVidSrc(tmdbId, type, season, episode) {
  let last;
  for (const api of VIDSRC_APIS) {
    try {
      const src = await lookup(api, tmdbId, type, season, episode);
      // The embed URL is an iframe player — return it for iframe display
      return {
        cdn: new URL(src).hostname,
        qualities: [{ quality: "embed", url: src }],
        verified: true,
        isEmbed: true,
        // The player host rotates; it only serves pages referred by the host that handed it out.
        referer: `${api}/`,
      };
    } catch (e) {
      last = e;
    }
  }
  throw last || new Error("VidSrc: no API host");
}

export async function resolve(req) {
  return resolveVidSrc(req.id, req.type, req.season, req.episode);
}

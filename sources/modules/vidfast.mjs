// VidFast — the embed cno.to and others use for titles they do not host
// (Indian web series, fresh releases). Its stream API is encrypted inside
// the player, so the desktop app's capture window plays the embed for a
// moment and reports the playlist it requests (same bridge as PirateXPlay).
//
// DopDop source addon. Hosts live in index.json, not here.

let UA, dnsFetch, plainFetch, captureStream, BASE;

export function setup(rt, config) {
  ({ UA, dnsFetch, captureStream } = rt);
  plainFetch = rt.fetch;
  BASE = config.base;
}

const qName = (h, w = 0) => (h = Math.max(h, Math.round(w * 9 / 16)), h >= 2000 ? "2160p" : h >= 1400 ? "1440p" : h >= 1000 ? "1080p" : h >= 650 ? "720p" : h >= 450 ? "480p" : `${h}p`);

export function embedUrl(req) {
  return req.type === "tv"
    ? `${BASE}/tv/${req.id}/${req.season || 1}/${req.episode || 1}?autoPlay=true`
    : `${BASE}/movie/${req.id}?autoPlay=true`;
}

export function qualities(masterUrl, text, referer) {
  const hls = (pick) => {
    const p = new URLSearchParams({ url: masterUrl });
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
  out.push({ quality: "auto", type: "hls", url: hls() });
  return out;
}

export async function resolve(req, { params = {} } = {}) {
  if (!captureStream) throw new Error("VidFast: needs the DopDop desktop app");
  const stream = await captureStream(embedUrl(req), `${BASE}/`, params.server ? { server: params.server } : undefined);
  if (!stream?.url) throw new Error("VidFast: no stream appeared in the player");
  const referer = (() => { try { return new URL(stream.referer || BASE).origin + "/"; } catch { return `${BASE}/`; } })();
  // The CDN wants the player's Origin. Its edges also differ by route (DoH vs the
  // ISP's DNS), so a refused answer is retried on the other route.
  const headers = { "User-Agent": UA, Referer: referer, Origin: new URL(referer).origin };
  let r = await dnsFetch(stream.url, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
  if ((!r || !r.ok) && plainFetch) r = await plainFetch(stream.url, { headers, signal: AbortSignal.timeout(12000) }).catch(() => r);
  if (!r) throw new Error("VidFast: playlist unreachable");
  const text = await r.text();
  if (!r.ok || !text.trimStart().startsWith("#EXTM3U")) throw new Error(`VidFast: playlist HTTP ${r.status}`);
  return { verified: true, cdn: new URL(stream.url).hostname, qualities: qualities(stream.url, text, referer), subtitles: [] };
}

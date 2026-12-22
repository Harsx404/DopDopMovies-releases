// Classic cartoons (SuperCartoons, ToonJet, Archive.org) — title-keyed, matched by episode title.
//
// DopDop source addon. Loaded by src/lib/source-pack.mjs: setup() runs once
// with the app runtime and this module's config from index.json; resolve()
// runs per play. Hosts and endpoints live in index.json, not here.

let UA, cachedFetch, dnsFetch, SUPERCARTOONS_BASE, TOONJET_BASE, ARCHIVE_BASE;

export function setup(rt, config) {
  ({ UA, cachedFetch, dnsFetch } = rt);
  SUPERCARTOONS_BASE = config.supercartoons;
  TOONJET_BASE = config.toonjet;
  ARCHIVE_BASE = config.archive;
}

// --- Cartoon providers (classic cartoons; keyed by title, not TMDB id) ---
// Word-overlap score between a query ("Tom and Jerry") and a candidate
// ("the-tom-and-jerry-cartoon-kit" slug or archive title). Returns 0..1.
function cartoonNorm(s) {
  return s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function cartoonScore(query, candidate) {
  // Whole-string squash first: some series names are concatenated without
  // camel boundaries ("TomandJerry" splits as "tomand"+"jerry"), which word
  // overlap can never match. "tom and jerry" is contained whole in the
  // squashed candidate — that is a strong signal. Short queries stay on word
  // matching alone: "tom" squashed would false-hit everything.
  const q0 = cartoonNorm(query), c0 = cartoonNorm(candidate);
  const sq = (s) => s.replace(/ /g, "");
  const q = sq(q0), c = sq(c0);
  if (q.length >= 5 && c.length >= 5) {
    if (c === q) return 1;
    if (c.includes(q)) return 0.99;
    if (q.includes(c)) return (0.95 * c.length) / q.length;
  }
  const qw = new Set(q0.split(" ").filter(Boolean));
  const cw = new Set(c0.split(" ").filter(Boolean));
  if (!qw.size || !cw.size) return 0;
  let hit = 0;
  for (const w of qw) if (cw.has(w)) hit++;
  // Recall drives the threshold; a small precision bonus breaks ties toward the
  // tightest title ("Doraemon" > "Doraemon Birthday Specials" — both have recall
  // 1 for a one-word query, so API order used to pick wrong).
  return hit / qw.size + (hit / cw.size) * 0.01;
}

// Try the episode title first (classic cartoon shorts map to episode names),
// then the series title; return the first playable result.
async function resolveCartoonByTitle(title, epTitle, find) {
  for (const q of [epTitle, title].filter(Boolean)) {
    try {
      const hit = await find(q);
      if (hit) return hit;
    } catch {}
  }
  throw new Error("no cartoon match");
}

// SuperCartoons (supercartoons.net) — static Astro site. Search runs client-side
// (Pagefind), so titles are matched against the slugs in /video-sitemap.xml and,
// for a series title, the series' own page (/serie/{slug}/). Cartoon pages carry
// a plain <video src="…mp4">.
let scIndex = null;
async function superCartoonsIndex(BASE) {
  if (scIndex && Date.now() - scIndex.at < 6 * 3600_000) return scIndex;
  const get = async (p) => {
    const r = await dnsFetch(BASE + p, { headers: { "User-Agent": UA, Referer: BASE + "/" }, signal: AbortSignal.timeout(15000) });
    return r.ok ? r.text() : "";
  };
  // /search/ (no query) shows only the site-wide "Most watched" strip, which every
  // series page also carries: those links are left out of a series' own list.
  const [sitemap, series, common] = await Promise.all([get("/video-sitemap.xml"), get("/serie/series/"), get("/search/")]);
  const cartoons = [...new Set(sitemap.match(/\/cartoon\/[a-z0-9-]+\//gi) || [])];
  const serie = [...new Set(series.match(/\/serie\/[a-z0-9-]+\//gi) || [])].filter((l) => l !== "/serie/series/");
  if (!cartoons.length) throw new Error("SuperCartoons: catalog unavailable");
  scIndex = { at: Date.now(), cartoons, serie, common: new Set(common.match(/\/cartoon\/[a-z0-9-]+\//gi) || []) };
  return scIndex;
}

async function superCartoonsFile(BASE, path) {
  const page = await dnsFetch(BASE + path, { headers: { "User-Agent": UA, Referer: BASE + "/" } });
  if (!page.ok) return null;
  const html = await page.text();
  const file = html.match(/<video[^>]+src="(https?:\/\/[^"]+\.mp4)"/i) || html.match(/file\s*:\s*"(https?:\/\/[^"]+\.mp4)"/i);
  return file ? file[1] : null;
}

async function resolveSuperCartoons(title, epTitle) {
  const BASE = SUPERCARTOONS_BASE;
  const { cartoons, serie, common } = await superCartoonsIndex(BASE);
  const best = (links, q, cut) => {
    const hit = links.map((l) => ({ l, s: cartoonScore(q, l.split("/")[2]) })).sort((a, b) => b.s - a.s)[0];
    return hit && hit.s >= cut ? hit.l : null;
  };
  const done = (url) => ({ cdn: new URL(url).hostname, qualities: [{ quality: "auto", url, type: "mp4", cdn: new URL(url).hostname }], verified: true });
  // An episode title names one short; a series title plays that series' first cartoon.
  if (epTitle) {
    const l = best(cartoons, epTitle, 0.75);
    const url = l && await superCartoonsFile(BASE, l);
    if (url) return done(url);
  }
  for (const q of [title, epTitle].filter(Boolean)) {
    const s = best(serie, q, 0.75);
    if (s) {
      const r = await dnsFetch(BASE + s, { headers: { "User-Agent": UA, Referer: BASE + "/" } });
      const eps = r.ok ? [...new Set((await r.text()).match(/\/cartoon\/[a-z0-9-]+\//gi) || [])].filter((l) => !common.has(l)) : [];
      for (const ep of eps.slice(0, 3)) {
        const url = await superCartoonsFile(BASE, ep);
        if (url) return done(url);
      }
    }
    const l = best(cartoons, q, 0.75);
    const url = l && await superCartoonsFile(BASE, l);
    if (url) return done(url);
  }
  throw new Error("no cartoon match");
}

// ToonJet (toonjet.com) — /cartoons/ lists series pages (/cartoons/{Series}/)
// which list episodes (/cartoon/{id}/{Series}/{Title}/). Episode pages now embed
// YouTube via a JS player config (initialVideoId); older ones embed archive.org.
async function resolveToonJet(title, epTitle) {
  const BASE = TOONJET_BASE;
  const idx = await cachedFetch("toonjet:index", 60 * 60_000, async () => {
    const r = await dnsFetch(`${BASE}/cartoons/`, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`ToonJet: HTTP ${r.status}`);
    return r.text();
  });
  // Featured episode links on the index are kept as candidates too.
  const candidates = [...new Set(idx.match(/\/cartoon\/\d+\/[A-Za-z0-9-]+\/[A-Za-z0-9-]+\//g) || [])]
    .map((l) => {
      const [, , series, ep] = l.split("/");
      return { l, label: `${series} ${ep}`, ep };
    });
  const seriesLinks = [...new Set(idx.match(/\/cartoons\/[A-Za-z0-9-]+\//g) || [])]
    .filter((l) => l !== "/cartoons/" && l !== "/cartoons/Classic/");
  const series = seriesLinks
    .map((l) => ({ l, s: cartoonScore(title, l.slice(9, -1)) }))
    .filter((x) => x.s >= 0.3)
    .sort((a, b) => b.s - a.s)
    .slice(0, 3);
  for (const s of series) {
    const page = await cachedFetch(`toonjet:series:${s.l}`, 6 * 3600_000, async () => {
      const r = await dnsFetch(BASE + s.l, { headers: { "User-Agent": UA } });
      if (!r.ok) throw new Error(`ToonJet series: HTTP ${r.status}`);
      return r.text();
    }).catch(() => "");
    for (const l of new Set(page.match(/\/cartoon\/\d+\/[A-Za-z0-9-]+\/[A-Za-z0-9-]+\//g) || [])) {
      const [, , ser, ep] = l.split("/");
      candidates.push({ l, label: `${ser} ${ep}`, ep });
    }
  }
  if (!candidates.length) throw new Error("ToonJet: empty index");
  return resolveCartoonByTitle(title, epTitle, async (q) => {
    const best = candidates
      .map((c) => ({ c, s: Math.max(cartoonScore(q, c.ep), cartoonScore(q, c.label)) }))
      .sort((a, b) => b.s - a.s)[0];
    if (!best || best.s < 0.34) return null;
    const page = await dnsFetch(BASE + best.c.l, { headers: { "User-Agent": UA } });
    if (!page.ok) return null;
    const html = await page.text();
    const yt = html.match(/initialVideoId:\s*'([A-Za-z0-9_-]{6,})'/);
    if (yt) {
      return {
        isEmbed: true,
        embedDirect: true,
        cdn: "youtube-nocookie.com",
        qualities: [{ quality: "auto", url: `https://www.youtube-nocookie.com/embed/${yt[1]}?autoplay=1&rel=0`, type: "embed", cdn: "youtube-nocookie.com" }],
        verified: true,
      };
    }
    const emb = html.match(/archive\.org\/embed\/([^/"?]+)\/([^"?]+)/);
    if (!emb) return null;
    const mp4 = `${ARCHIVE_BASE}/download/${emb[1]}/${encodeURIComponent(emb[2])}`;
    return {
      cdn: "archive.org",
      qualities: [{ quality: "auto", url: mp4, type: "mp4", cdn: "archive.org" }],
      verified: true,
    };
  });
}

// Archive.org — public-domain cartoons (Popeye, Looney Tunes, Superman, ...).
// advancedsearch API → metadata → /download/{id}/{file}.mp4.
async function resolveArchiveCartoon(title, epTitle) {
  return resolveCartoonByTitle(title, epTitle, async (q) => {
    const aq = `title:(${q}) AND mediatype:movies AND subject:(cartoon OR cartoons OR animation OR animated)`;
    const api = `${ARCHIVE_BASE}/advancedsearch.php?q=${encodeURIComponent(aq)}&fl[]=identifier&fl[]=title&fl[]=downloads&rows=10&sort[]=downloads desc&output=json`;
    const r = await dnsFetch(api, { headers: { "User-Agent": UA } });
    if (!r.ok) return null;
    const docs = JSON.parse(await r.text()).response?.docs || [];
    const best = docs
      .map((d) => ({ d, s: cartoonScore(q, d.title || "") }))
      .sort((a, b) => b.s - a.s || (b.d.downloads || 0) - (a.d.downloads || 0))[0];
    if (!best || best.s < 0.34) return null;
    const meta = await dnsFetch(`${ARCHIVE_BASE}/metadata/${best.d.identifier}`, { headers: { "User-Agent": UA } });
    if (!meta.ok) return null;
    const files = (JSON.parse(await meta.text()).files || []).filter((f) => /\.mp4$/i.test(f.name));
    if (!files.length) return null;
    const qualities = files
      .sort((a, b) => (+b.size || 0) - (+a.size || 0))
      .slice(0, 4)
      .map((f) => ({
        quality: f.height ? `${f.height}p` : `${Math.max(1, Math.round((+f.size || 0) / 1048576))}MB`,
        url: `${ARCHIVE_BASE}/download/${best.d.identifier}/${encodeURIComponent(f.name).replace(/%2F/g, "/")}`,
        type: "mp4",
        cdn: "archive.org",
      }));
    return { cdn: "archive.org", qualities, verified: true };
  });
}

const SITES = { supercartoons: resolveSuperCartoons, toonjet: resolveToonJet, archive: resolveArchiveCartoon };

export async function resolve(req, { params }) {
  return SITES[params.site](req.cartoonTitle, req.eptitle);
}

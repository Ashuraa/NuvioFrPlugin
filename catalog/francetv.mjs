// Lists the free kids shows on france.tv (Okoo) and matches them to TMDB.
// Used by build.mjs: produces the "France.tv Jeunesse" row and francetv/index.json
// (TMDB id → france.tv show path) that providers/francetv.js reads.

const SITE = "https://www.france.tv";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const CATEGORIES = [
  "/enfants/",
  "/enfants/trois-cinq-ans/",
  "/enfants/six-huit-ans/",
  "/enfants/neuf-douze-ans/",
  "/enfants/toutes-les-videos/", // also links kids shows filed under a channel (/france-5/peppa-pig/…)
];
const NOT_SHOWS = new Set(["trois-cinq-ans", "six-huit-ans", "neuf-douze-ans", "toutes-les-videos"]);
// kids shows filed under the channel that airs them, e.g. /france-3/lego-ninjago/
const CHANNELS = new Set(["france-2", "france-3", "france-4", "france-5", "okoo"]);
const NOT_CHANNEL_SHOWS = new Set(["direct", "programme-tv", "toutes-les-videos", "videos", "series-et-fictions"]);

async function page(p) {
  const r = await fetch(SITE + p, { headers: { "User-Agent": UA, "Accept-Language": "fr-FR,fr" } });
  if (!r.ok) throw new Error(`france.tv ${r.status} ${p}`);
  return r.text();
}

const decode = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

export const norm = (s) =>
  (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;|’/g, "'")
    .replace(/&/g, " et ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** All kids show paths, e.g. "/enfants/trois-cinq-ans/bing/". */
async function listShows() {
  const shows = new Set();
  for (const cat of CATEGORIES) {
    const html = await page(cat);
    for (const m of html.matchAll(/href="(\/[a-z0-9-]+\/(?:[a-z0-9-]+\/)?[a-z0-9-]+\/)"/g)) {
      const parts = m[1].split("/").filter(Boolean);
      if (parts[0] === "enfants") {
        if (parts.length < 2 || parts.length > 3) continue;
        if (parts.length === 2 && NOT_SHOWS.has(parts[1])) continue;
        if (parts.length === 3 && !NOT_SHOWS.has(parts[1])) continue; // /enfants/<show>/saison-x
        shows.add(m[1]);
      } else if (CHANNELS.has(parts[0]) && parts.length === 2 && !NOT_CHANNEL_SHOWS.has(parts[1])) {
        shows.add(m[1]);
      }
    }
  }
  return [...shows];
}

/**
 * @param tmdb   (path, params) => Promise<json>  (from build.mjs)
 * @param pool   (items, n, fn) => Promise<results>
 * @returns { results: TMDB tv search results (for the row), index: { tmdbId: showPath } }
 */
export async function crawlFranceTv(tmdb, pool) {
  const paths = await listShows();
  const found = await pool(paths, 4, async (p) => {
    try {
      const html = await page(p);
      const title = decode(((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || "").trim());
      if (!title) return null;
      const res = await tmdb("/search/tv", { query: title });
      const want = norm(title);
      const kidsy = (r) => (r.genre_ids || []).some((g) => g === 16 || g === 10762 || g === 10751);
      const names = (r) => [norm(r.name), norm(r.original_name)];
      // 1) exact title (French or original name), preferring kids/animation shows
      const exact = (res.results || []).filter((r) => names(r).includes(want));
      // 2) close title ("Mog !" vs "Joyeux Noël, Mog !") but only for kids/animation shows
      const close = (res.results || []).filter(
        (r) => kidsy(r) && names(r).some((n) => n.length >= 4 && want.length >= 4 && (n.includes(want) || want.includes(n)))
      );
      const hit = exact.find(kidsy) || exact[0] || close[0];
      return hit ? { path: p, title, hit } : { path: p, title, hit: null };
    } catch (e) {
      return null;
    }
  });

  const index = {};
  const results = [];
  let missing = [];
  for (const f of found) {
    if (!f) continue;
    if (!f.hit) {
      missing.push(f.title);
      continue;
    }
    if (index[f.hit.id]) continue;
    index[f.hit.id] = f.path;
    if (f.hit.poster_path) results.push(f.hit);
  }
  results.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
  console.log(`france.tv: ${paths.length} émissions, ${Object.keys(index).length} reliées à TMDB`);
  if (missing.length) console.log(`  sans correspondance TMDB: ${missing.join(", ")}`);
  return { results, index };
}

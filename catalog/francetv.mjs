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

/* ---------- episode sync: TMDB S/E → france.tv episode page ---------- */

/** Episode cards on a listing page + last page number. */
function parseListing(html) {
  const eps = [];
  const re = /href="(\/[^"]+\/\d+-[^"]+\.html)"[\s\S]{0,400}?(?:<span[^>]*>[^<]+<\/span>[\s\S]{0,200}?)?>S(\d+) E(\d+)(?: - ([^<]*))?</g;
  let m;
  while ((m = re.exec(html))) eps.push({ url: m[1], s: +m[2], e: +m[3], title: decode(m[4] || "").trim() });
  let pages = 1;
  for (const p of html.matchAll(/href="\?page=(\d+)"/g)) pages = Math.max(pages, +p[1]);
  return { eps, pages };
}

/** Every episode france.tv has for a show (all "saison-N" folders, all pages). */
async function allEpisodes(showPath) {
  const html = await page(showPath);
  const esc = showPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const folders = [...new Set([...html.matchAll(new RegExp(`href="${esc}(saison-\\d+)/"`, "g"))].map((m) => m[1]))];
  const listings = folders.length ? folders.map((f) => showPath + f + "/") : [showPath];
  const out = new Map();
  for (const base of listings) {
    let first;
    try {
      first = parseListing(base === showPath ? html : await page(base));
    } catch {
      continue;
    }
    const all = [...first.eps];
    for (let p = 2; p <= Math.min(first.pages, 30); p++) {
      try {
        all.push(...parseListing(await page(base + "?page=" + p)).eps);
      } catch {}
    }
    all.forEach((e) => out.set(e.url, e));
  }
  return [...out.values()];
}

/** Sørensen–Dice similarity on character bigrams (tolerates "George"/"Georges", "4 vents"/"quatre vents"). */
function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) || 0) + 1);
    return m;
  };
  const A = grams(a), B = grams(b);
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) || 0);
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

/**
 * For each show: map "season:episode" (TMDB numbering) → france.tv episode path.
 * Matching by episode title first (france.tv's own "Sx Ey" labels are sometimes off,
 * e.g. Peppa Pig "S1 E18 Les déguisements" is TMDB S1E38); falls back to the label.
 * @returns { tmdbId: { "1:38": "/france-5/peppa-pig/saison-1/137153-les-deguisements.html", … } }
 */
export async function syncEpisodes(index, tmdb, pool) {
  const maps = {};
  let byTitle = 0, byLabel = 0;
  await pool(Object.entries(index), 4, async ([tmdbId, showPath]) => {
    try {
      const ftv = await allEpisodes(showPath);
      if (!ftv.length) return;
      const show = await tmdb(`/tv/${tmdbId}`);
      const seasons = (show.seasons || []).map((s) => s.season_number).filter((n) => n > 0);
      const tm = [];
      for (const s of seasons) {
        try {
          const d = await tmdb(`/tv/${tmdbId}/season/${s}`);
          (d.episodes || []).forEach((e) => tm.push({ s, e: e.episode_number, t: norm(e.name) }));
        } catch {}
      }
      const map = {};
      const taken = new Set();
      // 1) title matches, best score first
      const pairs = [];
      for (const f of ftv) {
        const ft = norm(f.title);
        if (ft.length < 3) continue;
        for (const t of tm) {
          const sc = dice(ft, t.t) + (t.s === f.s && t.e === f.e ? 0.01 : 0); // tie-break: same label
          if (sc >= 0.8) pairs.push({ f, t, sc });
        }
      }
      pairs.sort((a, b) => b.sc - a.sc);
      // titles TMDB knows are never placed by their (possibly wrong) france.tv label,
      // e.g. a duplicate "Les déguisements" page must not land on TMDB S1E18
      const knownTitle = new Set(pairs.map((p) => p.f.url));
      const usedF = new Set();
      for (const { f, t } of pairs) {
        const k = `${t.s}:${t.e}`;
        if (usedF.has(f.url) || taken.has(k)) continue;
        usedF.add(f.url);
        taken.add(k);
        map[k] = f.url;
        byTitle++;
      }
      // 2) title unknown to TMDB → trust france.tv's label
      for (const f of ftv) {
        const k = `${f.s}:${f.e}`;
        if (usedF.has(f.url) || knownTitle.has(f.url) || taken.has(k)) continue;
        taken.add(k);
        map[k] = f.url;
        byLabel++;
      }
      maps[tmdbId] = map;
    } catch (e) {
      console.warn(`  sync ${showPath}: ${e.message}`);
    }
  });
  console.log(`france.tv épisodes: ${byTitle} reliés par titre, ${byLabel} par numéro, ${Object.keys(maps).length} émissions`);
  return maps;
}

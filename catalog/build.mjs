// Builds a static Stremio/Nuvio catalog addon from TMDB.
// Run: TMDB_API_KEY=xxx node catalog/build.mjs [outDir]
// Output: <outDir>/manifest.json + <outDir>/catalog/<type>/<id>.json (+ /skip=N.json pages)

import fs from "node:fs";
import path from "node:path";
import { crawlFranceTv, syncEpisodes } from "./francetv.mjs";

const KEY = process.env.TMDB_API_KEY;
if (!KEY) {
  console.error("TMDB_API_KEY missing");
  process.exit(1);
}
const OUT = process.argv[2] || "dist";
const PAGES = 5; // 5 x 20 = 100 items per row
const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";

const day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);

// Not dramas: animation, reality, talk, news, documentary, kids
const NOT_DRAMA = "16,10764,10767,10763,99,10762";
// Not "real" TV series for general rows: reality, talk, news, soap
const NOT_SHOW = "10764,10767,10763,10766";

// Order here = order of the rows in Nuvio.
// `path` uses a TMDB list endpoint (trending, now playing…); otherwise /discover/<movie|tv>.
const CATALOGS = [
  /* ----- Films ----- */
  { id: "movies-trending", type: "movie", name: "Films tendance", path: "/trending/movie/week" },
  { id: "movies-now", type: "movie", name: "Au cinéma", path: "/movie/now_playing", params: { region: "FR" } },
  {
    id: "movies-popular", type: "movie", name: "Films populaires",
    params: { sort_by: "popularity.desc", "vote_count.gte": 200, watch_region: "FR" },
  },
  {
    id: "movies-new", type: "movie", name: "Nouveaux films",
    params: { sort_by: "popularity.desc", "primary_release_date.gte": day(-120), "primary_release_date.lte": day(0), "vote_count.gte": 20 },
  },
  {
    id: "movies-top", type: "movie", name: "Films les mieux notés",
    params: { sort_by: "vote_average.desc", "vote_count.gte": 3000 },
  },
  {
    id: "movies-fr", type: "movie", name: "Films français",
    params: { with_origin_country: "FR", with_original_language: "fr", sort_by: "popularity.desc", "vote_count.gte": 50 },
  },

  /* ----- Séries ----- */
  { id: "series-trending", type: "series", name: "Séries tendance", path: "/trending/tv/week" },
  {
    id: "series-popular", type: "series", name: "Séries populaires",
    params: { sort_by: "popularity.desc", "vote_count.gte": 200, without_genres: NOT_SHOW + ",16" },
  },
  {
    id: "series-new", type: "series", name: "Nouvelles séries",
    params: { sort_by: "popularity.desc", "first_air_date.gte": day(-120), "first_air_date.lte": day(0),
      "vote_count.gte": 10, without_genres: NOT_SHOW + ",16" },
  },
  {
    id: "series-top", type: "series", name: "Séries les mieux notées",
    params: { sort_by: "vote_average.desc", "vote_count.gte": 1500, without_genres: NOT_SHOW },
  },
  {
    id: "series-fr", type: "series", name: "Séries françaises",
    params: { with_origin_country: "FR", with_original_language: "fr", sort_by: "popularity.desc",
      "vote_count.gte": 20, without_genres: NOT_SHOW },
  },

  /* ----- Anime ----- */
  {
    // weekly trending list filtered to Japanese animation (discover by air date was full of
    // decades-old long-runners like Doraemon)
    id: "anime-trending", type: "series", name: "Anime tendance", path: "/trending/tv/week", pages: 25,
    filter: (r) => (r.genre_ids || []).includes(16) && r.original_language === "ja",
  },
  {
    id: "anime-popular", type: "series", name: "Anime populaires",
    params: { with_genres: "16", with_original_language: "ja", sort_by: "popularity.desc", "vote_count.gte": 100 },
  },
  {
    id: "anime-top", type: "series", name: "Anime les mieux notés",
    params: { with_genres: "16", with_original_language: "ja", sort_by: "vote_average.desc", "vote_count.gte": 500 },
  },
  {
    id: "anime-movies", type: "movie", name: "Films d'animation japonais",
    params: { with_genres: "16", with_original_language: "ja", sort_by: "popularity.desc", "vote_count.gte": 100 },
  },

  /* ----- Jeunesse ----- */
  // free kids shows on france.tv, matched to TMDB (see francetv.mjs)
  { id: "francetv-kids", type: "series", name: "France.tv Jeunesse", preset: "francetv" },
  {
    id: "kids-series", type: "series", name: "Séries jeunesse",
    params: { with_genres: "10762", sort_by: "popularity.desc", "vote_count.gte": 20 },
  },
  {
    id: "kids-animation", type: "movie", name: "Films d'animation",
    params: { with_genres: "16", with_original_language: "en|fr|es|de|it", sort_by: "popularity.desc", "vote_count.gte": 300 },
  },
  {
    id: "kids-family", type: "movie", name: "Films en famille",
    params: { with_genres: "10751", without_genres: "27,53", sort_by: "popularity.desc", "vote_count.gte": 300 },
  },

  /* ----- Dramas asiatiques ----- */
  {
    id: "kr-trending", type: "series", name: "Dramas coréens tendance",
    params: { with_origin_country: "KR", with_original_language: "ko", sort_by: "popularity.desc",
      "air_date.gte": day(-30), "air_date.lte": day(7), without_genres: NOT_DRAMA },
  },
  {
    id: "kr-popular", type: "series", name: "Dramas coréens populaires",
    params: { with_origin_country: "KR", with_original_language: "ko", sort_by: "popularity.desc",
      "vote_count.gte": 50, without_genres: NOT_DRAMA },
  },
  {
    id: "kr-new", type: "series", name: "Nouveaux dramas coréens",
    params: { with_origin_country: "KR", with_original_language: "ko", sort_by: "popularity.desc",
      "first_air_date.gte": day(-150), "first_air_date.lte": day(0), without_genres: NOT_DRAMA },
  },
  {
    id: "kr-top", type: "series", name: "Dramas coréens les mieux notés",
    params: { with_origin_country: "KR", with_original_language: "ko", sort_by: "vote_average.desc",
      "vote_count.gte": 300, without_genres: NOT_DRAMA },
  },
  {
    id: "cn-popular", type: "series", name: "Dramas chinois populaires",
    params: { with_origin_country: "CN", with_original_language: "zh", sort_by: "popularity.desc", "first_air_date.gte": day(-730),
      "vote_count.gte": 10, without_genres: NOT_DRAMA },
  },
  {
    id: "jp-popular", type: "series", name: "Dramas japonais populaires",
    params: { with_origin_country: "JP", with_original_language: "ja", sort_by: "popularity.desc", "first_air_date.gte": day(-730),
      "vote_count.gte": 10, without_genres: NOT_DRAMA },
  },
  {
    id: "th-popular", type: "series", name: "Dramas thaïlandais populaires",
    params: { with_origin_country: "TH", with_original_language: "th", sort_by: "popularity.desc", "first_air_date.gte": day(-730),
      "vote_count.gte": 5, without_genres: NOT_DRAMA },
  },
  {
    id: "kr-movies", type: "movie", name: "Films coréens populaires",
    params: { with_origin_country: "KR", with_original_language: "ko", sort_by: "popularity.desc",
      "vote_count.gte": 100, without_genres: "16,99" },
  },
];

async function tmdb(p, params = {}, tries = 4) {
  const qs = new URLSearchParams({ api_key: KEY, language: "fr-FR", ...params });
  for (let i = 0; ; i++) {
    const r = await fetch(`${API}${p}?${qs}`);
    if (r.ok) return r.json();
    if (i >= tries || (r.status !== 429 && r.status < 500)) throw new Error(`TMDB ${r.status} ${p}`);
    await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
  }
}

/** Runs fn over items with limited concurrency. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    })
  );
  return out;
}

const imdbCache = new Map();
async function imdbId(kind, id) {
  const k = `${kind}:${id}`;
  if (!imdbCache.has(k)) {
    imdbCache.set(k, tmdb(`/${kind}/${id}/external_ids`).then((d) => d.imdb_id || null).catch(() => null));
  }
  return imdbCache.get(k);
}

/* ---------- detail pages (Stremio "meta" format) ---------- */

const iso = (d) => (d ? new Date(d + "T00:00:00Z").toISOString() : undefined);
const img = (p, size) => (p ? `${IMG}/${size}${p}` : undefined);

function common(d) {
  const cast = ((d.credits && d.credits.cast) || []).slice(0, 10).map((c) => c.name);
  const trailer = ((d.videos && d.videos.results) || []).find((v) => v.site === "YouTube" && v.type === "Trailer");
  return {
    poster: img(d.poster_path, "w500"),
    background: img(d.backdrop_path, "original"),
    description: d.overview || undefined,
    genres: (d.genres || []).map((g) => g.name),
    cast: cast.length ? cast : undefined,
    imdbRating: d.vote_average ? d.vote_average.toFixed(1) : undefined,
    country: (d.origin_country || (d.production_countries || []).map((c) => c.iso_3166_1) || []).join(", ") || undefined,
    trailers: trailer ? [{ source: trailer.key, type: "Trailer" }] : undefined,
    links: d.external_ids && d.external_ids.imdb_id
      ? [{ name: "IMDb", category: "imdb", url: `https://imdb.com/title/${d.external_ids.imdb_id}` }]
      : undefined,
  };
}

async function movieMeta(metaId, tmdbId) {
  const d = await tmdb(`/movie/${tmdbId}`, { append_to_response: "credits,videos,external_ids", include_video_language: "fr,en" });
  const directors = ((d.credits && d.credits.crew) || []).filter((c) => c.job === "Director").map((c) => c.name);
  return {
    id: metaId,
    type: "movie",
    name: d.title,
    ...common(d),
    director: directors.length ? directors : undefined,
    releaseInfo: d.release_date ? d.release_date.slice(0, 4) : undefined,
    released: iso(d.release_date),
    runtime: d.runtime ? `${d.runtime} min` : undefined,
    behaviorHints: { defaultVideoId: metaId },
  };
}

async function seriesMeta(metaId, tmdbId) {
  // details + 17 seasons in one request (TMDB allows 20 append_to_response items in total)
  const FIRST = 17;
  const first = Array.from({ length: FIRST }, (_, i) => `season/${i + 1}`);
  const d = await tmdb(`/tv/${tmdbId}`, {
    append_to_response: ["credits", "videos", "external_ids", ...first].join(","),
    include_video_language: "fr,en",
  });
  const seasons = {};
  for (let s = 1; s <= FIRST; s++) if (d[`season/${s}`]) seasons[s] = d[`season/${s}`];
  const last = Math.max(0, ...(d.seasons || []).map((s) => s.season_number));
  for (let start = FIRST + 1; start <= last; start += 20) {
    const more = Array.from({ length: Math.min(20, last - start + 1) }, (_, i) => `season/${start + i}`);
    const x = await tmdb(`/tv/${tmdbId}`, { append_to_response: more.join(",") });
    more.forEach((k) => x[k] && (seasons[+k.split("/")[1]] = x[k]));
  }

  const videos = [];
  for (const s of Object.keys(seasons).map(Number).sort((a, b) => a - b)) {
    for (const ep of seasons[s].episodes || []) {
      videos.push({
        id: `${metaId}:${s}:${ep.episode_number}`,
        title: ep.name || `Épisode ${ep.episode_number}`,
        season: s,
        episode: ep.episode_number,
        released: iso(ep.air_date),
        overview: ep.overview || undefined,
        thumbnail: img(ep.still_path, "w300"),
        rating: ep.vote_average ? ep.vote_average.toFixed(1) : undefined,
        runtime: ep.runtime ? `${ep.runtime} min` : undefined,
      });
    }
  }

  const y1 = d.first_air_date ? d.first_air_date.slice(0, 4) : "";
  const y2 = d.in_production ? "" : d.last_air_date ? d.last_air_date.slice(0, 4) : "";
  return {
    id: metaId,
    type: "series",
    name: d.name,
    ...common(d),
    director: (d.created_by || []).map((c) => c.name).filter(Boolean),
    releaseInfo: y1 ? (y2 && y2 !== y1 ? `${y1}-${y2}` : d.in_production ? `${y1}-` : y1) : undefined,
    released: iso(d.first_air_date),
    status: d.status,
    runtime: d.episode_run_time && d.episode_run_time[0] ? `${d.episode_run_time[0]} min` : undefined,
    videos,
  };
}

async function main() {
  const genres = {};
  for (const kind of ["tv", "movie"]) {
    const g = await tmdb(`/genre/${kind}/list`);
    g.genres.forEach((x) => (genres[x.id] = x.name));
  }

  fs.rmSync(OUT, { recursive: true, force: true });
  let total = 0;
  const detailTargets = new Map(); // metaId → { kind, tmdbId, type }

  let ftv = { results: [], index: {} };
  try {
    ftv = await crawlFranceTv(tmdb, pool);
  } catch (e) {
    console.warn(`france.tv: ${e.message}`);
  }
  fs.mkdirSync(path.join(OUT, "francetv", "shows"), { recursive: true });
  fs.writeFileSync(path.join(OUT, "francetv", "index.json"), JSON.stringify(ftv.index));
  try {
    const maps = await syncEpisodes(ftv.index, tmdb, pool);
    for (const [id, map] of Object.entries(maps)) {
      fs.writeFileSync(path.join(OUT, "francetv", "shows", `${id}.json`), JSON.stringify(map));
    }
  } catch (e) {
    console.warn(`france.tv sync: ${e.message}`);
  }

  for (const cat of CATALOGS) {
    const kind = cat.type === "series" ? "tv" : "movie";
    const seen = new Set();
    const items = cat.preset === "francetv" ? ftv.results.slice() : [];
    for (let page = 1; !cat.preset && page <= (cat.pages || PAGES) && items.length < 100; page++) {
      const d = cat.path
        ? await tmdb(cat.path, { ...(cat.params || {}), page })
        : await tmdb(`/discover/${kind}`, { ...cat.params, page, include_adult: "false" });
      for (const r of d.results) {
        if (!seen.has(r.id) && r.poster_path && (!cat.filter || cat.filter(r))) {
          seen.add(r.id);
          items.push(r);
        }
      }
      if (page >= d.total_pages) break;
    }

    const metas = await pool(items, 8, async (r) => {
      const imdb = await imdbId(kind, r.id);
      const date = r.first_air_date || r.release_date || "";
      const metaId = imdb || `tmdb:${r.id}`;
      if (!detailTargets.has(metaId)) detailTargets.set(metaId, { kind, tmdbId: r.id, type: cat.type });
      return {
        id: imdb || `tmdb:${r.id}`,
        type: cat.type,
        name: r.name || r.title,
        poster: `${IMG}/w500${r.poster_path}`,
        background: r.backdrop_path ? `${IMG}/w1280${r.backdrop_path}` : undefined,
        description: r.overview || undefined,
        releaseInfo: date ? date.slice(0, 4) : undefined,
        imdbRating: r.vote_average ? r.vote_average.toFixed(1) : undefined,
        genres: (r.genre_ids || []).map((g) => genres[g]).filter(Boolean),
      };
    });

    // Stremio static paging: /catalog/<type>/<id>.json, then /catalog/<type>/<id>/skip=<n>.json
    const dir = path.join(OUT, "catalog", cat.type);
    fs.mkdirSync(path.join(dir, cat.id), { recursive: true });
    for (let skip = 0; skip < Math.max(metas.length, 1); skip += 20) {
      const body = JSON.stringify({ metas: metas.slice(skip, skip + 20) });
      fs.writeFileSync(skip === 0 ? path.join(dir, `${cat.id}.json`) : path.join(dir, cat.id, `skip=${skip}.json`), body);
    }
    // a page past the end, so "load more" ends cleanly
    fs.writeFileSync(path.join(dir, cat.id, `skip=${Math.ceil(metas.length / 20) * 20}.json`), '{"metas":[]}');
    total += metas.length;
    console.log(`${cat.id}: ${metas.length} items`);
  }

  // French detail pages for every title in the rows: /meta/<type>/<id>.json
  let ok = 0;
  const targets = [...detailTargets.entries()];
  await pool(targets, 8, async ([metaId, t]) => {
    try {
      const meta = t.kind === "tv" ? await seriesMeta(metaId, t.tmdbId, genres) : await movieMeta(metaId, t.tmdbId);
      const dir = path.join(OUT, "meta", t.type);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${metaId}.json`), JSON.stringify({ meta }));
      ok++;
    } catch (e) {
      console.warn(`meta ${metaId}: ${e.message}`);
    }
  });
  console.log(`meta: ${ok}/${targets.length} fiches`);

  const manifest = {
    id: "community.nuviofr.catalogs",
    version: "1.1." + Math.floor(Date.now() / 864e5),
    name: "Catalogues FR",
    description: "Films, séries, anime, jeunesse et dramas asiatiques en français. Mis à jour chaque jour depuis TMDB.",
    resources: ["catalog", { name: "meta", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] }],
    types: ["series", "movie"],
    catalogs: CATALOGS.map((c) => ({ type: c.type, id: c.id, name: c.name, extra: [{ name: "skip", isRequired: false }] })),
    behaviorHints: { configurable: false },
  };
  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`total ${total} items → ${OUT}/`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

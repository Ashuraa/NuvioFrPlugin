/**
 * Nuvio provider — KissKH (dramas asiatiques, VO + sous-titres FR/EN/...)
 *
 * Readable rewrite of an obfuscated KissKH provider, with fixes:
 *   - kisskh.nl is dead (bot-check page + broken TLS) → kisskh.co, with mirror fallback
 *   - strict title matching ("Squid Game" S2 no longer lands on "Squid Game: The Challenge")
 *   - no TVDB key / third-party Stremio instance: absolute numbering uses TMDB season sizes
 *   - French subtitles first, stream labels like the other providers
 *
 * Flow:
 *   TMDB (title, year, seasons) → /api/DramaList/Search?q= → /api/DramaList/Drama/{id}
 *   → episode id → /api/DramaList/Episode/{epId}.png?kkey=…  → { Video }
 *                → /api/Sub/{epId}?kkey=…                    → [{ src, label, land }]
 *
 * Runtime: Hermes — native fetch, CommonJS, no async/await, no eval.
 */

var MIRRORS = ["https://kisskh.co", "https://kisskh.id", "https://kisskh.do", "https://kisskh.la", "https://kisskh.ovh"];
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
var TMDB_KEY = "f3d757824f08ea2cff45eb8f47ca3a1e";
var TIMEOUT_MS = 6000;
var _base = null; // first mirror that answered

function log(m) {
  console.log("[KissKH] " + m);
}

/* ---------- fetch helpers ---------- */

function tfetch(url, opts, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () {
      reject(new Error("timeout " + url));
    }, ms || TIMEOUT_MS);
    fetch(url, opts).then(
      function (r) { clearTimeout(t); resolve(r); },
      function (e) { clearTimeout(t); reject(e); }
    );
  });
}

function getJson(url, headers) {
  return tfetch(url, { headers: headers || { "User-Agent": UA, Accept: "application/json" } }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status + " sur " + url);
    return r.json();
  });
}

/** GET a kisskh API path, trying mirrors until one returns JSON. */
function kk(path) {
  var order = _base ? [_base].concat(MIRRORS.filter(function (m) { return m !== _base; })) : MIRRORS.slice();
  function tryAt(i) {
    if (i >= order.length) return Promise.reject(new Error("aucun miroir kisskh ne répond"));
    var base = order[i];
    return getJson(base + path, { "User-Agent": UA, Accept: "application/json, text/plain, */*", Referer: base + "/" })
      .then(function (data) {
        _base = base;
        return data;
      })
      .catch(function () {
        return tryAt(i + 1);
      });
  }
  return tryAt(0);
}

/* ---------- kkey request signature ----------
 * Same value the kisskh web player computes: AES-128-CBC with a fixed, pre-expanded
 * key schedule and IV, PKCS7 padding, uppercase hex. Verified identical to the
 * original provider's output on 610 test cases.
 */

var KK_ROUND_KEYS = [
  0x4f6bdaa3, -0x61d07350, 0x7f5e722d, -0x61210cec, 0x536620a8, -0x32b653e8, -0x4de821cb, 0x2cc92d21,
  -0x73412227, 0x41f771c1, -0xc1f500c, -0x20d67d2b, 0x2dadde47, 0x6c5aaf86, -0x6045ff8e, 0x409382a7,
  -0x6417db2, -0x6a1bd238, 0xa5e2dba, 0x4acdaf1d, 0x54c72698, -0x3edcf4b0, -0x3482d916, -0x7e4f7609,
  -0x6c9fb16c, 0x524345c4, -0x66c19cd2, 0x188eead9, -0x351884c7, -0x675bc103, 0x19a5dd3, 0x1914b70a,
  -0x4fb1e313, 0x28ea2210, 0x29707fc3, 0x3064c8c9, -0x17593e17, -0x3fb31c07, -0x16c363c6, -0x26a7ab0d,
  -0x4b793324, 0x74ca2f25, -0x62094ce1, 0x44aee7ec,
];
var KK_IV = [0x1504af3, 0x56e619cf, 0x2e42bba6, -0x73c08f07];

var _aesTables = null;
function aesTables() {
  if (_aesTables) return _aesTables;
  var sbox = [], t0 = [], t1 = [], t2 = [], t3 = [], d = [];
  for (var i = 0; i < 256; i++) d[i] = i < 128 ? i << 1 : (i << 1) ^ 0x11b;
  var x = 0, xi = 0;
  for (var n = 0; n < 256; n++) {
    var sx = xi ^ (xi << 1) ^ (xi << 2) ^ (xi << 3) ^ (xi << 4);
    sx = (sx >>> 8) ^ (sx & 0xff) ^ 0x63;
    sbox[x] = sx;
    var x2 = d[x], x4 = d[d[x2]], t = (0x101 * d[sx]) ^ (0x1010100 * sx);
    t0[x] = (t << 24) | (t >>> 8);
    t1[x] = (t << 16) | (t >>> 16);
    t2[x] = (t << 8) | (t >>> 24);
    t3[x] = t;
    if (x) {
      x = x2 ^ d[d[d[x4 ^ x2]]];
      xi ^= d[d[xi]];
    } else {
      x = xi = 1;
    }
  }
  _aesTables = { sbox: sbox, t0: t0, t1: t1, t2: t2, t3: t3 };
  return _aesTables;
}

function kkEncrypt(text) {
  var pad = 16 - (text.length % 16);
  for (var p = 0; p < pad; p++) text += String.fromCharCode(pad);
  var w = [];
  for (var i = 0; i < text.length; i += 4) {
    w.push((text.charCodeAt(i) << 24) | (text.charCodeAt(i + 1) << 16) | (text.charCodeAt(i + 2) << 8) | text.charCodeAt(i + 3));
  }
  var T = aesTables(), K = KK_ROUND_KEYS, S = T.sbox;
  for (var b = 0; b < w.length; b += 4) {
    var prev = b === 0 ? KK_IV : w.slice(b - 4, b);
    for (var j = 0; j < 4; j++) w[b + j] ^= prev[j];
    var s0 = w[b] ^ K[0], s1 = w[b + 1] ^ K[1], s2 = w[b + 2] ^ K[2], s3 = w[b + 3] ^ K[3], k = 4;
    for (var r = 1; r < 10; r++) {
      var n0 = T.t0[s0 >>> 24] ^ T.t1[(s1 >>> 16) & 0xff] ^ T.t2[(s2 >>> 8) & 0xff] ^ T.t3[s3 & 0xff] ^ K[k++];
      var n1 = T.t0[s1 >>> 24] ^ T.t1[(s2 >>> 16) & 0xff] ^ T.t2[(s3 >>> 8) & 0xff] ^ T.t3[s0 & 0xff] ^ K[k++];
      var n2 = T.t0[s2 >>> 24] ^ T.t1[(s3 >>> 16) & 0xff] ^ T.t2[(s0 >>> 8) & 0xff] ^ T.t3[s1 & 0xff] ^ K[k++];
      s3 = T.t0[s3 >>> 24] ^ T.t1[(s0 >>> 16) & 0xff] ^ T.t2[(s1 >>> 8) & 0xff] ^ T.t3[s2 & 0xff] ^ K[k++];
      s0 = n0; s1 = n1; s2 = n2;
    }
    w[b] = ((S[s0 >>> 24] << 24) | (S[(s1 >>> 16) & 0xff] << 16) | (S[(s2 >>> 8) & 0xff] << 8) | S[s3 & 0xff]) ^ K[k++];
    w[b + 1] = ((S[s1 >>> 24] << 24) | (S[(s2 >>> 16) & 0xff] << 16) | (S[(s3 >>> 8) & 0xff] << 8) | S[s0 & 0xff]) ^ K[k++];
    w[b + 2] = ((S[s2 >>> 24] << 24) | (S[(s3 >>> 16) & 0xff] << 16) | (S[(s0 >>> 8) & 0xff] << 8) | S[s1 & 0xff]) ^ K[k++];
    w[b + 3] = ((S[s3 >>> 24] << 24) | (S[(s0 >>> 16) & 0xff] << 16) | (S[(s1 >>> 8) & 0xff] << 8) | S[s2 & 0xff]) ^ K[k++];
  }
  var hex = "";
  for (var h = 0; h < w.length; h++) {
    var part = (w[h] >>> 0).toString(16);
    while (part.length < 8) part = "0" + part;
    hex += part;
  }
  return hex.toUpperCase();
}

function kkHash(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h << 5) - h + s.charCodeAt(i);
  return h;
}

/** kkey for an episode id; forSubs=true for the /api/Sub endpoint. */
function makeKkey(episodeId, forSubs) {
  var parts = [
    "", String(episodeId), "", "mg3c3b04ba", "2.8.10",
    forSubs ? "VgV52sWhwvBSf8BsM3BRY9weWiiCbtGp" : "62f176f3bb1b5b8e70e39932ad34a0c7",
    "4830201", "kisskh", "kisskh", "kisskh", "kisskh", "kisskh", "kisskh", "00", "",
  ];
  parts.splice(1, 0, String(kkHash(parts.join("|"))));
  return kkEncrypt(parts.join("|"));
}

/* ---------- TMDB ---------- */

function getTmdb(tmdbId, mediaType) {
  var kind = mediaType === "movie" ? "movie" : "tv";
  var base = "https://api.themoviedb.org/3/" + kind + "/" + tmdbId + "?api_key=" + TMDB_KEY;
  return getJson(base + "&language=en-US").then(function (d) {
    var counts = {};
    (d.seasons || []).forEach(function (s) {
      if (s.season_number > 0) counts[s.season_number] = s.episode_count || 0;
    });
    var date = d.release_date || d.first_air_date || "";
    return {
      title: d.title || d.name || "",
      original: d.original_title || d.original_name || "",
      year: date ? parseInt(date, 10) : null,
      counts: counts,
      runtime: d.runtime || (d.episode_run_time && d.episode_run_time[0]) || null,
    };
  });
}

function getEpisodeInfo(tmdbId, season, episode) {
  var url =
    "https://api.themoviedb.org/3/tv/" + tmdbId + "/season/" + season + "/episode/" + episode +
    "?api_key=" + TMDB_KEY + "&language=fr-FR";
  return getJson(url)
    .then(function (d) { return { name: d.name || null, runtime: d.runtime || null }; })
    .catch(function () { return {}; });
}

/* ---------- matching ---------- */

function norm(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[àáâãäå]/g, "a").replace(/[çć]/g, "c").replace(/[èéêë]/g, "e").replace(/[ìíîï]/g, "i")
    .replace(/[ñ]/g, "n").replace(/[òóôõöō]/g, "o").replace(/[ùúûüū]/g, "u")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * kisskh titles: "Title", "Title (2021)", "Title Season 2", "Title - Season 1",
 * "English Title - Original Title".
 * → { names: ["title", "original title"], year }  (a "- Season N" suffix stays on the name)
 */
function parseKkTitle(t) {
  t = t || "";
  var m = t.match(/\s*\((19|20)\d\d\)\s*$/);
  var year = m ? parseInt(m[0].replace(/\D/g, ""), 10) : null;
  if (m) t = t.slice(0, m.index);
  t = t.replace(/\s+-\s+(season\s+\d+)/gi, " $1");
  return { names: t.split(/\s+-\s+/).map(norm).filter(Boolean), year: year };
}

/**
 * Picks the KissKH entry. For TV, kisskh usually has one entry per season
 * ("Squid Game", "Squid Game Season 2"): returns { drama, perSeason } so the caller
 * knows whether the episode number is per-season or absolute.
 * Only exact forms are accepted: "<title>", "<title> season N", "<title> N" (+ optional year).
 */
function pickDrama(results, tmdb, mediaType, season) {
  // leading articles are ignored: TMDB "Business Proposal" = kisskh "A Business Proposal"
  var noArticle = function (s) { return s.replace(/^(the|a|an) /, ""); };
  var names = [tmdb.title, tmdb.original, tmdb.title.split(":")[0]]
    .map(norm)
    .map(noArticle)
    .filter(function (n, i, a) { return n && a.indexOf(n) === i; });

  var seasonEntry = null, baseEntry = null;
  results.forEach(function (r) {
    var p = parseKkTitle(r.title);
    var pairs = [];
    names.forEach(function (n) {
      p.names.forEach(function (kn) { pairs.push([n, noArticle(kn)]); });
    });
    pairs.forEach(function (pair) {
      var n = pair[0], kn = pair[1];
      if (kn.indexOf(n) !== 0) return;
      var rest = kn.slice(n.length).trim();
      var yearOk = !p.year || !tmdb.year || Math.abs(p.year - tmdb.year) <= 1;
      if (rest === "" || rest === "season 1") {
        if (yearOk && !baseEntry) baseEntry = r;
        if (season === 1 && !seasonEntry && rest === "season 1") seasonEntry = r;
      } else if (mediaType !== "movie" && (rest === "season " + season || rest === String(season))) {
        if (!seasonEntry) seasonEntry = r;
      }
    });
  });

  if (mediaType === "movie") return baseEntry ? { drama: baseEntry, perSeason: true } : null;
  if (seasonEntry) return { drama: seasonEntry, perSeason: true };
  if (baseEntry) return { drama: baseEntry, perSeason: season === 1 };
  return null;
}

function search(query) {
  return kk("/api/DramaList/Search?q=" + encodeURIComponent(query) + "&type=0").then(function (r) {
    return Array.isArray(r) ? r : [];
  });
}

/* ---------- stream info ---------- */

var LANG_ORDER = ["fr", "en"];
var LANG_FLAG = { fr: "🇫🇷", en: "🇬🇧" };

function heightLabel(h) {
  if (h >= 2000) return "4K";
  if (h >= 1000) return "1080p";
  if (h >= 700) return "720p";
  if (h >= 460) return "480p";
  return h + "p";
}

/** If the URL is an HLS master, returns its best variant (faster mpv startup) + quality. */
function bestVariant(url, headers) {
  if (!/\.m3u8/i.test(url)) return Promise.resolve({ url: url, quality: null });
  return tfetch(url, { headers: headers }, 2500)
    .then(function (r) { return r.ok ? r.text() : ""; })
    .then(function (text) {
      var lines = text.split(/\r?\n/), best = null;
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
        var uri = (lines[i + 1] || "").trim();
        if (!uri || uri[0] === "#") continue;
        var h = parseInt((lines[i].match(/RESOLUTION=\d+x(\d+)/) || [])[1], 10) || 0;
        if (!best || h > best.h) best = { uri: uri, h: h };
      }
      if (!best) return { url: url, quality: null };
      return { url: new URL(best.uri, url).href, quality: best.h ? heightLabel(best.h) : null };
    })
    .catch(function () { return { url: url, quality: null }; });
}

/* ---------- entry point ---------- */

function getStreams(tmdbId, mediaType, season, episode) {
  var isMovie = mediaType === "movie";
  season = isMovie ? 1 : parseInt(season, 10) || 1;
  episode = isMovie ? 1 : parseInt(episode, 10) || 1;
  log("getStreams " + mediaType + " " + tmdbId + (isMovie ? "" : " S" + season + "E" + episode));

  var tmdb, match;
  var epInfoP = isMovie ? Promise.resolve({}) : getEpisodeInfo(tmdbId, season, episode);

  return getTmdb(tmdbId, mediaType)
    .then(function (t) {
      tmdb = t;
      var queries = [t.title, t.title.split(":")[0].trim(), t.original].filter(function (q, i, a) {
        return q && a.indexOf(q) === i;
      });
      // try queries in order until one gives a strict match
      var i = 0;
      function next() {
        if (i >= queries.length) return null;
        return search(queries[i++]).then(function (res) {
          return pickDrama(res, tmdb, mediaType, season) || next();
        });
      }
      return next();
    })
    .then(function (m) {
      if (!m) throw new Error("introuvable sur kisskh");
      match = m;
      log("→ " + m.drama.title + " (id " + m.drama.id + ")" + (m.perSeason ? "" : " [numérotation absolue]"));
      return kk("/api/DramaList/Drama/" + m.drama.id + "?isq=false");
    })
    .then(function (drama) {
      var eps = (drama && drama.episodes) || [];
      if (!eps.length) throw new Error("aucun épisode");
      var wanted = episode;
      if (!isMovie && !match.perSeason) {
        for (var s = 1; s < season; s++) wanted += tmdb.counts[s] || 0;
      }
      var ep = isMovie
        ? eps[eps.length - 1]
        : eps.filter(function (e) { return e.number === wanted; })[0] ||
          eps.filter(function (e) { return Math.round(e.number) === wanted; })[0];
      if (!ep) throw new Error("épisode " + wanted + " absent");

      var id = String(ep.id);
      var headers = { "User-Agent": UA, Referer: _base + "/", Origin: _base };
      return Promise.all([
        kk("/api/DramaList/Episode/" + id + ".png?err=false&ts=&time=&kkey=" + makeKkey(id, false)),
        kk("/api/Sub/" + id + "?kkey=" + makeKkey(id, true)).catch(function () { return []; }),
        epInfoP,
      ]).then(function (r) {
        var video = r[0] && (r[0].Video || r[0].Video_tmp);
        if (!video) throw new Error("pas de vidéo");
        var subs = (Array.isArray(r[1]) ? r[1] : [])
          .filter(function (s) { return s.src; })
          .sort(function (a, b) {
            var ia = LANG_ORDER.indexOf(a.land), ib = LANG_ORDER.indexOf(b.land);
            return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
          })
          .map(function (s) {
            return { url: s.src, language: s.land, name: s.label || s.land };
          });
        return bestVariant(video, headers).then(function (v) {
          return [buildStream(v, headers, subs, r[2], drama)];
        });
      });
    })
    .catch(function (e) {
      console.error("[KissKH] " + e.message);
      return [];
    });

  function buildStream(v, headers, subs, epInfo, drama) {
    var q = v.quality || "HD";
    var hasFr = subs.some(function (s) { return s.language === "fr"; });
    var audio = hasFr ? "VOSTFR" : "VO";
    var subFlags = subs
      .map(function (s) { return s.language; })
      .filter(function (l) { return LANG_FLAG[l]; })
      .map(function (l) { return LANG_FLAG[l]; })
      .join(" ");
    var format = /\.mp4/i.test(v.url) ? "MP4" : "M3U8";
    var runtime = (epInfo && epInfo.runtime) || tmdb.runtime;

    var line1 = "📡 KissKH | 🔥 " + q + " | 🔊 " + audio;
    var line2 = isMovie
      ? "🎬 " + tmdb.title + (tmdb.year ? " - " + tmdb.year : "")
      : "🎬 S" + season + " E" + episode + (epInfo && epInfo.name ? " - " + epInfo.name : "") + " | " + tmdb.title;
    var line3 =
      "🎯 " + format + (drama.country ? " • " + drama.country : "") +
      (subs.length ? " | 💬 " + (subFlags || subs.length + " langues") + (subs.length > 2 ? " +" + (subs.length - 2) : "") : "") +
      (runtime ? " | ⏱️ " + runtime + " min" : "");
    var title = line1 + "\n" + line2 + "\n" + line3;

    var stream = {
      name: "KissKH | " + q.toLowerCase() + " | " + audio,
      title: title,
      size: title,
      description: title,
      url: v.url,
      quality: q,
      format: format.toLowerCase(),
      headers: headers,
    };
    if (subs.length) stream.subtitles = subs;
    return stream;
  }
}

module.exports = { getStreams: getStreams };

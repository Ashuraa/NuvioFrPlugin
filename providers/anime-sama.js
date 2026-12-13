/**
 * Nuvio provider — anime-sama (anime VOSTFR / VF)
 *
 * Nuvio calls getStreams(tmdbId, "tv", season, episode).
 * Runtime: Hermes — native fetch, CommonJS, no async/await, no eval.
 *
 * Flow:
 *   0. domain: candidates from anime-sama.pw (official address page) + built-in fallbacks,
 *      each probed with a real search → first one that answers becomes BASE (cached)
 *   1. TMDB (fr/en/original titles, year, episode count per season)
 *   2. anime-sama search  POST /template-php/defaut/fetch.php  (query=…)  → catalogue slug
 *   3. catalogue page → ordered list of "saisonN" panels (films / kai / hors-série ignored)
 *   4. map TMDB S/E → anime-sama season + index:
 *        - same season sizes → direct (saison{S}, E)
 *        - otherwise (e.g. One Piece sagas) → absolute episode number walked across seasons
 *   5. season page (vostfr + vf): epsJeton + eps1..epsN arrays of "lien:<id>"
 *      → GET /api/lien.php?j=<jeton>&l=<id> → {"u": embed url}
 *   6. embed → direct m3u8/mp4 (plain HTML, p.a.c.k.e.r decoded by string substitution, sibnet)
 */

// Set by resolveBase() before anything else touches the site.
var BASE = null;
// Official page listing anime-sama's domains (it survives domain changes).
var DOMAINS_PAGE = "https://anime-sama.pw/";
// Used if anime-sama.pw is down; tried after the domains it lists.
var FALLBACK_DOMAINS = ["anime-sama.tv", "anime-sama.si", "anime-sama.to", "anime-sama.org"];
var BASE_TTL_MS = 30 * 60 * 1000;
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
var TMDB_KEY = "f3d757824f08ea2cff45eb8f47ca3a1e";
var LANGS = ["vostfr", "vf"];

function log(m) {
  console.log("[Anime-Sama] " + m);
}

/* ---------- small helpers ---------- */

var TIMEOUT_MS = 5000;

/** fetch() with a timeout so one dead video host can't freeze the whole stream list. */
function tfetch(url, opts, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () {
      reject(new Error("timeout " + url));
    }, ms || TIMEOUT_MS);
    fetch(url, opts).then(
      function (r) {
        clearTimeout(t);
        resolve(r);
      },
      function (e) {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

var _cache = {};
function getText(url, headers) {
  if (_cache[url]) return _cache[url];
  var p = tfetch(url, { headers: headers || { "User-Agent": UA, "Accept-Language": "fr-FR,fr" } }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status + " sur " + url);
    return r.text();
  });
  _cache[url] = p;
  p.catch(function () {
    delete _cache[url];
  });
  return p;
}

function getJson(url) {
  return tfetch(url).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  });
}

function norm(s) {
  // no String.normalize(): not guaranteed in Hermes
  return (s || "")
    .toLowerCase()
    .replace(/[àáâãäå]/g, "a")
    .replace(/[çć]/g, "c")
    .replace(/[èéêë]/g, "e")
    .replace(/[ìíîï]/g, "i")
    .replace(/[ñ]/g, "n")
    .replace(/[òóôõöō]/g, "o")
    .replace(/[ùúûüū]/g, "u")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function decodeEntities(s) {
  return (s || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Run promise-returning fn over items one at a time; stop at the first non-null result. */
function firstOf(items, fn) {
  var i = 0;
  function next() {
    if (i >= items.length) return Promise.resolve(null);
    var item = items[i++];
    return Promise.resolve()
      .then(function () {
        return fn(item);
      })
      .catch(function () {
        return null;
      })
      .then(function (r) {
        return r != null ? r : next();
      });
  }
  return next();
}

/* ---------- 0. working domain ---------- */

/** Domains named on anime-sama.pw: the main button's link first, then its checked-domains list. */
function listedDomains() {
  return tfetch(DOMAINS_PAGE, { headers: { "User-Agent": UA } })
    .then(function (r) {
      return r.ok ? r.text() : "";
    })
    .then(function (html) {
      var out = [];
      var main = html.match(/class="btn-primary"\s+href="https?:\/\/([a-z0-9.-]+)/i);
      if (main) out.push(main[1]);
      var re = /name:\s*['"]([a-z0-9-]+(?:\.[a-z0-9-]+)+)['"]/gi;
      var m;
      while ((m = re.exec(html))) out.push(m[1]);
      return out;
    })
    .catch(function () {
      return [];
    });
}

/**
 * A domain works only if its search answers with results. Redirects don't count:
 * old domains redirect to a "transfert" page (or to each other), not to working search.
 */
function probeDomain(domain) {
  var base = "https://" + domain;
  return tfetch(base + "/template-php/defaut/fetch.php", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      Referer: base + "/",
    },
    body: "query=" + encodeURIComponent("one piece"),
  })
    .then(function (r) {
      return r.ok ? r.text() : "";
    })
    .then(function (html) {
      if (html.indexOf("asn-search-result") === -1) throw new Error("pas de recherche sur " + domain);
      return base;
    });
}

var _base = null; // { p: Promise<string>, t: timestamp }

/** Finds a working anime-sama domain; probes all candidates at once, first to answer wins. */
function resolveBase() {
  if (_base && Date.now() - _base.t < BASE_TTL_MS) return _base.p;
  var p = listedDomains().then(function (listed) {
    var candidates = listed.concat(FALLBACK_DOMAINS).filter(function (d, i, a) {
      return /^anime-sama\./i.test(d) && a.indexOf(d) === i;
    });
    log("domaines testés: " + candidates.join(", "));
    return new Promise(function (resolve, reject) {
      var left = candidates.length;
      if (!left) reject(new Error("aucun domaine"));
      candidates.forEach(function (d) {
        probeDomain(d).then(resolve, function () {
          if (--left === 0) reject(new Error("aucun domaine anime-sama ne répond"));
        });
      });
    });
  });
  _base = { p: p, t: Date.now() };
  p.then(
    function (b) {
      BASE = b;
      log("domaine: " + b);
    },
    function () {
      _base = null;
    }
  );
  return p;
}

/* ---------- 1. TMDB ---------- */

function getTmdb(tmdbId) {
  var base = "https://api.themoviedb.org/3/tv/" + tmdbId + "?api_key=" + TMDB_KEY;
  return Promise.all([getJson(base + "&language=fr-FR"), getJson(base + "&language=en-US").catch(function () { return {}; })]).then(
    function (r) {
      var fr = r[0];
      var en = r[1];
      var titles = [fr.name, en.name, fr.original_name].filter(function (t, i, a) {
        return t && a.indexOf(t) === i;
      });
      var counts = {};
      (fr.seasons || []).forEach(function (s) {
        if (s.season_number > 0) counts[s.season_number] = s.episode_count || 0;
      });
      return {
        titles: titles,
        isAnimation: (fr.genres || []).some(function (g) { return g.id === 16; }),
        year: fr.first_air_date ? parseInt(fr.first_air_date, 10) : null,
        counts: counts,
        lastSeason: fr.number_of_seasons || 0,
      };
    }
  );
}

/* ---------- 2. anime-sama search → slug ---------- */

function searchSlugs(query) {
  return tfetch(BASE + "/template-php/defaut/fetch.php", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      Referer: BASE + "/",
    },
    body: "query=" + encodeURIComponent(query),
  })
    .then(function (r) {
      return r.text();
    })
    .then(function (html) {
      var out = [];
      var re = /<a href="[^"]*\/catalogue\/([^"/]+)\/?"[^>]*class="asn-search-result"[\s\S]*?<\/a>/g;
      var m;
      while ((m = re.exec(html))) {
        var block = m[0];
        var title = (block.match(/asn-search-result-title">([\s\S]*?)<\/h3>/) || [])[1];
        var alts = (block.match(/asn-search-result-subtitle">([\s\S]*?)<\/p>/) || [])[1];
        var meta = (block.match(/asn-search-meta">([\s\S]*?)<\/p>/) || [])[1] || "";
        out.push({
          slug: m[1],
          names: [decodeEntities(title)].concat(decodeEntities(alts).split(",")).map(norm).filter(Boolean),
          year: parseInt((meta.match(/(\d{4})/) || [])[1], 10) || null,
          isAnime: /anime/i.test(meta),
        });
      }
      return out;
    });
}

function findSlug(tmdb) {
  var wanted = tmdb.titles.map(norm);
  var fallback = null;

  function partial(n) {
    return wanted.some(function (w) {
      return w.length >= 4 && n.length >= 4 && (n.indexOf(w) !== -1 || w.indexOf(n) !== -1);
    });
  }

  return firstOf(tmdb.titles, function (q) {
    return searchSlugs(q).then(function (results) {
      results = results.filter(function (r) {
        return r.isAnime;
      });
      var best = null;
      var bestScore = 0;
      results.forEach(function (r) {
        var sameYear = tmdb.year && r.year && Math.abs(tmdb.year - r.year) <= 1;
        // Fallback only on partial title match + same year (never blindly the first result:
        // "Breaking Bad" used to land on "Bad Girl")
        if (!fallback && sameYear && r.names.some(partial)) fallback = r.slug;
        var score = 0;
        if (r.names.some(function (n) { return wanted.indexOf(n) !== -1; })) score += 2;
        if (sameYear) score += 1;
        if (score > bestScore) {
          bestScore = score;
          best = r.slug;
        }
      });
      return bestScore >= 2 ? best : null;
    });
  }).then(function (slug) {
    return slug || fallback;
  });
}

/* ---------- 3. catalogue → ordered season paths ---------- */

function getSeasonPaths(slug) {
  return getText(BASE + "/catalogue/" + slug + "/").then(function (html) {
    var paths = [];
    var re = /panneauAnime\("([^"]*)",\s*"(saison\d+(?:-\d+)?)\/[a-z0-9]+"\)/gi;
    var m;
    while ((m = re.exec(html))) {
      if (/^(nom|url)$/i.test(m[1])) continue;
      if (paths.indexOf(m[2]) === -1) paths.push(m[2]);
    }
    return paths;
  });
}

/* ---------- season page parsing ---------- */

function getSeasonPage(slug, path, lang) {
  var url = BASE + "/catalogue/" + slug + "/" + path + "/" + lang + "/";
  return getText(url).then(function (html) {
    var jeton = (html.match(/var\s+epsJeton\s*=\s*["']([^"']*)["']/) || [])[1] || "";
    var players = [];
    var re = /var\s+eps(\d+)\s*=\s*(\[[\s\S]*?\])\s*;/g;
    var m;
    while ((m = re.exec(html))) {
      try {
        players.push({ n: parseInt(m[1], 10), list: JSON.parse(m[2].replace(/'/g, '"').replace(/,\s*\]/, "]")) });
      } catch (e) {}
    }
    players.sort(function (a, b) { return a.n - b.n; });
    var count = players.reduce(function (mx, p) { return Math.max(mx, p.list.length); }, 0);
    return { url: url, lang: lang, jeton: jeton, players: players, count: count };
  });
}

/* ---------- 4. TMDB S/E → anime-sama (path, index) ---------- */

function locateEpisode(slug, paths, tmdb, season, episode) {
  var direct = "saison" + season;

  function absoluteWalk() {
    var abs = episode;
    for (var s = 1; s < season; s++) abs += tmdb.counts[s] || 0;
    var remaining = abs;
    log("numérotation absolue: épisode " + abs);
    return firstOf(paths, function (path) {
      return getSeasonPage(slug, path, "vostfr").then(function (page) {
        if (remaining <= page.count) return { path: path, index: remaining - 1 };
        remaining -= page.count;
        return null;
      });
    });
  }

  if (paths.indexOf(direct) === -1) return absoluteWalk();
  return getSeasonPage(slug, direct, "vostfr").then(function (page) {
    var tCount = tmdb.counts[season] || 0;
    var sameSize = page.count === tCount;
    var airing = season === tmdb.lastSeason && page.count >= episode && page.count <= tCount;
    if ((sameSize || airing) && episode <= page.count) return { path: direct, index: episode - 1 };
    // Only one season on both sides → index directly too
    if (paths.length === 1 && Object.keys(tmdb.counts).length === 1 && episode <= page.count)
      return { path: direct, index: episode - 1 };
    return absoluteWalk();
  });
}

/* ---------- 5. lien:<id> → embed URL ---------- */

function resolveRef(ref, page) {
  if (typeof ref !== "string" || !ref) return Promise.resolve(null);
  if (ref.indexOf("lien:") !== 0) return Promise.resolve(new URL(ref, page.url).href);
  var url = BASE + "/api/lien.php?j=" + encodeURIComponent(page.jeton) + "&l=" + encodeURIComponent(ref.slice(5));
  return tfetch(url, { headers: { "User-Agent": UA, Referer: page.url, Accept: "application/json" } })
    .then(function (r) { return r.json(); })
    .then(function (d) { return d && d.u ? d.u : null; })
    .catch(function () { return null; });
}

/* ---------- 6. embed → direct video ---------- */

/** Dean Edwards p.a.c.k.e.r decoder — pure string substitution, nothing is executed. */
function unpack(html) {
  var m = html.match(/}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/);
  if (!m) return null;
  var p = m[1];
  var a = parseInt(m[2], 10);
  var c = parseInt(m[3], 10);
  var k = m[4].split("|");
  function enc(n) {
    return (n < a ? "" : enc(Math.floor(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  }
  var dict = {};
  while (c--) dict[enc(c)] = k[c] || enc(c);
  return p.replace(/\\'/g, "'").replace(/\b\w+\b/g, function (w) {
    return Object.prototype.hasOwnProperty.call(dict, w) ? dict[w] : w;
  });
}

var VIDEO_RE = /(?:https?:)?\/\/[^"'\s\\]+?\.(?:m3u8|mp4)(?:\?[^"'\s\\]*)?/gi;

function pickVideo(text) {
  var found = (text.match(VIDEO_RE) || []).filter(function (u) {
    return !/test-videos\.co\.uk|big_buck_bunny|\/thumb|\.jpg/i.test(u);
  });
  var m3u8 = found.filter(function (u) { return /\.m3u8/i.test(u); })[0];
  var url = m3u8 || found[0];
  return url ? (url.indexOf("//") === 0 ? "https:" + url : url) : null;
}

// Hosts we can't extract a video from — skip them to save time:
//   embed4me (JS-only player, often never answers)
var SKIP_HOSTS = /embed4me\.com/i;

/* ---------- VOE (random mirror domains → detected by page content) ---------- */

var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** base64 → binary string (Hermes may lack atob/Buffer). */
function b64decode(s) {
  s = s.replace(/[^A-Za-z0-9+/]/g, "");
  var out = "";
  var buf = 0;
  var bits = 0;
  for (var i = 0; i < s.length; i++) {
    buf = (buf << 6) | B64.indexOf(s.charAt(i));
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buf >> bits) & 0xff);
    }
  }
  return out;
}

/**
 * VOE puts the player config in <script type="application/json">["<encoded>"]</script>.
 * Decoding (string ops only): rot13 → strip junk markers → base64 → char code −3 → reverse → base64 → JSON.
 */
function decodeVoe(html) {
  var m = html.match(/<script type="application\/json">\s*(\[[\s\S]*?\])\s*<\/script>/);
  if (!m) return null;
  try {
    var s = JSON.parse(m[1])[0];
    s = s.replace(/[a-zA-Z]/g, function (c) {
      var b = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b);
    });
    ["@$", "^^", "~@", "%?", "*~", "!!", "#&"].forEach(function (p) {
      s = s.split(p).join("");
    });
    s = b64decode(s);
    var shifted = "";
    for (var i = 0; i < s.length; i++) shifted += String.fromCharCode(s.charCodeAt(i) - 3);
    s = b64decode(shifted.split("").reverse().join(""));
    var cfg = JSON.parse(s);
    return cfg.source || cfg.direct_access_url || null;
  } catch (e) {
    return null;
  }
}

// VOE redirector host → real player host, learned at runtime (the redirector is often slow: 0.1-2.7 s).
var _voeHostMap = {};

/** Fetches an embed page, following VOE's JS redirect page (window.location.href = '…') up to twice. */
function fetchEmbedPage(url, hops) {
  hops = hops || 0;
  var u = new URL(url);
  if (hops === 0 && _voeHostMap[u.hostname]) {
    // Skip the redirector we already know (same /e/<id> path on the target host)
    var direct = "https://" + _voeHostMap[u.hostname] + u.pathname;
    return fetchEmbedPage(direct, 1).catch(function () {
      delete _voeHostMap[u.hostname];
      return fetchEmbedPage(url, 2);
    });
  }
  return getText(url, { "User-Agent": UA, Referer: BASE + "/" }).then(function (html) {
    var redir = /permanentToken|<title>Redirecting/i.test(html) && html.match(/window\.location\.href\s*=\s*'(https?:\/\/[^']+)'/);
    if (redir && hops < 2) {
      var target = new URL(redir[1]);
      if (target.pathname === u.pathname) _voeHostMap[u.hostname] = target.hostname;
      return fetchEmbedPage(redir[1], hops + 1);
    }
    return { html: html, url: url };
  });
}

function resolveEmbed(embedUrl) {
  var host = new URL(embedUrl).hostname.replace(/^www\./, "");
  if (SKIP_HOSTS.test(host)) return Promise.resolve(null);
  return fetchEmbedPage(embedUrl)
    .then(function (page) {
      var html = page.html;
      var origin = new URL(page.url).origin + "/";
      var voe = decodeVoe(html);
      if (voe) {
        return { url: voe, host: "voe.sx", headers: { "User-Agent": UA, Referer: origin, Origin: origin.slice(0, -1) } };
      }
      var url = null;
      if (/sibnet\.ru/.test(host)) {
        var s = html.match(/player\.src\(\[\{src:\s*"([^"]+)"/) || html.match(/src:\s*"(\/v\/[^"]+\.mp4)"/);
        if (s) url = new URL(s[1], "https://video.sibnet.ru").href;
      }
      if (!url) url = pickVideo(html);
      if (!url) {
        var unpacked = unpack(html);
        if (unpacked) url = pickVideo(unpacked);
      }
      if (!url) return null;
      return { url: url, host: host, headers: { "User-Agent": UA, Referer: origin, Origin: origin.slice(0, -1) } };
    })
    .catch(function () { return null; });
}

/* ---------- stream info (labels like the Purstream provider) ---------- */

function getEpisodeInfo(tmdbId, season, episode) {
  var url =
    "https://api.themoviedb.org/3/tv/" + tmdbId + "/season/" + season + "/episode/" + episode +
    "?api_key=" + TMDB_KEY + "&language=fr-FR";
  return getJson(url)
    .then(function (d) {
      return { name: d.name || null, runtime: d.runtime || null };
    })
    .catch(function () {
      return {};
    });
}

function heightLabel(h) {
  if (h >= 2000) return "4K";
  if (h >= 1000) return "1080p";
  if (h >= 700) return "720p";
  if (h >= 460) return "480p";
  return h + "p";
}

/**
 * Replaces an HLS master playlist by its best variant playlist.
 * Why: given a master, mpv/ffmpeg opens and probes EVERY variant before playing
 * (measured: ~4-5 s on ansembed/uqload vs ~1.3-1.8 s with the variant directly).
 * Mutates v.url and returns the quality label, or null if unknown.
 */
function pickBestVariant(v) {
  if (!/\.m3u8/i.test(v.url)) return Promise.resolve(null);
  // short timeout: on failure we just keep the master URL
  return tfetch(v.url, { headers: v.headers }, 2500)
    .then(function (r) {
      return r.ok ? r.text() : "";
    })
    .then(function (text) {
      var lines = text.split(/\r?\n/);
      var best = null;
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF:") !== 0) continue; // ignores I-FRAME entries
        var uri = (lines[i + 1] || "").trim();
        if (!uri || uri[0] === "#") continue;
        var h = parseInt((lines[i].match(/RESOLUTION=\d+x(\d+)/) || [])[1], 10) || 0;
        var bw = parseInt((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1], 10) || 0;
        if (!best || h > best.h || (h === best.h && bw > best.bw)) best = { uri: uri, h: h, bw: bw };
      }
      if (!best) return null; // already a media playlist
      v.url = new URL(best.uri, v.url).href;
      return best.h ? heightLabel(best.h) : null;
    })
    .catch(function () {
      return null;
    });
}

function hostLabel(host) {
  var h = host.split(".");
  var n = h.length > 1 ? h[h.length - 2] : host;
  return n.charAt(0).toUpperCase() + n.slice(1);
}

function buildStream(v, lang, playerN, quality, ctx) {
  var q = quality || "HD";
  var isVF = lang.indexOf("vf") === 0;
  var audio = isVF ? "VF" : "VOSTFR";
  var flags = isVF ? "🇫🇷" : "🇯🇵 • 🇫🇷";
  var format = /\.mp4/i.test(v.url) ? "MP4" : "M3U8";

  var player = hostLabel(v.host);
  var line1 = "📡 " + player + " (lecteur " + playerN + ") | 🔥 " + q + " | 🔊 " + audio;
  var line2 =
    "🎬 S" + ctx.season + " E" + ctx.episode +
    (ctx.ep && ctx.ep.name ? " - " + ctx.ep.name : "") + " | " + ctx.showName;
  var line3 =
    "🎯 " + format + " | 🗣️ " + flags +
    (ctx.ep && ctx.ep.runtime ? " | ⏱️ " + ctx.ep.runtime + " min" : "");
  var title = line1 + "\n" + line2 + "\n" + line3;

  return {
    name: "Anime-Sama | " + player + " | " + q.toLowerCase() + " | " + audio,
    title: title,
    size: title,
    description: title,
    url: v.url,
    quality: q,
    format: format.toLowerCase(),
    headers: v.headers,
  };
}

var Q_RANK = { "4K": 4, "1080p": 3, "720p": 2, "480p": 1 };

/* ---------- entry point ---------- */

function getStreams(tmdbId, mediaType, season, episode) {
  if (mediaType !== "tv") return Promise.resolve([]);
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;
  log("getStreams tv " + tmdbId + " S" + season + "E" + episode);

  var slug;
  var ctx = { season: season, episode: episode, showName: "", ep: {} };
  var epInfoP = getEpisodeInfo(tmdbId, season, episode); // in parallel with everything else

  return Promise.all([getTmdb(tmdbId), resolveBase()])
    .then(function (r) {
      var tmdb = r[0];
      log("titres: " + JSON.stringify(tmdb.titles));
      if (!tmdb.isAnimation) throw new Error("pas un anime (genre TMDB Animation absent)");
      ctx.showName = tmdb.titles[0] || "";
      return findSlug(tmdb).then(function (s) {
        if (!s) throw new Error("introuvable sur anime-sama");
        slug = s;
        log("slug: " + slug);
        return getSeasonPaths(slug).then(function (paths) {
          if (!paths.length) throw new Error("aucune saison");
          return locateEpisode(slug, paths, tmdb, season, episode);
        });
      });
    })
    .then(function (loc) {
      if (!loc) throw new Error("épisode introuvable");
      log("→ " + loc.path + " épisode #" + (loc.index + 1));
      return Promise.all(
        LANGS.map(function (lang) {
          return getSeasonPage(slug, loc.path, lang)
            .then(function (page) {
              return Promise.all(
                page.players.map(function (pl) {
                  return resolveRef(pl.list[loc.index], page)
                    .then(function (embed) { return embed ? resolveEmbed(embed) : null; })
                    .then(function (v) {
                      if (!v) return null;
                      return Promise.all([pickBestVariant(v), epInfoP]).then(function (r) {
                        ctx.ep = r[1];
                        return buildStream(v, lang, pl.n, r[0], ctx);
                      });
                    });
                })
              );
            })
            .catch(function () { return []; });
        })
      );
    })
    .then(function (lists) {
      var seen = {};
      var streams = [].concat.apply([], lists).filter(function (s) {
        if (!s || seen[s.url]) return false;
        return (seen[s.url] = true);
      });
      // VOSTFR before VF (keeps the language order), best quality first within each
      // then fastest-starting hosts first (measured: voe ~0.7 s, ansembed ~1 s, uqload ~3-4 s)
      var hostRank = function (s) {
        return /Voe|Ansembed/.test(s.name) ? 0 : /Uqload/.test(s.name) ? 2 : 1;
      };
      streams.sort(function (a, b) {
        var la = a.name.indexOf("VOSTFR") !== -1 ? 0 : 1;
        var lb = b.name.indexOf("VOSTFR") !== -1 ? 0 : 1;
        return la - lb || (Q_RANK[b.quality] || 0) - (Q_RANK[a.quality] || 0) || hostRank(a) - hostRank(b);
      });
      log(streams.length + " flux");
      return streams;
    })
    .catch(function (e) {
      // The site may have just moved: look for the domain again on the next call
      // (not for non-anime shows, which never touched the site).
      if (!/pas un anime/.test(e.message)) _base = null;
      console.error("[Anime-Sama] " + e.message);
      return [];
    });
}

module.exports = { getStreams: getStreams };

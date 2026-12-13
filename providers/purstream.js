/**
 * Nuvio provider — Purstream (films & séries VF/VOSTFR)
 *
 * Based on the All-in-One-Nuvio purstream provider (github.com/NuvioPlugin/All-in-One-Nuvio),
 * deobfuscated, with one fix:
 *
 *   FIX (sound but black screen): purstream's master.m3u8 lists video+audio muxed
 *   in the variant .ts segments AND separate alternate audio renditions. Nuvio desktop
 *   follows the alternate audio and drops the video. We now hand Nuvio the
 *   self-contained variant playlist (e.g. 720p/playlist.m3u8: H.264 + VF + VO audio),
 *   pass the WebVTT subtitles as Nuvio subtitle tracks, and keep the master as fallback.
 *
 * Runtime: Hermes — native fetch, CommonJS, no async/await.
 */

// Official page that tracks Purstream's current domain (it survives domain changes).
var PURSTREAM_WIKI = "https://purstream.wiki";
// Used if purstream.wiki is down; tried after the domains it names.
var FALLBACK_DOMAINS = ["purstream.eat", "purstream.club"];
var DOMAIN_TTL_MS = 30 * 60 * 1000;
// Set from the working domain by applyPurstreamDomain() before any Purstream request.
var PURSTREAM_API = null;
var PURSTREAM_REFERER = null;
var PURSTREAM_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
var TMDB_KEY = "f3d757824f08ea2cff45eb8f47ca3a1e";

function purHeaders() {
  return { "User-Agent": PURSTREAM_UA, Referer: PURSTREAM_REFERER };
}

/* ---------- TMDB ---------- */

function getTmdbDetails(tmdbId, mediaType) {
  var url =
    "https://api.themoviedb.org/3/" + (mediaType === "tv" ? "tv" : "movie") + "/" + tmdbId +
    "?api_key=" + TMDB_KEY + "&language=en-US";
  return fetch(url)
    .then(function (r) { return r.json(); })
    .then(function (d) {
      var date = d.release_date || d.first_air_date || "";
      var duration = "";
      if (mediaType === "movie" && d.runtime) duration = d.runtime + " min";
      else if (mediaType === "tv" && d.episode_run_time && d.episode_run_time.length > 0)
        duration = d.episode_run_time[0] + " min";
      return { enName: d.title || d.name || "Purstream", year: date ? date.split("-")[0] : "", duration: duration };
    })
    .catch(function () {
      return { enName: "Purstream", year: "", duration: "" };
    });
}

function getEpisodeInfo(tmdbId, season, episode) {
  if (!tmdbId || !season || !episode) return Promise.resolve(null);
  var url =
    "https://api.themoviedb.org/3/tv/" + tmdbId + "/season/" + season + "/episode/" + episode +
    "?api_key=" + TMDB_KEY + "&language=en-US";
  return fetch(url)
    .then(function (r) { return r.json(); })
    .then(function (d) {
      return { name: d.name || null, duration: d.runtime ? d.runtime + " min" : null };
    })
    .catch(function () { return null; });
}

function extractYear(s) {
  if (!s) return null;
  var m = String(s).match(/(\d{4})/);
  return m ? parseInt(m[1], 10) : null;
}

function getTmdbSearchMeta(tmdbId, mediaType) {
  var url =
    "https://api.themoviedb.org/3/" + (mediaType === "tv" ? "tv" : "movie") + "/" + tmdbId +
    "?language=fr-FR&api_key=" + TMDB_KEY;
  return fetch(url)
    .then(function (r) { return r.json(); })
    .then(function (d) {
      return {
        fr: d.title || d.name,
        orig: d.original_title || d.original_name,
        year: extractYear(d.release_date || d.first_air_date),
      };
    });
}

/* ---------- Purstream domain ---------- */

var DOMAIN_TIMEOUT_MS = 5000;

/** fetch() with a timeout, so one dead domain can't stall the lookup. */
function tfetch(url, opts, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () {
      reject(new Error("timeout " + url));
    }, ms || DOMAIN_TIMEOUT_MS);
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

function wikiJson(path) {
  return tfetch(PURSTREAM_WIKI + path, { headers: { "User-Agent": PURSTREAM_UA } })
    .then(function (r) {
      return r.ok ? r.json() : {};
    })
    .catch(function () {
      return {};
    });
}

/** Domains named by purstream.wiki: /api/status's "domain", then the "main" server of /api/server-status. */
function listedDomains() {
  return Promise.all([wikiJson("/api/status"), wikiJson("/api/server-status")]).then(function (r) {
    var out = [];
    if (r[0] && typeof r[0].domain === "string") out.push(r[0].domain);
    ((r[1] && r[1].servers) || []).forEach(function (s) {
      var host = s && s.id === "main" && typeof s.url === "string" && (s.url.match(/^https?:\/\/([^\/]+)/) || [])[1];
      if (host) out.push(host);
    });
    return out;
  });
}

function endpointFor(domain) {
  domain = domain.replace(/^www\./, "");
  return { api: "https://api." + domain + "/api/v1", referer: "https://" + domain + "/" };
}

/** A domain works only if its API answers a real search. */
function probeDomain(domain) {
  var ep = endpointFor(domain);
  return tfetch(ep.api + "/search-bar/search/" + encodeURIComponent("inception"), {
    headers: { "User-Agent": PURSTREAM_UA, Referer: ep.referer },
  })
    .then(function (r) {
      return r.json();
    })
    .then(function (json) {
      if (!json || json.type !== "success") throw new Error("API muette sur " + domain);
      return ep;
    });
}

var _endpoint = null; // { p: Promise<endpoint>, t: timestamp }

/** Finds a working Purstream domain: all candidates probed at once, first to answer wins. */
function detectPurstreamDomain() {
  if (_endpoint && Date.now() - _endpoint.t < DOMAIN_TTL_MS) return _endpoint.p;
  var p = listedDomains().then(function (listed) {
    var candidates = listed
      .map(function (d) {
        return d.toLowerCase().replace(/^www\./, "");
      })
      .concat(FALLBACK_DOMAINS)
      .filter(function (d, i, a) {
        return /^purstream\.[a-z0-9.-]+$/.test(d) && a.indexOf(d) === i;
      });
    return new Promise(function (resolve, reject) {
      var left = candidates.length;
      if (!left) reject(new Error("aucun domaine"));
      candidates.forEach(function (d) {
        probeDomain(d).then(resolve, function () {
          if (--left === 0) reject(new Error("aucun domaine Purstream ne répond"));
        });
      });
    });
  });
  _endpoint = { p: p, t: Date.now() };
  p.catch(function () {
    _endpoint = null;
  });
  return p;
}

function applyPurstreamDomain(ep) {
  PURSTREAM_API = ep.api;
  PURSTREAM_REFERER = ep.referer;
}

/* ---------- Purstream search / sources ---------- */

function cleanTitle(t) {
  if (!t) return "";
  return t
    .toLowerCase()
    .replace(/[àáâãäå]/g, "a")
    .replace(/[èéêë]/g, "e")
    .replace(/[ìíîï]/g, "i")
    .replace(/[òóôõö]/g, "o")
    .replace(/[ùúûü]/g, "u")
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findPurstreamIdByTitle(title, mediaType, year) {
  return fetch(PURSTREAM_API + "/search-bar/search/" + encodeURIComponent(title), { headers: purHeaders() })
    .then(function (r) { return r.json(); })
    .then(function (json) {
      var items =
        json.data.items.movies && json.data.items.movies.items ? json.data.items.movies.items : [];
      if (items.length === 0) throw new Error("no results");
      var wanted = cleanTitle(title);
      var match =
        items.find(function (it) {
          var y = extractYear(it.release_date);
          return cleanTitle(it.title) === wanted && (Math.abs(year - y) <= 1 || !year);
        }) || items[0];
      return match.id;
    });
}

function fetchMovieSources(id) {
  return fetch(PURSTREAM_API + "/media/" + id + "/sheet", { headers: purHeaders() })
    .then(function (r) { return r.json(); })
    .then(function (json) { return json.data.items.urls || []; });
}

function fetchEpisodeSources(id, season, episode) {
  return fetch(
    PURSTREAM_API + "/stream/" + id + "/episode?season=" + (season || 1) + "&episode=" + (episode || 1),
    { headers: purHeaders() }
  )
    .then(function (r) { return r.json(); })
    .then(function (json) { return json.data.items.sources || []; });
}

/* ---------- labels ---------- */

function parseLang(name) {
  var s = (name || "").toUpperCase();
  if (s.indexOf("VOSTFR") !== -1) return "VOSTFR";
  if (s.indexOf("VF") !== -1) return "VF";
  return "Dual-Audio";
}

function parseQuality(name) {
  var s = (name || "").toUpperCase();
  if (s.indexOf("4K") !== -1) return "4K";
  if (s.indexOf("1080") !== -1) return "1080p";
  if (s.indexOf("720") !== -1) return "720p";
  return "HD";
}

function buildPurstreamTitle(meta, quality, lang, format, season, episode, epInfo, sourceName) {
  var q = quality.toLowerCase().replace(/p/g, "") + "p";
  var audio = "VF";
  var flags = "🇫🇷";
  var tag = (String(sourceName) + " " + String(lang)).toUpperCase();
  if (tag.indexOf("MULTI") !== -1 || tag.indexOf("DUAL") !== -1) {
    audio = "Dual-Audio";
    flags = "🇺🇸 • 🇫🇷";
  } else if (tag.indexOf("VOST") !== -1) {
    audio = "VOSTFR";
    flags = "🇺🇸 • 🇫🇷";
  }

  var line1 = "🎬 ";
  if (season && episode) {
    line1 += "S" + season + " E" + episode + (epInfo && epInfo.name ? " - " + epInfo.name : "") + " | " + meta.enName;
  } else {
    line1 += meta.enName + (meta.year ? " - " + meta.year : "");
  }

  var line2 = "🔥 " + q + " | 🔊 " + audio + " | 🗣️ " + flags;

  var codec = "H.264";
  if (tag.indexOf("HEVC") !== -1 || tag.indexOf("X265") !== -1 || tag.indexOf("H265") !== -1) codec = "H.265";
  var duration = epInfo && epInfo.duration ? epInfo.duration : meta.duration;
  var line3 =
    "🎯 " + (format || "M3U8").toUpperCase() + " • " + codec + " | 🎧 AAC" + (duration ? " | " + duration : "");

  return line1 + "\n" + line2 + "\n" + line3;
}

/* ---------- FIX: master.m3u8 → self-contained variant playlists ---------- */

var LANG_ISO1 = { fre: "fr", fra: "fr", fr: "fr", eng: "en", en: "en" };

function m3u8Attr(line, name) {
  var m = line.match(new RegExp(name + '=(?:"([^"]*)"|([^,]*))'));
  return m ? m[1] || m[2] : null;
}

/**
 * Returns [{ url, quality }] for each video variant of a master playlist (best first),
 * plus the subtitle tracks. Resolves to null when the URL is not a master playlist.
 */
function expandMaster(masterUrl, headers) {
  if (!/\.m3u8(\?|$)/i.test(masterUrl)) return Promise.resolve(null);
  return fetch(masterUrl, { headers: headers })
    .then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.text();
    })
    .then(function (text) {
      var lines = text.split(/\r?\n/);
      var variants = [];
      var subtitles = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.indexOf("#EXT-X-MEDIA:") === 0 && m3u8Attr(line, "TYPE") === "SUBTITLES" && m3u8Attr(line, "URI")) {
          var lang = (m3u8Attr(line, "LANGUAGE") || "").toLowerCase();
          subtitles.push({
            url: new URL(m3u8Attr(line, "URI"), masterUrl).href,
            language: LANG_ISO1[lang] || lang,
            name: m3u8Attr(line, "NAME") || lang,
            headers: headers,
          });
        } else if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
          var uri = (lines[i + 1] || "").trim();
          if (!uri || uri[0] === "#") continue;
          var res = m3u8Attr(line, "RESOLUTION");
          var h = res ? parseInt(res.split("x")[1], 10) : 0;
          variants.push({
            url: new URL(uri, masterUrl).href,
            height: h,
            bw: parseInt(m3u8Attr(line, "BANDWIDTH"), 10) || 0,
          });
        }
      }
      if (!variants.length) return null; // already a media playlist
      variants.sort(function (a, b) { return b.height - a.height || b.bw - a.bw; });
      return {
        subtitles: subtitles,
        variants: variants.map(function (v) {
          return { url: v.url, quality: v.height >= 2000 ? "4K" : v.height ? v.height + "p" : null };
        }),
      };
    })
    .catch(function () { return null; });
}

/** Turns one purstream source into Nuvio streams (variant(s) first, master last). */
function buildStreams(src, meta, season, episode, epInfo) {
  var headers = purHeaders();
  var lang = parseLang(src.name);
  var format = src.url.match(/\.mp4/i) ? "mp4" : src.format || "m3u8";

  function make(url, quality, subtitles, suffix) {
    var title = buildPurstreamTitle(meta, quality, lang, format, season, episode, epInfo, src.name);
    var s = {
      name: "Purstream | " + quality.toLowerCase() + " | " + lang + (suffix || ""),
      title: title,
      size: title,
      description: title,
      url: url,
      quality: "",
      language: "",
      format: format,
      headers: headers,
    };
    if (subtitles && subtitles.length) s.subtitles = subtitles;
    return s;
  }

  var labelQuality = parseQuality(src.name);
  return expandMaster(src.url, headers).then(function (exp) {
    if (!exp) return [make(src.url, labelQuality)];
    // Only the self-contained variant playlists: the master (same video, mislabelled "1080p"
    // by purstream) gives a black picture on Nuvio desktop.
    return exp.variants.map(function (v) {
      return make(v.url, v.quality || labelQuality, exp.subtitles);
    });
  });
}

/* ---------- entry point ---------- */

function getStreams(tmdbId, mediaType, season, episode) {
  return Promise.all([
    getTmdbDetails(tmdbId, mediaType),
    mediaType === "tv" ? getEpisodeInfo(tmdbId, season, episode) : Promise.resolve(null),
    detectPurstreamDomain(),
    getTmdbSearchMeta(tmdbId, mediaType),
  ])
    .then(function (r) {
      var meta = r[0];
      var epInfo = r[1];
      var search = r[3];
      applyPurstreamDomain(r[2]);

      return findPurstreamIdByTitle(search.fr, mediaType, search.year)
        .catch(function () {
          return findPurstreamIdByTitle(search.orig, mediaType, search.year);
        })
        .then(function (id) {
          if (mediaType === "tv") {
            return fetchEpisodeSources(id, season, episode).then(function (sources) {
              return sources.map(function (s) {
                return { url: s.stream_url, name: s.source_name, format: s.format };
              });
            });
          }
          return fetchMovieSources(id).then(function (urls) {
            return urls.filter(function (u) {
              return u.url && (/\.m3u8/i.test(u.url) || /\.mp4/i.test(u.url));
            });
          });
        })
        .then(function (sources) {
          var s = mediaType === "tv" ? season : null;
          var e = mediaType === "tv" ? episode : null;
          return Promise.all(
            sources.map(function (src) {
              return buildStreams(src, meta, s, e, epInfo);
            })
          );
        })
        .then(function (lists) {
          return [].concat.apply([], lists);
        });
    })
    .catch(function () {
      // The site may have just moved: look for the domain again on the next call.
      _endpoint = null;
      return [];
    });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
} else {
  global.getStreams = getStreams;
}

/**
 * Nuvio provider — france.tv (programmes jeunesse gratuits, Okoo)
 *
 * Nuvio calls getStreams(tmdbId, "tv", season, episode).
 * Runtime: Hermes — native fetch, CommonJS, no async/await.
 *
 * Flow:
 *   1. index.json (built daily by the catalog GitHub Action): TMDB id → france.tv show path
 *   2. show season page (?page=N) → episode link labelled "S1 E2 - Titre"
 *   3. episode page → video id (uuid)
 *   4. k7.ftven.fr (France TV player service) → HLS / DASH manifest (no DRM on these)
 *   5. hdfauth.ftven.fr → signed URL (valid a few hours)
 */

var INDEX_URL = "https://raw.githubusercontent.com/Ashuraa/NuvioFrPlugin/catalog/francetv/index.json";
var SITE = "https://www.france.tv";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
var TIMEOUT_MS = 6000;

var _index = null;
var _indexAt = 0;

function log(m) {
  console.log("[France.tv] " + m);
}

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

function getText(url) {
  return tfetch(url, { headers: { "User-Agent": UA, "Accept-Language": "fr-FR,fr" } }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
    return r.text();
  });
}

function getJson(url) {
  return tfetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
    return r.json();
  });
}

/* ---------- 1. index ---------- */

function getIndex() {
  if (_index && Date.now() - _indexAt < 6 * 3600 * 1000) return Promise.resolve(_index);
  return getJson(INDEX_URL).then(function (idx) {
    _index = idx;
    _indexAt = Date.now();
    return idx;
  });
}

var SHOWS_URL = "https://raw.githubusercontent.com/Ashuraa/NuvioFrPlugin/catalog/francetv/shows/";
var _maps = {};

/** { "season:episode": "/path/episode.html" } synced by the daily build; {} if missing. */
function getShowMap(tmdbId) {
  var c = _maps[tmdbId];
  if (c && Date.now() - c.at < 6 * 3600 * 1000) return Promise.resolve(c.map);
  return getJson(SHOWS_URL + tmdbId + ".json")
    .catch(function () { return {}; })
    .then(function (map) {
      _maps[tmdbId] = { map: map, at: Date.now() };
      return map;
    });
}

/* ---------- 2. episode link ---------- */

function decode(s) {
  return (s || "")
    .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(+d); })
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Episode cards on a listing page: [{ url, season, episode, title }] + last page number. */
function parseListing(html) {
  var eps = [];
  // card: <a href=".../123-slug.html"><div><span>Show name</span><div><span>S1 E2 - Title</span>
  var re = /href="(\/[^"]+\/\d+-[^"]+\.html)"[\s\S]{0,400}?(?:<span[^>]*>([^<]+)<\/span>[\s\S]{0,200}?)?>S(\d+) E(\d+)(?: - ([^<]*))?</g;
  var m;
  while ((m = re.exec(html))) {
    eps.push({
      url: SITE + m[1],
      show: decode(m[2] || "").trim(),
      season: +m[3],
      episode: +m[4],
      title: decode(m[5] || "").trim(),
    });
  }
  var pages = 1;
  var p = /href="\?page=(\d+)"/g;
  while ((m = p.exec(html))) pages = Math.max(pages, +m[1]);
  var show = decode((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || "");
  return { eps: eps, pages: pages, show: show };
}

function findEpisode(showPath, season, episode) {
  var seasonUrl = SITE + showPath + "saison-" + season + "/";

  function pick(list) {
    return list.filter(function (e) { return e.season === season && e.episode === episode; })[0] || null;
  }

  function searchListing(baseUrl) {
    return getText(baseUrl).then(function (html) {
      var first = parseListing(html);
      var hit = pick(first.eps);
      if (hit || first.pages <= 1) return { ep: hit, show: first.show };
      // other pages in parallel (france.tv shows 10 episodes per page)
      var urls = [];
      for (var p = 2; p <= Math.min(first.pages, 20); p++) urls.push(baseUrl + "?page=" + p);
      return Promise.all(
        urls.map(function (u) {
          return getText(u).then(parseListing).catch(function () { return { eps: [] }; });
        })
      ).then(function (pages) {
        var all = [].concat.apply([], pages.map(function (x) { return x.eps; }));
        return { ep: pick(all), show: first.show };
      });
    });
  }

  // france.tv "saison-N" folders don't always match the real season: e.g. Peppa Pig's
  // saison-8 page holds S3E8, S5E1, S7E5… The "Sx Ey" card label is reliable, so if the
  // episode isn't in its own folder, look through the show's other folders.
  function searchOtherSeasons(prev) {
    if (prev && prev.ep) return prev;
    return getText(SITE + showPath)
      .then(function (html) {
        var re = new RegExp('href="' + showPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '(saison-\\d+)/"', "g");
        var folders = {}, m;
        while ((m = re.exec(html))) folders[m[1]] = true;
        delete folders["saison-" + season];
        var list = Object.keys(folders).slice(0, 25);
        if (!list.length) return prev || { ep: null };
        return Promise.all(
          list.map(function (f) {
            return searchListing(SITE + showPath + f + "/").catch(function () { return { ep: null }; });
          })
        ).then(function (res) {
          var hit = res.filter(function (r) { return r.ep; })[0];
          return hit || prev || { ep: null };
        });
      })
      .catch(function () { return prev || { ep: null }; });
  }

  return searchListing(seasonUrl)
    .catch(function () {
      // single-season shows list their episodes on the show page itself
      return searchListing(SITE + showPath);
    })
    .then(searchOtherSeasons);
}

/* ---------- 3-5. video ---------- */

/**
 * The episode's OWN video id. The page also embeds other videos (next episodes,
 * suggestions), so never fall back to "any uuid": that played the wrong episode.
 */
function videoIds(html) {
  var own = html.match(/playerReplayId\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/) ||
    html.match(/video_factory_id\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
  if (own) return [own[1]];
  var counts = {};
  var re = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  var m;
  while ((m = re.exec(html))) counts[m[0]] = (counts[m[0]] || 0) + 1;
  // unknown page layout: only the most frequent id, never the others
  return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 1);
}

function k7(id, browser) {
  return getJson(
    "https://k7.ftven.fr/videos/" + id +
      "?country_code=FR&device_type=desktop&browser=" + browser + "&domain=www.france.tv&capabilities=gpl"
  );
}

function sign(url) {
  return getJson("https://hdfauth.ftven.fr/esi/TA?format=json&url=" + encodeURIComponent(url)).then(function (d) {
    return d.url;
  });
}

/** First uuid on the page that the player service knows, without DRM. */
/** The episode's video, only if France TV serves it without DRM. */
function resolveVideo(ids) {
  if (!ids.length) return Promise.reject(new Error("vidéo introuvable"));
  var id = ids[0];
  // read the body even on HTTP errors: France TV puts its error code there
  return tfetch(
    "https://k7.ftven.fr/videos/" + id +
      "?country_code=FR&device_type=desktop&browser=safari&domain=www.france.tv&capabilities=gpl",
    { headers: { "User-Agent": UA, Accept: "application/json" } }
  ).then(function (r) {
    return r.json();
  }).catch(function () {
    return {};
  }).then(function (d) {
    // code 2019 = only served to DRM-capable players: not playable here
    if (d.code === 2019 || (d.video && d.video.drm)) throw new Error("épisode protégé par DRM sur france.tv");
    if (!d.video || !d.video.url) throw new Error("vidéo indisponible" + (d.code ? " (code " + d.code + ")" : ""));
    return { id: id, info: d };
  });
}

function bestQuality(masterUrl) {
  return tfetch(masterUrl, { headers: { "User-Agent": UA } }, 3000)
    .then(function (r) { return r.ok ? r.text() : ""; })
    .then(function (t) {
      var best = 0, re = /RESOLUTION=\d+x(\d+)/g, m;
      while ((m = re.exec(t))) best = Math.max(best, +m[1]);
      return best >= 1000 ? "1080p" : best >= 700 ? "720p" : best >= 460 ? "480p" : best ? best + "p" : "HD";
    })
    .catch(function () { return "HD"; });
}

/* ---------- entry point ---------- */

function getStreams(tmdbId, mediaType, season, episode) {
  if (mediaType !== "tv") return Promise.resolve([]);
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;

  var found;
  return getIndex()
    .then(function (idx) {
      var path = idx[String(tmdbId)];
      if (!path) return null;
      log("getStreams " + tmdbId + " S" + season + "E" + episode + " → " + path);
      // 1) synced map (TMDB numbering, matched by episode title in the daily build)
      return getShowMap(tmdbId).then(function (map) {
        var ep = map[season + ":" + episode];
        if (ep) return { ep: { url: SITE + ep, show: "", title: "" } };
        // 2) live search (episodes added since the last build)
        return findEpisode(path, season, episode);
      });
    })
    .then(function (f) {
      if (!f) return [];
      if (!f.ep) throw new Error("S" + season + "E" + episode + " pas disponible sur france.tv");
      found = f;
      return getText(f.ep.url)
        .then(function (html) { return resolveVideo(videoIds(html)); })
        .then(function (v) {
          return Promise.all([
            sign(v.info.video.url),
            k7(v.id, "chrome").then(function (d) {
              return d.video && d.video.url && !d.video.drm ? sign(d.video.url) : null;
            }).catch(function () { return null; }),
          ]).then(function (urls) {
            return bestQuality(urls[0]).then(function (q) {
              return buildStreams(urls[0], urls[1], q, v.info);
            });
          });
        });
    })
    .catch(function (e) {
      console.error("[France.tv] " + e.message);
      return [];
    });

  function buildStreams(hls, dash, q, info) {
    var minutes = info.video && info.video.duration ? Math.round(info.video.duration / 60) : null;
    // show name from the episode card; the player service's title is sometimes the episode's
    var meta = info.meta || {};
    var epTitle = found.ep.title || meta.additional_title || "";
    var show = found.ep.show || meta.title || "";
    if (/france tv|france\.tv|replay/i.test(show) || show === epTitle) show = "";
    var line2 = "🎬 S" + season + " E" + episode + (epTitle ? " - " + epTitle : "") + (show ? " | " + show : "");
    var headers = { "User-Agent": UA };

    function make(url, kind, note) {
      var title =
        "📡 France.tv (" + kind + ") | 🔥 " + q + " | 🔊 VF\n" +
        line2 + "\n" +
        "🎯 " + (kind === "HLS" ? "M3U8" : "MPD") + " • gratuit" + (note ? " • " + note : "") +
        (minutes ? " | ⏱️ " + minutes + " min" : "");
      return {
        name: "France.tv | " + q.toLowerCase() + " | VF | " + kind,
        title: title,
        size: title,
        description: title,
        url: url,
        quality: q,
        format: kind === "HLS" ? "m3u8" : "mpd",
        headers: headers,
      };
    }

    var out = [];
    if (hls) out.push(make(hls, "HLS", "sous-titres intégrés"));
    if (dash) out.push(make(dash, "DASH", "si écran noir en HLS"));
    log(out.length + " flux");
    return out;
  }
}

module.exports = { getStreams: getStreams };

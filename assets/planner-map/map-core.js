/* プランナーQRマップ（G-3）: 地図の計算だけを持つ純関数。browser（window.PlannerMapCore）と Node test の両方から使う。
 *
 * - 表示 zoom から server の data tile 段（6 / 10 / 14、G-2 / HD-PLANNERQRMAP-008）を選ぶ
 * - 画面の範囲を覆う data tile だけを列挙する（全件取得をしない。1 画面あたりの上限つき）
 * - 同じ tile の取得をまとめる（実行中の要求の共有 ＋ 短時間の client cache）
 * - 近い計画を画面上でまとめる（表示上の grouping。plan の identity・保存・並び順の意味は変えない）
 * - 既存 Viewer への URL（/share#fragment）を作る
 * - 地図の hash を解析する。報告用の mailto を作る
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PlannerMapCore = factory();
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SERVER_LEVELS = [6, 10, 14];
  var MIN_FETCH_ZOOM = 6;          // これより引いた表示では計画を取りに行かない（日本全体より広い）
  var MAX_TILES_PER_VIEW = 30;     // 1 画面で要求する data tile の上限（超えたら取りに行かない）

  // 初期表示（G-3.2、MVP の暫定戦略）。開いた瞬間に撮影計画の pin が見えるよう、関東〜中部が入る範囲にする。
  // zoom 8 は data tile 段 6 を使い、大きな画面（1920×1080）でも要求は十数枚に収まる（日本全体の zoom 6 は
  // 大きな画面で上限 30 枚を超え「拡大してください」だけになった = G-3.1 Human Review）。
  // 計画が全国に増えたら、存在範囲への fit・地域選択・現在地周辺・全国用の粗い index 等で別途見直す（未実装）。
  var INITIAL_VIEW = { center: [35.75, 138.6], zoom: 8 };
  var MAX_LAT = 85.05112878;

  // 表示 zoom → server の data tile 段。data tile が画面の tile より細かくならないようにする
  // （細かいと 1 画面の要求数が急増する）。
  function serverLevelFor(zoom) {
    if (!(zoom >= MIN_FETCH_ZOOM)) return null;
    if (zoom < 12) return 6;
    if (zoom < 16) return 10;
    return 14;
  }

  // server（api/_qr_map/tiles.js）と同じ式
  function tileXY(lat, lon, z) {
    var clampedLat = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
    var n = Math.pow(2, z);
    var rad = clampedLat * Math.PI / 180;
    var x = Math.floor((lon + 180) / 360 * n);
    var y = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n);
    return { x: Math.min(n - 1, Math.max(0, x)), y: Math.min(n - 1, Math.max(0, y)) };
  }

  // bounds = { north, south, east, west }（度）。日付変更線をまたぐ表示は扱わない（日本向け MVP）
  function tilesForBounds(bounds, level) {
    var nw = tileXY(bounds.north, bounds.west, level);
    var se = tileXY(bounds.south, bounds.east, level);
    var count = (se.x - nw.x + 1) * (se.y - nw.y + 1);
    if (!(count > 0)) return { tiles: [], tooMany: false };
    if (count > MAX_TILES_PER_VIEW) return { tiles: [], tooMany: true };
    var tiles = [];
    for (var x = nw.x; x <= se.x; x += 1) {
      for (var y = nw.y; y <= se.y; y += 1) {
        tiles.push({ z: level, x: x, y: y, key: level + "/" + x + "/" + y });
      }
    }
    return { tiles: tiles, tooMany: false };
  }

  // 同じ data tile の要求をまとめる。失敗は cache しない（再試行できるように）
  function createTileLoader(options) {
    var fetchJson = options.fetchJson;
    var ttlMs = options.ttlMs || 60000;
    var now = options.now || function () { return Date.now(); };
    var cache = new Map();     // key -> { at, data }
    var inflight = new Map();  // key -> Promise
    return {
      load: function (tile) {
        var hit = cache.get(tile.key);
        if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.data);
        var pending = inflight.get(tile.key);
        if (pending) return pending;
        var p = fetchJson(tile).then(function (data) {
          inflight.delete(tile.key);
          cache.set(tile.key, { at: now(), data: data });
          return data;
        }, function (error) {
          inflight.delete(tile.key);
          throw error;
        });
        inflight.set(tile.key, p);
        return p;
      },
      clear: function () { cache.clear(); }
    };
  }

  // 表示上の grouping。points = [{ plan, x, y }]（画面 px）。半径 radiusPx 以内を 1 つにまとめる。
  // 並びは plan_id 順に固定（人気・新しさ等の意味を持たせない）。plan は 1 件も変更・統合しない。
  function groupPoints(points, radiusPx) {
    var sorted = points.slice().sort(function (a, b) {
      return a.plan.plan_id < b.plan.plan_id ? -1 : a.plan.plan_id > b.plan.plan_id ? 1 : 0;
    });
    var groups = [];
    var r2 = radiusPx * radiusPx;
    sorted.forEach(function (p) {
      var target = null;
      for (var i = 0; i < groups.length; i += 1) {
        var dx = groups[i].ax - p.x;
        var dy = groups[i].ay - p.y;
        if (dx * dx + dy * dy <= r2) { target = groups[i]; break; }
      }
      if (!target) {
        target = { ax: p.x, ay: p.y, plans: [], lat: 0, lon: 0 };
        groups.push(target);
      }
      target.plans.push(p.plan);
    });
    groups.forEach(function (g) {
      var lat = 0;
      var lon = 0;
      g.plans.forEach(function (plan) { lat += plan.lat; lon += plan.lon; });
      g.lat = lat / g.plans.length;
      g.lon = lon / g.plans.length;
    });
    return groups;
  }

  // 同じ plan_id を 1 件にする（隣り合う tile の重複に備える。値は書き換えない）
  function uniquePlans(lists) {
    var seen = new Map();
    lists.forEach(function (list) {
      list.forEach(function (plan) { if (!seen.has(plan.plan_id)) seen.set(plan.plan_id, plan); });
    });
    return Array.from(seen.values());
  }

  var FRAGMENT_RE = /^[A-Za-z0-9_-]+$/;
  // 既存 Viewer（/share）へそのまま渡す。Viewer の仕様は変えない
  function viewerUrl(fragment) {
    if (typeof fragment !== "string" || !FRAGMENT_RE.test(fragment)) return null;
    return "/share#" + fragment;
  }

  // 地図の hash（#lat=&lon=&z=&plan=、HD-PLANNERQRMAPENTRY-001）。戻り値 { view: { center, zoom } | null, plan: id | null }。
  // view と plan は別々に判定する。lat・lon・z が揃って正しいときだけ view を返す（呼ぶ側は null なら INITIAL_VIEW）。
  // 同じ key が 2 回あるものは不正として扱う。percent-encoding は解かない（ここに来る値は数字と hex だけ）
  var HASH_NUMBER_RE = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
  var PLAN_ID_RE = /^[0-9a-f]{32}$/;
  var MIN_HASH_ZOOM = 5;
  var MAX_HASH_ZOOM = 18;
  function hashNumber(text) {
    if (typeof text !== "string" || !HASH_NUMBER_RE.test(text)) return null;
    var n = Number(text);
    return isFinite(n) ? n : null;
  }
  function parseMapHash(hash) {
    var params = Object.create(null);
    String(hash || "").replace(/^#/, "").split("&").forEach(function (pair) {
      var at = pair.indexOf("=");
      if (at <= 0) return;
      var key = pair.slice(0, at);
      params[key] = key in params ? null : pair.slice(at + 1);
    });
    var lat = hashNumber(params.lat);
    var lon = hashNumber(params.lon);
    var z = hashNumber(params.z);
    var valid = lat !== null && lon !== null && z !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
    return {
      view: valid ? { center: [lat, lon], zoom: Math.max(MIN_HASH_ZOOM, Math.min(MAX_HASH_ZOOM, Math.round(z))) } : null,
      plan: typeof params.plan === "string" && PLAN_ID_RE.test(params.plan) ? params.plan : null
    };
  }

  // Viewer からの中心の受け渡し（Human 決定 2026-11-06、§76 の 9）。URL に座標を載せないため、Viewer が押した瞬間に
  // localStorage へ {lat, lon, at} を置き、地図が読んで消す。古いもの・未来のもの・形の違うものは捨てる。
  // 縮尺はここの定数だけで決める。11 は serverLevelFor で data tile 段 6 になる（当サイトの log に残る範囲を広く保つ）。
  var CENTER_HANDOFF_KEY = "sidekickPlannerQrMapCenterV1";
  var CENTER_HANDOFF_ZOOM = 11;
  var CENTER_HANDOFF_MAX_AGE_MS = 60000;
  var CENTER_HANDOFF_CLOCK_SKEW_MS = 5000;
  function parseCenterHandoff(text, nowMs) {
    var value;
    try { value = JSON.parse(text); } catch (error) { return null; }
    if (value === null || typeof value !== "object") return null;
    var lat = value.lat, lon = value.lon, at = value.at;
    if (typeof lat !== "number" || typeof lon !== "number" || typeof at !== "number") return null;
    if (!isFinite(lat) || !isFinite(lon) || !isFinite(at) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    if (nowMs - at > CENTER_HANDOFF_MAX_AGE_MS || at - nowMs > CENTER_HANDOFF_CLOCK_SKEW_MS) return null;
    return { center: [lat, lon], zoom: CENTER_HANDOFF_ZOOM };
  }

  // 不適切な掲載の報告（既存のお問い合わせのメール。HD-PLANNERQRMAP-014）。件名・本文に入れるのは plan_id だけ
  var REPORT_EMAIL = "murata@mbg.nifty.com";
  function reportMailto(planId) {
    if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) return null;
    var text = encodeURIComponent("plan_id=" + planId);
    return "mailto:" + REPORT_EMAIL + "?subject=" + text + "&body=" + text;
  }

  // β1.05（P4 K-1）: 公開の受け付けの状態（tile の応答の publishing）。地図の案内だけに使う。
  // 1 枚でも "closed" なら closed、全部 "open" なら open。field が無い（古い server）・結果が無いときは unknown（案内を出さない）
  var PUBLISHING_CLOSED_NOTICE = "プランナーQRマップは、いま新しい撮影計画の公開を受け付けていません。地図はこれまでどおり見られます。";
  var PUBLISHING_CLOSED_EMPTY = "この範囲には、まだ掲載がありません（QRマップは、いま新しい公開を受け付けていません）。";
  function publishingState(results) {
    if (!Array.isArray(results) || results.length === 0) return "unknown";
    var open = 0;
    for (var i = 0; i < results.length; i++) {
      var v = results[i] && results[i].publishing;
      if (v === "closed") return "closed";
      if (v === "open") open += 1;
    }
    return open === results.length ? "open" : "unknown";
  }

  // 決定 184（③-a、β1.06）: QR マップ全体の停止中の案内。API が 503 { error: "MAP_STOPPED" } を返したときだけ出す。
  // 通信の失敗（「読み込めませんでした」）・新しい公開の受付停止（PUBLISHING_CLOSED_NOTICE）とは別の文にする。
  // 停止を知った後は、この page では tile・open を取りに行かない（再読み込みで確かめ直す。定期の確認はしない）
  var MAP_STOPPED_NOTICE = "プランナーQRマップは、いま一時的に停止しています。撮影計画の作成、QRコードでの共有、共有ページでの撮影計画の表示は、これまでどおり使えます。";
  function isMapStopped(status, body) {
    return status === 503 && !!body && body.error === "MAP_STOPPED";
  }

  // 決定 185（β1.06）: その日の掲載受付が上限に達したときの帯の文。tile の応答の publish_limit_reached（公開を受け付けている
  // 日だけ server が足す）で出す。新規停止（PUBLISHING_CLOSED_NOTICE）・全体停止（MAP_STOPPED_NOTICE）・通信の失敗とは別の文
  var PUBLISH_LIMIT_NOTICE = "本日の掲載受付は上限に達しました。日本時間の午前9時以降に再度お試しください。地図の閲覧、撮影計画の作成、QRコードでの共有は、これまでどおり使えます。";
  function publishLimitReached(results) {
    if (!Array.isArray(results)) return false;
    for (var i = 0; i < results.length; i++) if (results[i] && results[i].publish_limit_reached === true) return true;
    return false;
  }

  // "YYYY-MM-DDTHH:MM:SSZ" → 日本時間の表示
  function formatJst(utc) {
    var d = new Date(utc);
    if (isNaN(d.getTime())) return "";
    var parts = new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(d);
    var v = {};
    parts.forEach(function (p) { v[p.type] = p.value; });
    return v.year + "年" + v.month + "月" + v.day + "日 " + v.hour + ":" + v.minute + "（日本時間）";
  }

  // 一覧・カード用の短い日時（例 "2027/04/07 17:43"）。日本時間
  function formatJstCompact(utc) {
    var d = new Date(utc);
    if (isNaN(d.getTime())) return "";
    var parts = new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(d);
    var v = {};
    parts.forEach(function (p) { v[p.type] = p.value; });
    return v.year + "/" + v.month + "/" + v.day + " " + v.hour + ":" + v.minute;
  }

  // ジャンル → pin の記号（表示だけ）。意味は Planner の正本 SUN_MOON_OBJECT_GLYPHS（☀ = 太陽、☾ = 月、
  // planner.js）に合わせる。星景・星の軌跡は Planner に正本の記号が無いので形で表し、名前は必ず文字でも出す。
  // 未知の genre は汎用の点（新しい genre が増えても壊れない）。
  var GENRE_SYMBOLS = {
    diamond_fuji: "sun",
    pearl_fuji: "moon",
    solar_lunar: "sunmoon",
    star_landscape: "star",
    star_trails: "trails"
  };
  function genreSymbol(genre) {
    return Object.prototype.hasOwnProperty.call(GENRE_SYMBOLS, genre) ? GENRE_SYMBOLS[genre] : "generic";
  }

  // 1 件の計画の短い説明（marker の名前・tooltip 用）。例 "ダイヤモンド富士（富士山）"
  function planCaption(p) {
    var subject = p.sky_object_label || p.target_label || "";
    return (p.genre_label || "撮影計画") + (subject ? "（" + subject + "）" : "");
  }

  return {
    INITIAL_VIEW: INITIAL_VIEW,
    GENRE_SYMBOLS: GENRE_SYMBOLS,
    genreSymbol: genreSymbol,
    planCaption: planCaption,
    formatJstCompact: formatJstCompact,
    SERVER_LEVELS: SERVER_LEVELS,
    MIN_FETCH_ZOOM: MIN_FETCH_ZOOM,
    MAX_TILES_PER_VIEW: MAX_TILES_PER_VIEW,
    serverLevelFor: serverLevelFor,
    tileXY: tileXY,
    tilesForBounds: tilesForBounds,
    createTileLoader: createTileLoader,
    groupPoints: groupPoints,
    uniquePlans: uniquePlans,
    viewerUrl: viewerUrl,
    parseMapHash: parseMapHash,
    CENTER_HANDOFF_KEY: CENTER_HANDOFF_KEY,
    parseCenterHandoff: parseCenterHandoff,
    reportMailto: reportMailto,
    publishingState: publishingState,
    PUBLISHING_CLOSED_NOTICE: PUBLISHING_CLOSED_NOTICE,
    PUBLISHING_CLOSED_EMPTY: PUBLISHING_CLOSED_EMPTY,
    MAP_STOPPED_NOTICE: MAP_STOPPED_NOTICE,
    isMapStopped: isMapStopped,
    PUBLISH_LIMIT_NOTICE: PUBLISH_LIMIT_NOTICE,
    publishLimitReached: publishLimitReached,
    formatJst: formatJst
  };
}));

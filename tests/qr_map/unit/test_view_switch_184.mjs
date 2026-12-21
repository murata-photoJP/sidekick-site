// 決定 184（③-a、β1.06）：QR マップ全体の閲覧の停止スイッチ QR_MAP_VIEW_ENABLED の HTTP 境界（T-7）。
// store は fake（呼ばれたかどうかを数える）。実 Firestore での停止・復旧と、取り消し・運営停止・cleanup の維持は
// tests/qr_map/emulator/test_view_switch_184_emulator.mjs（T-8）。
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
// b-24（決定 239）：正常系の準備として限定掲載と試験用の鍵を置き、要求に鍵の header を足す。鍵の拒否は test_publish_key_239 が確かめる
import { setLimitedPublishForTest, PUBLISH_KEY_HEADERS } from "../support/publish_key_setup.mjs";
setLimitedPublishForTest();

const require = createRequire(import.meta.url);
const handler = require("../../../api/qr-map.js");
const cleanupHandler = require("../../../api/qr-map-cleanup.js");
const { readEnv } = require("../../../api/_qr_map/config.js");
const core = require("../../../assets/planner-map/map-core.js");

const calls = [];
handler.setStoreFactoryForTest(() => {
  calls.push("factory");
  return {
    async publish() { calls.push("publish"); return { plan_id: "p", manage_token: "t", replayed: false }; },
    async unpublish() { calls.push("unpublish"); return { plan_id: "p", state: "unpublished", changed: true }; },
    async openDetail() { calls.push("open"); return { plan_id: "p", fragment: "f" }; },
    async getTile() { calls.push("tile"); return { plans: [], publishing: "open" }; }
  };
});
cleanupHandler.setStoreFactoryForTest(() => ({ async cleanupEligible() { calls.push("cleanup"); return { deleted: { plans: 0 } }; } }));

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function call(op, { method = op === "tile" ? "GET" : "POST", body = { plan_id: "a".repeat(32) }, query = {}, h = handler, headers = {} } = {}) {
  const req = { method, query: { op, ...query }, headers: { "content-type": "application/json", ...PUBLISH_KEY_HEADERS, ...headers }, body };
  const res = fakeRes();
  await h(req, res);
  return res;
}
const KEYS = ["QR_MAP_VIEW_ENABLED", "QR_MAP_PUBLISH_ENABLED", "QR_MAP_CLEANUP_ENABLED", "CRON_SECRET"];
async function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
  try { return await fn(); } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const STOPPED_VALUES = [undefined, "", "false", "TRUE", "True", "1", "yes", "on", " true", "true "];

test("V-1 readEnv: QR_MAP_VIEW_ENABLED は文字列 \"true\" のときだけ閲覧できる（未設定・空・不正値は停止側）", () => {
  for (const v of STOPPED_VALUES) assert.equal(readEnv(v === undefined ? {} : { QR_MAP_VIEW_ENABLED: v }).viewEnabled, false, String(v));
  assert.equal(readEnv({ QR_MAP_VIEW_ENABLED: "true" }).viewEnabled, true);
  // 他の flag と独立（publish の flag で閲覧は開かない）
  assert.equal(readEnv({ QR_MAP_PUBLISH_ENABLED: "true" }).viewEnabled, false);
});

test("V-2 停止中（未設定・不正値）: tile・open・publish は 503 MAP_STOPPED、no-store、store（Firestore）を作らない", async () => {
  for (const v of STOPPED_VALUES) {
    await withEnv({ QR_MAP_VIEW_ENABLED: v, QR_MAP_PUBLISH_ENABLED: "true" }, async () => {
      for (const op of ["tile", "open", "publish"]) {
        calls.length = 0;
        const res = await call(op, { query: op === "tile" ? { z: "10", x: "1", y: "1" } : {}, body: op === "publish" ? { fragment: "x", idempotency_key: "k", consent_version: "c" } : { plan_id: "a".repeat(32) } });
        assert.equal(res.statusCode, 503, op + " " + String(v));
        assert.deepEqual(res.body, { error: "MAP_STOPPED" });
        assert.equal(res.headers["Cache-Control"], "no-store", "停止の応答は CDN に残さない（復旧がすぐ効く）");
        assert.equal(res.headers["X-Robots-Tag"], "noindex, nofollow");
        assert.deepEqual(calls, [], "Firestore への接続を作らない");
      }
    });
  }
});

test("V-3 停止中も利用者の取り消し（unpublish）は通る", async () => {
  await withEnv({}, async () => {
    calls.length = 0;
    const res = await call("unpublish", { body: { plan_id: "a".repeat(32), manage_token: "t" } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, ["factory", "unpublish"]);
  });
});

test("V-4 停止中も cleanup（Cron）は動く（閲覧の flag を見ない）", async () => {
  await withEnv({ QR_MAP_CLEANUP_ENABLED: "true", CRON_SECRET: "s3cret" }, async () => {
    calls.length = 0;
    const res = await call("", { method: "GET", h: cleanupHandler, headers: { authorization: "Bearer s3cret" } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, ["cleanup"]);
  });
});

test("V-5 停止中でも、method・未知の op・X-3 の op の応答は今のまま", async () => {
  await withEnv({}, async () => {
    assert.equal((await call("tile", { method: "POST" })).statusCode, 405);
    assert.equal((await call("open", { method: "GET" })).statusCode, 405);
    assert.equal((await call("nope")).statusCode, 404);
    const reg = await call("register", { body: {} });
    assert.equal(reg.statusCode, 503);
    assert.deepEqual(reg.body, { error: "REGISTER_DISABLED" });
  });
});

test("V-6 組み合わせ：閲覧 ON のときだけ tile・open が store へ届く。publish は閲覧 ON でも QR_MAP_PUBLISH_ENABLED が別に要る（store が判定）", async () => {
  for (const [view, pub] of [["true", "true"], ["true", undefined], ["true", "false"], [undefined, "true"], ["false", "true"], ["false", "false"]]) {
    await withEnv({ QR_MAP_VIEW_ENABLED: view, QR_MAP_PUBLISH_ENABLED: pub }, async () => {
      calls.length = 0;
      const tile = await call("tile", { query: { z: "10", x: "1", y: "1" } });
      const open = await call("open");
      const publish = await call("publish", { body: { fragment: "x", idempotency_key: "k", consent_version: "c" } });
      if (view === "true") {
        assert.equal(tile.statusCode, 200);
        assert.equal(tile.headers["Cache-Control"], "public, max-age=0, s-maxage=60");
        assert.equal(open.statusCode, 200);
        assert.ok(calls.includes("publish"), "閲覧 ON なら publish は store へ届き、store が PUBLISH_ENABLED で判定する");
      } else {
        for (const r of [tile, open, publish]) assert.deepEqual(r.body, { error: "MAP_STOPPED" });
        assert.deepEqual(calls, []);
      }
    });
  }
});

test("V-7 地図の案内：MAP_STOPPED だけを停止と判定し、通信の失敗・新規停止とは別の文", () => {
  assert.equal(core.isMapStopped(503, { error: "MAP_STOPPED" }), true);
  for (const [s, b] of [[503, { error: "PUBLISH_DISABLED" }], [503, { error: "QR_MAP_UNAVAILABLE" }], [503, null], [500, { error: "MAP_STOPPED" }], [200, { error: "MAP_STOPPED" }]]) {
    assert.equal(core.isMapStopped(s, b), false, JSON.stringify([s, b]));
  }
  assert.match(core.MAP_STOPPED_NOTICE, /停止/);
  assert.match(core.MAP_STOPPED_NOTICE, /QRコードでの共有/);
  assert.notEqual(core.MAP_STOPPED_NOTICE, core.PUBLISHING_CLOSED_NOTICE);
  assert.doesNotMatch(core.MAP_STOPPED_NOTICE, /読み込めませんでした|障害|エラー/);
});

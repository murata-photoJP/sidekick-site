// 決定 185（β1.06）：日次の掲載上限に達した日の tile の応答と publish の応答を、本物の api/qr-map.js ＋ Firestore Emulator で
// 確かめる（T-10 の site 側）。上限は全利用者の合計、日付の区切りは UTC（日本時間 9:00）。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const PROJECT = "demo-sidekick-qr-map";
delete process.env.QR_MAP_FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.QR_MAP_REQUIRE_EMULATOR = "1";
process.env.QR_MAP_FIREBASE_PROJECT_ID = PROJECT;
process.env.QR_MAP_PUBLISH_ENABLED = "true";
process.env.QR_MAP_VIEW_ENABLED = "true";
process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "3";   // 決定 185 の限定公開の値
// b-24（決定 239）：正常系の準備として限定掲載と試験用の鍵を置き、要求に鍵の header を足す。鍵の拒否は test_publish_key_239(_emulator) が確かめる
import { setLimitedPublishForTest, PUBLISH_KEY_HEADERS } from "../support/publish_key_setup.mjs";
setLimitedPublishForTest();

const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
  throw new Error("Firestore Emulator 以外では実行しない（FIRESTORE_EMULATOR_HOST=" + HOST + "）");
}

const require = createRequire(import.meta.url);
const { getQrMapFirestore } = require("../../../api/_qr_map/firestore.js");
const { createStore } = require("../../../api/_qr_map/store.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");
const tokens = require("../../../api/_qr_map/tokens.js");
const handler = require("../../../api/qr-map.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const conn = getQrMapFirestore();
const store = createStore(conn);
const plans = conn.db.collection(CONSTANTS.COLLECTION_PLANS);
let keySeq = 0;
const newKey = () => "limit185-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function http(method, op, body, query = {}) {
  const res = fakeRes();
  await handler({ method, query: { op, ...query }, headers: { "content-type": "application/json", ...PUBLISH_KEY_HEADERS }, body }, res);
  return res;
}
const httpPublish = () => http("POST", "publish", { fragment: GV1, idempotency_key: newKey(), consent_version: "qr-map-consent/2" });
async function tileOf(planId) {
  const [z, x, y] = (await plans.doc(planId).get()).data().tiles.z10.split("/");
  return http("GET", "tile", undefined, { z, x, y });
}

test.beforeEach(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
});

test("L8-1 上限 3 件：3 件目までは案内なし、3 件に達すると tile に publish_limit_reached、4 件目は 503 PUBLISH_LIMIT_REACHED", async () => {
  const first = await httpPublish();
  assert.equal(first.statusCode, 201);
  assert.equal("publish_limit_reached" in (await tileOf(first.body.plan_id)).body, false);
  assert.equal((await httpPublish()).statusCode, 201);
  assert.equal("publish_limit_reached" in (await tileOf(first.body.plan_id)).body, false);
  assert.equal((await httpPublish()).statusCode, 201);
  const tile = await tileOf(first.body.plan_id);
  assert.equal(tile.statusCode, 200);
  assert.equal(tile.body.publishing, "open");
  assert.equal(tile.body.publish_limit_reached, true);
  assert.equal(tile.body.plans.length, 3, "上限に達しても地図は見られる");
  const fourth = await httpPublish();
  assert.deepEqual([fourth.statusCode, fourth.body.error], [503, "PUBLISH_LIMIT_REACHED"]);
  assert.equal((await http("POST", "open", { plan_id: first.body.plan_id })).statusCode, 200);
});

test("L8-2 上限は日ごと（UTC の区切り）。前の日に上限に達していても、今日の tile には案内を出さない", async () => {
  const yesterday = Date.now() - DAY_MS;
  let last = null;
  for (let i = 0; i < 3; i++) last = await store.publish({ fragment: GV1, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", nowMs: yesterday });
  const tile = await tileOf(last.plan_id);
  assert.equal("publish_limit_reached" in tile.body, false);
  assert.equal((await httpPublish()).statusCode, 201);
});

test("L8-3 新規停止中は上限到達の案内ではなく publishing closed（停止と上限到達を区別）", async () => {
  const p = await httpPublish();
  for (let i = 0; i < 2; i++) await httpPublish();
  process.env.QR_MAP_PUBLISH_ENABLED = "false";
  try {
    const tile = await tileOf(p.body.plan_id);
    assert.equal(tile.body.publishing, "closed");
    assert.equal("publish_limit_reached" in tile.body, false);
  } finally {
    process.env.QR_MAP_PUBLISH_ENABLED = "true";
  }
});

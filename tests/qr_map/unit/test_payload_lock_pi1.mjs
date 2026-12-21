// PI-1（QR-24 X1 の lock・S-C の申告 publish_protocol）の単体試験。Firestore には触れない（store は fake）。
// Human 2026-12-12 10:38【PI-1】PP-1〜PP-7 を条件付きで ①。β1.05 は flag OFF。
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

// 決定 184 の閲覧スイッチ（未設定なら停止）を有効にする。停止の確認は test_view_switch_184 が独立して行う（Human 決定 191 PJ-06）
process.env.QR_MAP_VIEW_ENABLED = "true";
// b-24（決定 239）：正常系の準備として限定掲載と試験用の鍵を置き、要求に鍵の header を足す。鍵の拒否は test_publish_key_239 が確かめる
import { setLimitedPublishForTest, PUBLISH_KEY_HEADERS } from "../support/publish_key_setup.mjs";
setLimitedPublishForTest();
const require = createRequire(import.meta.url);
const handler = require("../../../api/qr-map.js");
const { readEnv, CONSTANTS } = require("../../../api/_qr_map/config.js");
const payloadLock = require("../../../api/_qr_map/payload_lock.js");
const tokens = require("../../../api/_qr_map/tokens.js");

const FLAGS = ["QR_MAP_PAYLOAD_LOCK_ENABLED", "QR_MAP_ISSUER_REGISTER_ENABLED", "QR_MAP_ISSUER_PROOF_ENFORCE"];
function clearFlags() { for (const k of FLAGS) delete process.env[k]; }

const calls = [];
let nextResult = { plan_id: "p", manage_token: "t", replayed: false };
handler.setStoreFactoryForTest(() => ({
  async publish(args) { calls.push(args); return nextResult; }
}));

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function publish(body) {
  const req = { method: "POST", query: { op: "publish" }, headers: { "content-type": "application/json", ...PUBLISH_KEY_HEADERS }, body };
  const res = fakeRes();
  await handler(req, res);
  return res;
}
const BODY = { fragment: "f", idempotency_key: "k".repeat(32), consent_version: "qr-map-consent/2" };

test("PI1-OFF-1: flag は文字列 \"true\" のときだけ ON。未設定・空・想定外の値は OFF", () => {
  for (const value of [undefined, "", "TRUE", "True", "1", "yes", "on", " true", "true ", "enabled", "false"]) {
    const env = value === undefined ? {} : { QR_MAP_PAYLOAD_LOCK_ENABLED: value };
    assert.equal(readEnv(env).payloadLockEnabled, false, String(value));
  }
  assert.equal(readEnv({ QR_MAP_PAYLOAD_LOCK_ENABLED: "true" }).payloadLockEnabled, true);
});

test("PI1-OFF-2（handler）: OFF では publish_protocol を送られても store へ渡さない（引数は今と同じ 3 つ）", async () => {
  clearFlags();
  for (const v of [2, 3, "2", null, 99]) {
    calls.length = 0;
    nextResult = { plan_id: "p", manage_token: "t", replayed: false };
    const res = await publish({ ...BODY, publish_protocol: v });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(calls, [{ fragment: "f", idempotencyKey: "k".repeat(32), consentVersion: "qr-map-consent/2" }]);
  }
});

test("PI1-ON（handler）: ON では publish_protocol をそのまま渡す。already_listed は 200 で、body は store の返した 2 つの key だけ", async () => {
  clearFlags();
  process.env.QR_MAP_PAYLOAD_LOCK_ENABLED = "true";
  try {
    calls.length = 0;
    nextResult = { result: "already_listed", listed_plan_id: "a".repeat(32) };
    const res = await publish({ ...BODY, publish_protocol: 2 });
    assert.equal(calls[0].publishProtocol, 2);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { result: "already_listed", listed_plan_id: "a".repeat(32) });
    // 通常の新規は今と同じ 201
    nextResult = { plan_id: "p", manage_token: "t", replayed: false };
    assert.equal((await publish({ ...BODY })).statusCode, 201);
  } finally {
    clearFlags();
  }
});

test("PI1-P: 申告は整数の 2 と 3 だけを認める。4 以上・0・負・整数でない値・文字列・null・無いは版 1（未対応の番号を対応済みにしない）", () => {
  assert.equal(payloadLock.declaredProtocol(2), 2);
  assert.equal(payloadLock.declaredProtocol(3), 3);
  for (const v of [undefined, null, 0, 1, -2, 4, 5, 99, 2.5, 3.0001, Number.MAX_SAFE_INTEGER, Infinity, NaN,
                   "2", "3", true, false, [], [2], {}, { v: 2 }]) {
    assert.equal(payloadLock.declaredProtocol(v), 1, JSON.stringify(v) ?? String(v));
  }
  // JSON の 2.0 は JS では 2 と区別できない（記録どおり 2 として扱う）
  assert.equal(payloadLock.declaredProtocol(JSON.parse("2.0")), 2);
  assert.deepEqual([...payloadLock.SUPPORTED_PUBLISH_PROTOCOLS], [2, 3]);
});

test("PI1-L: lock の doc id は domain 付きの hash で、payload_sha256 そのものではない", () => {
  const sha = "ab".repeat(32);
  const id = payloadLock.lockDocId(sha);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.notEqual(id, sha);
  assert.equal(id, tokens.sha256Hex("qr-map-payload-lock:" + sha));
  assert.equal(CONSTANTS.COLLECTION_PAYLOAD_LOCKS, "qr_map_payload_locks");
});

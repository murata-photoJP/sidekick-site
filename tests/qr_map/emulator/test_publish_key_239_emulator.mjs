// β1.06 b-24（Human 決定 239 の 3）：掲載モードと掲載鍵を、本物の api/qr-map.js ＋ Firestore Emulator で確かめる。
//   - limited ＋ 正しい鍵だけが掲載を作る。鍵なし・不一致・設定の欠落・不正なモード・closed は何も書かない（掲載・冪等・日次の数）
//   - 断った要求は日次の上限に数えない。鍵が通っても QR_MAP_PUBLISH_ENABLED が true でなければ 503 PUBLISH_DISABLED
//   - 掲載停止（closed）・設定の欠落の間も、取り消し・詳細・tile は動く
// 取り決め：BETA106_B24_PUBLISH_KEY_CONTRACT_20261221_v1.md。HTTP 境界の細かい場合は ../unit/test_publish_key_239.mjs。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { TEST_PUBLISH_KEY, TEST_PUBLISH_KEY_SHA256 } from "../support/publish_key_setup.mjs";

const PROJECT = "demo-sidekick-qr-map";
delete process.env.QR_MAP_FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.QR_MAP_REQUIRE_EMULATOR = "1";
process.env.QR_MAP_FIREBASE_PROJECT_ID = PROJECT;

const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
  throw new Error("Firestore Emulator 以外では実行しない（FIRESTORE_EMULATOR_HOST=" + HOST + "）");
}

const require = createRequire(import.meta.url);
const { getQrMapFirestore } = require("../../../api/_qr_map/firestore.js");
const { CONSTANTS } = require("../../../api/_qr_map/config.js");
const tokens = require("../../../api/_qr_map/tokens.js");
const handler = require("../../../api/qr-map.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const conn = getQrMapFirestore();
const db = conn.db;
const WRONG_KEY = "wrong-key-wrong-key-wrong-key-wrong-key-00";
const ENV_KEYS = ["QR_MAP_VIEW_ENABLED", "QR_MAP_PUBLISH_ENABLED", "QR_MAP_PUBLISH_MODE", "QR_MAP_PUBLISH_KEY_SHA256", "QR_MAP_DAILY_PUBLISH_LIMIT"];
const BASE = { QR_MAP_VIEW_ENABLED: "true", QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "1000",
  QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: TEST_PUBLISH_KEY_SHA256 };
let keySeq = 0;
const newKey = () => "key239-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();

function setEnv(values) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries({ ...BASE, ...values })) { if (v !== undefined) process.env[k] = v; }
}
function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function http(method, op, body, { key, query = {} } = {}) {
  const headers = { "content-type": "application/json" };
  if (key !== undefined) headers["x-sidekick-publish-key"] = key;
  const res = fakeRes();
  await handler({ method, query: { op, ...query }, headers, body }, res);
  return res;
}
const publish = (key) => http("POST", "publish", { fragment: GV1, idempotency_key: newKey(), consent_version: "qr-map-consent/2" }, { key });
async function counts() {
  const out = {};
  for (const c of [CONSTANTS.COLLECTION_PLANS, CONSTANTS.COLLECTION_IDEMPOTENCY, CONSTANTS.COLLECTION_COUNTERS]) {
    const snap = await db.collection(c).get();
    out[c] = snap.docs.map((d) => d.id + ":" + JSON.stringify(d.data())).sort();
  }
  return out;
}

test.beforeEach(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
  setEnv({});
});
test.after(() => { for (const k of ENV_KEYS) delete process.env[k]; });

test("E-1 limited ＋ 正しい鍵：掲載が作られ、地図（tile）と詳細（open）に出る", async () => {
  const r = await publish(TEST_PUBLISH_KEY);
  assert.equal(r.statusCode, 201);
  const id = r.body.plan_id;
  const doc = (await db.collection(CONSTANTS.COLLECTION_PLANS).doc(id).get()).data();
  assert.ok(doc, "掲載の文書がある");
  assert.ok(!JSON.stringify(doc).includes(TEST_PUBLISH_KEY) && !JSON.stringify(doc).includes(TEST_PUBLISH_KEY_SHA256), "掲載に鍵の値を保存しない");
  const [z, x, y] = doc.tiles.z10.split("/");
  const tile = await http("GET", "tile", undefined, { query: { z, x, y } });
  assert.ok(tile.body.plans.some((p) => p.plan_id === id));
  assert.equal((await http("POST", "open", { plan_id: id })).statusCode, 200);
});

test("E-2 鍵なし・不一致・鍵の設定の欠落/不正・モードの欠落/不正・closed：どれも何も書かない（掲載・冪等・日次の数）", async () => {
  const before = await counts();
  const cases = [
    ["鍵なし", {}, undefined, 403, "PUBLISH_KEY_REQUIRED"],
    ["不一致", {}, WRONG_KEY, 403, "PUBLISH_KEY_REQUIRED"],
    ["鍵の設定が未設定", { QR_MAP_PUBLISH_KEY_SHA256: undefined }, TEST_PUBLISH_KEY, 503, "PUBLISH_DISABLED"],
    ["鍵の設定が不正", { QR_MAP_PUBLISH_KEY_SHA256: "not-a-hash" }, TEST_PUBLISH_KEY, 503, "PUBLISH_DISABLED"],
    ["モードが未設定", { QR_MAP_PUBLISH_MODE: undefined }, TEST_PUBLISH_KEY, 503, "PUBLISH_DISABLED"],
    ["モードが不正", { QR_MAP_PUBLISH_MODE: "Open" }, TEST_PUBLISH_KEY, 503, "PUBLISH_DISABLED"],
    ["モードが空", { QR_MAP_PUBLISH_MODE: "" }, undefined, 503, "PUBLISH_DISABLED"],
    ["closed", { QR_MAP_PUBLISH_MODE: "closed" }, TEST_PUBLISH_KEY, 503, "PUBLISH_DISABLED"]
  ];
  const orig = console.error;
  console.error = () => {};
  try {
    for (const [label, env, key, status, code] of cases) {
      setEnv(env);
      const r = await publish(key);
      assert.deepEqual([r.statusCode, r.body], [status, { error: code }], label);
    }
  } finally { console.error = orig; }
  assert.deepEqual(await counts(), before, "断った要求は Firestore に何も書かない");
});

test("E-3 断った要求は日次の上限に数えない（上限 1 で、断った後の正しい掲載が通り、その次は上限）", async () => {
  setEnv({ QR_MAP_DAILY_PUBLISH_LIMIT: "1" });
  for (let i = 0; i < 3; i++) assert.equal((await publish(WRONG_KEY)).statusCode, 403);
  assert.equal((await publish(TEST_PUBLISH_KEY)).statusCode, 201);
  const over = await publish(TEST_PUBLISH_KEY);
  assert.notEqual(over.statusCode, 201, "上限の判定は今までどおり store が行う");
  assert.equal((await db.collection(CONSTANTS.COLLECTION_PLANS).get()).size, 1);
});

test("E-4 鍵が通っても、新規掲載の停止（QR_MAP_PUBLISH_ENABLED が true 以外）なら 503 PUBLISH_DISABLED で何も作らない", async () => {
  for (const v of ["false", undefined, "TRUE"]) {
    setEnv({ QR_MAP_PUBLISH_ENABLED: v });
    const r = await publish(TEST_PUBLISH_KEY);
    assert.deepEqual([r.statusCode, r.body.error], [503, "PUBLISH_DISABLED"], String(v));
  }
  assert.equal((await db.collection(CONSTANTS.COLLECTION_PLANS).get()).size, 0);
});

test("E-5 一般掲載（open）は明示したときだけ鍵なしで通る", async () => {
  setEnv({ QR_MAP_PUBLISH_MODE: "open", QR_MAP_PUBLISH_KEY_SHA256: undefined });
  assert.equal((await publish(undefined)).statusCode, 201);
  assert.equal((await db.collection(CONSTANTS.COLLECTION_PLANS).get()).size, 1);
});

test("E-6 掲載停止・設定の欠落の間も、利用者の取り消し・詳細・tile は動く", async () => {
  const a = await publish(TEST_PUBLISH_KEY);
  const b = await publish(TEST_PUBLISH_KEY);
  const doc = (await db.collection(CONSTANTS.COLLECTION_PLANS).doc(b.body.plan_id).get()).data();
  const [z, x, y] = doc.tiles.z10.split("/");
  for (const env of [{ QR_MAP_PUBLISH_MODE: "closed" }, { QR_MAP_PUBLISH_MODE: undefined }, { QR_MAP_PUBLISH_KEY_SHA256: undefined }]) {
    setEnv(env);
    assert.equal((await http("POST", "open", { plan_id: b.body.plan_id })).statusCode, 200, JSON.stringify(env));
    const tile = await http("GET", "tile", undefined, { query: { z, x, y } });
    assert.equal(tile.statusCode, 200);
    assert.ok(tile.body.plans.some((p) => p.plan_id === b.body.plan_id));
  }
  setEnv({ QR_MAP_PUBLISH_MODE: "closed" });
  const un = await http("POST", "unpublish", { plan_id: a.body.plan_id, manage_token: a.body.manage_token });
  assert.deepEqual([un.statusCode, un.body.state], [200, "unpublished"]);
});

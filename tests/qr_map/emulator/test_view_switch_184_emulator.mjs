// 決定 184（③-a、β1.06）：QR マップ全体の停止と復旧を、本物の api/qr-map.js ＋ Firestore Emulator で確かめる（T-8）。
//   - 停止中：tile・open・publish は 503 MAP_STOPPED、Firestore を変えない（open で期限が延びない）
//   - 停止中も維持：利用者の取り消し（unpublish）・運営の掲載停止（CLI）・期限による cleanup（Cron）
//   - 復旧：閲覧の再開だけでは新規掲載は再開しない（QR_MAP_PUBLISH_ENABLED を別に Human が戻す）
//   - 閲覧の flag だけを止めても新規掲載は止まる（全体停止中は QR_MAP_PUBLISH_ENABLED が true でも受け付けない）
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = "demo-sidekick-qr-map";
delete process.env.QR_MAP_FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.QR_MAP_VIEW_ENABLED;
process.env.QR_MAP_REQUIRE_EMULATOR = "1";
process.env.QR_MAP_FIREBASE_PROJECT_ID = PROJECT;
process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";
// b-24（決定 239）：正常系の準備として限定掲載と試験用の鍵を置き、要求に鍵の header を足す。鍵の拒否は test_publish_key_239(_emulator) が確かめる
import { setLimitedPublishForTest, PUBLISH_KEY_HEADERS } from "../support/publish_key_setup.mjs";
setLimitedPublishForTest();
const LOG_PARENT = process.env.QR_MAP_OPERATOR_LOG_DIR || tmpdir();
mkdirSync(LOG_PARENT, { recursive: true });
const LOG_DIR = mkdtempSync(join(LOG_PARENT, "v184-"));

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
const cleanupHandler = require("../../../api/qr-map-cleanup.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const CLI = fileURLToPath(new URL("../../../tools/qr_map/operator_remove.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const conn = getQrMapFirestore();
const store = createStore(conn, { ...process.env, QR_MAP_PUBLISH_ENABLED: "true" });   // 試験データを作るためだけ（HTTP は process.env）
const plans = conn.db.collection(CONSTANTS.COLLECTION_PLANS);
let keySeq = 0;
const newKey = () => "view184-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function http(method, op, body, query = {}, h = handler, headers = {}) {
  const res = fakeRes();
  await h({ method, query: { op, ...query }, headers: { "content-type": "application/json", ...PUBLISH_KEY_HEADERS, ...headers }, body }, res);
  return res;
}
function setFlags({ view, publish }) {
  if (view === undefined) delete process.env.QR_MAP_VIEW_ENABLED; else process.env.QR_MAP_VIEW_ENABLED = view;
  if (publish === undefined) delete process.env.QR_MAP_PUBLISH_ENABLED; else process.env.QR_MAP_PUBLISH_ENABLED = publish;
}
async function snapshotOf(planId) {
  const s = await plans.doc(planId).get();
  return s.exists ? { data: s.data(), t: s.updateTime.toMillis() + ":" + s.updateTime.nanoseconds } : null;
}
const httpPublish = () => http("POST", "publish", { fragment: GV1, idempotency_key: newKey(), consent_version: "qr-map-consent/2" });
async function tileOf(planId) {
  const doc = (await plans.doc(planId).get()).data();
  const [z, x, y] = doc.tiles.z10.split("/");
  return http("GET", "tile", undefined, { z, x, y });
}

test.beforeEach(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
  setFlags({ view: "true", publish: "true" });
});
test.after(() => setFlags({ view: undefined, publish: undefined }));

test("V8-1 停止（閲覧・新規とも止める手順）→ 閲覧だけ再開 → 新規を再開：それぞれ Human の flag で決まる", async () => {
  const pub = await httpPublish();
  assert.equal(pub.statusCode, 201);
  const id = pub.body.plan_id;
  assert.equal((await tileOf(id)).statusCode, 200);

  // 全体停止：QR_MAP_VIEW_ENABLED=false、QR_MAP_PUBLISH_ENABLED=false
  setFlags({ view: "false", publish: "false" });
  const before = await snapshotOf(id);
  for (const r of [await tileOf(id), await http("POST", "open", { plan_id: id }), await httpPublish()]) {
    assert.equal(r.statusCode, 503);
    assert.deepEqual(r.body, { error: "MAP_STOPPED" });
    assert.equal(r.headers["Cache-Control"], "no-store");
  }
  assert.deepEqual(await snapshotOf(id), before, "停止中の閲覧は Firestore を変えない（期限を延ばさない）");
  assert.equal((await plans.get()).size, 1, "停止中の publish は何も作らない");

  // 閲覧だけ再開：地図は見えるが、新規掲載は再開しない
  setFlags({ view: "true", publish: "false" });
  const tile = await tileOf(id);
  assert.equal(tile.statusCode, 200);
  assert.ok(tile.body.plans.some((p) => p.plan_id === id));
  assert.equal(tile.body.publishing, "closed", "地図には新規停止の帯が出る");
  assert.equal((await http("POST", "open", { plan_id: id })).statusCode, 200);
  const blocked = await httpPublish();
  assert.deepEqual([blocked.statusCode, blocked.body.error], [503, "PUBLISH_DISABLED"]);

  // 新規掲載の再開（Human が別に判断）
  setFlags({ view: "true", publish: "true" });
  assert.equal((await httpPublish()).statusCode, 201);
  assert.equal((await tileOf(id)).body.publishing, "open");
});

test("V8-2 閲覧の flag だけを止めても新規掲載は受け付けない（QR_MAP_PUBLISH_ENABLED が true のままでも）。未設定・不正値も停止", async () => {
  for (const view of ["false", undefined, "", "TRUE", "1"]) {
    setFlags({ view, publish: "true" });
    const r = await httpPublish();
    assert.deepEqual([r.statusCode, r.body.error], [503, "MAP_STOPPED"], String(view));
  }
  assert.equal((await plans.get()).size, 0);
});

test("V8-3 停止中も、利用者の取り消し・運営の掲載停止（CLI）・期限による cleanup は動く", async () => {
  const a = await httpPublish();
  const b = await httpPublish();
  const old = await store.publish({ fragment: GV1, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", nowMs: Date.now() - 230 * DAY_MS });
  setFlags({ view: "false", publish: "false" });

  const un = await http("POST", "unpublish", { plan_id: a.body.plan_id, manage_token: a.body.manage_token });
  assert.deepEqual([un.statusCode, un.body.state], [200, "unpublished"]);

  const r = spawnSync(process.execPath, [CLI, "--emulator", "--project", PROJECT, "--plan", b.body.plan_id, "--apply", "--log-dir", LOG_DIR],
    { cwd: ROOT, encoding: "utf8", input: b.body.plan_id.slice(-8) + "\n", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await snapshotOf(b.body.plan_id)).data.state, "removed");

  const prevCleanup = [process.env.QR_MAP_CLEANUP_ENABLED, process.env.CRON_SECRET];
  process.env.QR_MAP_CLEANUP_ENABLED = "true";
  process.env.CRON_SECRET = "view184-secret";
  try {
    const c = await http("GET", "", undefined, {}, cleanupHandler, { authorization: "Bearer view184-secret" });
    assert.equal(c.statusCode, 200, JSON.stringify(c.body));
    assert.equal(c.body.deleted.plans, 1, "期限から 30 日を過ぎた 1 件だけ消える");
  } finally {
    if (prevCleanup[0] === undefined) delete process.env.QR_MAP_CLEANUP_ENABLED; else process.env.QR_MAP_CLEANUP_ENABLED = prevCleanup[0];
    if (prevCleanup[1] === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prevCleanup[1];
  }
  assert.equal(await snapshotOf(old.plan_id), null);
  assert.ok(await snapshotOf(a.body.plan_id), "取り消した掲載は 30 日の猶予の間は残る");
  assert.ok(await snapshotOf(b.body.plan_id), "停止した掲載は 30 日の猶予の間は残る");
});

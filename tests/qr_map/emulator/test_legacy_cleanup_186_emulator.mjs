// 決定 186（⑤、β1.06）T-9：本番に残る旧仕様の掲載 2 件（どちらも unpublished）に相当する文書を、隔離の Firestore Emulator に作り、
// 新しい cleanup（store.cleanupEligible ＋ lifecycle.planCleanupVerdict）がどう扱うかを確かめる。本番データは読まない・使わない。
//   - 旧仕様の形：a991c5c（10-06、G-5.1）と 5fb9f8e（10-09、G-6）の store.publish / unpublish と同じ field。
//     schema qr_map_plan/1、consent_version qr-map-consent/1、expires_at = 公開 + 180 日、delete_after = 取り消し + 30 日。
//     categories は保存されず読むときに導く（G-6 の前後で保存の形は同じ）。取り消しの時刻は資料に無いので、公開の 30 分後と仮に置く。
//   - T9-1：書き込みなしの確認（cleanup と同じ query を読むだけ・判定を計算するだけ）。全文書の updateTime が変わらないこと
//   - T9-2：期限後の動作（cleanup を ON にした最初の Cron に相当）：旧 2 件と、その補助の文書だけが消え、対象外は 1 件も消えない。2 回目は何も消さない
//   - T9-3：対象外の文書は、それぞれの期限を過ぎた時点で初めて消える（期限の 1 ms 前は残る）。壊れた文書は消さない
//   - T9-4：旧 2 件は、cleanup の前も地図（tile）・詳細（open）に出ない。運営の CLI の事前確認は旧文書を壊れた文書と扱わない
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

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
const { createStore } = require("../../../api/_qr_map/store.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");
const lifecycle = require("../../../api/_qr_map/lifecycle.js");
const tokens = require("../../../api/_qr_map/tokens.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;

const conn = getQrMapFirestore();
const { Timestamp } = conn;
const env = { QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "1000" };   // 試験データを作るためだけ
const store = createStore(conn, env);
const db = conn.db;
const plans = db.collection(CONSTANTS.COLLECTION_PLANS);
const idem = db.collection(CONSTANTS.COLLECTION_IDEMPOTENCY);
const counters = db.collection(CONSTANTS.COLLECTION_COUNTERS);
const ts = (ms) => (Timestamp ? Timestamp.fromMillis(ms) : new Date(ms));
const MIN = 60 * 1000;
let keySeq = 0;
const newKey = () => "t9-186-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();

// 判定の基準時刻：2026-12-19 09:00 JST（cleanup の Cron は毎日 18:50 UTC＝03:50 JST）
const NOW = Date.parse("2026-12-19T00:00:00Z");
// 本番の旧 2 件の公開時刻（資料 HUMAN_DECISIONS_..._181 の記載）。ID は本番のものを使わない
const P1 = Date.parse("2026-10-07T21:33:00Z");
const P2 = Date.parse("2026-10-09T16:43:23Z");
const UNPUBLISH_DELAY = 30 * MIN;   // 仮定（同じ日に取り消し）

async function publishAt(nowMs) {
  const r = await store.publish({ fragment: GV1, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", nowMs });
  return r;
}
// 旧仕様（180 日・consent/1）の文書にする。a991c5c / 5fb9f8e の publish が書いた値と同じ
async function makeLegacy(publishedMs) {
  const r = await publishAt(publishedMs);
  const expires = publishedMs + 180 * DAY_MS;
  await plans.doc(r.plan_id).update({
    consent_version: "qr-map-consent/1",
    expires_at: ts(expires),
    delete_after: ts(expires + 30 * DAY_MS)
  });
  return r;
}
async function all() {
  const out = {};
  for (const [name, col] of [["plans", plans], ["idem", idem], ["counters", counters]]) {
    const s = await col.get();
    for (const d of s.docs) out[name + "/" + d.id] = d.updateTime.toMillis() + ":" + d.updateTime.nanoseconds;
  }
  return out;
}

let W;   // 作った文書の ID
test.before(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
  W = {};
  // 旧 2 件（本番の 69b3a9b5… と ebb3417d… に相当）：公開して同じ日に取り消し。取り消しは旧 code と同じ書き込み
  for (const [k, p] of [["L1", P1], ["L2", P2]]) {
    const r = await makeLegacy(p);
    const u = await store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: p + UNPUBLISH_DELAY });
    assert.equal(u.changed, true);
    W[k] = r.plan_id;
  }
  // 旧仕様のまま掲載中の文書（本番には無い。仮に 1 件あった場合の扱い）：180 日の期限を新しい code が縮めない・延ばさない
  W.L3 = (await makeLegacy(Date.parse("2026-11-10T00:00:00Z"))).plan_id;
  // 対象外（新しい仕様）
  W.N1 = (await publishAt(NOW - 3 * DAY_MS)).plan_id;                               // 掲載中
  const n2 = await publishAt(NOW - 20 * DAY_MS);                                      // 10 日前に取り消し
  await store.unpublish({ planId: n2.plan_id, manageToken: n2.manage_token, nowMs: NOW - 10 * DAY_MS });
  W.N2 = n2.plan_id;
  W.N3 = (await publishAt(NOW - 40 * DAY_MS)).plan_id;                               // 2 日前に運営が停止
  await store.removeByOperator({ planId: W.N3, nowMs: NOW - 2 * DAY_MS });
  const n4p = Date.parse("2026-06-14T00:00:00Z");                                    // 掲載期限が 5 日前に過ぎた（取り消しなし）
  W.N4 = (await publishAt(n4p)).plan_id;
  const n5 = await publishAt(NOW - 30 * DAY_MS);                                      // 3 日前に取り消し、delete_after だけが過去（食い違い）
  await store.unpublish({ planId: n5.plan_id, manageToken: n5.manage_token, nowMs: NOW - 3 * DAY_MS });   // N3（運営の停止 + 30 日）と同時刻にしない
  await plans.doc(n5.plan_id).update({ delete_after: ts(NOW - DAY_MS) });
  W.N5 = n5.plan_id;
  const n6 = await publishAt(NOW - 60 * DAY_MS);                                      // 壊れた文書：state_changed_at が無い
  await store.unpublish({ planId: n6.plan_id, manageToken: n6.manage_token, nowMs: NOW - 50 * DAY_MS });
  await plans.doc(n6.plan_id).update({ state_changed_at: null });
  W.N6 = n6.plan_id;
});

function eligibleAt(doc) {
  // 消えてよい時刻：delete_after と、state から導く時刻（lifecycle.deletionEligibleAtMs）の遅い方。掲載中の間は消さない
  return Math.max(lifecycle.toMs(doc.delete_after), lifecycle.deletionEligibleAtMs(doc));
}

test("T9-1 書き込みなしの確認：cleanup と同じ query と判定で、旧 2 件だけが削除予定。対象外は削除予定にならない", async () => {
  const before = await all();
  const verdicts = {};
  const deletable = {};
  for (const [k, id] of Object.entries(W)) {
    const doc = (await plans.doc(id).get()).data();
    verdicts[k] = lifecycle.planCleanupVerdict(doc, NOW);
    const at = eligibleAt(doc);
    deletable[k] = Number.isFinite(at) ? new Date(at).toISOString() : null;   // 壊れた文書（N6）は時刻が出ない
  }
  // cleanup の query（delete_after <= now）に載るもの。結果を信用せず判定を通すのは cleanupEligible と同じ
  const q = await plans.where("delete_after", "<=", ts(NOW)).orderBy("delete_after", "asc").get();
  const inQuery = q.docs.map((d) => Object.keys(W).find((k) => W[k] === d.id)).sort();
  console.log("T9-1 verdicts", JSON.stringify(verdicts), "eligible_at", JSON.stringify(deletable), "query", JSON.stringify(inQuery));

  assert.deepEqual(inQuery, ["L1", "L2", "N5", "N6"]);
  assert.deepEqual(verdicts, { L1: "delete", L2: "delete", L3: "keep", N1: "keep", N2: "keep", N3: "keep", N4: "keep", N5: "keep", N6: "malformed" });
  // 旧 2 件の削除予定：取り消し + 30 日（2026-11-06 / 2026-11-08）。すでに過ぎているので、cleanup を ON にした最初の Cron で消える
  assert.equal(deletable.L1, new Date(P1 + UNPUBLISH_DELAY + 30 * DAY_MS).toISOString());
  assert.equal(deletable.L2, new Date(P2 + UNPUBLISH_DELAY + 30 * DAY_MS).toISOString());
  // 補助の文書：旧 2 件の idempotency と counters（公開 + 30 日）は削除予定、新しいものは残る
  const auxQ = [];
  for (const col of [idem, counters]) {
    const s = await col.where("delete_after", "<=", ts(NOW)).get();
    for (const d of s.docs) auxQ.push(lifecycle.auxCleanupVerdict(d.data(), NOW));
  }
  assert.ok(auxQ.every((v) => v === "delete"));
  assert.deepEqual(await all(), before, "確認だけでは何も書かない");
});

test("T9-2 期限後の動作：最初の cleanup で旧 2 件（と期限の過ぎた補助の文書）だけが消える。対象外は残り、2 回目は何も消さない", async () => {
  const before = await all();
  const idemDue = (await idem.where("delete_after", "<=", ts(NOW)).get()).size;
  const ctrDue = (await counters.where("delete_after", "<=", ts(NOW)).get()).size;
  const r1 = await store.cleanupEligible({ nowMs: NOW });
  console.log("T9-2 report1", JSON.stringify(r1), "aux_due", idemDue, ctrDue);
  assert.deepEqual(r1.deleted, { plans: 2, idempotency: idemDue, counters: ctrDue });
  assert.equal(r1.malformed, 1);
  assert.equal(r1.conflicts, 0);
  assert.equal(r1.more, false);
  for (const k of ["L1", "L2"]) assert.equal((await plans.doc(W[k]).get()).exists, false, k + " は消える");
  const after = await all();
  for (const k of ["L3", "N1", "N2", "N3", "N4", "N5", "N6"]) {
    assert.equal(after["plans/" + W[k]], before["plans/" + W[k]], k + " は消えず、書き換わらない");
  }
  const r2 = await store.cleanupEligible({ nowMs: NOW });
  assert.deepEqual(r2.deleted, { plans: 0, idempotency: 0, counters: 0 });
  assert.deepEqual(await all(), after, "2 回目は何も変えない");
});

test("T9-3 対象外は、それぞれの期限を過ぎた時点で初めて消える（1 ms 前は残る）。壊れた文書はいつまでも消さない", async () => {
  const order = [];
  for (const k of ["L3", "N1", "N2", "N3", "N4", "N5"]) {
    const doc = (await plans.doc(W[k]).get()).data();
    order.push([k, eligibleAt(doc)]);
  }
  order.sort((a, b) => a[1] - b[1]);
  console.log("T9-3 eligible_at", JSON.stringify(order.map(([k, t]) => [k, new Date(t).toISOString()])));
  // 旧仕様で掲載中の L3：期限は公開 + 180 日のまま（暦の 6 か月に直さない）。消えるのは期限 + 30 日
  const l3 = (await plans.doc(W.L3).get()).data();
  assert.equal(lifecycle.toMs(l3.expires_at), Date.parse("2026-11-10T00:00:00Z") + 180 * DAY_MS);
  for (const [k, t] of order) {
    await store.cleanupEligible({ nowMs: t - 1 });
    assert.equal((await plans.doc(W[k]).get()).exists, true, k + " は期限の 1 ms 前には残る");
    await store.cleanupEligible({ nowMs: t });
    assert.equal((await plans.doc(W[k]).get()).exists, false, k + " は期限で消える");
  }
  const far = NOW + 3 * 365 * DAY_MS;
  const r = await store.cleanupEligible({ nowMs: far });
  assert.equal(r.malformed, 1);
  assert.equal((await plans.doc(W.N6).get()).exists, true, "壊れた文書は消さない（数えるだけ）");
});

test("T9-4 旧仕様の取り消し済みは cleanup の前も地図・詳細に出ない。CLI の事前確認は旧文書を壊れた文書と扱わない", async () => {
  // T9-2 で消えたので、同じ形の旧文書を作り直して確かめる（隔離の emulator の中だけ）
  const r = await makeLegacy(P2);
  await store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: P2 + UNPUBLISH_DELAY });
  const doc = (await plans.doc(r.plan_id).get()).data();
  const [z, x, y] = doc.tiles.z10.split("/");
  const tile = await store.getTile({ z, x, y, nowMs: NOW });
  assert.equal(tile.plans.some((p) => p.plan_id === r.plan_id), false);
  await assert.rejects(store.openDetail({ planId: r.plan_id, nowMs: NOW }), (e) => e.code === "NOT_FOUND");
  const pv = await store.previewRemoveByOperator({ planId: r.plan_id, nowMs: NOW });
  assert.equal(pv.well_formed, true);
  assert.equal(pv.before.state, "unpublished");
  assert.equal(pv.before.delete_after, P2 + UNPUBLISH_DELAY + 30 * DAY_MS);
});

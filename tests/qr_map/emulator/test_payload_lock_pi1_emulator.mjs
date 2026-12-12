// PI-1（QR-24 X1 の lock・S-C の申告 publish_protocol）を Firestore Emulator で確かめる。
// Human 2026-12-12 10:38【PI-1】PP-1〜PP-7 を条件付きで ①:
//   未対応の protocol 番号を対応済みとして扱わない／already_listed で他人の掲載を操作する権限や token を返さない／
//   強制 OFF のときは既存の応答と挙動を維持する。
// 前半: flag OFF（β1.05）で、lock を読まない・書かない・申告で応答が変わらない。
// 後半: β1.06 の準備として flag ON の SC-1〜SC-8（QR24_X1_SC_CONDITIONS 4 章）と X1-2・3・6・7・8・9（QR23 X1）、版 3 の 403。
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
process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";
const FLAGS = ["QR_MAP_PAYLOAD_LOCK_ENABLED", "QR_MAP_ISSUER_REGISTER_ENABLED", "QR_MAP_ISSUER_PROOF_ENFORCE"];
for (const k of FLAGS) delete process.env[k];

const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
  throw new Error("Firestore Emulator 以外では実行しない（FIRESTORE_EMULATOR_HOST=" + HOST + "）");
}

const require = createRequire(import.meta.url);
const { getQrMapFirestore } = require("../../../api/_qr_map/firestore.js");
const { createStore, QrMapError } = require("../../../api/_qr_map/store.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");
const { parsePublishableFragment } = require("../../../api/_qr_map/shareplan.js");
const tokens = require("../../../api/_qr_map/tokens.js");
const issuer = require("../../../api/_qr_map/issuer.js");
const payloadLock = require("../../../api/_qr_map/payload_lock.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const byId = Object.fromEntries(VECTORS.cases.map((c) => [c.id, c]));
const GV1 = byId["VALID_GV-1"].payload;
const V2SL = byId["VALID_V2-SL-1"].payload;

const conn = getQrMapFirestore();
const { db } = conn;
const T0 = Date.UTC(2026, 9, 5, 12, 0, 0);
const LATER = T0 + 200 * DAY_MS;     // 6 か月の期限を過ぎている（延長なし）
const CLEAN = T0 + 400 * DAY_MS;     // 期限 + 30 日を過ぎている
let keySeq = 0;
const newKey = () => "pi1-key-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();
const LOCKS = CONSTANTS.COLLECTION_PAYLOAD_LOCKS;
const PLANS = CONSTANTS.COLLECTION_PLANS;

function setFlags({ lock = false, register = false, enforce = false } = {}) {
  for (const k of FLAGS) delete process.env[k];
  if (lock) process.env.QR_MAP_PAYLOAD_LOCK_ENABLED = "true";
  if (register) process.env.QR_MAP_ISSUER_REGISTER_ENABLED = "true";
  if (enforce) process.env.QR_MAP_ISSUER_PROOF_ENFORCE = "true";
}

function recordingDb(inner, log) {
  const wrapTx = (tx) => new Proxy(tx, {
    get(t, p) {
      if (p === "get") return (ref) => { log.push("tx.get:" + (ref && ref.path ? ref.path : "query")); return t.get(ref); };
      if (p === "set" || p === "create" || p === "update" || p === "delete") {
        return (ref, ...rest) => { log.push("tx." + p + ":" + (ref && ref.path ? ref.path : "?")); return t[p](ref, ...rest); };
      }
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
  return new Proxy(inner, {
    get(t, p) {
      if (p === "collection") return (name) => { log.push("collection:" + name); return t.collection(name); };
      if (p === "runTransaction") return (fn, opts) => t.runTransaction((tx) => fn(wrapTx(tx)), opts);
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
}

async function clearDb() {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200, "emulator の初期化に失敗");
}
async function all(name) {
  return (await db.collection(name).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
}
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof QrMapError && error.code === code);
}
const store = () => createStore(conn);
const publish = (s, extra = {}, fragment = GV1) =>
  s.publish({ fragment, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", nowMs: T0, ...extra });
const payloadSha = async (fragment) => (await parsePublishableFragment(fragment)).snapshot.payload_sha256;
const lockOf = async (fragment = GV1) => {
  const snap = await db.collection(LOCKS).doc(payloadLock.lockDocId(await payloadSha(fragment))).get();
  return snap.exists ? snap.data() : null;
};
const snapshotOf = async () => {
  const out = {};
  for (const n of [PLANS, CONSTANTS.COLLECTION_IDEMPOTENCY, CONSTANTS.COLLECTION_COUNTERS, LOCKS]) {
    out[n] = (await all(n)).map((d) => JSON.stringify(d)).sort();
  }
  return out;
};
function assertAlreadyListed(r, planId) {
  assert.deepEqual(r, { result: "already_listed", listed_plan_id: planId });
  for (const k of ["plan_id", "manage_token", "published_at", "expires_at", "replayed"]) assert.equal(k in r, false, k);
}

test.beforeEach(async () => { await clearDb(); setFlags(); });
test.after(() => setFlags());

// ---------------- flag OFF（β1.05） ----------------

test("PI1-OFF-3: OFF の publish は lock の collection に触れず、申告 2・3・\"2\"・null・99 でも新しい plan（201 の形）", async () => {
  const log = [];
  const s = createStore({ ...conn, db: recordingDb(db, log) });
  const first = await publish(s);
  for (const v of [2, 3, "2", null, 99]) {
    const r = await publish(s, { publishProtocol: v });
    assert.equal(r.replayed, false);
    assert.match(r.plan_id, tokens.PLAN_ID_RE);
    assert.notEqual(r.plan_id, first.plan_id);
    assert.equal(typeof r.manage_token, "string");
  }
  assert.ok(!log.some((x) => x.includes(LOCKS)), log.join(" "));
  assert.equal((await all(PLANS)).length, 6);
  assert.deepEqual(await all(LOCKS), []);
});

test("PI1-OFF-3: ON の時期に lock が残っていても、OFF なら lock を読まず、申告 2 でも新しい plan を作る", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  assert.equal((await lockOf()).plan_id, a.plan_id);
  setFlags();
  const log = [];
  const r = await publish(createStore({ ...conn, db: recordingDb(db, log) }), { publishProtocol: 2 });
  assert.notEqual(r.plan_id, a.plan_id);
  assert.ok(!log.some((x) => x.includes(LOCKS)), log.join(" "));
  assert.equal((await lockOf()).plan_id, a.plan_id);     // 書き換えない
});

test("PI1-OFF-4: X-3 の強制だけ ON・lock OFF では、申告 3 でも今の prefix 付き 400（403 にしない）", async () => {
  setFlags({ register: true });
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await store().register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  setFlags({ register: true, enforce: true });
  for (const v of [undefined, 2, 3]) {
    await rejects(publish(store(), { publishProtocol: v, issuerProof: tokens.newManageToken() }), "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED");
  }
});

test("PI1-OFF-6: OFF の cleanup は lock の collection を読まず、report の形も今と同じ", async () => {
  await publish(store());
  const log = [];
  const report = await createStore({ ...conn, db: recordingDb(db, log) }).cleanupEligible({ nowMs: CLEAN });
  assert.deepEqual(Object.keys(report.deleted), ["plans", "idempotency", "counters"]);
  assert.equal(report.deleted.plans, 1);
  assert.ok(!log.some((x) => x.includes(LOCKS)), log.join(" "));
});

// ---------------- flag ON（β1.06 の準備） ----------------

test("SC-1: lock → A（active）、申告なし・版 1: 新しい plan B（今と同じ形）。lock は A のまま", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  for (const extra of [{}, { publishProtocol: 1 }]) {
    const b = await publish(store(), extra);
    assert.equal(b.replayed, false);
    assert.notEqual(b.plan_id, a.plan_id);
    assert.equal(typeof b.manage_token, "string");
  }
  assert.deepEqual(await lockOf(), { plan_id: a.plan_id });
  assert.equal((await all(PLANS)).length, 3);
});

test("SC-2: 申告 2 で already_listed。listed_plan_id = A だけ。A・counter・idempotency・lock は変わらない", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  const before = await snapshotOf();
  const log = [];
  const r = await publish(createStore({ ...conn, db: recordingDb(db, log) }), { publishProtocol: 2, nowMs: T0 + DAY_MS });
  assertAlreadyListed(r, a.plan_id);
  assert.deepEqual(await snapshotOf(), before);
  assert.ok(!log.some((x) => /^tx\.(set|create|update|delete):/.test(x)), log.join(" "));
});

test("SC-3: 申告が \"2\"・2.5・true・null・[]・{}・0・-2 は版 1（新しい plan）。400 にしない", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  for (const v of ["2", 2.5, true, null, [], {}, 0, -2]) {
    const r = await publish(store(), { publishProtocol: v });
    assert.notEqual(r.plan_id, a.plan_id, JSON.stringify(v));
    assert.equal("result" in r, false);
  }
  assert.equal((await lockOf()).plan_id, a.plan_id);
});

test("SC-4: 申告 3 は already_listed（版 3 は版 2 を含む）。4・5・99 は未対応の番号なので版 1（新しい plan）", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  assertAlreadyListed(await publish(store(), { publishProtocol: 3 }), a.plan_id);
  for (const v of [4, 5, 99]) {
    const r = await publish(store(), { publishProtocol: v });
    assert.notEqual(r.plan_id, a.plan_id, String(v));
    assert.equal(typeof r.manage_token, "string");
  }
});

test("SC-5・X1-9: 同じ key の idempotency 記録があれば、申告 2 でも今の replay（lock より先）", async () => {
  setFlags({ lock: true });
  const key = newKey();
  const a = await store().publish({ fragment: GV1, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs: T0 });
  const r = await store().publish({ fragment: GV1, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs: T0 + 1000, publishProtocol: 2 });
  assert.equal(r.replayed, true);
  assert.equal(r.plan_id, a.plan_id);
  assert.equal("result" in r, false);
});

test("SC-6・X1-2: A が期限切れ: 申告 2 でも新しい plan B、lock → B", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  const b = await publish(store(), { publishProtocol: 2, nowMs: LATER });
  assert.notEqual(b.plan_id, a.plan_id);
  assert.equal((await lockOf()).plan_id, b.plan_id);
});

test("SC-6・X1-3: A が取り下げ・運営停止: 申告 2 でも新しい plan、lock → 新しい plan", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  await store().unpublish({ planId: a.plan_id, manageToken: a.manage_token, nowMs: T0 + 1000 });
  const b = await publish(store(), { publishProtocol: 2, nowMs: T0 + 2000 });
  assert.notEqual(b.plan_id, a.plan_id);
  assert.equal((await lockOf()).plan_id, b.plan_id);
  await store().removeByOperator({ planId: b.plan_id, nowMs: T0 + 3000 });
  const c = await publish(store(), { publishProtocol: 2, nowMs: T0 + 4000 });
  assert.notEqual(c.plan_id, b.plan_id);
  assert.equal((await lockOf()).plan_id, c.plan_id);
});

test("SC-7: 1 日の上限に達していても、lock → A（active）で申告 2 なら already_listed（上限の拒否にしない）", async () => {
  setFlags({ lock: true });
  const a = await publish(store());
  process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1";
  try {
    assertAlreadyListed(await publish(store(), { publishProtocol: 2 }), a.plan_id);
  } finally {
    process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";
  }
});

test("SC-8: 1 日の上限に達していて、申告なしなら PUBLISH_LIMIT_REACHED（今と同じ）", async () => {
  setFlags({ lock: true });
  await publish(store());
  process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1";
  try {
    await rejects(publish(store()), "PUBLISH_LIMIT_REACHED");
  } finally {
    process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";
  }
});

test("X1-4: lock の無い掲載（flag OFF の時期に作られた）とは二重になる（記録した限界）。lock は新しい plan に向く", async () => {
  const a = await publish(store());              // OFF
  setFlags({ lock: true });
  const b = await publish(store(), { publishProtocol: 2 });
  assert.notEqual(b.plan_id, a.plan_id);
  assert.equal((await lockOf()).plan_id, b.plan_id);
});

test("X1-6: 同じ内容・別の key の 2 つの申告 2 を同時に送ると、plan は 1 件だけで、もう 1 件は already_listed", async () => {
  setFlags({ lock: true });
  const [r1, r2] = await Promise.all([publish(store(), { publishProtocol: 2 }), publish(store(), { publishProtocol: 2 })]);
  const created = [r1, r2].filter((r) => typeof r.plan_id === "string");
  const listed = [r1, r2].filter((r) => r.result === "already_listed");
  assert.equal(created.length, 1);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].listed_plan_id, created[0].plan_id);
  assert.equal((await all(PLANS)).length, 1);
});

test("X1-7・X1-8: cleanup は、消した plan を指す lock だけを消す（別の plan に向いた lock は残す）", async () => {
  setFlags({ lock: true });
  const a = await publish(store());                                   // GV1: lock → A
  const b = await publish(store(), { publishProtocol: 2, nowMs: LATER }); // A が期限切れ: lock → B
  const c = await publish(store(), {}, V2SL);                          // V2SL: lock → C
  assert.equal((await lockOf(GV1)).plan_id, b.plan_id);
  // A だけ消せる時刻（B・C は active のまま）: A の削除で B の lock を消さない（X1-7）
  const r1 = await store().cleanupEligible({ nowMs: T0 + 240 * DAY_MS });
  assert.equal(r1.deleted.plans, 2);   // A と C（C も T0 に公開して期限 + 30 日を過ぎている）
  assert.equal(r1.deleted.locks, 1);   // C の lock だけ
  assert.equal((await lockOf(GV1)).plan_id, b.plan_id);
  assert.equal(await lockOf(V2SL), null);
  // B を消すと lock も消える（X1-8）
  const r2 = await store().cleanupEligible({ nowMs: LATER + 400 * DAY_MS });
  assert.equal(r2.deleted.locks, 1);
  assert.equal(await lockOf(GV1), null);
  assert.equal(a.plan_id.length, 32);
});

test("PI1-403: lock ON・X-3 強制 ON で登録がある QR: 版 3 は 403 ISSUER_PROOF_REQUIRED、版 2・申告なしは prefix 付き 400", async () => {
  setFlags({ lock: true, register: true });
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await store().register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  setFlags({ lock: true, register: true, enforce: true });
  await rejects(publish(store(), { publishProtocol: 3 }), "ISSUER_PROOF_REQUIRED");
  await assert.rejects(publish(store(), { publishProtocol: 3 }), (e) => e.status === 403);
  await rejects(publish(store(), { publishProtocol: 2 }), "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED");
  await rejects(publish(store(), {}), "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED");
  // 正しい k なら作れて、その後の版 3 の別の送信者（k なし）は already_listed ではなく 403（X-3 の照合が lock より先）
  const a = await publish(store(), { publishProtocol: 3, issuerProof: k });
  assert.match(a.plan_id, tokens.PLAN_ID_RE);
  await rejects(publish(store(), { publishProtocol: 3 }), "ISSUER_PROOF_REQUIRED");
  // k を持つ送信者が版 3 で送り直すと already_listed（token は返さない）
  assertAlreadyListed(await publish(store(), { publishProtocol: 3, issuerProof: k }), a.plan_id);
});

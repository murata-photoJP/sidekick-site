// X-3（QR-25 案 A の site 側、強制 OFF で先行実装）を Firestore Emulator で確かめる。
// Human 2026-12-12 09:33（案 B）・09:36（項目 1・2・3・5・6・7 承認、4 = BR-HD-11 は保留）。
// 前半: 両方 OFF（β1.05 の状態）で、読まない・保存しない・既存と同じ（資料 §3 の OFF-3・OFF-4・OFF-6）。
// 後半: β1.06 の準備として、flag を ON にした ST-01〜ST-13（BR §7）のうち site で確かめられるもの。
//
//   npm run test:qr-map:emulator（既存の test_store_emulator.mjs と同じ emulator・demo project）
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
const FLAGS = ["QR_MAP_ISSUER_REGISTER_ENABLED", "QR_MAP_ISSUER_PROOF_ENFORCE", "QR_MAP_DAILY_REGISTER_LIMIT"];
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

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const byId = Object.fromEntries(VECTORS.cases.map((c) => [c.id, c]));
const GV1 = byId["VALID_GV-1"].payload;
const V2SL = byId["VALID_V2-SL-1"].payload;

const conn = getQrMapFirestore();
const { db } = conn;
const T0 = Date.UTC(2026, 9, 5, 12, 0, 0);
let keySeq = 0;
const newKey = () => "x3-key-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();
const REG = CONSTANTS.COLLECTION_ISSUER_REGISTRATIONS;

function setFlags({ register = false, enforce = false } = {}) {
  for (const k of FLAGS) delete process.env[k];
  if (register) process.env.QR_MAP_ISSUER_REGISTER_ENABLED = "true";
  if (enforce) process.env.QR_MAP_ISSUER_PROOF_ENFORCE = "true";
}

// db の利用を記録する（collection 名と、transaction の get の path）
function recordingDb(inner, log) {
  const wrapTx = (tx) => new Proxy(tx, {
    get(t, p) {
      if (p === "get") return (ref) => { log.push("tx.get:" + (ref && ref.path ? ref.path : "query")); return t.get(ref); };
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
const publish = (s, fragment = GV1, extra = {}) =>
  s.publish({ fragment, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", nowMs: T0, ...extra });
const payloadSha = async (fragment) => (await parsePublishableFragment(fragment)).snapshot.payload_sha256;

test.beforeEach(async () => { await clearDb(); setFlags(); });
test.after(() => setFlags());

// ---------------- 両方 OFF（β1.05） ----------------

test("OFF-3: 両方 OFF の publish は登録の collection に触れず、plan doc に issuer_registration_id が付かない", async () => {
  const log = [];
  const s = createStore({ ...conn, db: recordingDb(db, log) });
  const r = await publish(s, GV1, { issuerProof: tokens.newManageToken() });
  assert.equal(r.replayed, false);
  assert.ok(!log.some((x) => x.includes(REG)), log.join(" "));
  const plan = (await all(CONSTANTS.COLLECTION_PLANS))[0];
  assert.equal("issuer_registration_id" in plan, false);
  assert.deepEqual(await all(REG), []);
});

test("OFF-3: 登録の doc が（ON の時期に）残っていても、両方 OFF なら k なしの publish は通り、照合しない", async () => {
  setFlags({ register: true });
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await store().register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  setFlags();
  const log = [];
  const r = await publish(createStore({ ...conn, db: recordingDb(db, log) }));
  assert.equal(r.replayed, false);
  assert.ok(!log.some((x) => x.includes(REG)), log.join(" "));
});

test("OFF-4: 両方 OFF では 3 つの op が 503 REGISTER_DISABLED で、doc・counter を作らない", async () => {
  const log = [];
  const s = createStore({ ...conn, db: recordingDb(db, log) });
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await rejects(s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 }), "REGISTER_DISABLED");
  await rejects(s.registerRelease({ payloadSha256: sha, issuerProof: k }), "REGISTER_DISABLED");
  await rejects(s.issuerUnpublish({ payloadSha256: sha, issuerProof: k }), "REGISTER_DISABLED");
  assert.ok(!log.some((x) => x.startsWith("tx.get") || x.includes(REG)), log.join(" "));
  assert.deepEqual(await all(REG), []);
  assert.deepEqual(await all(CONSTANTS.COLLECTION_COUNTERS), []);
});

test("OFF-4: 強制だけ ON でも、受け付けが OFF なら 3 つの op は 503", async () => {
  setFlags({ enforce: true });
  const sha = await payloadSha(GV1);
  await rejects(store().register({ payloadSha256: sha, commitment: "c".repeat(64), registrationKey: newKey(), nowMs: T0 }), "REGISTER_DISABLED");
  assert.deepEqual(await all(REG), []);
});

test("OFF-6・cleanup: 両方 OFF の cleanup は登録の collection を読まず、report の形も今と同じ", async () => {
  const log = [];
  const report = await createStore({ ...conn, db: recordingDb(db, log) }).cleanupEligible({ nowMs: T0 });
  assert.deepEqual(Object.keys(report.deleted), ["plans", "idempotency", "counters"]);
  assert.ok(!log.some((x) => x.includes(REG)), log.join(" "));
});

// ---------------- ON（β1.06 の準備） ----------------

test("ST-01: register 新規 201 相当 → 同じ commitment 再送 replayed → 違う commitment 409（誰が・いつを返さない）", async () => {
  setFlags({ register: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const c1 = issuer.commitmentOf(tokens.newManageToken());
  assert.deepEqual(await s.register({ payloadSha256: sha, commitment: c1, registrationKey: newKey(), nowMs: T0 }), { registered: true, replayed: false });
  assert.deepEqual(await s.register({ payloadSha256: sha, commitment: c1, registrationKey: newKey(), nowMs: T0 }), { registered: true, replayed: true });
  await assert.rejects(s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(tokens.newManageToken()), registrationKey: newKey(), nowMs: T0 }),
    (e) => e instanceof QrMapError && e.code === "REGISTRATION_EXISTS" && e.status === 409 && Object.keys(e).sort().join() === "code,status");
  for (const bad of [{ payloadSha256: "x" }, { commitment: "x" }, { registrationKey: "short" }]) {
    await rejects(s.register({ payloadSha256: sha, commitment: c1, registrationKey: newKey(), nowMs: T0, ...bad }), "INVALID_REGISTRATION");
  }
});

test("ST-02: 登録の doc に fragment・座標・k が無く、doc id は payload_sha256 そのものではない", async () => {
  setFlags({ register: true });
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await store().register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  const [doc] = await all(REG);
  assert.notEqual(doc.id, sha);
  assert.deepEqual(Object.keys(doc).sort(), ["commitment", "created_at", "delete_after", "id", "registration_key_sha256", "schema", "state", "state_changed_at"]);
  const text = JSON.stringify(doc);
  assert.ok(!text.includes(k) && !text.includes(sha) && !text.includes(GV1.slice(0, 40)));
  assert.equal(doc.delete_after.toMillis(), T0 + 365 * DAY_MS);
});

test("ST-03: 同意 /1 は登録があっても CONSENT_REQUIRED で先に止まる（強制 ON）", async () => {
  setFlags({ register: true, enforce: true });
  const sha = await payloadSha(GV1);
  await store().register({ payloadSha256: sha, commitment: issuer.commitmentOf(tokens.newManageToken()), registrationKey: newKey(), nowMs: T0 });
  await rejects(publish(store(), GV1, { consentVersion: "qr-map-consent/1" }), "CONSENT_REQUIRED");
});

test("ST-04: 受け付け ON・強制 OFF では、登録があっても k なしの publish が通る。k 一致なら issuer_registration_id が付く", async () => {
  setFlags({ register: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  const r1 = await publish(s);
  const r2 = await publish(s, GV1, { issuerProof: k });
  const plans = Object.fromEntries((await all(CONSTANTS.COLLECTION_PLANS)).map((p) => [p.id, p]));
  assert.equal("issuer_registration_id" in plans[r1.plan_id], false);
  assert.equal(plans[r2.plan_id].issuer_registration_id, issuer.registrationDocId(sha));
});

test("ST-05: 強制 ON。k なし・不一致は 400 INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED（保存しない）。k 一致は通る。未登録は今と同じ", async () => {
  setFlags({ register: true, enforce: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  await assert.rejects(publish(s), (e) => e.code === "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED" && e.status === 400);
  await rejects(publish(s, GV1, { issuerProof: tokens.newManageToken() }), "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED");
  assert.deepEqual(await all(CONSTANTS.COLLECTION_PLANS), []);
  const ok = await publish(s, GV1, { issuerProof: k });
  assert.equal(ok.replayed, false);
  const other = await publish(s, V2SL);                  // 登録の無い payload は今と同じ
  assert.equal(other.replayed, false);
});

test("ST-06: register_release・issuer_unpublish は、k の形が違う・不一致・未登録で同じ 404", async () => {
  setFlags({ register: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  const cases = [[sha, "bad"], [sha, tokens.newManageToken()], [await payloadSha(V2SL), k], ["nothex", k]];
  for (const [p, proof] of cases) {
    await rejects(s.registerRelease({ payloadSha256: p, issuerProof: proof }), "NOT_FOUND");
    await rejects(s.issuerUnpublish({ payloadSha256: p, issuerProof: proof }), "NOT_FOUND");
  }
});

test("ST-08: 照合順 X。強制 ON の前に作られた掲載の、同じ idempotency key の再送は照合せずに通る（新しい掲載を作らない）", async () => {
  const s = store();
  const key = newKey();
  const first = await s.publish({ fragment: GV1, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs: T0 });
  // 掲載中なので、強制 ON の register は HD-11 (b) で拒まれる。受け付けだけ ON の時期に登録された場合を作る
  setFlags({ register: true });
  const sha = await payloadSha(GV1);
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(tokens.newManageToken()), registrationKey: newKey(), nowMs: T0 });
  setFlags({ register: true, enforce: true });
  const again = await s.publish({ fragment: GV1, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs: T0 + 1000 });
  assert.equal(again.replayed, true);
  assert.equal(again.plan_id, first.plan_id);
  assert.equal((await all(CONSTANTS.COLLECTION_PLANS)).length, 1);
});

test("ST-10: issuer_unpublish は同じ登録の published を unpublished にする（BR-HD-6）。他の掲載は変えない", async () => {
  setFlags({ register: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  const a = await publish(s, GV1, { issuerProof: k });
  const b = await publish(s, GV1);                     // k なし（強制 OFF なので通る）: 登録に紐づかない
  const c = await publish(s, V2SL);
  const res = await s.issuerUnpublish({ payloadSha256: sha, issuerProof: k, nowMs: T0 + 1000 });
  assert.deepEqual(res, { changed: 1, more: false });
  const plans = Object.fromEntries((await all(CONSTANTS.COLLECTION_PLANS)).map((p) => [p.id, p]));
  assert.equal(plans[a.plan_id].state, "unpublished");
  assert.equal(plans[b.plan_id].state, "published");
  assert.equal(plans[c.plan_id].state, "published");
});

test("BR-HD-9: register_release の後は、強制 ON でも k なしの publish が通る", async () => {
  setFlags({ register: true, enforce: true });
  const s = store();
  const sha = await payloadSha(GV1);
  const k = tokens.newManageToken();
  await s.register({ payloadSha256: sha, commitment: issuer.commitmentOf(k), registrationKey: newKey(), nowMs: T0 });
  await rejects(publish(s), "INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED");
  assert.deepEqual(await s.registerRelease({ payloadSha256: sha, issuerProof: k, nowMs: T0 }), { released: true, changed: true });
  assert.deepEqual(await s.registerRelease({ payloadSha256: sha, issuerProof: k, nowMs: T0 }), { released: true, changed: false });
  assert.equal((await publish(s)).replayed, false);
});

test("ST-12: cleanup（受け付け ON）。期限を過ぎた登録は消える。掲載中の plan がある登録は残す", async () => {
  setFlags({ register: true });
  const s = store();
  const shaA = await payloadSha(GV1);
  const shaB = await payloadSha(V2SL);
  const kA = tokens.newManageToken();
  await s.register({ payloadSha256: shaA, commitment: issuer.commitmentOf(kA), registrationKey: newKey(), nowMs: T0 });
  await s.register({ payloadSha256: shaB, commitment: issuer.commitmentOf(tokens.newManageToken()), registrationKey: newKey(), nowMs: T0 });
  // A は掲載中（1 年後の時点でも active になるよう、その時刻に公開する）
  const later = T0 + 366 * DAY_MS;
  await s.publish({ fragment: GV1, idempotencyKey: newKey(), consentVersion: "qr-map-consent/2", issuerProof: kA, nowMs: later - DAY_MS });
  const report = await s.cleanupEligible({ nowMs: later });
  assert.equal(report.deleted.registrations, 1);
  const left = await all(REG);
  assert.deepEqual(left.map((d) => d.id), [issuer.registrationDocId(shaA)]);
});

test("HD-11 (b): 強制 ON では、掲載中の QR の後からの登録を 409 REGISTRATION_NOT_ALLOWED で拒む。取り下げ後・未掲載は登録できる", async () => {
  const s = store();
  const listed = await publish(s, GV1);                 // 掲載中（flag OFF の時期に公開）
  setFlags({ register: true, enforce: true });
  const sha = await payloadSha(GV1);
  await assert.rejects(s.register({ payloadSha256: sha, commitment: "a".repeat(64), registrationKey: newKey(), nowMs: T0 }),
    (e) => e instanceof QrMapError && e.code === "REGISTRATION_NOT_ALLOWED" && e.status === 409);
  assert.deepEqual(await all(REG), []);
  // 掲載していない QR は登録できる（= 成り代わりの危険が残る。記録どおり）
  assert.equal((await s.register({ payloadSha256: await payloadSha(V2SL), commitment: "b".repeat(64), registrationKey: newKey(), nowMs: T0 })).replayed, false);
  // 取り下げた後は登録できる
  setFlags();
  await s.unpublish({ planId: listed.plan_id, manageToken: listed.manage_token, nowMs: T0 + 1000 });
  setFlags({ register: true, enforce: true });
  assert.equal((await s.register({ payloadSha256: sha, commitment: "a".repeat(64), registrationKey: newKey(), nowMs: T0 + 2000 })).replayed, false);
});

test("HD-11 (b): 強制 OFF（受け付けだけ ON）では判定を動かさない。掲載中でも登録でき、plans の照合の query を出さない", async () => {
  const s0 = store();
  await publish(s0, GV1);
  setFlags({ register: true });
  const log = [];
  const inner = db;
  const spyDb = new Proxy(inner, {
    get(t, p) {
      if (p === "collection") return (name) => {
        const col = t.collection(name);
        return new Proxy(col, { get(c, q) {
          if (q === "where") return (field, ...rest) => { log.push(name + ":" + field); return c.where(field, ...rest); };
          const v = c[q]; return typeof v === "function" ? v.bind(c) : v;
        } });
      };
      const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
    }
  });
  const s = createStore({ ...conn, db: spyDb });
  const r = await s.register({ payloadSha256: await payloadSha(GV1), commitment: "c".repeat(64), registrationKey: newKey(), nowMs: T0 });
  assert.equal(r.replayed, false);
  assert.ok(!log.some((x) => x.includes("snapshot.payload_sha256")), log.join(" "));
});

test("ST-13: register の日次上限は publish の counter と別の doc", async () => {
  setFlags({ register: true });
  process.env.QR_MAP_DAILY_REGISTER_LIMIT = "1";
  const s = store();
  await s.register({ payloadSha256: await payloadSha(GV1), commitment: "a".repeat(64), registrationKey: newKey(), nowMs: T0 });
  await rejects(s.register({ payloadSha256: await payloadSha(V2SL), commitment: "b".repeat(64), registrationKey: newKey(), nowMs: T0 }), "REGISTER_LIMIT_REACHED");
  assert.equal((await publish(s)).replayed, false);     // publish の上限には数えない
  const ids = (await all(CONSTANTS.COLLECTION_COUNTERS)).map((d) => d.id).sort();
  const day = new Date(T0).toISOString().slice(0, 10);
  assert.deepEqual(ids, ["publish-" + day, "register-" + day]);
});

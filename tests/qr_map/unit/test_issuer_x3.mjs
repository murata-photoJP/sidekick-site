// X-3（QR-25 案 A の site 側、強制 OFF で先行実装）の単体試験。Firestore には触れない（store は fake）。
// Human 2026-12-12 09:33（案 B）・09:36（項目 1・2・3・5・6・7 承認、4 = BR-HD-11 は保留）。
// 資料: QRMAP_X3_B_SEVEN_DECISIONS_20261212_v1.md §3（OFF-4・OFF-7）。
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
const issuer = require("../../../api/_qr_map/issuer.js");
const tokens = require("../../../api/_qr_map/tokens.js");

const FLAGS = ["QR_MAP_ISSUER_REGISTER_ENABLED", "QR_MAP_ISSUER_PROOF_ENFORCE"];
function clearFlags() { for (const k of FLAGS) delete process.env[k]; }

let factoryCalls = 0;
const calls = [];
handler.setStoreFactoryForTest(() => {
  factoryCalls += 1;
  return {
    async publish(args) { calls.push(["publish", args]); return { plan_id: "p", manage_token: "t", replayed: false }; },
    async register(args) { calls.push(["register", args]); return { registered: true, replayed: false }; },
    async registerRelease(args) { calls.push(["release", args]); return { released: true, changed: true }; },
    async issuerUnpublish(args) { calls.push(["issuer_unpublish", args]); return { changed: 0, more: false }; }
  };
});

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function call({ method = "POST", op, body }) {
  const req = { method, query: { op }, headers: { "content-type": "application/json", ...PUBLISH_KEY_HEADERS }, body };
  const res = fakeRes();
  await handler(req, res);
  return res;
}

test("OFF-7: 2 つの flag は文字列 \"true\" のときだけ ON。未設定・空・想定外の値は OFF", () => {
  for (const value of [undefined, "", "TRUE", "True", "1", "yes", "on", " true", "true ", "enabled", "false"]) {
    const env = {};
    if (value !== undefined) { env.QR_MAP_ISSUER_REGISTER_ENABLED = value; env.QR_MAP_ISSUER_PROOF_ENFORCE = value; }
    const cfg = readEnv(env);
    assert.equal(cfg.issuerRegisterEnabled, false, String(value));
    assert.equal(cfg.issuerProofEnforce, false, String(value));
  }
  const on = readEnv({ QR_MAP_ISSUER_REGISTER_ENABLED: "true", QR_MAP_ISSUER_PROOF_ENFORCE: "true" });
  assert.equal(on.issuerRegisterEnabled, true);
  assert.equal(on.issuerProofEnforce, true);
  assert.equal(readEnv({}).dailyRegisterLimit, CONSTANTS.DEFAULT_DAILY_REGISTER_LIMIT);
});

test("OFF-4: 両方 OFF では register・register_release・issuer_unpublish が 503。store（Firestore の接続）を作らない", async () => {
  clearFlags();
  factoryCalls = 0; calls.length = 0;
  for (const op of ["register", "register_release", "issuer_unpublish"]) {
    const res = await call({ op, body: { payload_sha256: "a".repeat(64), commitment: "b".repeat(64), registration_key: "k".repeat(22), issuer_proof: "x".repeat(43) } });
    assert.deepEqual([res.statusCode, res.body], [503, { error: "REGISTER_DISABLED" }], op);
    assert.equal(res.headers["Cache-Control"], "no-store", op);
  }
  assert.equal(factoryCalls, 0);
  assert.equal(calls.length, 0);
});

test("OFF-4: 強制だけ ON でも、受け付けが OFF なら 3 つの op は 503（受け付けの flag が別）", async () => {
  clearFlags();
  process.env.QR_MAP_ISSUER_PROOF_ENFORCE = "true";
  try {
    factoryCalls = 0;
    for (const op of ["register", "register_release", "issuer_unpublish"]) {
      assert.equal((await call({ op, body: {} })).statusCode, 503, op);
    }
    assert.equal(factoryCalls, 0);
  } finally { clearFlags(); }
});

test("OFF-2（handler）: 両方 OFF では publish の store への引数が今と同じ（issuer_proof を送られても渡さない）", async () => {
  clearFlags();
  calls.length = 0;
  const res = await call({ op: "publish", body: { fragment: "x", idempotency_key: "k", consent_version: "c", issuer_proof: "y".repeat(43) } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(calls[0], ["publish", { fragment: "x", idempotencyKey: "k", consentVersion: "c" }]);
});

test("ON（受け付け）: publish に issuer_proof を渡す。3 つの op は body の値を store へ渡す", async () => {
  clearFlags();
  process.env.QR_MAP_ISSUER_REGISTER_ENABLED = "true";
  try {
    calls.length = 0;
    await call({ op: "publish", body: { fragment: "x", idempotency_key: "k", consent_version: "c", issuer_proof: "p" } });
    assert.deepEqual(calls[0], ["publish", { fragment: "x", idempotencyKey: "k", consentVersion: "c", issuerProof: "p" }]);
    const reg = await call({ op: "register", body: { payload_sha256: "s", commitment: "c", registration_key: "r" } });
    assert.equal(reg.statusCode, 201);
    assert.deepEqual(calls[1], ["register", { payloadSha256: "s", commitment: "c", registrationKey: "r" }]);
    assert.equal((await call({ op: "register_release", body: { payload_sha256: "s", issuer_proof: "p" } })).statusCode, 200);
    assert.deepEqual(calls[2], ["release", { payloadSha256: "s", issuerProof: "p" }]);
    assert.equal((await call({ op: "issuer_unpublish", body: { payload_sha256: "s", issuer_proof: "p" } })).statusCode, 200);
    assert.deepEqual(calls[3], ["issuer_unpublish", { payloadSha256: "s", issuerProof: "p" }]);
    assert.equal((await call({ method: "GET", op: "register" })).statusCode, 405);
  } finally { clearFlags(); }
});

test("未知の op は今までどおり 404 UNKNOWN_OP", async () => {
  clearFlags();
  for (const op of ["", "registers", "issuer_publish", "release"]) {
    assert.deepEqual((await call({ op, body: {} })).body, { error: "UNKNOWN_OP" }, op);
  }
});

test("issuer: commitment は domain 付き。k の形が違う・不一致は false。doc id は payload_sha256 そのものではない", () => {
  const k = tokens.newManageToken();
  const c = issuer.commitmentOf(k);
  assert.match(c, /^[0-9a-f]{64}$/);
  assert.notEqual(c, tokens.sha256Hex(k));               // manage_token の hash と同じ値にならない
  assert.equal(issuer.issuerProofMatches(k, c), true);
  assert.equal(issuer.issuerProofMatches(tokens.newManageToken(), c), false);
  for (const bad of [undefined, null, "", k + "x", k.slice(1), 123]) assert.equal(issuer.issuerProofMatches(bad, c), false, String(bad));
  assert.equal(issuer.issuerProofMatches(k, "XYZ"), false);
  const sha = "f".repeat(64);
  assert.notEqual(issuer.registrationDocId(sha), sha);
  assert.match(issuer.registrationDocId(sha), /^[0-9a-f]{64}$/);
});

// ---- BR-HD-11 (b)（Human 10:22）: 掲載中の QR の後からの登録を拒む。強制 OFF では動かさない ----
function fakePlans(docs, log) {
  const q = {
    where(field, op, value) { log.push(["where", field, op, value]); return q; },
    limit(n) { log.push(["limit", n]); return q; },
    async get() { log.push(["get"]); return { docs: docs.map((d) => ({ data: () => d })) }; }
  };
  return q;
}

test("HD-11 (b): 掲載中（published かつ active）があれば false。無い・active でなければ true", async () => {
  const log = [];
  const isActive = (doc) => doc.active === true;
  assert.equal(await issuer.registrationAllowedByListingPolicy({ plans: fakePlans([{ active: true }], log), payloadSha256: "s", nowMs: 1, isActive }), false);
  assert.equal(await issuer.registrationAllowedByListingPolicy({ plans: fakePlans([{ active: false }], log), payloadSha256: "s", nowMs: 1, isActive }), true);
  assert.equal(await issuer.registrationAllowedByListingPolicy({ plans: fakePlans([], log), payloadSha256: "s", nowMs: 1, isActive }), true);
  assert.deepEqual(log.slice(0, 2), [["where", "snapshot.payload_sha256", "==", "s"], ["where", "state", "==", "published"]]);
});

// store を fake の db で作り、Firestore に何を求めたかを記録する
function fakeDb(log) {
  const col = (name) => ({
    doc(id) { log.push(["doc", name, id]); return { id, path: name + "/" + id }; },
    where(field, op, value) { log.push(["where", name, field]); return col(name); },
    limit() { return col(name); },
    orderBy() { return col(name); },
    async get() { log.push(["get", name]); return { docs: [], size: 0 }; }
  });
  return {
    collection(name) { log.push(["collection", name]); return col(name); },
    async runTransaction() { log.push(["runTransaction"]); throw new Error("stop-after-check"); }
  };
}
const { createStore } = require("../../../api/_qr_map/store.js");
const fakeTs = { fromMillis: (ms) => ({ ms }) };

test("OFF-4（store）: 両方 OFF の register は 503 で、Firestore に何も求めない（掲載の照合も動かない）", async () => {
  const log = [];
  const s = createStore({ db: fakeDb(log), Timestamp: fakeTs }, {});
  const before = log.length;       // createStore は既存 3 collection の参照を作る（I/O なし）
  await assert.rejects(s.register({ payloadSha256: "a".repeat(64), commitment: "b".repeat(64), registrationKey: "k".repeat(22) }),
    (e) => e.code === "REGISTER_DISABLED" && e.status === 503);
  assert.deepEqual(log.slice(before), []);
});

test("HD-11 (b): 受け付け ON・強制 OFF では、掲載の照合の query を出さない（強制 OFF では判定を動かさない）", async () => {
  const log = [];
  const s = createStore({ db: fakeDb(log), Timestamp: fakeTs }, { QR_MAP_ISSUER_REGISTER_ENABLED: "true" });
  await assert.rejects(s.register({ payloadSha256: "a".repeat(64), commitment: "b".repeat(64), registrationKey: "k".repeat(22) }), /stop-after-check/);
  assert.ok(!log.some((x) => x[0] === "where" && x[2] === "snapshot.payload_sha256"), JSON.stringify(log));
});

test("HD-11 (b): 強制 ON では、transaction の前に掲載の照合の query を出す", async () => {
  const log = [];
  const s = createStore({ db: fakeDb(log), Timestamp: fakeTs },
    { QR_MAP_ISSUER_REGISTER_ENABLED: "true", QR_MAP_ISSUER_PROOF_ENFORCE: "true" });
  await assert.rejects(s.register({ payloadSha256: "a".repeat(64), commitment: "b".repeat(64), registrationKey: "k".repeat(22) }), /stop-after-check/);
  const i = log.findIndex((x) => x[0] === "where" && x[2] === "snapshot.payload_sha256");
  assert.ok(i >= 0 && i < log.findIndex((x) => x[0] === "runTransaction"), JSON.stringify(log));
});

test("上限 200 は暫定値で、環境変数で変えられる", () => {
  assert.equal(CONSTANTS.DEFAULT_DAILY_REGISTER_LIMIT, 200);
  assert.equal(readEnv({ QR_MAP_DAILY_REGISTER_LIMIT: "50" }).dailyRegisterLimit, 50);
  assert.equal(readEnv({ QR_MAP_DAILY_REGISTER_LIMIT: "-1" }).dailyRegisterLimit, 200);
});

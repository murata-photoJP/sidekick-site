// 運営 CLI（tools/qr_map/operator_remove.mjs）を実 process で動かす結合 test。Firestore Emulator だけ。
// 本番の組み合わせ（--project sidekick-map-prod）は、接続の前に拒否されることだけを確かめる。
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT = "demo-sidekick-qr-map";
delete process.env.QR_MAP_FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.QR_MAP_REQUIRE_EMULATOR = "1";
process.env.QR_MAP_FIREBASE_PROJECT_ID = PROJECT;
process.env.QR_MAP_PUBLISH_ENABLED = "true";
process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";

const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
  throw new Error("Firestore Emulator 以外では実行しない（FIRESTORE_EMULATOR_HOST=" + HOST + "）");
}

const require = createRequire(import.meta.url);
const admin = require("firebase-admin");
const { getQrMapFirestore } = require("../../../api/_qr_map/firestore.js");
const { createStore, QrMapError } = require("../../../api/_qr_map/store.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");
const tokens = require("../../../api/_qr_map/tokens.js");
const lifecycle = require("../../../api/_qr_map/lifecycle.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const CLI = fileURLToPath(new URL("../../../tools/qr_map/operator_remove.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const conn = getQrMapFirestore();
const store = createStore(conn);
const { db } = conn;
const plans = db.collection(CONSTANTS.COLLECTION_PLANS);
const ts = (ms) => admin.firestore.Timestamp.fromMillis(ms);
let keySeq = 0;

async function publish(nowMs = Date.now()) {
  const key = "operator-key-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();
  return store.publish({ fragment: GV1, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs });
}
async function read(planId) {
  const snap = await plans.doc(planId).get();
  return snap.exists ? { data: snap.data(), updateTime: snap.updateTime.toMillis() + ":" + snap.updateTime.nanoseconds } : null;
}
function cli(args, { env = {}, input = "" } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", input, env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function apply(planId) {
  const r = cli(["--emulator", "--project", PROJECT, "--plan", planId, "--apply"]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function dryRun(planId) {
  const r = cli(["--emulator", "--project", PROJECT, "--plan", planId]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test.beforeEach(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
});

test("既定は dry-run: 書き込み 0 件で、今の値とこれからの値を表示する。fragment・token・座標は出さない", async () => {
  const p = await publish();
  const before = await read(p.plan_id);
  const r = cli(["--emulator", "--project", PROJECT, "--plan", p.plan_id]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mode, "dry-run");
  assert.equal(out.connection, "emulator");
  assert.equal(out.changed, true);
  assert.equal(out.before.state, "published");
  assert.equal(out.after.state, "removed");
  assert.deepEqual(await read(p.plan_id), before, "書き込み 0 件（updateTime も同じ）");
  assert.ok(!r.stdout.includes(GV1));
  assert.ok(!r.stdout.includes(p.manage_token));
  assert.doesNotMatch(r.stdout, /fragment|manage_token|"lat"|"lon"|display/);
});

test("--apply: active は掲載停止、delete_after = now + 30 日。dry-run の表示と一致する", async () => {
  const p = await publish();
  const t0 = Date.now();
  const shown = dryRun(p.plan_id);
  const out = apply(p.plan_id);
  const { data } = await read(p.plan_id);
  assert.equal(out.mode, "apply");
  assert.equal(data.state, "removed");
  const deleteAfter = lifecycle.toMs(data.delete_after);
  assert.ok(deleteAfter >= t0 + 30 * DAY_MS && deleteAfter <= Date.now() + 30 * DAY_MS);
  assert.equal(lifecycle.toMs(data.state_changed_at) + 30 * DAY_MS, deleteAfter);
  assert.ok(Math.abs(Date.parse(shown.after.delete_after) - deleteAfter) < 60_000);
  assert.equal(data.snapshot.fragment, GV1, "本体は消さない");
});

test("min の規則: active で期限が 30 日より近ければ delete_after は期限のまま。cleanup は掲載停止から 30 日を待つ", async () => {
  const p = await publish();
  const now = Date.now();
  const expires = now + 10 * DAY_MS;
  await plans.doc(p.plan_id).update({ expires_at: ts(expires), delete_after: ts(expires) });
  const shown = dryRun(p.plan_id);
  apply(p.plan_id);
  const { data } = await read(p.plan_id);
  assert.equal(lifecycle.toMs(data.delete_after), expires);
  const stateChanged = lifecycle.toMs(data.state_changed_at);
  assert.ok(stateChanged >= now);
  assert.ok(Math.abs(Date.parse(shown.after.deletable_at) - (stateChanged + 30 * DAY_MS)) < 60_000);
  assert.equal(lifecycle.planCleanupVerdict(data, stateChanged + 30 * DAY_MS - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(data, stateChanged + 30 * DAY_MS), "delete");
});

test("期限切れ: 削除を延ばさない。state_changed_at を書かず、次の cleanup で消える", async () => {
  const published = Date.now() - 200 * DAY_MS;
  const p = await publish(published);
  const before = (await read(p.plan_id)).data;
  const out = apply(p.plan_id);
  assert.equal(out.changed, true);
  const { data } = await read(p.plan_id);
  assert.equal(data.state, "removed");
  assert.equal(lifecycle.toMs(data.state_changed_at), lifecycle.toMs(before.state_changed_at));
  assert.equal(lifecycle.toMs(data.delete_after), lifecycle.toMs(before.delete_after));
  await store.cleanupEligible({});
  assert.equal(await read(p.plan_id), null);
});

test("取り下げ済み: 削除を延ばさない（取り下げから 30 日のまま）", async () => {
  const p = await publish();
  await store.unpublish({ planId: p.plan_id, manageToken: p.manage_token });
  const before = (await read(p.plan_id)).data;
  apply(p.plan_id);
  const { data } = await read(p.plan_id);
  assert.equal(data.state, "removed");
  assert.equal(lifecycle.toMs(data.delete_after), lifecycle.toMs(before.delete_after));
  assert.equal(lifecycle.toMs(data.state_changed_at), lifecycle.toMs(before.state_changed_at));
});

test("停止済み: もう一度実行しても書かない・延ばさない。遠い delete_after は now + 30 日に縮める", async () => {
  const p = await publish();
  apply(p.plan_id);
  const first = await read(p.plan_id);
  assert.equal(dryRun(p.plan_id).changed, false);
  assert.equal(apply(p.plan_id).changed, false);
  assert.deepEqual(await read(p.plan_id), first, "書き込み 0 件");

  const far = Date.now() + 400 * DAY_MS;
  await plans.doc(p.plan_id).update({ delete_after: ts(far) });
  assert.equal(apply(p.plan_id).changed, true);
  assert.ok(lifecycle.toMs((await read(p.plan_id)).data.delete_after) <= Date.now() + 30 * DAY_MS);
});

test("delete_after が壊れていれば now + 30 日。state が不明なら書かずに拒否する", async () => {
  const p = await publish();
  await plans.doc(p.plan_id).update({ delete_after: "broken" });
  apply(p.plan_id);
  const after = (await read(p.plan_id)).data;
  assert.ok(lifecycle.toMs(after.delete_after) <= Date.now() + 30 * DAY_MS);

  const q = await publish();
  await plans.doc(q.plan_id).update({ state: "unknown" });
  const before = await read(q.plan_id);
  const r = cli(["--emulator", "--project", PROJECT, "--plan", q.plan_id, "--apply"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MALFORMED_PLAN/);
  assert.deepEqual(await read(q.plan_id), before);
  await assert.rejects(store.removeByOperator({ planId: q.plan_id }), (e) => e instanceof QrMapError && e.code === "MALFORMED_PLAN");
});

test("存在しない plan・plan_id の形でないもの・未知の引数は失敗する", () => {
  const missing = cli(["--emulator", "--project", PROJECT, "--plan", "0".repeat(32), "--apply"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /NOT_FOUND/);
  assert.equal(cli(["--emulator", "--project", PROJECT, "--plan", "abc"]).status, 1);
  assert.equal(cli(["--emulator", "--project", PROJECT]).status, 1);
  assert.equal(cli(["--emulator", "--project", PROJECT, "--plan", "0".repeat(32), "--yes"]).status, 1);
});

test("本番の project は、emulator の環境・--emulator・確認なしのどれでも接続の前に拒否する", async () => {
  const p = await publish();
  const before = await read(p.plan_id);
  const PROD = "sidekick-map-prod";
  const planArgs = ["--project", PROD, "--plan", p.plan_id, "--apply"];
  const results = [
    cli(planArgs, { input: PROD + "\n" }),                    // FIRESTORE_EMULATOR_HOST がある
    cli(["--emulator", ...planArgs]),                         // --emulator と本番 project
    cli(planArgs, { env: { FIRESTORE_EMULATOR_HOST: "", QR_MAP_REQUIRE_EMULATOR: "" , QR_MAP_FIREBASE_PROJECT_ID: "" } })   // SA も確認も無い
  ];
  for (const r of results) {
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /operator_remove: ERROR: /);
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(await read(p.plan_id), before);
});

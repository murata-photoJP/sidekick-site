// J-14（Human 決定 183、2026-12-19）：運営の掲載停止 CLI（tools/qr_map/operator_remove.mjs）とメニュー（operator_menu.mjs）を
// 実 process で動かす結合 test。Firestore Emulator だけ。書く値の規則（12-b）そのものは test_store_emulator.mjs・
// test_retention_c_store.mjs が固定しているので、ここでは CLI の観点（dry-run が書かない・表示が実行と一致する・
// 明示の承認・dry-run 後の状態変化で中止・1 件だけ・操作記録・他の掲載への影響なし・本番の拒否）を確かめる。
// f1e1849 の元の試験は tests/qr_map/reference_f1e1849/ に変えずに残している（12-b と食い違う 3 か所と承認の入力。報告書を参照）。
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = "demo-sidekick-qr-map";
delete process.env.QR_MAP_FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.QR_MAP_REQUIRE_EMULATOR = "1";
process.env.QR_MAP_FIREBASE_PROJECT_ID = PROJECT;
process.env.QR_MAP_PUBLISH_ENABLED = "true";
process.env.QR_MAP_DAILY_PUBLISH_LIMIT = "1000";
// 操作記録の置き場所：runner が QR_MAP_OPERATOR_LOG_DIR を渡せばその下、無ければ OS の一時 folder の下
const LOG_PARENT = process.env.QR_MAP_OPERATOR_LOG_DIR || tmpdir();
mkdirSync(LOG_PARENT, { recursive: true });
const LOG_DIR = mkdtempSync(join(LOG_PARENT, "j14-"));
process.env.QR_MAP_OPERATOR_LOG_DIR = LOG_DIR;

const HOST = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(HOST)) {
  throw new Error("Firestore Emulator 以外では実行しない（FIRESTORE_EMULATOR_HOST=" + HOST + "）");
}

const require = createRequire(import.meta.url);
const admin = require("firebase-admin");
const { getQrMapFirestore } = require("../../../api/_qr_map/firestore.js");
const { createStore } = require("../../../api/_qr_map/store.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");
const tokens = require("../../../api/_qr_map/tokens.js");
const lifecycle = require("../../../api/_qr_map/lifecycle.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const GV3 = VECTORS.cases.find((c) => c.id === "VALID_GV-3").payload;
const CLI = fileURLToPath(new URL("../../../tools/qr_map/operator_remove.mjs", import.meta.url));
const MENU = fileURLToPath(new URL("../../../tools/qr_map/operator_menu.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SEVEN = ["1. ID", "2. 撮影日時", "3. 被写体", "4. 撮影地点", "5. 現在の掲載状態", "6. 停止後の状態", "7. 削除予定日"];

const conn = getQrMapFirestore();
const store = createStore(conn);
const { db } = conn;
const plans = db.collection(CONSTANTS.COLLECTION_PLANS);
const ts = (ms) => admin.firestore.Timestamp.fromMillis(ms);
let keySeq = 0;

async function publish(nowMs = Date.now(), fragment = GV1) {
  const key = "operator-j14-" + String(++keySeq).padStart(8, "0") + "-" + tokens.newPlanId();
  return store.publish({ fragment, idempotencyKey: key, consentVersion: "qr-map-consent/2", nowMs });
}
async function read(planId) {
  const snap = await plans.doc(planId).get();
  return snap.exists ? { data: snap.data(), updateTime: snap.updateTime.toMillis() + ":" + snap.updateTime.nanoseconds } : null;
}
function cli(args, { env = {}, input = "" } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", input, env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const tail8 = (id) => id.slice(-8);
const emu = (planId, ...more) => ["--emulator", "--project", PROJECT, "--plan", planId, ...more];
function logLines() {
  const f = join(LOG_DIR, "qr_map_operator_log.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

test.beforeEach(async () => {
  const res = await fetch("http://" + HOST + "/emulator/v1/projects/" + PROJECT + "/databases/(default)/documents", { method: "DELETE" });
  assert.equal(res.status, 200);
});

test("J14-1 dry-run: 書き込み 0 件。7 項目と「元に戻せない」を表示し、操作記録を 1 行残す。fragment・token は出さない", async () => {
  const p = await publish();
  const before = await read(p.plan_id);
  const n0 = logLines().length;
  const r = cli(emu(p.plan_id));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await read(p.plan_id), before, "書き込み 0 件（updateTime も同じ）");
  for (const label of SEVEN) assert.ok(r.stderr.includes(label), label);
  assert.match(r.stderr, /元に戻せません/);
  assert.match(r.stderr, /【試験環境】/);
  assert.match(r.stderr, /掲載中（地図に表示されている）/);
  assert.ok(r.stderr.includes(p.plan_id));
  assert.match(r.stderr, /dry-run）。何も書き込んでいません/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mode, "dry-run");
  assert.equal(out.connection, "emulator");
  assert.equal(out.changed, true);
  assert.equal(out.after.state, "removed");
  for (const s of [r.stdout, r.stderr]) {
    assert.ok(!s.includes(GV1));
    assert.ok(!s.includes(p.manage_token));
  }
  const logs = logLines();
  assert.equal(logs.length, n0 + 1);
  assert.equal(logs.at(-1).outcome, "dry-run");
  assert.equal(logs.at(-1).plan_id, p.plan_id);
  assert.ok(!JSON.stringify(logs.at(-1)).includes(GV1));
});

test("J14-2 --apply ＋ 承認: 停止し、削除予定日は停止から 30 日。dry-run の表示と同じ値。他の掲載・地図・詳細は変わらない", async () => {
  const p = await publish();
  const other = await publish(Date.now(), GV3);
  const otherBefore = await read(other.plan_id);
  const shown = JSON.parse(cli(emu(p.plan_id)).stdout);
  const t0 = Date.now();
  const r = cli(emu(p.plan_id, "--apply"), { input: tail8(p.plan_id) + "\n" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.outcome, "applied");
  assert.equal(out.changed, true);
  assert.match(r.stderr, /停止しました/);
  const { data } = await read(p.plan_id);
  assert.equal(data.state, "removed");
  const stateChanged = lifecycle.toMs(data.state_changed_at);
  const deleteAfter = lifecycle.toMs(data.delete_after);
  assert.ok(stateChanged >= t0 && stateChanged <= Date.now());
  assert.equal(deleteAfter, stateChanged + 30 * DAY_MS, "削除予定日 = 停止 + 30 日");
  assert.ok(Math.abs(Date.parse(shown.after.delete_after) - deleteAfter) < 60_000);
  assert.ok(Math.abs(Date.parse(shown.after.deletable_at) - deleteAfter) < 60_000);
  assert.equal(data.snapshot.fragment, GV1, "本体は消さない（cleanup まで）");
  assert.equal(lifecycle.planCleanupVerdict(data, deleteAfter - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(data, deleteAfter), "delete");
  // 他の掲載
  assert.deepEqual(await read(other.plan_id), otherBefore, "他の掲載に書き込まない");
  const otherDoc = otherBefore.data;
  for (const doc of [otherDoc, data]) {
    for (const key of Object.values(doc.tiles)) {
      const [z, x, y] = key.split("/");
      const tile = await store.getTile({ z, x, y });
      if (doc === otherDoc) assert.ok(tile.plans.some((t) => t.plan_id === other.plan_id), "他の掲載は地図に残る " + key);
      assert.ok(!tile.plans.some((t) => t.plan_id === p.plan_id), "止めた掲載は地図に出ない " + key);
    }
  }
  await assert.rejects(store.openDetail({ planId: p.plan_id }), (e) => e.code === "NOT_FOUND");
  assert.equal((await store.openDetail({ planId: other.plan_id })).plan_id, other.plan_id);
  assert.equal(logLines().at(-1).outcome, "applied");
});

test("J14-3 承認なし（空・違う入力）: 書かずに中止（終了コード 2）、操作記録に残す", async () => {
  const p = await publish();
  const before = await read(p.plan_id);
  for (const input of ["", "\n", "yes\n", p.plan_id + "\n", tail8(p.plan_id).toUpperCase() + "\n"]) {
    const r = cli(emu(p.plan_id, "--apply"), { input });
    assert.equal(r.status, 2, input + " " + r.stderr);
    assert.match(r.stderr, /中止しました/);
    assert.equal(JSON.parse(r.stdout).outcome, "aborted-not-approved");
  }
  assert.deepEqual(await read(p.plan_id), before);
  assert.equal(logLines().at(-1).outcome, "aborted-not-approved");
});

test("J14-4 dry-run の後に状態が変わったら、書かずに中止（終了コード 3）", async () => {
  const p = await publish();
  const child = spawn(process.execPath, [CLI, ...emu(p.plan_id, "--apply")], { cwd: ROOT, env: process.env });
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (b) => { stdout += b; });
  const prompted = new Promise((resolve) => child.stderr.on("data", (b) => { stderr += b; if (stderr.includes("末尾 8 文字")) resolve(); }));
  const exited = new Promise((resolve) => child.on("close", resolve));
  await prompted;
  // 表示の後・承認の前に、利用者が取り下げた
  await store.unpublish({ planId: p.plan_id, manageToken: p.manage_token });
  const changed = await read(p.plan_id);
  child.stdin.write(tail8(p.plan_id) + "\n");
  child.stdin.end();
  const code = await exited;
  assert.equal(code, 3, stderr);
  assert.match(stderr, /状態が変わりました/);
  assert.equal(JSON.parse(stdout).outcome, "aborted-state-changed");
  assert.deepEqual(await read(p.plan_id), changed, "中止した後は何も書かない");
  assert.equal((await read(p.plan_id)).data.state, "unpublished");
  assert.equal(logLines().at(-1).outcome, "aborted-state-changed");
});

test("J14-5 表示（dry-run）の値は、実行で書かれる値と一致する（12-b：active・期限の近い active・期限切れ・取り下げ済み・停止済み）", async () => {
  const now = Date.now();
  const active = await publish();
  const near = await publish();
  await plans.doc(near.plan_id).update({ expires_at: ts(now + 10 * DAY_MS), delete_after: ts(now + 40 * DAY_MS) });
  const expired = await publish(now - 200 * DAY_MS);
  const unpub = await publish();
  await store.unpublish({ planId: unpub.plan_id, manageToken: unpub.manage_token });
  const removed = await publish();
  await store.removeByOperator({ planId: removed.plan_id });
  for (const [name, p, expectChanged] of [["active", active, true], ["near", near, true], ["expired", expired, true], ["unpublished", unpub, true], ["removed", removed, false]]) {
    const before = (await read(p.plan_id)).data;
    const shown = JSON.parse(cli(emu(p.plan_id)).stdout);
    assert.equal(shown.changed, expectChanged, name);
    const r = cli(emu(p.plan_id, "--apply"), { input: tail8(p.plan_id) + "\n" });
    assert.equal(r.status, 0, name + " " + r.stderr);
    const { data } = await read(p.plan_id);
    assert.equal(data.state, "removed", name);
    const tol = (a, b) => Math.abs(Date.parse(a) - b) < 60_000;
    assert.ok(tol(shown.after.delete_after, lifecycle.toMs(data.delete_after)), name + " delete_after");
    assert.ok(tol(shown.after.state_changed_at, lifecycle.toMs(data.state_changed_at)), name + " state_changed_at");
    const deletable = Math.max(lifecycle.deletionEligibleAtMs(data), lifecycle.toMs(data.delete_after));
    assert.ok(tol(shown.after.deletable_at, deletable), name + " deletable_at");
    if (name !== "active" && name !== "near") {
      assert.equal(lifecycle.toMs(data.state_changed_at), lifecycle.toMs(before.state_changed_at), name + " 削除を延ばさない");
      assert.ok(lifecycle.toMs(data.delete_after) <= lifecycle.toMs(before.delete_after), name + " 削除を延ばさない");
    }
  }
});

test("J14-6 一度に 1 件だけ。形の壊れた掲載・存在しない ID・ID の形でないもの・未知の引数は失敗し、書かない", async () => {
  const p = await publish();
  const q = await publish(Date.now(), GV3);
  const before = [await read(p.plan_id), await read(q.plan_id)];
  const two = cli(["--emulator", "--project", PROJECT, "--plan", p.plan_id, "--plan", q.plan_id, "--apply"], { input: tail8(q.plan_id) + "\n" });
  assert.equal(two.status, 1);
  assert.match(two.stderr, /1 件だけ/);
  assert.deepEqual([await read(p.plan_id), await read(q.plan_id)], before);

  await plans.doc(q.plan_id).update({ state: "unknown" });
  const broken = await read(q.plan_id);
  const m = cli(emu(q.plan_id, "--apply"), { input: tail8(q.plan_id) + "\n" });
  assert.equal(m.status, 1);
  assert.match(m.stderr, /MALFORMED_PLAN/);
  assert.match(m.stderr, /停止できません/);
  assert.deepEqual(await read(q.plan_id), broken);

  const missing = cli(emu("0".repeat(32), "--apply"), { input: "00000000\n" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /NOT_FOUND/);
  assert.equal(cli(["--emulator", "--project", PROJECT, "--plan", "abc"]).status, 1);
  assert.equal(cli(["--emulator", "--project", PROJECT]).status, 1);
  assert.equal(cli(emu(p.plan_id, "--yes")).status, 1);
  assert.equal(cli(emu(p.plan_id, "extra")).status, 1);
  assert.deepEqual(await read(p.plan_id), before[0]);
});

test("J14-7 本番の project は、emulator の環境・--emulator・確認なし のどれでも接続の前に拒否する", async () => {
  const p = await publish();
  const before = await read(p.plan_id);
  const PROD = "sidekick-map-prod";
  const planArgs = ["--project", PROD, "--plan", p.plan_id, "--apply"];
  for (const r of [
    cli(planArgs, { input: PROD + "\n" + tail8(p.plan_id) + "\n" }),
    cli(["--emulator", ...planArgs], { input: tail8(p.plan_id) + "\n" }),
    cli(planArgs, { env: { FIRESTORE_EMULATOR_HOST: "", QR_MAP_REQUIRE_EMULATOR: "", QR_MAP_FIREBASE_PROJECT_ID: "" } })
  ]) {
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /operator_remove: ERROR: /);
    assert.equal(r.stdout, "");
    assert.doesNotMatch(r.stderr, /1\. ID/, "接続の前に止まる（表示もしない）");
  }
  assert.deepEqual(await read(p.plan_id), before);
});

test("J14-8 メニュー（launcher から呼ぶもの）: 番号と ID の入力だけで確認・停止ができ、承認なしでは止めない", async () => {
  const p = await publish();
  const menu = (input, env = {}) => spawnSync(process.execPath, [MENU, "--env", "test"], { cwd: ROOT, encoding: "utf8", input, env: { ...process.env, ...env } });
  const before = await read(p.plan_id);
  const a = menu(["1", p.plan_id, "2", p.plan_id, "no", "0", ""].join("\n"));
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stderr, /試験環境/);
  assert.match(a.stderr, /本番には接続しません/);
  for (const label of SEVEN) assert.ok(a.stderr.includes(label), label);
  assert.match(a.stderr, /中止しました/);
  assert.deepEqual(await read(p.plan_id), before, "確認と、承認しなかった停止では書かない");
  const b = menu(["9", "2", "xyz", "2", p.plan_id, tail8(p.plan_id), "0", ""].join("\n"));
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stderr, /ID の形が違います/);
  assert.match(b.stderr, /停止しました/);
  assert.equal((await read(p.plan_id)).data.state, "removed");
  const c = menu(["3", "4", "0", ""].join("\n"));
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stderr, /練習用の掲載を 3 件作りました/);
  assert.equal((await plans.where("state", "==", "published").get()).size, 3);
  const d = menu("0\n", { FIRESTORE_EMULATOR_HOST: "" });
  assert.equal(d.status, 1);
  assert.match(d.stderr, /emulator が起動していません/);
});

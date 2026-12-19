// QRマップ 運営の掲載停止：番号を選ぶだけで使うメニュー（J-14、Human 決定 183）。
// tools/qr_map/launcher/ の .cmd（ダブルクリック）から呼ぶ。コマンドや引数を覚えなくてよい。
//
//   node tools/qr_map/operator_menu.mjs --env test        … 試験環境（Firestore Emulator）。launcher が emulator を起動して呼ぶ
//   node tools/qr_map/operator_menu.mjs --env production  … 本番（sidekick-map-prod）。別の Human GO が要る
//
// 実際の確認・停止は operator_remove.mjs（runOperatorRemove）を同じ process の中で呼ぶ（入力の行を共有するため）。
// 本番では、一覧・検索・練習用の掲載づくりは出さない（ID を指定して 1 件ずつ）。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runOperatorRemove, stdinLineReader, jst } from "./operator_remove.mjs";
import { connectOperator, resolveOperatorConnection } from "./operator_connection.mjs";

const require = createRequire(import.meta.url);
const { CONSTANTS } = require("../../api/_qr_map/config.js");
const { PLAN_ID_RE } = require("../../api/_qr_map/tokens.js");

const TEST_PROJECT = "demo-sidekick-qr-map";
const PROD_PROJECT = CONSTANTS.PRODUCTION_PROJECT_IDS[0];

function banner(envName) {
  return envName === "production"
    ? [
      "############################################################",
      "##   本番  QRマップ 掲載停止（" + PROD_PROJECT + "）",
      "##   実際の掲載を操作します。停止は元に戻せません。",
      "############################################################"
    ].join("\n")
    : [
      "============================================================",
      "   試験環境  QRマップ 掲載停止の練習（Firestore Emulator）",
      "   本番には接続しません。ここでの操作は本番に影響しません。",
      "============================================================"
    ].join("\n");
}

// 試験環境だけ：練習用の掲載を作る（Planner 正本の試験用 QR を使う）
async function makePractice(err) {
  const conn = resolveOperatorConnection({ project: TEST_PROJECT, emulator: true });
  const client = connectOperator(conn);
  try {
    const { createStore } = require("../../api/_qr_map/store.js");
    const vectors = JSON.parse(readFileSync(new URL("../../tests/fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
    // 試験環境の store だけ、公開を受け付ける設定で作る（process.env は書き換えない）
    const store = createStore(client, { QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "1000" });
    const made = [];
    for (const id of ["VALID_GV-1", "VALID_GV-3", "VALID_V2-SL-1"]) {
      const payload = vectors.cases.find((c) => c.id === id).payload;
      const r = await store.publish({ fragment: payload, idempotencyKey: "practice-" + randomBytes(16).toString("hex"), consentVersion: CONSTANTS.CONSENT_VERSIONS[CONSTANTS.CONSENT_VERSIONS.length - 1] });
      made.push(r.plan_id);
    }
    err.write("練習用の掲載を " + made.length + " 件作りました。\n");
  } finally {
    await client.close();
  }
}

// 試験環境だけ：掲載の一覧（ID・状態・被写体）
async function listPractice(err) {
  const conn = resolveOperatorConnection({ project: TEST_PROJECT, emulator: true });
  const client = connectOperator(conn);
  try {
    const snap = await client.db.collection(CONSTANTS.COLLECTION_PLANS).limit(50).get();
    if (snap.empty) { err.write("掲載はありません（3 で練習用の掲載を作れます）。\n"); return; }
    for (const d of snap.docs) {
      const x = d.data();
      const label = [x.display && x.display.genre_label, x.display && x.display.target_label].filter(Boolean).join(" / ");
      err.write("  " + d.id + "  " + String(x.state).padEnd(11) + "  " + label + "\n");
    }
  } finally {
    await client.close();
  }
}

export async function runMenu(argv, { lines = null, err = process.stderr, out = process.stdout, env = process.env } = {}) {
  const { values } = parseArgs({ args: argv, options: { env: { type: "string" }, "log-dir": { type: "string" } } });
  const envName = values.env;
  if (envName !== "test" && envName !== "production") { err.write("--env test か --env production を指定してください\n"); return 1; }
  const reader = lines || stdinLineReader();
  const ask = async (q) => { err.write(q); const v = await reader.next(); return v === null ? null : v.trim(); };
  try {
    err.write(banner(envName) + "\n");
    if (envName === "test") {
      const host = env.FIRESTORE_EMULATOR_HOST || "";
      if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) { err.write("試験環境の emulator が起動していません。試験環境用の launcher から起動してください。\n"); return 1; }
    }
    let serviceAccount = "";
    if (envName === "production") {
      serviceAccount = await ask("本番の service account の JSON file の場所を入力してください（手順書を参照）: ");
      if (!serviceAccount) { err.write("入力が無いので終わります。\n"); return 1; }
      serviceAccount = serviceAccount.replace(/^"(.*)"$/, "$1");
    }
    for (;;) {
      err.write("\n何をしますか？ 番号を入力して Enter\n"
        + "  1: 掲載を確認する（dry-run。何も書き込みません）\n"
        + "  2: 掲載を停止する（確認を表示し、承認したときだけ停止。元に戻せません）\n"
        + (envName === "test" ? "  3: 練習用の掲載を 3 件作る（試験環境だけ）\n  4: 掲載の一覧を見る（試験環境だけ）\n" : "")
        + "  0: 終わる\n");
      const choice = await ask("番号: ");
      if (choice === null || choice === "0") { err.write("終わります。\n"); return 0; }
      if (envName === "test" && choice === "3") { await makePractice(err); continue; }
      if (envName === "test" && choice === "4") { await listPractice(err); continue; }
      if (choice !== "1" && choice !== "2") { err.write("1・2" + (envName === "test" ? "・3・4" : "") + "・0 のどれかを入力してください。\n"); continue; }
      const plan = await ask("掲載の ID（32 文字の英数字）を入力してください: ");
      if (plan === null) return 0;
      if (!PLAN_ID_RE.test(plan)) { err.write("ID の形が違います（0〜9・a〜f の 32 文字）。もう一度選び直してください。\n"); continue; }
      const args = envName === "test"
        ? ["--emulator", "--project", TEST_PROJECT, "--plan", plan]
        : ["--project", PROD_PROJECT, "--plan", plan, "--service-account", serviceAccount];
      if (choice === "2") args.push("--apply");
      if (values["log-dir"]) args.push("--log-dir", values["log-dir"]);
      const code = await runOperatorRemove(args, { lines: reader, out, err, env });
      err.write("（終了コード " + code + "。操作記録を残しました。時刻 " + jst(Date.now()) + "）\n");
    }
  } finally {
    if (!lines) reader.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runMenu(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

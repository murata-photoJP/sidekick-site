// プランナーQRマップの運営 CLI: 掲載を 1 件だけ止める（state = removed）。.vercelignore で配信から外している。
// 元は f1e1849（β1.04 Q4c）。β1.06 J-14（Human 決定 183、2026-12-19）で、書く値を今の正本の規則（12-b）に合わせ、
// 誤操作防止（実行前の 7 項目の表示・明示の承認・dry-run 後の状態変化で中止・元に戻せない旨・操作記録）を足した。
//
//   node tools/qr_map/operator_remove.mjs --project <id> --plan <plan_id> [--apply] [--service-account <path>] [--emulator] [--log-dir <dir>]
//
// Windows では引数を覚えなくてよいように、tools/qr_map/launcher/ の .cmd（ダブルクリック）から operator_menu.mjs 経由で使う。
//
// - 既定は dry-run（読むだけ。Firestore へは一切書かない）。--apply のときも、まず dry-run と同じ表示を出し、
//   ID の末尾 8 文字の入力（明示の承認）があったときだけ書く。一度に止められるのは 1 件だけ（--plan は 1 つ）。
// - 書く値は store.removeByOperator（12-b）。dry-run で読んだ document の更新時刻を渡し、実行の時点で変わっていれば
//   書かずに中止する（STATE_CHANGED）。
// - 表示：stderr に日本語の 7 項目（ID・撮影日時・被写体・撮影地点・現在の掲載状態・停止後の状態・削除予定日）、
//   stdout に結果の JSON（状態と時刻だけ。fragment・token・座標は出さない）。
// - 操作記録：--log-dir（無ければ QR_MAP_OPERATOR_LOG_DIR、それも無ければ <home>\SidekickQrMapOperatorLog）の
//   qr_map_operator_log.jsonl に 1 行ずつ追記する（dry-run も記録する。Firestore への書き込みではない）。
// - 接続の条件は operator_connection.mjs（本番では project id の入力を求める）。本番で使うには別の Human GO が要る。
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connectOperator, resolveOperatorConnection } from "./operator_connection.mjs";

const require = createRequire(import.meta.url);
const { createStore } = require("../../api/_qr_map/store.js");
const { PLAN_ID_RE } = require("../../api/_qr_map/tokens.js");

export const EXIT = Object.freeze({ OK: 0, ERROR: 1, NOT_APPROVED: 2, STATE_CHANGED: 3 });
const LOG_FILE = "qr_map_operator_log.jsonl";
const CLEANUP_TIME_JST = "毎日 3:50（日本時間）";

export function parseOperatorArgs(argv) {
  const { values, tokens } = parseArgs({
    args: argv,
    tokens: true,
    options: {
      project: { type: "string" },
      plan: { type: "string" },
      apply: { type: "boolean", default: false },
      emulator: { type: "boolean", default: false },
      "service-account": { type: "string" },
      "log-dir": { type: "string" }
    }
  });
  if (!values.project || !values.plan) throw new Error("--project と --plan が要る");
  if (tokens.filter((t) => t.kind === "option" && t.name === "plan").length !== 1) throw new Error("一度に止められるのは 1 件だけ（--plan は 1 つ）");
  if (!PLAN_ID_RE.test(values.plan)) throw new Error("--plan が plan_id の形ではない");
  return values;
}

// stdin を 1 行ずつ読む（本番の project id の確認と、実行の承認で共有する）
export function stdinLineReader(input = process.stdin) {
  let rl = null;
  let it = null;
  return {
    async next() {
      if (!rl) { rl = createInterface({ input }); it = rl[Symbol.asyncIterator](); }
      const r = await it.next();
      return r.done ? null : r.value;
    },
    close() { if (rl) rl.close(); }
  };
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function jst(ms) {
  if (!Number.isFinite(ms)) return "（不明）";
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") + "（日本時間）";
}

function shootingTime(td) {
  if (td === null || td === undefined || td === "") return "（記録なし）";
  const ms = Date.parse(String(td));
  return Number.isFinite(ms) ? jst(ms) + "  [記録値 " + td + "]" : String(td);
}

function subject(d) {
  const parts = [d.genre_label, d.target_label, d.sky_object_label].filter((v) => typeof v === "string" && v);
  return parts.length ? parts.join(" / ") : "（記録なし）";
}

function place(d) {
  if (d.lat === null || d.lon === null) return "（記録なし）";
  return "緯度 " + d.lat.toFixed(5) + "、経度 " + d.lon.toFixed(5) + "（地図に表示している位置）";
}

function stateNow(b) {
  if (b.state === "published") return b.active ? "掲載中（地図に表示されている）" : "掲載期限切れ（地図には出ていない。削除待ち）";
  if (b.state === "unpublished") return "利用者が取り消し済み（地図には出ていない。削除待ち）";
  if (b.state === "removed") return "運営が停止済み（地図には出ていない。削除待ち）";
  return "不明な状態（" + String(b.state) + "）";
}

// 実行前の表示（7 項目）。stderr へ出す
export function describePreview(preview, conn) {
  const env = conn.mode === "production"
    ? "【本番】project " + conn.projectId + "（実際の掲載。書き込むと元に戻せません）"
    : "【試験環境】Firestore Emulator（" + conn.projectId + "）。本番には接続していません";
  const after = !preview.well_formed
    ? "停止できません（記録の形が壊れています。運営者に相談してください）"
    : preview.changed
      ? "運営による停止（removed）。地図・詳細に出なくなり、利用者は取り消し・再表示できません"
      : "変わりません（すでに運営が停止済み。何も書きません）";
  return [
    "============================================================",
    " QRマップ 掲載停止  " + env,
    "============================================================",
    " 1. ID            : " + preview.plan_id,
    " 2. 撮影日時      : " + shootingTime(preview.display.t_d),
    " 3. 被写体        : " + subject(preview.display),
    " 4. 撮影地点      : " + place(preview.display),
    " 5. 現在の掲載状態: " + stateNow(preview.before),
    " 6. 停止後の状態  : " + after,
    " 7. 削除予定日    : " + jst(preview.after.deletable_at) + " 以降の最初の自動削除（" + CLEANUP_TIME_JST + "）",
    "    （掲載期限 " + jst(preview.before.expires_at) + "、確認した時刻 " + jst(preview.checked_at) + "）",
    "------------------------------------------------------------",
    " ※ 停止は元に戻せません。停止した掲載は再表示できず、上の削除予定日の後に削除されます。",
    "------------------------------------------------------------"
  ].join("\n") + "\n";
}

function resolveLogDir(args, env) {
  return args["log-dir"] || env.QR_MAP_OPERATOR_LOG_DIR || join(homedir(), "SidekickQrMapOperatorLog");
}

// 操作記録（1 行 1 JSON、追記だけ）。座標・fragment・token は書かない
function writeLog(dir, entry) {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, LOG_FILE), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", "utf8");
}

function summaryOf(preview) {
  if (!preview) return null;
  return {
    before: { state: preview.before.state, expires_at: iso(preview.before.expires_at), delete_after: iso(preview.before.delete_after) },
    after: { state: preview.after.state, delete_after: iso(preview.after.delete_after), deletable_at: iso(preview.after.deletable_at) },
    shooting: preview.display.t_d, subject: subject(preview.display)
  };
}

// 本体。終了コードを返す（process.exit はしない。operator_menu.mjs からも呼ぶ）
export async function runOperatorRemove(argv, { lines = null, out = process.stdout, err = process.stderr, env = process.env } = {}) {
  const reader = lines || stdinLineReader();
  let args = null;
  let conn = null;
  let logDir = null;
  let preview = null;
  const log = (entry) => { if (logDir) writeLog(logDir, { connection: conn ? conn.mode : null, project: conn ? conn.projectId : null, plan_id: args ? args.plan : null, ...entry }); };
  try {
    args = parseOperatorArgs(argv);
    logDir = resolveLogDir(args, env);
    const serviceAccountJson = args["service-account"] ? readFileSync(args["service-account"], "utf8") : "";
    let confirmation = "";
    if (!args.emulator) {
      err.write("接続先の確認のため、project id（" + args.project + "）を入力してください: ");
      confirmation = ((await reader.next()) || "").trim();
    }
    conn = resolveOperatorConnection({ project: args.project, emulator: args.emulator, serviceAccountJson, confirmation, env });
    const client = connectOperator(conn);
    try {
      const store = createStore(client);
      preview = await store.previewRemoveByOperator({ planId: args.plan });
      err.write(describePreview(preview, conn));
      const result = (mode, extra) => {
        out.write(JSON.stringify({
          mode, connection: conn.mode, project: conn.projectId, plan_id: preview.plan_id,
          changed: extra.changed, outcome: extra.outcome,
          before: { state: preview.before.state, state_changed_at: iso(preview.before.state_changed_at), delete_after: iso(preview.before.delete_after), expires_at: iso(preview.before.expires_at) },
          after: { state: preview.after.state, state_changed_at: iso(preview.after.state_changed_at), delete_after: iso(preview.after.delete_after), deletable_at: iso(preview.after.deletable_at) }
        }, null, 2) + "\n");
      };
      if (!preview.well_formed) {
        log({ mode: args.apply ? "apply" : "dry-run", outcome: "refused-malformed", ...summaryOf(preview) });
        const e = new Error("記録の形が壊れているので停止しない"); e.code = "MALFORMED_PLAN"; throw e;
      }
      if (!args.apply) {
        err.write("これは確認だけです（dry-run）。何も書き込んでいません。\n");
        log({ mode: "dry-run", outcome: "dry-run", changed: preview.changed, ...summaryOf(preview) });
        result("dry-run", { changed: preview.changed, outcome: "dry-run" });
        return EXIT.OK;
      }
      if (!preview.changed) {
        err.write("すでに停止済みです。何も書き込みませんでした。\n");
        log({ mode: "apply", outcome: "no-change", changed: false, ...summaryOf(preview) });
        result("apply", { changed: false, outcome: "no-change" });
        return EXIT.OK;
      }
      const tail = preview.plan_id.slice(-8);
      err.write("この掲載を停止しますか？ 停止は元に戻せません。\n停止する場合は、ID の末尾 8 文字（" + tail + "）を入力して Enter。やめる場合は何も入力せずに Enter: ");
      const answer = ((await reader.next()) || "").trim();
      if (answer !== tail) {
        err.write("\n中止しました（入力が一致しないため、何も書き込んでいません）。\n");
        log({ mode: "apply", outcome: "aborted-not-approved", changed: false, ...summaryOf(preview) });
        result("apply", { changed: false, outcome: "aborted-not-approved" });
        return EXIT.NOT_APPROVED;
      }
      let applied;
      try {
        applied = await store.removeByOperator({ planId: preview.plan_id, expectVersion: preview.version });
      } catch (e) {
        if (e && e.code === "STATE_CHANGED") {
          err.write("\n中止しました：確認（dry-run）の後に、この掲載の状態が変わりました。何も書き込んでいません。\nもう一度、確認からやり直してください。\n");
          log({ mode: "apply", outcome: "aborted-state-changed", changed: false, ...summaryOf(preview) });
          result("apply", { changed: false, outcome: "aborted-state-changed" });
          return EXIT.STATE_CHANGED;
        }
        throw e;
      }
      const now = await store.previewRemoveByOperator({ planId: preview.plan_id });
      err.write("\n停止しました。現在の状態：" + stateNow(now.before) + "\n削除予定日：" + jst(now.after.deletable_at) + " 以降の最初の自動削除（" + CLEANUP_TIME_JST + "）\n");
      log({ mode: "apply", outcome: "applied", changed: applied.changed, ...summaryOf(preview), result: { state: now.before.state, delete_after: iso(now.before.delete_after), deletable_at: iso(now.after.deletable_at) } });
      result("apply", { changed: applied.changed, outcome: "applied" });
      return EXIT.OK;
    } finally {
      await client.close();
    }
  } catch (error) {
    err.write("operator_remove: " + (error.code || "ERROR") + ": " + error.message + "\n");
    try { log({ mode: args && args.apply ? "apply" : "dry-run", outcome: "error", error: String(error.code || "ERROR"), ...(preview ? summaryOf(preview) : {}) }); } catch (_) { /* 記録の失敗で結果を隠さない */ }
    return EXIT.ERROR;
  } finally {
    if (!lines) reader.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runOperatorRemove(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

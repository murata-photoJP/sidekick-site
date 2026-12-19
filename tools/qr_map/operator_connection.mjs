// 運営 CLI（operator_remove.mjs）専用の接続判定。API の resolveConnection とは別物で、api/ からは読まない。
//
// API は VERCEL_ENV=production でしか本番へ接続しない。CLI は Vercel の外で動くので、VERCEL_ENV を偽装せず、
// 次がすべて揃ったときだけ production を返す（1 つでも欠ければ OperatorConnectionError）:
//   1. --project が CONSTANTS.PRODUCTION_PROJECT_IDS に含まれる
//   2. service account の JSON の project_id が 1 と一致
//   3. 確認の入力が 1 と完全一致（flag にしない。stdin から読む）
//   4. emulator・demo- の設定が無い（FIRESTORE_EMULATOR_HOST / QR_MAP_REQUIRE_EMULATOR=1 /
//      QR_MAP_FIREBASE_PROJECT_ID の demo- / NODE_ENV=test / VERCEL_ENV の設定）
// emulator は明示の --emulator ＋ demo- project ＋ local の FIRESTORE_EMULATOR_HOST のときだけ。
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { CONSTANTS } = require("../../api/_qr_map/config.js");

const LOCAL_EMULATOR_RE = /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/;
const APP_NAME = "qr-map-operator";

export class OperatorConnectionError extends Error {}

function refuse(message) {
  throw new OperatorConnectionError(message);
}

// 純関数（接続しない）。戻り値 { mode: "emulator" | "production", projectId, credentialJson }
export function resolveOperatorConnection({ project, emulator = false, confirmation = "", serviceAccountJson = "", env = process.env }) {
  if (typeof project !== "string" || !project) refuse("--project が無い");
  if (CONSTANTS.DENIED_PROJECT_IDS.includes(project)) refuse("既存サイトの Firebase project には接続しない: " + project);
  if (env.VERCEL_ENV) refuse("Vercel の環境では実行しない（VERCEL_ENV=" + env.VERCEL_ENV + "）");

  const emulatorHost = env.FIRESTORE_EMULATOR_HOST || "";
  if (emulator) {
    if (!project.startsWith("demo-")) refuse("--emulator では demo- で始まる project だけを使う");
    if (!LOCAL_EMULATOR_RE.test(emulatorHost)) refuse("--emulator には local の FIRESTORE_EMULATOR_HOST が要る");
    if (serviceAccountJson) refuse("--emulator に service account は使わない");
    return { mode: "emulator", projectId: project, credentialJson: null };
  }

  if (emulatorHost) refuse("FIRESTORE_EMULATOR_HOST があるときは本番へ接続しない");
  if (env.QR_MAP_REQUIRE_EMULATOR === "1") refuse("QR_MAP_REQUIRE_EMULATOR=1 のときは本番へ接続しない");
  if (env.NODE_ENV === "test") refuse("NODE_ENV=test では本番へ接続しない");
  if (String(env.QR_MAP_FIREBASE_PROJECT_ID || "").startsWith("demo-")) refuse("demo- の設定があるときは本番へ接続しない");
  if (project.startsWith("demo-")) refuse("demo- project は --emulator 専用");
  if (!CONSTANTS.PRODUCTION_PROJECT_IDS.includes(project)) refuse("本番として許可された project ではない: " + project);

  let serviceAccount = null;
  try { serviceAccount = JSON.parse(serviceAccountJson); }
  catch (_) { refuse("service account の JSON が読めない"); }
  if (!serviceAccount || serviceAccount.project_id !== project) refuse("service account の project_id が --project と一致しない");
  if (confirmation !== project) refuse("確認の入力が --project と一致しない");
  return { mode: "production", projectId: project, credentialJson: serviceAccount };
}

// 接続する。既存の app と混ざらないよう名前付き app にして、close で消す
export function connectOperator(conn) {
  const admin = require("firebase-admin");
  const options = { projectId: conn.projectId };
  if (conn.mode === "production") options.credential = admin.credential.cert(conn.credentialJson);
  const app = admin.initializeApp(options, APP_NAME);
  return { db: app.firestore(), Timestamp: admin.firestore.Timestamp, close: () => app.delete() };
}

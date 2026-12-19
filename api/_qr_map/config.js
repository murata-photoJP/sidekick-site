// プランナーQRマップ（PublicPlan Server Core、G-2）の定数と環境設定。
// 先頭が "_" の directory は Vercel Function にならない（api/qr-map.js からだけ require する）。
//
// Human Decision: HD-G0-001〜012 / HD-G1-001〜008（G-0 / G-1 報告、2026-10-05）。
//   - 公開は Planner から明示 opt-in だけ（publish の consent_version 必須）
//   - plan_id は server 側の識別子。QR / SharePlan / fragment には入れない
//   - manage_token は server 生成の 256 bit 乱数。DB には SHA-256 だけ
//   - 掲載は「最後に詳細を開いてから暦の 6 か月」（HD-PLANNERQRMAPRETENTION-001、R11）。期限切れは state ではなく導出条件
//   - 物理削除の対象: 期限切れは期限から 30 日後（案 C・正式採用（Human 2026-12-12 10:26 PI-4））、unpublish / removed はなってから 30 日後
//   - アプリ DB に IP / IP hash を保存しない
"use strict";

const DAY_MS = 24 * 60 * 60 * 1000;

const CONSTANTS = Object.freeze({
  SCHEMA: "qr_map_plan/1",
  COLLECTION_PLANS: "qr_map_plans",
  COLLECTION_IDEMPOTENCY: "qr_map_idempotency",
  COLLECTION_COUNTERS: "qr_map_counters",
  // 公開時の同意文言の版。Planner の同意画面と対で上げる（未知の版は拒否）
  // consent/1 は受けない（HD-PLANNERQRMAPSCOPE-001: 古い同意を一般公開として引き継がない）
  CONSENT_VERSIONS: Object.freeze(["qr-map-consent/2"]),
  LISTING_MONTHS: 6,                 // 暦の月数（lifecycle.add6、HD-PLANNERQRMAPRETENTION-001）
  EXTENSION_PAD_MS: DAY_MS,          // R11: 延長するときに足す余裕（登録時は足さない。書き込みを 24 時間に 2 回までに抑える）
  DELETE_AFTER_DAYS: 30,             // 期限切れ・unpublished・removed に使う（HD-G1-005。期限切れへの適用は案 C・正式採用（Human 2026-12-12 10:26 PI-4））
  IDEMPOTENCY_REPLAY_MS: DAY_MS,     // 同じ idempotency_key の再送で manage_token を出し直せる期間
  MAX_BODY_BYTES: 8 * 1024,          // HD-G0 baseline（publish の body 全体）
  // fragment は share.html の raw_compressed_max（2,953 B）の base64url 長が上限。ここでは文字数の上限だけ先に見る
  MAX_FRAGMENT_CHARS: Math.ceil(2953 / 3) * 4,
  // 有限範囲の取得（HD-G0-007）: 固定の data tile 段だけを受ける（表示 zoom とは独立）
  TILE_LEVELS: Object.freeze([6, 10, 14]),
  TILE_RESULT_LIMIT: 200,            // 1 tile あたりの最大件数（超えたら truncated）
  DEFAULT_DAILY_PUBLISH_LIMIT: 200,  // global circuit breaker（1 日の公開件数の上限）
  // 公開してよい SharePlan の種類（HD-G0-009 genre allow-list）
  ALLOWED_GENRES: Object.freeze({
    1: Object.freeze(["diamond_fuji", "pearl_fuji"]),
    2: Object.freeze(["solar_lunar", "star_landscape", "star_trails"])
  }),
  // 既存サイトの Firebase project（AI Lab / DL 登録 / Activity）。QR Map は絶対に接続しない（HD-G1-001）
  DENIED_PROJECT_IDS: Object.freeze(["sidekick-6cfee"]),
  // G-5.1（HD-PLANNERQRMAP-035 / -036 / -044）: 本番として接続してよい project はこの一覧だけ（positive allow）。
  // project はまだ作っていない（作成は Production 接続の直前の Human Action）。id を変えるときはここを変える。
  PRODUCTION_PROJECT_IDS: Object.freeze(["sidekick-map-prod"]),
  // G-5.1: 物理削除 1 回あたりの上限（collection ごと）。Vercel Cron（1 日 1 回）で少しずつ消す
  CLEANUP_BATCH_LIMIT: 200,
  ALLOWED_ORIGINS: Object.freeze(["https://www.sidekick-lab.com"]),
  // X-3（QR-25 案 A の site 側。Human 2026-12-12 09:33 案 B、09:36 承認）。β1.05 は flag が両方 OFF で、何も読まず何も保存しない
  COLLECTION_ISSUER_REGISTRATIONS: "qr_map_issuer_registrations",
  ISSUER_REGISTRATION_DAYS: 365,       // BR-HD-7（承認）: 作成から 1 年。掲載中の plan があれば cleanup で残す
  // register の日次上限（publish とは別の counter doc: register-YYYY-MM-DD）。200 は **暫定値**（Human 10:22）。
  // 環境変数 QR_MAP_DAILY_REGISTER_LIMIT で変えられる。β1.06 で有効にする前に再評価する
  DEFAULT_DAILY_REGISTER_LIMIT: 200,
  // PI-1（QR-24 X1 の lock・S-C。Human 2026-12-12 10:38）。β1.05 は flag OFF で、何も読まず何も保存しない
  COLLECTION_PAYLOAD_LOCKS: "qr_map_payload_locks"
});

// Vercel の実行環境（system environment variable）。"production" / "preview" / "development"。
// Vercel の外（local・test）では空。
function vercelEnv(env) {
  return String(env.VERCEL_ENV || "");
}

// 環境変数を読む（毎回読む: test が env を切り替えられるように）
function readEnv(env = process.env) {
  const limit = Number.parseInt(env.QR_MAP_DAILY_PUBLISH_LIMIT || "", 10);
  const registerLimit = Number.parseInt(env.QR_MAP_DAILY_REGISTER_LIMIT || "", 10);
  return {
    // circuit breaker: 文字列 "true" のときだけ publish を受ける（未設定 = 停止。fail-closed）
    publishEnabled: env.QR_MAP_PUBLISH_ENABLED === "true",
    // 決定 184（③-a、β1.06）: QR マップ全体の閲覧の停止スイッチ。文字列 "true" のときだけ閲覧できる（未設定・空・想定外の値は
    // 停止。fail-closed）。停止中は tile・open・publish を 503 MAP_STOPPED（Firestore に接続しない）。unpublish・運営停止・
    // cleanup は止めない。publish は QR_MAP_PUBLISH_ENABLED も "true" のときだけ（閲覧の再開だけでは新規掲載は再開しない）
    viewEnabled: env.QR_MAP_VIEW_ENABLED === "true",
    dailyPublishLimit: Number.isInteger(limit) && limit >= 0 ? limit : CONSTANTS.DEFAULT_DAILY_PUBLISH_LIMIT,
    projectId: env.QR_MAP_FIREBASE_PROJECT_ID || "",
    serviceAccountJson: env.QR_MAP_FIREBASE_SERVICE_ACCOUNT || "",
    emulatorHost: env.FIRESTORE_EMULATOR_HOST || "",
    // "1" のとき emulator 以外への接続を拒否する（tests / local 開発は必ず 1）
    requireEmulator: env.QR_MAP_REQUIRE_EMULATOR === "1",
    // G-5.1: Vercel の実行環境と、本番 Firestore への接続そのものの明示 switch（公開の switch とは別）。
    // 本番接続は VERCEL_ENV === "production" かつ この値が "enabled" のときだけ（firestore.js resolveConnection）
    vercelEnv: vercelEnv(env),
    productionFirestore: env.QR_MAP_PRODUCTION_FIRESTORE === "enabled",
    // G-5.1: 物理削除（cleanup）の明示 switch と Vercel Cron の secret。どちらか無ければ cleanup は動かない
    cleanupEnabled: env.QR_MAP_CLEANUP_ENABLED === "true",
    cronSecret: String(env.CRON_SECRET || ""),
    // X-3: 発行者の登録（register・register_release・issuer_unpublish）の受け付けと、publish の強制は別の flag（項目 5 承認）。
    // どちらも文字列 "true" のときだけ ON（未設定・空・想定外の値は OFF。fail-closed）。β1.05 は両方 OFF
    issuerRegisterEnabled: env.QR_MAP_ISSUER_REGISTER_ENABLED === "true",
    issuerProofEnforce: env.QR_MAP_ISSUER_PROOF_ENFORCE === "true",
    dailyRegisterLimit: Number.isInteger(registerLimit) && registerLimit >= 0 ? registerLimit : CONSTANTS.DEFAULT_DAILY_REGISTER_LIMIT,
    // PI-1: X1 の lock と S-C の申告の判定（PP-6）。文字列 "true" のときだけ ON。OFF の間は lock を読まず書かず、
    // publish_protocol を読まない（申告の値によらず版 1 = 既存の応答）。β1.05 は OFF
    payloadLockEnabled: env.QR_MAP_PAYLOAD_LOCK_ENABLED === "true",
    // local 確認用 server（http://127.0.0.1:port）の Origin。emulator 専用の設定でだけ効き、
    // Vercel の preview / production では常に無視する（G-5.1）
    devAllowedOrigins: env.QR_MAP_REQUIRE_EMULATOR === "1" && !["production", "preview"].includes(vercelEnv(env))
      ? String(env.QR_MAP_DEV_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim())
        .filter((s) => /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(s))
      : []
  };
}

module.exports = { CONSTANTS, DAY_MS, readEnv };

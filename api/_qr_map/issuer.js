// X-3: QR-25 案 A の site 側（発行時登録 B-R の照合部分）。Human 2026-12-12 09:33（案 B: β1.06 で有効にする機能を
// β1.05 に強制 OFF で先行実装）、09:36（7 項目のうち 1・2・3・5・6・7 を承認、4 = BR-HD-11 は保留）。
// 設計: tracks\qr-map\qr25_limited_share_20261120\QR25_BR_ISOLATED_DESIGN.md §2-1・§3・§4。
//
// - 登録の doc id は payload_sha256 そのものにしない（domain 付きの hash）
// - commitment = sha256_hex("qr25-issuer-commit/1:" + k)。k（issuer_proof）は保存しない・log に出さない
// - 照合は timing-safe。issuer_proof の形が違う・不一致・未登録は、呼び出し側で同じ応答にする
"use strict";

const crypto = require("node:crypto");
const { sha256Hex, MANAGE_TOKEN_RE } = require("./tokens");

const HEX64_RE = /^[0-9a-f]{64}$/;
const COMMIT_DOMAIN = "qr25-issuer-commit/1:";
const REGISTRATION_DOMAIN = "qr25-registration/1:";
// 発行者の秘密 k の形（Planner: secrets.token_urlsafe(32) = 43 文字の base64url。manage_token と同じ形）
const ISSUER_PROOF_RE = MANAGE_TOKEN_RE;

function registrationDocId(payloadSha256) {
  return sha256Hex(REGISTRATION_DOMAIN + payloadSha256);
}

function commitmentOf(issuerProof) {
  return sha256Hex(COMMIT_DOMAIN + issuerProof);
}

// 提示された k と保存してある commitment を比べる。形が違えば false（理由を分けない）
function issuerProofMatches(issuerProof, storedCommitment) {
  if (typeof issuerProof !== "string" || !ISSUER_PROOF_RE.test(issuerProof)) return false;
  if (typeof storedCommitment !== "string" || !HEX64_RE.test(storedCommitment)) return false;
  const a = Buffer.from(commitmentOf(issuerProof), "hex");
  const b = Buffer.from(storedCommitment, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// BR-HD-11（Human 2026-12-12 10:22 で (b) に決定）: 掲載中の QR の後からの登録を拒む。
//   - その payload の published で active な掲載が 1 件でもあれば false（呼び出し側が 409 REGISTRATION_NOT_ALLOWED）
//   - 強制 OFF のときは動かさない（呼び出し側が強制 ON のときだけ呼ぶ。Firestore も読まない）
//   - 限界: **掲載していない QR は守れない**。受け取った人が、まだ誰も掲載していない QR を先に登録すると、
//     元の発行者に成り代われる（BR §6-3 の 3）。これは (b) でも残る
//   - 照合は plan doc の snapshot.payload_sha256。今の index 設定は snapshot を index から外しているので
//     （firebase/qr-map/firestore.indexes.json の fieldOverrides）、本番で有効にする前に
//     snapshot.payload_sha256 の single-field index の追加（Firebase の設定変更 FB-3、別の個別承認）が要る。
//     emulator は index を強制しないため、emulator の試験の PASS は index の要否を示さない
async function registrationAllowedByListingPolicy({ plans, payloadSha256, nowMs, isActive }) {
  const snap = await plans.where("snapshot.payload_sha256", "==", payloadSha256).where("state", "==", "published")
    .limit(20).get();
  return !snap.docs.some((d) => isActive(d.data(), nowMs));
}

module.exports = {
  HEX64_RE, ISSUER_PROOF_RE,
  registrationDocId, commitmentOf, issuerProofMatches, registrationAllowedByListingPolicy
};

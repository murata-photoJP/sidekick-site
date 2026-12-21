// 掲載モードと掲載鍵（β1.06 b-24、Human 決定 239 の 3、C-2 案 A）。
//
// 取り決め：BETA106_B24_PUBLISH_KEY_CONTRACT_20261221_v1.md（site ↔ Planner）。
//   QR_MAP_PUBLISH_MODE      = "closed" | "limited" | "open"。未設定・想定外の値（大文字・空白入りを含む）は掲載を断る（fail-closed）。
//                              設定の欠落や不正な値で一般掲載（open）にはならない。open にするには Human の別の承認が要る。
//   QR_MAP_PUBLISH_KEY_SHA256 = 掲載鍵の SHA-256（64 桁の 16 進）。差し替えの間だけ "," で 2 つまで。limited のときだけ使う。
//                              未設定・空・形の不正な値が 1 つでもあれば、limited の掲載はすべて断る。
//   header X-Sidekick-Publish-Key = 掲載鍵そのもの（[A-Za-z0-9_-] 32〜128 文字）。site は鍵を持たず、受け取った鍵の SHA-256 を
//                              一定時間で比べる。鍵は log に出さない（ここでは値を一切 log しない）。
// publish だけに効く。unpublish・open・tile・X-3 の op・運営の CLI・cleanup は通らない。
// 判定は Firestore に接続する前（api/qr-map.js が storeFactory より先に呼ぶ）。QR_MAP_PUBLISH_ENABLED（新規掲載の停止、
// 決定 184 ①）と日次上限は、今までどおり store.publish が判定する（このモジュールはそれを置き換えない）。
"use strict";

const crypto = require("node:crypto");

const PUBLISH_MODES = Object.freeze(["closed", "limited", "open"]);
const PUBLISH_KEY_HEADER = "x-sidekick-publish-key"; // Node は header 名を小文字で渡す
const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_KEY_HASHES = 2;

// 掲載モード。想定外は null（= 断る）
function parsePublishMode(value) {
  return typeof value === "string" && PUBLISH_MODES.includes(value) ? value : null;
}

// 鍵の SHA-256 の並び。1 つでも不正なら null（= limited の掲載はすべて断る）
function parseKeyHashes(value) {
  if (typeof value !== "string") return null;
  const items = value.split(",").map((s) => s.trim().toLowerCase());
  if (items.length < 1 || items.length > MAX_KEY_HASHES) return null;
  if (!items.every((s) => HASH_RE.test(s))) return null;
  return items.map((s) => Buffer.from(s, "hex"));
}

function headerValue(headers) {
  if (!headers) return undefined;
  const v = headers[PUBLISH_KEY_HEADER];
  return Array.isArray(v) ? undefined : v; // 同じ header が複数あれば鍵なしと同じ扱い
}

// 受け取った鍵が、設定の SHA-256 のどれかと一致するか。比較はすべての候補について行う（早く抜けない）
function keyMatches(key, hashes) {
  if (typeof key !== "string" || !KEY_RE.test(key)) return false;
  const digest = crypto.createHash("sha256").update(key, "utf8").digest();
  let ok = false;
  for (const h of hashes) {
    if (crypto.timingSafeEqual(digest, h)) ok = true;
  }
  return ok;
}

// publish の入口の判定。通すなら null、断るなら { status, code, reason }。reason は server の log 用（値は含めない）
function checkPublishGate(headers, env = process.env) {
  const mode = parsePublishMode(env.QR_MAP_PUBLISH_MODE);
  if (mode === null) return { status: 503, code: "PUBLISH_DISABLED", reason: "publish mode missing or invalid" };
  if (mode === "closed") return { status: 503, code: "PUBLISH_DISABLED", reason: null };
  if (mode === "open") return null;
  const hashes = parseKeyHashes(env.QR_MAP_PUBLISH_KEY_SHA256);
  if (hashes === null) return { status: 503, code: "PUBLISH_DISABLED", reason: "publish key config missing or invalid" };
  if (!keyMatches(headerValue(headers), hashes)) return { status: 403, code: "PUBLISH_KEY_REQUIRED", reason: null };
  return null;
}

module.exports = { PUBLISH_MODES, PUBLISH_KEY_HEADER, parsePublishMode, parseKeyHashes, keyMatches, checkPublishGate };

// PI-1（QR-24 X1 の lock と S-C の能力の申告 publish_protocol）。Human 2026-12-12 10:38【PI-1】PP-1〜PP-7 を条件付きで ①。
// β1.05 は flag QR_MAP_PAYLOAD_LOCK_ENABLED が OFF で、lock を読まず書かず、申告も読まない（既存の応答と挙動のまま）。
// 設計: tracks\qr-map\retention_c_20261120\QR23_CROSS_PC_DUPLICATE_PREVENTION.md（X1）・QR24_X1_SC_CONDITIONS.md（S-C）、
//       par_h_unc_20261212\PI1_SC_PUBLISH_PROTOCOL_SPEC_20261212_v1.md（PP-1〜PP-7）。
//
// - lock の doc id は payload_sha256 そのものにしない（domain 付きの hash）。中身は plan_id だけ
// - 申告: 整数の 2 と 3 だけを認める。それ以外（4 以上、0・負、整数でない値、文字列、null、無い）はすべて版 1。
//   Human 10:38 の条件「未対応の protocol 番号を、対応済みとして扱わない」による。PP-1 の版の規則（N 以下を理解する）で
//   4 以上を 3 に丸める案は採らない（この site が知らない番号を、知っている番号として受けない）。
//   そのため、将来の Planner が 4 以上を申告しても、site を更新して その番号を足すまでは版 1 の扱いになる。
//   JSON の 2.0 は JS では 2 と区別できないので、2 として扱う（QR24_X1_SC_CONDITIONS 1-2 の【要確認】）
"use strict";

const { sha256Hex } = require("./tokens");

const LOCK_DOMAIN = "qr-map-payload-lock:";
const SUPPORTED_PUBLISH_PROTOCOLS = Object.freeze([2, 3]);

function lockDocId(payloadSha256) {
  return sha256Hex(LOCK_DOMAIN + payloadSha256);
}

// 申告の版。認めた番号だけを返し、それ以外は 1（拒否しない。PP-3）
function declaredProtocol(value) {
  return typeof value === "number" && SUPPORTED_PUBLISH_PROTOCOLS.includes(value) ? value : 1;
}

module.exports = { SUPPORTED_PUBLISH_PROTOCOLS, lockDocId, declaredProtocol };

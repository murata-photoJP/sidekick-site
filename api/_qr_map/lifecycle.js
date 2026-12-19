// PublicPlan の lifecycle（純関数。HD-G0-006 / HD-G1-005 / HD-PLANNERQRMAPRETENTION-001）。
//
//   state: "published" | "unpublished" | "removed"（removed は運営による掲載停止）
//   active（Map / 詳細に出る）= state == "published" && now < expires_at   ← expired は state にしない
//   登録: expires_at = add6(published_at)（余裕なし）
//   activity = 詳細を明示的に開いたときだけ（R11）: T = add6(now)。T > expires_at のときだけ expires_at = T + 24 時間
//   物理削除の対象 = published は expires_at から 30 日（案 C・正式採用（Human 2026-12-12 10:26 PI-4））、unpublished / removed はなってから 30 日
//   delete_after を document に持たせ、状態が変わるたびに書き直す（cleanup は delete_after <= now の 1 query）
"use strict";

const { CONSTANTS, DAY_MS } = require("./config");

const STATES = Object.freeze(["published", "unpublished", "removed"]);

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === "function") return value.toMillis(); // Firestore Timestamp
  if (typeof value === "number") return value;
  return NaN;
}

// UTC の暦で 6 か月後。移った先の月に同じ日が無ければ、その月の末日。時刻とミリ秒はそのまま。
// setUTCMonth だけだと月末であふれる（8/31 → 3/3）。切り捨てがあるので時刻について単調ではない（R11 が補う）
function add6(ms) {
  const d = new Date(ms);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + CONSTANTS.LISTING_MONTHS;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(d.getUTCDate(), last),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

// 登録時の期限（余裕を付けない）
function expiresAtFrom(publishedMs) {
  return add6(publishedMs);
}

function deleteAfterFrom(baseMs) {
  return baseMs + CONSTANTS.DELETE_AFTER_DAYS * DAY_MS;
}

function isActive(doc, nowMs) {
  return !!doc && doc.state === "published" && nowMs < toMs(doc.expires_at);
}

// published のまま期限を過ぎた計画（取り下げ済み・停止済みは含まない）
function isExpired(doc, nowMs) {
  return !!doc && doc.state === "published" && !isActive(doc, nowMs);
}

// R11: 詳細を開いたときの新しい expires_at。書かなくてよいときは null。
// 期限は常に「T + 余裕」から作るので、余裕は重ならない。T > expires_at のときだけ書くので、期限は縮まない
function extendedExpiresAt(doc, nowMs) {
  if (!isActive(doc, nowMs)) return null;
  const target = add6(nowMs);
  return target > toMs(doc.expires_at) ? target + CONSTANTS.EXTENSION_PAD_MS : null;
}

// 物理削除の対象になる時刻（state から導く。delete_after と一致することを test で固定する）
function deletionEligibleAtMs(doc) {
  if (!doc) return NaN;
  if (doc.state === "published") return deleteAfterFrom(toMs(doc.expires_at));
  if (doc.state === "unpublished" || doc.state === "removed") return deleteAfterFrom(toMs(doc.state_changed_at));
  return NaN;
}

function isDeletionEligible(doc, nowMs) {
  const at = deletionEligibleAtMs(doc);
  return Number.isFinite(at) && nowMs >= at;
}

// 運営の掲載停止で書く値（12-b、案 C・正式採用（Human 2026-12-12 10:26 PI-4））。store.removeByOperator と
// その dry-run（store.previewRemoveByOperator、J-14 決定 183）が同じ判定を使う（二重実装にしない）。
//   - removed（停止済み）            : 何も書かない（changed: false）
//   - 期限切れ・unpublished（取り下げ済み）: state = removed、delete_after = min(今の値, now + 30 日)、state_changed_at は書かない
//   - それ以外（active）              : state = removed、delete_after = now + 30 日、state_changed_at = now
// 戻り値の stateChangedAtMs が null なら state_changed_at は書かない。
function operatorRemovalPatch(doc, nowMs) {
  if (doc.state === "removed") return { changed: false, deleteAfterMs: toMs(doc.delete_after), stateChangedAtMs: null };
  if (isExpired(doc, nowMs) || doc.state === "unpublished") {
    return { changed: true, deleteAfterMs: Math.min(toMs(doc.delete_after), deleteAfterFrom(nowMs)), stateChangedAtMs: null };
  }
  return { changed: true, deleteAfterMs: deleteAfterFrom(nowMs), stateChangedAtMs: nowMs };
}

// G-5.1（HD-PLANNERQRMAP-044）: 物理削除してよいかの判定（cleanup は query の delete_after だけを信用しない）。
//   "delete"    : 削除してよい
//   "keep"      : まだ削除しない（active・期限切れ / 取り消しの猶予 30 日の途中・delete_after と state の不一致など）
//   "malformed" : 形が壊れている（state 不明・時刻が無い / Timestamp でない）→ 削除せず数えるだけ
// 誤削除防止を最優先: active（published かつ now < expires_at）は delete_after が何であっても削除しない。
// 削除するのは「state から導いた削除可能時刻」と「保存された delete_after」の両方が now 以前のときだけ。
function planCleanupVerdict(doc, nowMs) {
  if (!doc || typeof doc !== "object" || !STATES.includes(doc.state)) return "malformed";
  const deleteAfter = toMs(doc.delete_after);
  const expires = toMs(doc.expires_at);
  if (!Number.isFinite(deleteAfter) || !Number.isFinite(expires)) return "malformed";
  if (doc.state !== "published" && !Number.isFinite(toMs(doc.state_changed_at))) return "malformed";
  if (isActive(doc, nowMs)) return "keep";
  if (nowMs < deleteAfter) return "keep";
  return isDeletionEligible(doc, nowMs) ? "delete" : "keep";
}

// idempotency / counter の補助 document: delete_after だけで決まる（Timestamp でなければ malformed）
function auxCleanupVerdict(doc, nowMs) {
  if (!doc || typeof doc !== "object") return "malformed";
  const deleteAfter = toMs(doc.delete_after);
  if (!Number.isFinite(deleteAfter)) return "malformed";
  return nowMs >= deleteAfter ? "delete" : "keep";
}

module.exports = {
  STATES, toMs, add6, expiresAtFrom, deleteAfterFrom,
  isActive, isExpired, extendedExpiresAt, deletionEligibleAtMs, isDeletionEligible,
  operatorRemovalPatch, planCleanupVerdict, auxCleanupVerdict
};

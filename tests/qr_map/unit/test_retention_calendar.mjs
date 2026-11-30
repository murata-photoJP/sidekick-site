// 一般公開の保存期限（HD-PLANNERQRMAPRETENTION-001、R11）の純関数の試験。emulator は使わない。
// R11_VERIFICATION §5 の 1〜4・7 と、模型 r11_sim.js を製品の lifecycle で動かす性質の試験。
// store の取り下げ・運営による停止・transaction の再試行・cleanup の競合は emulator 側（test_store_emulator.mjs）。
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lifecycle = require("../../../api/_qr_map/lifecycle.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");

const { add6 } = lifecycle;
const H = 60 * 60 * 1000;
const P = (iso) => Date.parse(iso);

// 製品の lifecycle で動かす 1 件の PublicPlan（store.js の publish / openDetail と同じ書き方）
function publishDoc(t) {
  const expires = lifecycle.expiresAtFrom(t);
  return { state: "published", state_changed_at: t, last_activity_at: t, expires_at: expires, delete_after: lifecycle.deleteAfterFrom(expires) };
}
function open(doc, now) {
  const expires = lifecycle.extendedExpiresAt(doc, now);
  if (expires === null) return false;
  doc.expires_at = expires;
  doc.delete_after = lifecycle.deleteAfterFrom(expires);
  doc.last_activity_at = now;
  return true;
}

test("add6: 暦の 6 か月の境界表（月末は末日で止める・うるう年・年またぎ・時刻とミリ秒は残す）", () => {
  const table = [
    ["2026-08-31T12:00:00.000Z", "2027-02-28T12:00:00.000Z"],
    ["2027-08-31T12:00:00.000Z", "2028-02-29T12:00:00.000Z"],
    ["2027-08-29T00:00:00.000Z", "2028-02-29T00:00:00.000Z"],
    ["2028-02-29T09:30:00.123Z", "2028-08-29T09:30:00.123Z"],
    ["2026-12-31T23:59:59.999Z", "2027-06-30T23:59:59.999Z"],
    ["2026-03-31T00:00:00.000Z", "2026-09-30T00:00:00.000Z"],
    ["2026-08-30T15:30:00.000Z", "2027-02-28T15:30:00.000Z"],
    ["2026-07-15T01:02:03.004Z", "2027-01-15T01:02:03.004Z"],
    ["2026-01-31T06:00:00.000Z", "2026-07-31T06:00:00.000Z"]
  ];
  for (const [from, to] of table) assert.equal(new Date(add6(P(from))).toISOString(), to, from);
});

test("add6: setUTCMonth だけの計算（月末であふれる）とは違う", () => {
  const t = P("2026-08-31T12:00:00.000Z");
  const naive = new Date(t);
  naive.setUTCMonth(naive.getUTCMonth() + 6);
  assert.equal(naive.toISOString(), "2027-03-03T12:00:00.000Z");
  assert.notEqual(add6(t), naive.getTime());
});

test("add6: 2026〜2033 年の期間は 181〜184 日に収まる。端末のタイムゾーンに関係なく UTC で計算する", () => {
  for (let t = P("2026-01-01T00:00:00Z"); t < P("2034-01-01T00:00:00Z"); t += 7 * H) {
    const days = (add6(t) - t) / DAY_MS;
    assert.ok(days >= 181 && days <= 184, new Date(t).toISOString());
  }
  assert.equal(CONSTANTS.LISTING_DAYS, undefined);
  assert.equal(CONSTANTS.ACTIVITY_THROTTLE_MS, undefined);
});

test("publish: expires_at = add6(published_at)。余裕を付けない。delete_after は expires_at + 30 日（案 C／暫定）", () => {
  const t = P("2026-11-03T00:00:00.000Z");
  const doc = publishDoc(t);
  assert.equal(doc.expires_at, P("2027-05-03T00:00:00.000Z"));
  assert.equal(lifecycle.deletionEligibleAtMs(doc), doc.expires_at + 30 * DAY_MS);
});

test("R11: T > expires_at のときだけ T + 24 時間を返す。T <= expires_at と inactive は null", () => {
  const t0 = P("2026-11-03T00:00:00.000Z");
  const doc = publishDoc(t0);
  assert.equal(lifecycle.extendedExpiresAt(doc, t0), null);                // T == expires_at
  const t1 = t0 + 1;
  assert.equal(lifecycle.extendedExpiresAt(doc, t1), add6(t1) + DAY_MS);
  assert.equal(CONSTANTS.EXTENSION_PAD_MS, DAY_MS);
  for (const state of ["unpublished", "removed"]) assert.equal(lifecycle.extendedExpiresAt({ ...doc, state }, t1), null, state);
  assert.equal(lifecycle.extendedExpiresAt(doc, doc.expires_at), null);
});

test("境界: 期限ちょうどの閲覧は延長しない。1 ms 前は延長する。cleanup は期限 + 30 日の 1 ms 前まで keep、ちょうどで delete（案 C／暫定）", () => {
  const t0 = P("2026-11-03T00:00:00.000Z");
  const E0 = publishDoc(t0).expires_at;
  const atE = publishDoc(t0);
  assert.equal(open(atE, E0), false);
  assert.equal(atE.expires_at, E0);
  assert.equal(lifecycle.planCleanupVerdict(atE, E0 - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(atE, E0), "keep");
  assert.equal(lifecycle.planCleanupVerdict(atE, E0 + 30 * DAY_MS - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(atE, E0 + 30 * DAY_MS), "delete");
  assert.equal(lifecycle.isExpired(atE, E0 - 1), false);
  assert.equal(lifecycle.isExpired(atE, E0), true);
  const before = publishDoc(t0);
  assert.equal(open(before, E0 - 1), true);
  assert.equal(before.expires_at, add6(E0 - 1) + DAY_MS);
});

test("isExpired: published で期限を過ぎたものだけ。取り下げ済み・停止済みは期限を過ぎても expired にしない", () => {
  const doc = publishDoc(P("2026-11-03T00:00:00.000Z"));
  const late = doc.expires_at + DAY_MS;
  assert.equal(lifecycle.isExpired(doc, late), true);
  assert.equal(lifecycle.isExpired({ ...doc, state: "unpublished" }, late), false);
  assert.equal(lifecycle.isExpired({ ...doc, state: "removed" }, late), false);
});

test("2 月末の飛び: 2/28 12:00 → 3/1 11:00 の閲覧で、期限は 9/1 11:00 以降まで延びる", () => {
  const doc = publishDoc(P("2027-02-28T12:00:00Z"));
  open(doc, P("2027-02-28T13:00:00Z"));
  open(doc, P("2027-03-01T11:00:00Z"));
  assert.ok(doc.expires_at >= P("2027-09-01T11:00:00Z"));
});

test("月末の切り捨てで単調にならない例: 8/29 23:00 → 8/31 00:00 の閲覧で期限が縮まない", () => {
  const first = P("2026-08-29T23:00:00Z");
  const second = P("2026-08-31T00:00:00Z");
  assert.ok(add6(second) < add6(first), "前提: 計算値そのものは逆転する");
  const doc = publishDoc(first);
  const before = doc.expires_at;
  open(doc, second);
  assert.ok(doc.expires_at >= before);
  assert.ok(doc.expires_at >= add6(second));
});

test("17 時間に 1,000 回閲覧しても、書き込みは 1 回だけ。期限は add6(最後の閲覧) + 48 時間未満", () => {
  const t0 = P("2026-11-03T00:00:00Z");
  const doc = publishDoc(t0);
  let writes = 0;
  let last = t0;
  for (let i = 1; i <= 1000; i += 1) {
    last = t0 + i * 60 * 1000;
    if (open(doc, last)) writes += 1;
  }
  assert.equal(writes, 1);
  assert.ok(doc.expires_at < add6(last) + 48 * H);
});

test("性質の試験（seed 固定、2 万件、2026〜2033 年、半分は月末起点）: R11 の不変条件", () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const start = P("2026-01-01T00:00:00Z");
  const end = P("2034-01-01T00:00:00Z");
  let wroteAfterPublish = 0;
  let maxOverH = 0;
  for (let k = 0; k < 20000; k += 1) {
    let t0 = start + Math.floor(rnd() * (end - start - 400 * DAY_MS));
    if (rnd() < 0.5) {
      const d = new Date(t0);
      t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0) - Math.floor(rnd() * 4 * DAY_MS);
    }
    const doc = publishDoc(t0);
    const label = "plan " + k;
    let t = t0;
    let lastView = t0;
    const writes = [];
    const views = Math.floor(rnd() * 60);
    for (let i = 0; i < views; i += 1) {
      const kind = rnd();
      t += kind < 0.4 ? Math.floor(rnd() * 3 * H) : kind < 0.8 ? Math.floor(rnd() * 3 * DAY_MS) : Math.floor(rnd() * 200 * DAY_MS);
      const wasActive = lifecycle.isActive(doc, t);
      const before = JSON.stringify(doc);
      const prev = doc.expires_at;
      const wrote = open(doc, t);
      if (wrote) writes.push(t);
      if (!wasActive) assert.equal(JSON.stringify(doc), before, label + ": inactive な閲覧で状態が変わった");
      if (wasActive) lastView = t;
      assert.ok(doc.expires_at >= prev, label + ": 期限が縮んだ");
      if (wrote) assert.equal(doc.expires_at, add6(t) + DAY_MS, label + ": 余裕が重なった");
    }
    const need = add6(lastView);
    assert.ok(doc.expires_at >= need, label + ": 最後の閲覧から 6 か月より早く終わる");
    assert.ok(doc.expires_at < need + 48 * H, label + ": 48 時間以上遅れる");
    assert.equal(doc.delete_after, doc.expires_at + 30 * DAY_MS, label);
    assert.equal(lifecycle.deletionEligibleAtMs(doc), doc.expires_at + 30 * DAY_MS, label);
    for (const probe of [need - 1, need - H, doc.expires_at - 1, doc.expires_at, doc.expires_at + 30 * DAY_MS - 1]) {
      if (probe >= lastView) assert.notEqual(lifecycle.planCleanupVerdict(doc, probe), "delete", label + ": 早すぎる削除");
    }
    assert.equal(lifecycle.planCleanupVerdict(doc, doc.expires_at + 30 * DAY_MS), "delete", label);
    for (let i = 0; i < writes.length; i += 1) {
      const inDay = writes.filter((w) => w >= writes[i] && w < writes[i] + DAY_MS).length;
      assert.ok(inDay <= 2, label + ": 24 時間に 3 回以上書いた");
    }
    if (writes.length) wroteAfterPublish += 1;
    maxOverH = Math.max(maxOverH, (doc.expires_at - need) / H);
  }
  assert.ok(wroteAfterPublish > 10000, "試験が延長の経路を通っていない");
  assert.ok(maxOverH > 24, "月末の差の経路を通っていない");
});

test("古い document（期限 + 30 日の delete_after）は、古い時刻まで keep（cleanup の両方の確認）", () => {
  const t0 = P("2026-10-05T00:00:00Z");
  const expires = t0 + 180 * DAY_MS;
  const legacy = { state: "published", state_changed_at: t0, last_activity_at: t0, expires_at: expires, delete_after: expires + 30 * DAY_MS };
  assert.equal(lifecycle.planCleanupVerdict(legacy, expires), "keep");
  assert.equal(lifecycle.planCleanupVerdict(legacy, expires + 30 * DAY_MS - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(legacy, expires + 30 * DAY_MS), "delete");
  // 閲覧されれば R11 で暦の 6 か月に直る
  assert.equal(open(legacy, t0 + DAY_MS), true);
  assert.equal(legacy.expires_at, add6(t0 + DAY_MS) + DAY_MS);
  assert.equal(legacy.delete_after, legacy.expires_at + 30 * DAY_MS);
});

test("S-10（R-07）: P5 が書いた document（delete_after = expires_at）は、期限 + 30 日まで keep（案 C／暫定）", () => {
  const t0 = P("2026-11-03T00:00:00.000Z");
  const expires = lifecycle.expiresAtFrom(t0);
  const p5 = { state: "published", state_changed_at: t0, last_activity_at: t0, expires_at: expires, delete_after: expires };
  // query（delete_after <= now）には期限から拾われるが、state から導く時刻（期限 + 30 日）が来るまで消さない
  assert.equal(lifecycle.deletionEligibleAtMs(p5), expires + 30 * DAY_MS);
  assert.equal(lifecycle.planCleanupVerdict(p5, expires - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(p5, expires), "keep");
  assert.equal(lifecycle.planCleanupVerdict(p5, expires + 30 * DAY_MS - 1), "keep");
  assert.equal(lifecycle.planCleanupVerdict(p5, expires + 30 * DAY_MS), "delete");
});

test("consent: 受けるのは qr-map-consent/2 だけ", () => {
  assert.deepEqual([...CONSTANTS.CONSENT_VERSIONS], ["qr-map-consent/2"]);
});

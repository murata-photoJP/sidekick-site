// 案 C／暫定（6 か月で掲載終了、約 30 日後に削除。閲覧による延長は R11 のまま）を store の経路で固定する。
// emulator は使わない: Firestore は in-memory の fake（transaction は読んでから書く・書き込み回数と updateTime を記録）。
// 実 Firestore の挙動（index・precondition の細部）は tests/qr_map/emulator/ が見る。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createStore } = require("../../../api/_qr_map/store.js");
const lifecycle = require("../../../api/_qr_map/lifecycle.js");
const tiles = require("../../../api/_qr_map/tiles.js");
const { CONSTANTS, DAY_MS } = require("../../../api/_qr_map/config.js");

const VECTORS = JSON.parse(readFileSync(new URL("../../fixtures/qr_map/cross_language_vectors.json", import.meta.url), "utf8"));
const GV1 = VECTORS.cases.find((c) => c.id === "VALID_GV-1").payload;
const H = 60 * 60 * 1000;
const GRACE = 30 * DAY_MS;
const CONSENT = CONSTANTS.CONSENT_VERSIONS[0];
const ENV = { QR_MAP_PUBLISH_ENABLED: "true" };

// ---- in-memory Firestore（store.js が使う範囲だけ） ----
const T = { fromMillis: (ms) => ({ toMillis: () => ms }) };
const isTs = (v) => !!v && typeof v === "object" && typeof v.toMillis === "function";
function clone(v) {
  if (isTs(v)) return T.fromMillis(v.toMillis());
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}
const cmpVal = (v) => (isTs(v) ? v.toMillis() : v);
function getPath(obj, p) { return p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function setPath(obj, p, v) {
  const ks = p.split(".");
  let o = obj;
  for (const k of ks.slice(0, -1)) { if (!o[k] || typeof o[k] !== "object") o[k] = {}; o = o[k]; }
  o[ks[ks.length - 1]] = v;
}
function fakeDb() {
  const data = new Map();      // "col/id" -> { doc, updateTime }
  const writes = new Map();    // "col/id" -> 書き込み回数
  let clockTick = 0;
  const put = (key, doc) => { data.set(key, { doc, updateTime: ++clockTick }); writes.set(key, (writes.get(key) || 0) + 1); };
  const ref = (col, id) => ({
    id, _key: col + "/" + id,
    async delete(pre) {
      const cur = data.get(col + "/" + id);
      if (!cur || (pre && pre.lastUpdateTime !== undefined && pre.lastUpdateTime !== cur.updateTime)) throw new Error("FAILED_PRECONDITION");
      data.delete(col + "/" + id);
    }
  });
  function query(col, filters = [], lim = Infinity, order = null) {
    const run = () => {
      let rows = [...data.entries()].filter(([k]) => k.startsWith(col + "/")).map(([k, v]) => ({ id: k.slice(col.length + 1), ...v }));
      for (const [f, op, val] of filters) {
        rows = rows.filter((r) => {
          const a = cmpVal(getPath(r.doc, f)), b = cmpVal(val);
          if (a === undefined) return false;
          return op === "==" ? a === b : op === ">" ? a > b : op === "<=" ? a <= b : op === "<" ? a < b : op === ">=" ? a >= b : false;
        });
      }
      if (order) rows.sort((x, y) => cmpVal(getPath(x.doc, order)) - cmpVal(getPath(y.doc, order)));
      return rows.slice(0, lim);
    };
    return {
      where: (f, op, val) => query(col, [...filters, [f, op, val]], lim, order),
      orderBy: (f) => query(col, filters, lim, f),
      limit: (n) => query(col, filters, n, order),
      count: () => ({ get: async () => ({ data: () => ({ count: query(col, filters, Infinity, order)._run().length }) }) }),
      _run: run,
      get: async () => {
        const rows = run();
        return { size: rows.length, docs: rows.map((r) => ({ id: r.id, ref: ref(col, r.id), updateTime: r.updateTime, data: () => clone(r.doc) })) };
      }
    };
  }
  const db = {
    collection: (col) => ({ doc: (id) => ref(col, id), ...query(col) }),
    async runTransaction(fn) {
      const pending = [];
      const tx = {
        get: async (r) => { const cur = data.get(r._key); return { exists: !!cur, data: () => clone(cur && cur.doc) }; },
        create: (r, d) => pending.push(() => { if (data.has(r._key)) throw new Error("ALREADY_EXISTS"); put(r._key, clone(d)); }),
        set: (r, d) => pending.push(() => put(r._key, clone(d))),
        update: (r, fields) => pending.push(() => {
          const cur = data.get(r._key);
          if (!cur) throw new Error("NOT_FOUND");
          const next = clone(cur.doc);
          for (const [k, v] of Object.entries(fields)) setPath(next, k, clone(v));
          put(r._key, next);
        })
      };
      const out = await fn(tx);
      for (const w of pending) w();
      return out;
    }
  };
  return {
    db,
    plan: (id) => { const cur = data.get(CONSTANTS.COLLECTION_PLANS + "/" + id); return cur ? clone(cur.doc) : null; },
    writesOf: (id) => writes.get(CONSTANTS.COLLECTION_PLANS + "/" + id) || 0,
    planCount: () => [...data.keys()].filter((k) => k.startsWith(CONSTANTS.COLLECTION_PLANS + "/")).length
  };
}
const ms = (v) => lifecycle.toMs(v);
let keySeq = 0;
const newKey = () => "retc_test_key_" + String(++keySeq).padStart(12, "0") + "_abcdef";

function setup() {
  const f = fakeDb();
  const store = createStore({ db: f.db, Timestamp: T, clock: () => { throw new Error("nowMs を明示する"); } }, ENV);
  const publish = (nowMs, key = newKey()) => store.publish({ fragment: GV1, idempotencyKey: key, consentVersion: CONSENT, nowMs });
  return { ...f, store, publish };
}
async function rejectsCode(p, code) {
  await assert.rejects(p, (e) => { assert.equal(e && e.code, code); return true; });
}
function tileOf(doc) {
  const z = CONSTANTS.TILE_LEVELS[0];
  const { x, y } = tiles.tileXY(doc.display.lat, doc.display.lon, z);
  return { z, x, y };
}

const T0 = Date.UTC(2026, 10, 3, 0, 0, 0);   // 2026-11-03T00:00:00Z
const E0 = lifecycle.add6(T0);                // 2027-05-03T00:00:00Z

// ---- 1. store が書く delete_after = 期限 + 30 日 ----
test("案 C: publish が書く expires_at = add6(published_at)、delete_after = expires_at + 30 日（導出時刻と一致）", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const doc = s.plan(r.plan_id);
  assert.equal(ms(doc.expires_at), E0);
  assert.equal(r.expires_at, new Date(E0).toISOString());
  assert.equal(ms(doc.delete_after), E0 + GRACE);
  assert.equal(ms(doc.delete_after), lifecycle.deletionEligibleAtMs(doc));
});

test("案 C: openDetail で延長したときの delete_after = 新しい expires_at + 30 日（導出時刻と一致）", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const t1 = T0 + 10 * DAY_MS;
  await s.store.openDetail({ planId: r.plan_id, nowMs: t1 });
  const doc = s.plan(r.plan_id);
  assert.equal(ms(doc.expires_at), lifecycle.add6(t1) + DAY_MS);
  assert.equal(ms(doc.delete_after), ms(doc.expires_at) + GRACE);
  assert.equal(ms(doc.delete_after), lifecycle.deletionEligibleAtMs(doc));
  assert.equal(ms(doc.last_activity_at), t1);
});

// ---- 2. 延長条件（R11 は変えない） ----
test("延長: T = add6(now) > expires_at のときだけ T + 24 時間。T == expires_at は書かない。期限は縮まない", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const w0 = s.writesOf(r.plan_id);
  await s.store.openDetail({ planId: r.plan_id, nowMs: T0 });                     // T == expires_at
  assert.equal(s.writesOf(r.plan_id), w0, "T == expires_at で書いた");
  await s.store.openDetail({ planId: r.plan_id, nowMs: T0 + 1 });
  assert.equal(s.writesOf(r.plan_id), w0 + 1);
  assert.equal(ms(s.plan(r.plan_id).expires_at), lifecycle.add6(T0 + 1) + DAY_MS);
  // 以後、ランダムでない決まった間隔で開き続けても期限は縮まない
  let prev = ms(s.plan(r.plan_id).expires_at);
  for (const t of [T0 + 2 * H, T0 + 23 * H, T0 + 25 * H, T0 + 3 * DAY_MS, T0 + 100 * DAY_MS, T0 + 150 * DAY_MS]) {
    await s.store.openDetail({ planId: r.plan_id, nowMs: t });
    const cur = ms(s.plan(r.plan_id).expires_at);
    assert.ok(cur >= prev, "期限が縮んだ: " + t);
    assert.ok(cur >= lifecycle.add6(t), "最後の閲覧から 6 か月より短い: " + t);
    prev = cur;
  }
});

test("延長: 24 時間の間引き（1 時間ごとに 3 日開いても、どの 24 時間にも書き込みは 2 回まで）", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const stamps = [];
  for (let t = T0 + 1; t < T0 + 3 * DAY_MS; t += H) {
    const before = s.writesOf(r.plan_id);
    await s.store.openDetail({ planId: r.plan_id, nowMs: t });
    if (s.writesOf(r.plan_id) > before) stamps.push(t);
  }
  assert.ok(stamps.length >= 2, "延長の経路を通っていない");
  for (const a of stamps) assert.ok(stamps.filter((b) => b >= a && b < a + DAY_MS).length <= 2, "24 時間に 3 回以上書いた");
});

test("延長: published 以外（unpublished・removed）と期限切れは延びない（open は NOT_FOUND、何も書かない）", async () => {
  const s = setup();
  const un = await s.publish(T0);
  await s.store.unpublish({ planId: un.plan_id, manageToken: un.manage_token, nowMs: T0 + DAY_MS });
  const rm = await s.publish(T0);
  await s.store.removeByOperator({ planId: rm.plan_id, nowMs: T0 + DAY_MS });
  const ex = await s.publish(T0);
  for (const [label, id, t] of [["unpublished", un.plan_id, T0 + 2 * DAY_MS], ["removed", rm.plan_id, T0 + 2 * DAY_MS], ["expired", ex.plan_id, E0]]) {
    const w = s.writesOf(id);
    const before = JSON.stringify(s.plan(id));
    await rejectsCode(s.store.openDetail({ planId: id, nowMs: t }), "NOT_FOUND");
    assert.equal(s.writesOf(id), w, label + ": 書いた");
    assert.equal(JSON.stringify(s.plan(id)), before, label + ": 変わった");
  }
  for (const state of ["unpublished", "removed"]) {
    assert.equal(lifecycle.extendedExpiresAt({ ...s.plan(ex.plan_id), state }, T0 + 1), null, state);
  }
});

// ---- 3. 削除待ち状態（期限 〜 期限 + 30 日） ----
test("削除待ち: tile に出ない（期限の 1 ms 前は出る）", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const tl = tileOf(s.plan(r.plan_id));
  const ids = async (t) => (await s.store.getTile({ ...tl, nowMs: t })).plans.map((p) => p.plan_id);
  assert.deepEqual(await ids(E0 - 1), [r.plan_id]);
  for (const t of [E0, E0 + DAY_MS, E0 + GRACE - 1]) assert.deepEqual(await ids(t), [], String(t));
});

test("削除待ち: open は NOT_FOUND で期限も delete_after も延びない", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const before = JSON.stringify(s.plan(r.plan_id));
  for (const t of [E0, E0 + DAY_MS, E0 + GRACE - 1]) {
    await rejectsCode(s.store.openDetail({ planId: r.plan_id, nowMs: t }), "NOT_FOUND");
  }
  assert.equal(JSON.stringify(s.plan(r.plan_id)), before);
  assert.equal(ms(s.plan(r.plan_id).delete_after), E0 + GRACE);
});

test("削除待ち: unpublish は {state:\"expired\", changed:false} で何も書かない（token 違いは NOT_FOUND）", async () => {
  const s = setup();
  const r = await s.publish(T0);
  const w = s.writesOf(r.plan_id);
  await rejectsCode(s.store.unpublish({ planId: r.plan_id, manageToken: "x".repeat(43), nowMs: E0 + DAY_MS }), "NOT_FOUND");
  const out = await s.store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: E0 + DAY_MS });
  assert.deepEqual(out, { plan_id: r.plan_id, state: "expired", changed: false });
  assert.equal(s.writesOf(r.plan_id), w);
  assert.equal(ms(s.plan(r.plan_id).delete_after), E0 + GRACE);
});

test("削除待ち: 運営停止は state=removed、delete_after は期限 + 30 日のまま、state_changed_at は書かない", async () => {
  // 削除待ちの間に 1 回停止する（時刻ごとに別の plan）。既に removed の plan をもう一度停止する経路は別論点（ここでは固定しない）
  const s = setup();
  for (const t of [E0, E0 + DAY_MS, E0 + GRACE - 1]) {
    const r = await s.publish(T0);
    const changed0 = ms(s.plan(r.plan_id).state_changed_at);
    await s.store.removeByOperator({ planId: r.plan_id, nowMs: t });
    const doc = s.plan(r.plan_id);
    assert.equal(doc.state, "removed");
    assert.equal(ms(doc.delete_after), E0 + GRACE, String(t));
    assert.equal(ms(doc.state_changed_at), changed0, String(t));
  }
});

test("削除待ち: cleanup は期限 + 30 日 − 1 ms で keep、+ 30 日で delete（期限切れのままと、削除待ち中に運営停止したもの）", async () => {
  const s = setup();
  const plain = await s.publish(T0);
  const removed = await s.publish(T0);
  await s.store.removeByOperator({ planId: removed.plan_id, nowMs: E0 + DAY_MS });
  const active = await s.publish(E0);                                            // 比較用: まだ active
  let rep = await s.store.cleanupEligible({ nowMs: E0 });
  assert.equal(rep.deleted.plans, 0);
  rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE - 1 });
  assert.equal(rep.deleted.plans, 0, JSON.stringify(rep));
  assert.ok(s.plan(plain.plan_id) && s.plan(removed.plan_id));
  rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE });
  assert.equal(rep.deleted.plans, 2, JSON.stringify(rep));
  assert.equal(s.plan(plain.plan_id), null);
  assert.equal(s.plan(removed.plan_id), null);
  assert.ok(s.plan(active.plan_id), "active は残る");
  rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE });                   // 再実行は安全
  assert.equal(rep.deleted.plans, 0);
});

// ---- 4. 期限切れ後の再公開（同じ idempotency_key） ----
test("期限切れ後: 同じ idempotency_key は replay（新しい plan を作らない・過去の expires_at を返す・期限は延びない・token は出さない）", async () => {
  const s = setup();
  const key = newKey();
  const r = await s.publish(T0, key);
  const before = JSON.stringify(s.plan(r.plan_id));
  for (const t of [E0, E0 + DAY_MS, E0 + GRACE - 1]) {
    const again = await s.publish(t, key);
    assert.equal(again.replayed, true);
    assert.equal(again.plan_id, r.plan_id);
    assert.equal(again.manage_token, null);
    assert.equal(again.expires_at, new Date(E0).toISOString());
    assert.equal(s.planCount(), 1, "新しい plan を作った");
    assert.equal(JSON.stringify(s.plan(r.plan_id)), before, "期限切れの plan が変わった");
  }
});

// ---- 5. R-07 の S-9〜S-12（QR_REMAINING R-07 の期待値）と 12-b ----
async function setDeleteAfter(s, planId, ms) {
  await s.db.runTransaction(async (tx) => tx.update(s.db.collection(CONSTANTS.COLLECTION_PLANS).doc(planId), { delete_after: T.fromMillis(ms) }));
}

test("S-9（R-07）: 削除待ち中に新しい key・同じ中身で公開すると新しい plan。古い document は変えない", async () => {
  const s = setup();
  const old = await s.publish(T0);
  const before = JSON.stringify(s.plan(old.plan_id));
  const t = E0 + 10 * DAY_MS;                                                    // 期限切れ（削除待ち）の途中
  const fresh = await s.publish(t);                                              // 新しい key（同じ GV1）
  assert.equal(fresh.replayed, false);
  assert.notEqual(fresh.plan_id, old.plan_id);
  assert.equal(s.planCount(), 2);
  assert.equal(JSON.stringify(s.plan(old.plan_id)), before, "古い document が変わった");
  const doc = s.plan(fresh.plan_id);
  assert.equal(doc.state, "published");
  assert.equal(ms(doc.expires_at), lifecycle.add6(t));
  assert.equal(ms(doc.delete_after), lifecycle.add6(t) + GRACE);
  assert.equal(doc.snapshot.payload_sha256, s.plan(old.plan_id).snapshot.payload_sha256, "同じ中身");
  // 古い document は自分の時刻（期限 + 30 日）で消え、新しい plan は残る
  const rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE });
  assert.equal(rep.deleted.plans, 1, JSON.stringify(rep));
  assert.equal(s.plan(old.plan_id), null);
  assert.ok(s.plan(fresh.plan_id));
});

test("S-10（R-07）: P5 が書いた document（delete_after = expires_at）は store の cleanup でも期限 + 30 日まで keep", async () => {
  const s = setup();
  const r = await s.publish(T0);
  await setDeleteAfter(s, r.plan_id, E0);                                       // P5 の publish が書いた形
  let rep = await s.store.cleanupEligible({ nowMs: E0 });
  assert.equal(rep.deleted.plans, 0, JSON.stringify(rep));
  assert.equal(rep.kept, 1, "query に拾われて keep になる");
  rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE - 1 });
  assert.equal(rep.deleted.plans, 0, JSON.stringify(rep));
  assert.ok(s.plan(r.plan_id));
  rep = await s.store.cleanupEligible({ nowMs: E0 + GRACE });
  assert.equal(rep.deleted.plans, 1, JSON.stringify(rep));
  assert.equal(s.plan(r.plan_id), null);
});

test("S-11（R-07）: 再送の記録が消えた後の同じ key は、今のまま新しい plan（記録が残っている間は replay）", async () => {
  const s = setup();
  const key = newKey();
  const r = await s.publish(T0, key);
  // 記録の delete_after（公開 + 30 日）を過ぎても、cleanup が消すまでは replay
  const still = await s.publish(T0 + GRACE, key);
  assert.equal(still.replayed, true);
  assert.equal(still.plan_id, r.plan_id);
  assert.equal(s.planCount(), 1);
  const rep = await s.store.cleanupEligible({ nowMs: T0 + GRACE });
  assert.equal(rep.deleted.idempotency, 1, JSON.stringify(rep));
  assert.equal(rep.deleted.plans, 0, "active の plan は消さない");
  const before = JSON.stringify(s.plan(r.plan_id));
  const again = await s.publish(T0 + GRACE + 1, key);
  assert.equal(again.replayed, false, "site では拒否しない（Planner 側は R-05 の 28 日で止める）");
  assert.notEqual(again.plan_id, r.plan_id);
  assert.equal(s.planCount(), 2);
  assert.equal(JSON.stringify(s.plan(r.plan_id)), before, "元の plan は変えない");
  assert.equal(ms(s.plan(again.plan_id).expires_at), lifecycle.add6(T0 + GRACE + 1));
});

test("S-12（R-07、12-b）: removed の再停止は書かない（active で停止した後・期限切れで停止した後）", async () => {
  const s = setup();
  const t0 = T0 + DAY_MS;
  const a = await s.publish(T0);
  const first = await s.store.removeByOperator({ planId: a.plan_id, nowMs: t0 });
  assert.deepEqual(first, { plan_id: a.plan_id, state: "removed", changed: true });
  const b = await s.publish(T0);
  await s.store.removeByOperator({ planId: b.plan_id, nowMs: E0 });
  for (const [label, id, at, wantDelete, wantChanged] of [
    ["active で停止", a.plan_id, t0 + 10 * DAY_MS, t0 + GRACE, t0],
    ["期限切れで停止", b.plan_id, E0 + 10 * DAY_MS, E0 + GRACE, T0]
  ]) {
    const w = s.writesOf(id);
    const before = JSON.stringify(s.plan(id));
    const out = await s.store.removeByOperator({ planId: id, nowMs: at });
    assert.deepEqual(out, { plan_id: id, state: "removed", changed: false }, label);
    assert.equal(s.writesOf(id), w, label + ": 書いた");
    assert.equal(JSON.stringify(s.plan(id)), before, label + ": 変わった");
    assert.equal(ms(s.plan(id).delete_after), wantDelete, label);
    assert.equal(ms(s.plan(id).state_changed_at), wantChanged, label);
  }
});

test("S-12（R-07、12-b）: 29 日ごとに停止をくり返しても、削除は最初の停止 + 30 日から遅れない", async () => {
  const s = setup();
  const t0 = T0 + DAY_MS;
  const r = await s.publish(T0);
  await s.store.removeByOperator({ planId: r.plan_id, nowMs: t0 });
  await s.store.removeByOperator({ planId: r.plan_id, nowMs: t0 + 29 * DAY_MS });
  assert.equal(ms(s.plan(r.plan_id).delete_after), t0 + GRACE);
  let rep = await s.store.cleanupEligible({ nowMs: t0 + GRACE - 1 });
  assert.equal(rep.deleted.plans, 0, JSON.stringify(rep));
  rep = await s.store.cleanupEligible({ nowMs: t0 + GRACE });
  assert.equal(rep.deleted.plans, 1, JSON.stringify(rep));
  assert.equal(s.plan(r.plan_id), null);
  await rejectsCode(s.store.removeByOperator({ planId: r.plan_id, nowMs: t0 + 58 * DAY_MS }), "NOT_FOUND");
});

test("12-b: 利用者が取り下げた掲載の運営停止は state=removed、delete_after は取り下げ + 30 日のまま、state_changed_at は書かない", async () => {
  const s = setup();
  const t0 = T0 + DAY_MS;
  const r = await s.publish(T0);
  await s.store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: t0 });
  const out = await s.store.removeByOperator({ planId: r.plan_id, nowMs: t0 + 20 * DAY_MS });
  assert.deepEqual(out, { plan_id: r.plan_id, state: "removed", changed: true });
  const doc = s.plan(r.plan_id);
  assert.equal(doc.state, "removed");
  assert.equal(ms(doc.delete_after), t0 + GRACE);
  assert.equal(ms(doc.state_changed_at), t0);
  assert.equal(lifecycle.deletionEligibleAtMs(doc), t0 + GRACE);
  // 利用者の取り下げは removed を書き換えない
  assert.deepEqual(await s.store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: t0 + 21 * DAY_MS }), { plan_id: r.plan_id, state: "removed", changed: false });
  let rep = await s.store.cleanupEligible({ nowMs: t0 + GRACE - 1 });
  assert.equal(rep.deleted.plans, 0, JSON.stringify(rep));
  rep = await s.store.cleanupEligible({ nowMs: t0 + GRACE });
  assert.equal(rep.deleted.plans, 1, JSON.stringify(rep));
  assert.equal(s.plan(r.plan_id), null);
});

test("12-b: 取り下げ後の停止は delete_after = min(今の値, now + 30 日)（取り下げ + 30 日を延ばさない）", async () => {
  const s = setup();
  const t0 = T0 + DAY_MS;
  const r = await s.publish(T0);
  await s.store.unpublish({ planId: r.plan_id, manageToken: r.manage_token, nowMs: t0 });
  // 保存された delete_after が now + 30 日より遠い（形の崩れ）ときだけ now + 30 日に縮む（期限切れの枝と同じ min）
  await setDeleteAfter(s, r.plan_id, t0 + 400 * DAY_MS);
  await s.store.removeByOperator({ planId: r.plan_id, nowMs: t0 + DAY_MS });
  assert.equal(ms(s.plan(r.plan_id).delete_after), t0 + DAY_MS + GRACE);
  const r2 = await s.publish(T0);
  await s.store.unpublish({ planId: r2.plan_id, manageToken: r2.manage_token, nowMs: t0 });
  await s.store.removeByOperator({ planId: r2.plan_id, nowMs: t0 + DAY_MS });
  assert.equal(ms(s.plan(r2.plan_id).delete_after), t0 + GRACE);
});

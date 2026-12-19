// 決定 185（β1.06）：地図の「本日の掲載受付は上限に達しました」の案内（T-10 の site 側）。
// tile の応答（既存の request）に publish_limit_reached を足すだけで、新しい request・定期の通信を増やさない。
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createStore, dayKey } = require("../../../api/_qr_map/store.js");
const core = require("../../../assets/planner-map/map-core.js");

const T = { fromMillis: (ms) => ({ toMillis: () => ms }) };
const NOW = Date.UTC(2026, 11, 19, 23, 59, 0);   // UTC 12-19 の終わり（日本時間 12-20 8:59）

// tile の query は空。counters の doc は count を返す。読んだ doc を記録する
function fakeDb(count, { fail = false } = {}) {
  const reads = [];
  return {
    reads,
    collection: (name) => ({
      where() { return this; },
      limit() { return { get: async () => ({ docs: [] }) }; },
      doc: (id) => ({
        get: async () => {
          reads.push(name + "/" + id);
          if (fail) throw new Error("unavailable");
          return count === null ? { exists: false } : { exists: true, data: () => ({ count }) };
        }
      })
    })
  };
}
const tileWith = (db, env) => createStore({ db, Timestamp: T }, env).getTile({ z: 6, x: 56, y: 25, nowMs: NOW });

test("L-1 受け付け中で件数が上限以上なら publish_limit_reached: true。上限未満・その日の記録なしは付けない", async () => {
  const env = { QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "3" };
  for (const [count, expect] of [[3, true], [4, true], [2, false], [0, false], [null, false]]) {
    const db = fakeDb(count);
    const tile = await tileWith(db, env);
    assert.equal(tile.publishing, "open");
    assert.equal(tile.publish_limit_reached === true, expect, String(count));
    if (!expect) assert.equal("publish_limit_reached" in tile, false);
    assert.deepEqual(db.reads, ["qr_map_counters/" + dayKey(NOW)], "その日（UTC の区切り）の counter を 1 回だけ読む");
  }
  assert.equal(dayKey(NOW), "publish-2026-12-19", "日本時間 9:00 より前は前の UTC 日の件数");
});

test("L-2 新規停止中（publishing closed）・上限 0（補助の停止）では counter を読まず、上限到達とは案内しない", async () => {
  for (const env of [{}, { QR_MAP_PUBLISH_ENABLED: "false", QR_MAP_DAILY_PUBLISH_LIMIT: "3" }, { QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "0" }]) {
    const db = fakeDb(99);
    const tile = await tileWith(db, env);
    assert.equal("publish_limit_reached" in tile, false, JSON.stringify(env));
    assert.deepEqual(db.reads, []);
  }
});

test("L-3 counter が読めなくても tile は返す（案内のためだけの値）", async () => {
  const tile = await tileWith(fakeDb(5, { fail: true }), { QR_MAP_PUBLISH_ENABLED: "true", QR_MAP_DAILY_PUBLISH_LIMIT: "3" });
  assert.equal(tile.publishing, "open");
  assert.equal("publish_limit_reached" in tile, false);
  assert.deepEqual(tile.plans, []);
});

test("L-4 地図の帯：1 枚でも publish_limit_reached が true なら上限到達。文は決定 185 の趣旨で、停止・障害と別", () => {
  assert.equal(core.publishLimitReached([{ publishing: "open" }, { publishing: "open", publish_limit_reached: true }]), true);
  for (const r of [[{ publishing: "open" }], [{ publish_limit_reached: "true" }], [], null, [null]]) assert.equal(core.publishLimitReached(r), false);
  const n = core.PUBLISH_LIMIT_NOTICE;
  assert.ok(n.startsWith("本日の掲載受付は上限に達しました。日本時間の午前9時以降に再度お試しください。"));
  assert.match(n, /撮影計画の作成/);
  assert.match(n, /QRコードでの共有/);
  assert.doesNotMatch(n, /障害|エラー|停止|読み込めません/);
  for (const other of [core.PUBLISHING_CLOSED_NOTICE, core.MAP_STOPPED_NOTICE]) assert.notEqual(n, other);
});

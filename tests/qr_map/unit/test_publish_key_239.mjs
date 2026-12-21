// β1.06 b-24（Human 決定 239 の 3）：掲載モード（QR_MAP_PUBLISH_MODE）と掲載鍵（X-Sidekick-Publish-Key）の HTTP 境界。
// store は fake（呼ばれた回数を数える。Firestore の接続は storeFactory で作られるので、factory の回数 0 = 接続前に断った）。
// 取り決め：BETA106_B24_PUBLISH_KEY_CONTRACT_20261221_v1.md。実 Firestore での確認は ../emulator/test_publish_key_239_emulator.mjs。
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { TEST_PUBLISH_KEY, TEST_PUBLISH_KEY_SHA256 } from "../support/publish_key_setup.mjs";

const require = createRequire(import.meta.url);
const handler = require("../../../api/qr-map.js");
const gate = require("../../../api/_qr_map/publish_gate.js");

const OTHER_KEY = "another-key-for-rotation-0123456789-abcdef";
const OTHER_SHA256 = createHash("sha256").update(OTHER_KEY, "utf8").digest("hex");
const WRONG_KEY = "wrong-key-wrong-key-wrong-key-wrong-key-00";
const KEYS = ["QR_MAP_VIEW_ENABLED", "QR_MAP_PUBLISH_ENABLED", "QR_MAP_PUBLISH_MODE", "QR_MAP_PUBLISH_KEY_SHA256"];

let factory = 0;
const calls = [];
handler.setStoreFactoryForTest(() => {
  factory += 1;
  return {
    async publish(args) { calls.push("publish"); return { plan_id: "p", manage_token: "t", replayed: false }; },
    async unpublish() { calls.push("unpublish"); return { plan_id: "p", state: "unpublished", changed: true }; },
    async openDetail() { calls.push("open"); return { plan_id: "p", fragment: "f" }; },
    async getTile() { calls.push("tile"); return { plans: [] }; }
  };
});

function fakeRes() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function call(op, { key, headers = {}, method = op === "tile" ? "GET" : "POST", body, query = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  if (key !== undefined) h["x-sidekick-publish-key"] = key;
  const b = body !== undefined ? body : op === "publish"
    ? { fragment: "x", idempotency_key: "k", consent_version: "qr-map-consent/2" } : { plan_id: "a".repeat(32), manage_token: "t" };
  const res = fakeRes();
  await handler({ method, query: { op, ...query }, headers: h, body: method === "GET" ? undefined : b }, res);
  return res;
}
async function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { QR_MAP_VIEW_ENABLED: "true", QR_MAP_PUBLISH_ENABLED: "true" });
  for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  factory = 0; calls.length = 0;
  try { return await fn(); } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
function assertRefused(res, status, code, label) {
  assert.deepEqual([res.statusCode, res.body], [status, { error: code }], label);
  assert.equal(res.headers["Cache-Control"], "no-store", label);
  assert.equal(factory, 0, label + "：Firestore の接続（storeFactory）より前に断る");
  assert.equal(calls.length, 0, label);
}
const LIMITED = { QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: TEST_PUBLISH_KEY_SHA256 };

test("K-1 モードが未設定・不正な値なら、鍵の有無によらず掲載を断る（503 PUBLISH_DISABLED）。一般掲載にはならない", async () => {
  for (const mode of [undefined, "", "Limited", "LIMITED", " limited", "limited ", "OPEN", "Open", "true", "1", "public", "general", "null"]) {
    for (const key of [undefined, TEST_PUBLISH_KEY]) {
      await withEnv({ QR_MAP_PUBLISH_MODE: mode, QR_MAP_PUBLISH_KEY_SHA256: TEST_PUBLISH_KEY_SHA256 }, async () => {
        assertRefused(await call("publish", { key }), 503, "PUBLISH_DISABLED", JSON.stringify([mode, !!key]));
      });
    }
  }
});

test("K-2 closed（掲載停止）は、正しい鍵があっても断る", async () => {
  await withEnv({ ...LIMITED, QR_MAP_PUBLISH_MODE: "closed" }, async () => {
    assertRefused(await call("publish", { key: TEST_PUBLISH_KEY }), 503, "PUBLISH_DISABLED", "closed");
  });
});

test("K-3 limited：鍵なし・不一致・形の不正・header の重複は 403 PUBLISH_KEY_REQUIRED（どれも同じ code）。正しい鍵だけ通る", async () => {
  await withEnv(LIMITED, async () => {
    const cases = [
      ["鍵なし", undefined], ["空", ""], ["不一致", WRONG_KEY], ["大文字小文字違い", TEST_PUBLISH_KEY.toUpperCase()],
      ["前後に空白", " " + TEST_PUBLISH_KEY], ["短すぎる", "short-key"], ["使えない文字", TEST_PUBLISH_KEY.slice(0, 40) + "!!"],
      ["長すぎる", "a".repeat(129)], ["SHA-256 そのもの", TEST_PUBLISH_KEY_SHA256], ["header の重複", [TEST_PUBLISH_KEY, TEST_PUBLISH_KEY]]
    ];
    for (const [label, key] of cases) {
      factory = 0; calls.length = 0;
      assertRefused(await call("publish", { key }), 403, "PUBLISH_KEY_REQUIRED", label);
    }
    factory = 0; calls.length = 0;
    const ok = await call("publish", { key: TEST_PUBLISH_KEY });
    assert.equal(ok.statusCode, 201);
    assert.deepEqual(calls, ["publish"]);
  });
});

test("K-4 limited で鍵の設定が未設定・不正なら、正しい鍵でも断る（503）。server の log に理由は出すが、鍵と設定の値は出さない", async () => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.map(String).join(" ")); };
  try {
    for (const conf of [undefined, "", " ", "abc", TEST_PUBLISH_KEY_SHA256 + ",", "," + TEST_PUBLISH_KEY_SHA256,
      TEST_PUBLISH_KEY_SHA256.slice(1), TEST_PUBLISH_KEY_SHA256 + "0", TEST_PUBLISH_KEY_SHA256.replace(/[0-9a-f]$/, "g"),
      [TEST_PUBLISH_KEY_SHA256, OTHER_SHA256, OTHER_SHA256].join(","), TEST_PUBLISH_KEY]) {
      await withEnv({ QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: conf }, async () => {
        assertRefused(await call("publish", { key: TEST_PUBLISH_KEY }), 503, "PUBLISH_DISABLED", JSON.stringify(conf));
      });
    }
  } finally { console.error = orig; }
  assert.ok(logged.length > 0 && logged.every((l) => l.startsWith("qr-map publish refused:")), logged.join("\n"));
  const text = logged.join("\n");
  for (const secret of [TEST_PUBLISH_KEY, TEST_PUBLISH_KEY_SHA256]) assert.ok(!text.includes(secret), "log に鍵・設定の値が無い");
});

test("K-5 鍵の拒否は log に何も出さない。応答にも鍵は出ない", async () => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.map(String).join(" ")); };
  try {
    await withEnv(LIMITED, async () => {
      const r = await call("publish", { key: WRONG_KEY });
      assert.equal(r.statusCode, 403);
      assert.ok(!JSON.stringify([r.body, r.headers]).includes(WRONG_KEY));
      const ok = await call("publish", { key: TEST_PUBLISH_KEY });
      assert.ok(!JSON.stringify([ok.body, ok.headers]).includes(TEST_PUBLISH_KEY));
    });
  } finally { console.error = orig; }
  assert.deepEqual(logged, []);
});

test("K-6 鍵の差し替え：SHA-256 を 2 つ並べた間はどちらの鍵も通り、外した鍵は通らない。大文字の 16 進・前後の空白も同じ値として読む", async () => {
  await withEnv({ QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: TEST_PUBLISH_KEY_SHA256 + " , " + OTHER_SHA256.toUpperCase() }, async () => {
    assert.equal((await call("publish", { key: TEST_PUBLISH_KEY })).statusCode, 201);
    assert.equal((await call("publish", { key: OTHER_KEY })).statusCode, 201);
  });
  await withEnv({ QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: OTHER_SHA256 }, async () => {
    assertRefused(await call("publish", { key: TEST_PUBLISH_KEY }), 403, "PUBLISH_KEY_REQUIRED", "外した鍵");
  });
});

test("K-7 open（一般掲載）は明示したときだけ。鍵なしで通り、鍵の header は見ない（不正な鍵でも通る）", async () => {
  for (const key of [undefined, WRONG_KEY, "x"]) {
    await withEnv({ QR_MAP_PUBLISH_MODE: "open" }, async () => {
      const r = await call("publish", { key });
      assert.equal(r.statusCode, 201, String(key));
      assert.deepEqual(calls, ["publish"]);
    });
  }
});

test("K-8 判定の順：全体停止（MAP_STOPPED）が先。本文の形の誤り（415・400）は今までどおり。鍵が通っても QR_MAP_PUBLISH_ENABLED は store が判定する", async () => {
  await withEnv({ ...LIMITED, QR_MAP_VIEW_ENABLED: "false" }, async () => {
    assertRefused(await call("publish", { key: undefined }), 503, "MAP_STOPPED", "全体停止");
  });
  await withEnv({ QR_MAP_PUBLISH_MODE: undefined }, async () => {
    assert.equal((await call("publish", { headers: { "content-type": "text/plain" } })).statusCode, 415);
    assert.equal((await call("publish", { body: "not json" })).statusCode, 400);
  });
  await withEnv({ ...LIMITED, QR_MAP_PUBLISH_ENABLED: "false" }, async () => {
    const r = await call("publish", { key: TEST_PUBLISH_KEY });
    assert.equal(factory, 1, "鍵が通れば store へ届き、新規掲載の停止は store が判定する（tests/qr_map/emulator で実際の 503 を見る）");
    assert.equal(r.statusCode, 201);
  });
});

test("K-9 publish 以外（取り消し・詳細・tile）は、モードと鍵の設定に関係なく今までどおり store へ届く", async () => {
  for (const env of [{ QR_MAP_PUBLISH_MODE: undefined }, { QR_MAP_PUBLISH_MODE: "closed" }, { QR_MAP_PUBLISH_MODE: "bogus" },
    { QR_MAP_PUBLISH_MODE: "limited", QR_MAP_PUBLISH_KEY_SHA256: undefined }, LIMITED]) {
    await withEnv(env, async () => {
      assert.equal((await call("unpublish")).statusCode, 200);
      assert.equal((await call("open")).statusCode, 200);
      assert.equal((await call("tile", { query: { z: "10", x: "1", y: "1" } })).statusCode, 200);
      assert.deepEqual(calls, ["unpublish", "open", "tile"], JSON.stringify(env));
    });
  }
});

test("K-11 本番の経路（dev_server を通さない別の process、VERCEL_ENV=production、store の差し替えなし）で、モードが未設定なら 503 PUBLISH_DISABLED。api のコードは既定の値を置かない", () => {
  // dev_server.mjs の「未設定なら open」（emulator 専用）が本番の api に入り込まないことを確かめる（統括の依頼、取り決め §4）。
  // 子の process は api/qr-map.js だけを読み込む。env は最小（親の QR_MAP_* を渡さない）。Firestore の接続は作られない（その前に断る）。
  const root = new URL("../../../", import.meta.url);
  const apiPath = new URL("api/qr-map.js", root).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const code = `
    const handler = require(${JSON.stringify(apiPath)});
    const res = { statusCode: null, headers: {}, body: undefined };
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    const before = process.env.QR_MAP_PUBLISH_MODE;
    handler({ method: "POST", query: { op: "publish" }, headers: { "content-type": "application/json", "x-sidekick-publish-key": ${JSON.stringify(TEST_PUBLISH_KEY)} },
      body: { fragment: "x", idempotency_key: "k", consent_version: "qr-map-consent/2" } }, res).then(() => {
      console.log(JSON.stringify({ status: res.statusCode, body: res.body, modeBefore: before === undefined ? null : before,
        modeAfter: process.env.QR_MAP_PUBLISH_MODE === undefined ? null : process.env.QR_MAP_PUBLISH_MODE }));
    });`;
  const env = { VERCEL_ENV: "production", QR_MAP_VIEW_ENABLED: "true", QR_MAP_PUBLISH_ENABLED: "true",
    QR_MAP_PUBLISH_KEY_SHA256: TEST_PUBLISH_KEY_SHA256 };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const r = spawnSync(process.execPath, ["-e", code], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(out, { status: 503, body: { error: "PUBLISH_DISABLED" }, modeBefore: null, modeAfter: null });
  // api/ の source に QR_MAP_PUBLISH_MODE を書き込む・既定の値を置くコードが無いこと（dev_server だけが置く）
  const apiDir = new URL("api/", root);
  const files = readdirSync(apiDir, { recursive: true }).filter((f) => String(f).endsWith(".js"));
  for (const f of files) {
    const text = readFileSync(new URL(String(f).replace(/\\/g, "/"), apiDir), "utf8");
    // 代入の形だけを見る（env.X = / env["X"] = / ??= / ||=）。説明のコメントの「QR_MAP_PUBLISH_MODE = "closed" | …」は対象外
    assert.ok(!/(\.QR_MAP_PUBLISH_MODE|\[\s*["']QR_MAP_PUBLISH_MODE["']\s*\])\s*(=(?!=)|\?\?=|\|\|=)/.test(text),
      "api/" + f + " が QR_MAP_PUBLISH_MODE に値を置いている");
    assert.ok(!/QR_MAP_PUBLISH_MODE\s*\|\|/.test(text) && !/QR_MAP_PUBLISH_MODE\s*\?\?/.test(text), "api/" + f + " に既定の値がある");
  }
});

test("K-10 publish_gate の読み取り：モードは 3 つの値だけ、鍵の設定は 64 桁の 16 進を 1〜2 個", () => {
  assert.deepEqual(gate.PUBLISH_MODES, ["closed", "limited", "open"]);
  for (const v of ["closed", "limited", "open"]) assert.equal(gate.parsePublishMode(v), v);
  for (const v of [undefined, null, "", "Open", "limited\n", 1, true]) assert.equal(gate.parsePublishMode(v), null);
  assert.equal(gate.parseKeyHashes(TEST_PUBLISH_KEY_SHA256).length, 1);
  assert.equal(gate.parseKeyHashes(TEST_PUBLISH_KEY_SHA256 + "," + OTHER_SHA256).length, 2);
  for (const v of [undefined, "", ",", "zz", TEST_PUBLISH_KEY_SHA256 + ",,", [TEST_PUBLISH_KEY_SHA256, OTHER_SHA256, TEST_PUBLISH_KEY_SHA256].join(",")]) {
    assert.equal(gate.parseKeyHashes(v), null, String(v));
  }
  assert.equal(gate.PUBLISH_KEY_HEADER, "x-sidekick-publish-key");
});

// 運営 CLI の接続判定（純関数。接続しない）。実際の動きは tests/qr_map/emulator/test_operator_remove.mjs。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { OperatorConnectionError, resolveOperatorConnection } from "../../../tools/qr_map/operator_connection.mjs";

const PROD = "sidekick-map-prod";
const SA = JSON.stringify({ project_id: PROD, private_key: "not-a-real-key" });
const ok = { project: PROD, confirmation: PROD, serviceAccountJson: SA, env: {} };
const refused = (input) => assert.throws(() => resolveOperatorConnection(input), OperatorConnectionError);

test("4 つの条件が揃えば production を返す（返すだけで接続しない）", () => {
  const conn = resolveOperatorConnection(ok);
  assert.equal(conn.mode, "production");
  assert.equal(conn.projectId, PROD);
  assert.equal(conn.credentialJson.project_id, PROD);
});

test("emulator・demo の設定があれば本番へ接続しない", () => {
  for (const env of [{ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }, { QR_MAP_REQUIRE_EMULATOR: "1" },
    { QR_MAP_FIREBASE_PROJECT_ID: "demo-sidekick-qr-map" }, { NODE_ENV: "test" }]) {
    refused({ ...ok, env });
  }
  refused({ ...ok, project: "demo-sidekick-qr-map", confirmation: "demo-sidekick-qr-map" });
});

test("別の project・既存サイトの project・project なしを拒否する", () => {
  for (const project of ["sidekick-map-staging", "sidekick-6cfee", "", undefined]) {
    refused({ ...ok, project, confirmation: project, serviceAccountJson: JSON.stringify({ project_id: project }) });
  }
});

test("service account が無い・読めない・project_id が違うものを拒否する", () => {
  for (const serviceAccountJson of ["", "not json", "null", JSON.stringify({ project_id: "sidekick-6cfee" }), JSON.stringify({})]) {
    refused({ ...ok, serviceAccountJson });
  }
});

test("確認の入力が無い・違うものを拒否する", () => {
  for (const confirmation of [undefined, "", "yes", PROD + " ", PROD.toUpperCase()]) refused({ ...ok, confirmation });
});

test("VERCEL_ENV の環境では動かない。CLI は VERCEL_ENV を書き換えない", () => {
  for (const VERCEL_ENV of ["production", "preview", "development"]) {
    refused({ ...ok, env: { VERCEL_ENV } });
    refused({ project: "demo-x", emulator: true, env: { VERCEL_ENV, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } });
  }
  for (const name of ["operator_connection.mjs", "operator_remove.mjs"]) {
    const source = readFileSync(new URL("../../../tools/qr_map/" + name, import.meta.url), "utf8");
    assert.doesNotMatch(source, /env\.\w+\s*=[^=]/, name);
    assert.doesNotMatch(source, /env\[[^\]]+\]\s*=[^=]/, name);
  }
});

test("emulator は明示の指定＋demo- project＋local の host だけ", () => {
  const conn = resolveOperatorConnection({ project: "demo-x", emulator: true, env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } });
  assert.deepEqual(conn, { mode: "emulator", projectId: "demo-x", credentialJson: null });
  refused({ project: PROD, emulator: true, env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } });
  refused({ project: "demo-x", emulator: true, env: {} });
  refused({ project: "demo-x", emulator: true, env: { FIRESTORE_EMULATOR_HOST: "firestore.example.com:443" } });
  refused({ project: "demo-x", emulator: true, serviceAccountJson: SA, env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } });
  refused({ project: "demo-x", env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } });   // --emulator なし
});

test("tools/qr_map は配信から外れていて、api からは読まない", () => {
  const ignore = readFileSync(new URL("../../../.vercelignore", import.meta.url), "utf8");
  assert.match(ignore, /^tools\/qr_map\/\r?$/m);
  const store = readFileSync(new URL("../../../api/_qr_map/store.js", import.meta.url), "utf8");
  const firestore = readFileSync(new URL("../../../api/_qr_map/firestore.js", import.meta.url), "utf8");
  assert.doesNotMatch(store + firestore, /(require\(|import\b)[^\n]*operator_(connection|remove)/);
});

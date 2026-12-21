// プランナーQRマップ PublicPlan API（G-2 Server Core）。
//
// 既存の QR / SharePlan / 共有ページ（/share）には一切関与しない。ここが止まっても QR → Viewer は動く。
//
// route（1 function に集約: Hobby の関数数 12 本の余裕を残し、WAF rate limit rule を 1 つの path に当てられる）:
//   POST /api/qr-map?op=publish    { fragment, idempotency_key, consent_version }  → 201 { plan_id, manage_token, ... }
//   POST /api/qr-map?op=unpublish  { plan_id, manage_token }                        → 200 { plan_id, state, changed }（期限切れは state:"expired", changed:false）
//   POST /api/qr-map?op=open       { plan_id }   詳細を明示的に開く（= activity）   → 200 { fragment, ... }
//   GET  /api/qr-map?op=tile&z=&x=&y=           1 data tile 分（activity は更新しない）
//   X-3（β1.05 は flag OFF で 503 REGISTER_DISABLED）:
//   POST /api/qr-map?op=register          { payload_sha256, commitment, registration_key } → 201 / 200 replayed / 409
//   POST /api/qr-map?op=register_release  { payload_sha256, issuer_proof }                 → 200 { released, changed }
//   POST /api/qr-map?op=issuer_unpublish  { payload_sha256, issuer_proof }                 → 200 { changed, more }
//   PI-1（β1.05 は flag QR_MAP_PAYLOAD_LOCK_ENABLED が OFF で、申告を読まない）: publish の body の publish_protocol が
//   整数 2・3 で、同じ内容の掲載中の plan があれば 200 { result: "already_listed", listed_plan_id }。版 3 で発行者の証明が
//   無ければ 403 ISSUER_PROOF_REQUIRED（X-3 の強制が ON のとき）
//
//   決定 184（③-a、β1.06）: QR_MAP_VIEW_ENABLED が "true" 以外（未設定・不正値を含む）の間は、tile・open・publish を
//   503 { error: "MAP_STOPPED" }（no-store、Firestore に接続しない）。unpublish・X-3 の op・運営停止（CLI）・cleanup は止めない。
//
//   b-24（β1.06、決定 239）: publish は QR_MAP_PUBLISH_MODE（closed / limited / open）で受け付ける人を決める。未設定・不正は
//   503 PUBLISH_DISABLED。limited では header X-Sidekick-Publish-Key の SHA-256 が QR_MAP_PUBLISH_KEY_SHA256 と一致しなければ
//   403 PUBLISH_KEY_REQUIRED（鍵の設定が不正なら 503 PUBLISH_DISABLED）。どれも Firestore に接続する前（_qr_map/publish_gate.js）。
//
// 詳細は POST にする: link の先読みや crawler の GET で掲載期限が延びないように。
// 保存も log もしないもの: IP / IP hash / User-Agent / raw token / fragment の中身 / 掲載鍵（header の値）。
"use strict";

const { CONSTANTS, readEnv } = require("./_qr_map/config");
const { getQrMapFirestore, QrMapConfigError } = require("./_qr_map/firestore");
const { createStore, QrMapError } = require("./_qr_map/store");
const { checkPublishGate } = require("./_qr_map/publish_gate");

function send(res, status, body, cacheControl) {
  res.setHeader("Cache-Control", cacheControl || "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

function originAllowed(req, env = process.env) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true; // Sidekick Planner（desktop、Python 側から送る）は Origin を付けない
  if (CONSTANTS.ALLOWED_ORIGINS.includes(origin)) return true;
  // local 確認（Firestore Emulator 専用設定のときだけ。本番では readEnv が空を返す）
  return readEnv(env).devAllowedOrigins.includes(origin);
}

function isJsonRequest(req) {
  const type = String((req.headers && req.headers["content-type"]) || "").toLowerCase();
  return type.split(";")[0].trim() === "application/json";
}

// body を上限付きで object にする（Vercel が parse 済みの object でも長さを測り直す）
function readJsonBody(req) {
  const body = req.body;
  let text;
  if (typeof body === "string") text = body;
  else if (Buffer.isBuffer(body)) text = body.toString("utf8");
  else if (body && typeof body === "object" && !Array.isArray(body)) text = JSON.stringify(body);
  else return { error: "INVALID_BODY" };
  if (Buffer.byteLength(text, "utf8") > CONSTANTS.MAX_BODY_BYTES) return { error: "BODY_TOO_LARGE" };
  let value = body;
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    try { value = JSON.parse(text); } catch (_) { return { error: "INVALID_BODY" }; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "INVALID_BODY" };
  return { value };
}

let storeFactory = (env) => createStore(getQrMapFirestore(env), env);
function setStoreFactoryForTest(factory) { storeFactory = factory; }

async function handler(req, res) {
  const op = req.query && typeof req.query.op === "string" ? req.query.op : "";
  const env = process.env;
  try {
    if (!originAllowed(req, env)) return send(res, 403, { error: "ORIGIN_NOT_ALLOWED" });

    if (op === "tile") {
      if (req.method !== "GET") { res.setHeader("Allow", "GET"); return send(res, 405, { error: "METHOD_NOT_ALLOWED" }); }
      if (!readEnv(env).viewEnabled) return send(res, 503, { error: "MAP_STOPPED" });
      const store = storeFactory(env);
      const q = req.query;
      const tile = await store.getTile({ z: q.z, x: q.x, y: q.y });
      return send(res, 200, tile, "public, max-age=0, s-maxage=60");
    }

    if (op === "publish" || op === "unpublish" || op === "open") {
      if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { error: "METHOD_NOT_ALLOWED" }); }
      // 決定 184：全体停止中は閲覧（open）と新規掲載（publish）を止める。取り消し（unpublish）は止めない
      if (op !== "unpublish" && !readEnv(env).viewEnabled) return send(res, 503, { error: "MAP_STOPPED" });
      if (!isJsonRequest(req)) return send(res, 415, { error: "UNSUPPORTED_MEDIA_TYPE" });
      const parsed = readJsonBody(req);
      if (parsed.error) return send(res, parsed.error === "BODY_TOO_LARGE" ? 413 : 400, { error: parsed.error });
      const body = parsed.value;
      // β1.06 b-24（決定 239）：掲載モードと掲載鍵。Firestore に接続する前に判定する。設定の欠落・不正は断る（fail-closed）。
      // 鍵の値は log に出さない（reason は設定の不備のときだけで、値を含まない）
      if (op === "publish") {
        const gate = checkPublishGate(req.headers, env);
        if (gate) {
          if (gate.reason) console.error("qr-map publish refused:", gate.reason);
          return send(res, gate.status, { error: gate.code });
        }
      }
      const store = storeFactory(env);
      if (op === "publish") {
        const publishArgs = {
          fragment: body.fragment,
          idempotencyKey: body.idempotency_key,
          consentVersion: body.consent_version
        };
        // X-3: issuer_proof は、受け付けか強制の flag が ON のときだけ渡す（両方 OFF の β1.05 では store への引数も今と同じ）
        const issuerCfg = readEnv(env);
        if (issuerCfg.issuerRegisterEnabled || issuerCfg.issuerProofEnforce) publishArgs.issuerProof = body.issuer_proof;
        // PI-1: publish_protocol は、lock の flag が ON のときだけ渡す（OFF の β1.05 では store への引数も今と同じ）
        if (issuerCfg.payloadLockEnabled) publishArgs.publishProtocol = body.publish_protocol;
        const result = await store.publish(publishArgs);
        // already_listed は何も作らないので 200（PP-5）。flag OFF では返らない
        return send(res, result.replayed || result.result === "already_listed" ? 200 : 201, result);
      }
      if (op === "unpublish") {
        const result = await store.unpublish({ planId: body.plan_id, manageToken: body.manage_token });
        return send(res, 200, result);
      }
      const detail = await store.openDetail({ planId: body.plan_id });
      return send(res, 200, detail);
    }

    // X-3（QR-25 案 A の site 側。Human 2026-12-12 09:33 案 B・09:36 承認）。受け付けの flag
    // QR_MAP_ISSUER_REGISTER_ENABLED が OFF（β1.05）の間は、Firestore の接続も作らずに 503 を返す
    if (op === "register" || op === "register_release" || op === "issuer_unpublish") {
      if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { error: "METHOD_NOT_ALLOWED" }); }
      if (!readEnv(env).issuerRegisterEnabled) return send(res, 503, { error: "REGISTER_DISABLED" });
      if (!isJsonRequest(req)) return send(res, 415, { error: "UNSUPPORTED_MEDIA_TYPE" });
      const parsed = readJsonBody(req);
      if (parsed.error) return send(res, parsed.error === "BODY_TOO_LARGE" ? 413 : 400, { error: parsed.error });
      const body = parsed.value;
      const store = storeFactory(env);
      if (op === "register") {
        const result = await store.register({
          payloadSha256: body.payload_sha256, commitment: body.commitment, registrationKey: body.registration_key
        });
        return send(res, result.replayed ? 200 : 201, result);
      }
      if (op === "register_release") {
        return send(res, 200, await store.registerRelease({ payloadSha256: body.payload_sha256, issuerProof: body.issuer_proof }));
      }
      return send(res, 200, await store.issuerUnpublish({ payloadSha256: body.payload_sha256, issuerProof: body.issuer_proof }));
    }

    return send(res, 404, { error: "UNKNOWN_OP" });
  } catch (error) {
    if (error instanceof QrMapError) return send(res, error.status, { error: error.code });
    if (error instanceof QrMapConfigError) {
      console.error("qr-map unavailable:", error.message);
      return send(res, 503, { error: "QR_MAP_UNAVAILABLE" });
    }
    console.error("qr-map internal error:", error && error.code ? error.code : "unknown");
    return send(res, 500, { error: "INTERNAL" });
  }
}

module.exports = handler;
module.exports.setStoreFactoryForTest = setStoreFactoryForTest;
module.exports.readJsonBody = readJsonBody;
module.exports.originAllowed = originAllowed;

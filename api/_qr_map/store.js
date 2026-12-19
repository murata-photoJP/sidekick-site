// PublicPlan の保存・取得（Firestore）。HTTP からは独立（tests は emulator で直接呼ぶ）。
//
// collection:
//   qr_map_plans/{plan_id}             PublicPlan 本体（1 公開 = 1 document。配列に積まない）
//   qr_map_idempotency/{sha256(key)}   publish の再送吸収（plan_id と fragment fingerprint だけ）
//   qr_map_counters/publish-YYYY-MM-DD  global circuit breaker の日次件数
//
// 保存しないもの: raw manage_token / raw idempotency_key / IP / IP hash / User-Agent。
"use strict";

const { CONSTANTS, DAY_MS, readEnv } = require("./config");
const { newPlanId, newManageToken, sha256Hex, tokenMatches, PLAN_ID_RE, IDEMPOTENCY_KEY_RE } = require("./tokens");
const { parsePublishableFragment, SharePlanError } = require("./shareplan");
const { tileKeysFor, parseTileRequest } = require("./tiles");
const lifecycle = require("./lifecycle");
const { categoriesOfDocument } = require("./discovery");
const issuer = require("./issuer");
const payloadLock = require("./payload_lock");

class QrMapError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const NOT_FOUND = () => new QrMapError("NOT_FOUND", 404);

function dayKey(nowMs) {
  return "publish-" + new Date(nowMs).toISOString().slice(0, 10);
}

function idempotencyDocId(key) {
  return sha256Hex("qr-map-idempotency:" + key);
}

// 外へ出す PublicPlan の表示値（manage_token hash・idempotency・delete_after は出さない）
function publicView(doc, withFragment) {
  const out = {
    plan_id: doc.plan_id,
    lat: doc.display.lat,
    lon: doc.display.lon,
    genre: doc.display.genre,
    genre_label: doc.display.genre_label,
    target_label: doc.display.target_label,
    sky_object_label: doc.display.sky_object_label,
    t_d: doc.display.t_d,
    location_precision: doc.location_precision,
    // G-6: Map discovery の分類（G-6 より前の document は取得時に導く。migration しない）
    categories: categoriesOfDocument(doc)
  };
  if (withFragment) {
    out.fragment = doc.snapshot.fragment;
    out.share_version = doc.snapshot.share_version;
    out.published_at = new Date(lifecycle.toMs(doc.published_at)).toISOString();
  }
  return out;
}

function createStore({ db, Timestamp, clock = Date.now }, env = process.env) {
  const plans = db.collection(CONSTANTS.COLLECTION_PLANS);
  const idempotency = db.collection(CONSTANTS.COLLECTION_IDEMPOTENCY);
  const counters = db.collection(CONSTANTS.COLLECTION_COUNTERS);
  // X-3: 発行者の登録。flag が OFF の間は collection の参照も作らない（関数にして、使うときだけ呼ぶ）
  const registrations = () => db.collection(CONSTANTS.COLLECTION_ISSUER_REGISTRATIONS);
  // PI-1: X1 の lock。flag が OFF の間は collection の参照も作らない
  const locks = () => db.collection(CONSTANTS.COLLECTION_PAYLOAD_LOCKS);
  const ts = (ms) => Timestamp.fromMillis(ms);
  // 期限で判定する処理の時刻は transaction の中で取る（再試行のときに古い時刻で期限の内と判定しない）
  const currentMs = (nowMs) => (nowMs === undefined ? clock() : nowMs);

  async function publish({ fragment, idempotencyKey, consentVersion, issuerProof, publishProtocol, nowMs = Date.now() }) {
    const cfg = readEnv(env);
    // PI-1（PP-6）: flag が OFF なら、申告の値によらず版 1（publishProtocol を読まない）
    const protocol = cfg.payloadLockEnabled ? payloadLock.declaredProtocol(publishProtocol) : 1;
    if (!cfg.publishEnabled) throw new QrMapError("PUBLISH_DISABLED", 503);
    if (typeof consentVersion !== "string" || !CONSTANTS.CONSENT_VERSIONS.includes(consentVersion)) {
      throw new QrMapError("CONSENT_REQUIRED", 400);
    }
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new QrMapError("INVALID_IDEMPOTENCY_KEY", 400);
    }
    let parsed;
    try {
      parsed = await parsePublishableFragment(fragment);
    } catch (error) {
      if (error instanceof SharePlanError) throw new QrMapError("INVALID_SHAREPLAN:" + error.code, 400);
      throw error;
    }
    const idemRef = idempotency.doc(idempotencyDocId(idempotencyKey));
    const counterRef = counters.doc(dayKey(nowMs));

    return db.runTransaction(async (tx) => {
      const idemSnap = await tx.get(idemRef);
      if (idemSnap.exists) {
        // 再送（retry / double click / network retry）: 新しい PublicPlan を作らない
        const idem = idemSnap.data();
        if (idem.payload_sha256 !== parsed.snapshot.payload_sha256) {
          throw new QrMapError("IDEMPOTENCY_KEY_REUSED", 409);
        }
        const planRef = plans.doc(idem.plan_id);
        const planSnap = await tx.get(planRef);
        const plan = planSnap.exists ? planSnap.data() : null;
        let manageToken = null;
        // 最初の応答を失った client が管理用 token を受け取れるよう、短い期間だけ出し直す（旧 token は無効になる）
        if (plan && plan.state === "published" && nowMs - lifecycle.toMs(idem.created_at) < CONSTANTS.IDEMPOTENCY_REPLAY_MS) {
          manageToken = newManageToken();
          tx.update(planRef, { "owner.manage_token_sha256": sha256Hex(manageToken) });
        }
        return {
          plan_id: idem.plan_id,
          manage_token: manageToken,
          replayed: true,
          published_at: plan ? new Date(lifecycle.toMs(plan.published_at)).toISOString() : null,
          expires_at: plan ? new Date(lifecycle.toMs(plan.expires_at)).toISOString() : null
        };
      }

      // X-3（QR-25 案 A の判定 4）。照合順 X（R-18 (3)）: idempotency の再送の判定（上）が先。
      // flag が両方 OFF の間は、登録を読まず、plan doc も今と同じ形のまま（β1.05）。
      // 受け付けが ON なら照合して一致した plan に issuer_registration_id を付ける。拒否は強制が ON のときだけ。
      // 能力を申告しない Planner への code は prefix 付き（R-18 (2)）。403 の経路は入れない（項目 6、S-C が決まってから）
      let issuerRegistrationId = null;
      if (cfg.issuerRegisterEnabled || cfg.issuerProofEnforce) {
        const regId = issuer.registrationDocId(parsed.snapshot.payload_sha256);
        const regSnap = await tx.get(registrations().doc(regId));
        const reg = regSnap.exists ? regSnap.data() : null;
        if (reg && reg.state === "active") {
          if (issuer.issuerProofMatches(issuerProof, reg.commitment)) issuerRegistrationId = regId;
          else if (cfg.issuerProofEnforce) {
            // PI-1 PP-2（X-3 項目 6）: 版 3 を申告した Planner にだけ 403。それ以外（申告なし・版 2・flag OFF）は今の prefix 付き 400
            if (protocol >= 3) throw new QrMapError("ISSUER_PROOF_REQUIRED", 403);
            throw new QrMapError("INVALID_SHAREPLAN:ISSUER_PROOF_REQUIRED", 400);
          }
        }
      }

      // PI-1（X1 の lock と S-C、PP-4）。判定の順: 同じ key の replay（上）→ X-3 の照合（上）→ lock → 1 日の上限（下）。
      // flag が OFF の間は lock を読まず書かない（既存の応答と挙動）。
      //   - lock の plan が active で、版 2 以上の申告: already_listed（何も作らない・何も書かない。上限にも数えない）
      //   - lock の plan が active で、申告なし・版 1: 今と同じく新しい plan を作る。lock は元の plan のまま書き換えない
      //   - lock が無い・lock の plan が無いか active でない: 新しい plan を作り、lock を新しい plan に向ける（下の tx.set）
      let lockRef = null;
      let lockedActivePlanId = null;
      if (cfg.payloadLockEnabled) {
        lockRef = locks().doc(payloadLock.lockDocId(parsed.snapshot.payload_sha256));
        const lockSnap = await tx.get(lockRef);
        const lockedId = lockSnap.exists ? lockSnap.data().plan_id : null;
        if (typeof lockedId === "string" && PLAN_ID_RE.test(lockedId)) {
          const lockedSnap = await tx.get(plans.doc(lockedId));
          if (lockedSnap.exists && lifecycle.isActive(lockedSnap.data(), nowMs)) lockedActivePlanId = lockedId;
        }
        if (lockedActivePlanId !== null && protocol >= 2) {
          // PP-5: 識別子は listed_plan_id（plan_id の名前にしない）。token・期限・replayed は返さない（所有者として扱わない）
          return { result: "already_listed", listed_plan_id: lockedActivePlanId };
        }
      }

      const counterSnap = await tx.get(counterRef);
      const count = counterSnap.exists ? counterSnap.data().count || 0 : 0;
      if (count >= cfg.dailyPublishLimit) throw new QrMapError("PUBLISH_LIMIT_REACHED", 503);

      const planId = newPlanId();
      const manageToken = newManageToken();
      const expiresMs = lifecycle.expiresAtFrom(nowMs);
      const planDoc = {
        schema: CONSTANTS.SCHEMA,
        plan_id: planId,
        snapshot: parsed.snapshot,
        display: parsed.display,
        tiles: tileKeysFor(parsed.display.lat, parsed.display.lon),
        owner: { kind: "anonymous", manage_token_sha256: sha256Hex(manageToken), owner_user_id: null },
        state: "published",
        consent_version: consentVersion,
        location_precision: "exact",
        published_at: ts(nowMs),
        state_changed_at: ts(nowMs),
        last_activity_at: ts(nowMs),
        expires_at: ts(expiresMs),
        delete_after: ts(lifecycle.deleteAfterFrom(expiresMs)),
        idempotency_key_sha256: idemRef.id
      };
      if (issuerRegistrationId !== null) planDoc.issuer_registration_id = issuerRegistrationId;   // X-3（flag OFF では付かない）
      tx.create(plans.doc(planId), planDoc);
      tx.create(idemRef, {
        plan_id: planId,
        payload_sha256: parsed.snapshot.payload_sha256,
        created_at: ts(nowMs),
        delete_after: ts(lifecycle.deleteAfterFrom(nowMs))
      });
      tx.set(counterRef, { count: count + 1, delete_after: ts(lifecycle.deleteAfterFrom(nowMs)) });
      if (lockRef !== null && lockedActivePlanId === null) tx.set(lockRef, { plan_id: planId });   // PI-1（flag OFF では書かない）
      return {
        plan_id: planId,
        manage_token: manageToken,
        replayed: false,
        published_at: new Date(nowMs).toISOString(),
        expires_at: new Date(expiresMs).toISOString()
      };
    });
  }

  async function unpublish({ planId, manageToken, nowMs }) {
    if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) throw NOT_FOUND();
    const ref = plans.doc(planId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      // 存在しない / token 不一致は同じ応答（存在を推測させない）
      if (!snap.exists || !tokenMatches(manageToken, snap.data().owner.manage_token_sha256)) throw NOT_FOUND();
      const doc = snap.data();
      if (doc.state !== "published") return { plan_id: planId, state: doc.state, changed: false };
      const now = currentMs(nowMs);
      // 期限切れは書かない（取り下げで保存を 30 日延ばさない。Planner は「終了」と扱う）
      if (lifecycle.isExpired(doc, now)) return { plan_id: planId, state: "expired", changed: false };
      tx.update(ref, {
        state: "unpublished",
        state_changed_at: ts(now),
        delete_after: ts(lifecycle.deleteAfterFrom(now))
      });
      return { plan_id: planId, state: "unpublished", changed: true };
    });
  }

  // ---- X-3: 発行者の登録（QR-25 案 A、BR §3-1）。受け付けの flag が OFF なら、Firestore に触れる前に 503 ----
  function requireRegisterEnabled() {
    const cfg = readEnv(env);
    if (!cfg.issuerRegisterEnabled) throw new QrMapError("REGISTER_DISABLED", 503);
    return cfg;
  }

  // op=register { payload_sha256, commitment, registration_key }
  //   新規 201 / 同じ commitment の再送 200 replayed / 違う commitment 409（誰が・いつは返さない）/ 形が違う 400
  async function register({ payloadSha256, commitment, registrationKey, nowMs = Date.now() }) {
    const cfg = requireRegisterEnabled();
    if (typeof payloadSha256 !== "string" || !issuer.HEX64_RE.test(payloadSha256)
        || typeof commitment !== "string" || !issuer.HEX64_RE.test(commitment)
        || typeof registrationKey !== "string" || !IDEMPOTENCY_KEY_RE.test(registrationKey)) {
      throw new QrMapError("INVALID_REGISTRATION", 400);
    }
    // BR-HD-11 (b)（Human 10:22）: 掲載中の QR の後からの登録を拒む。強制 OFF のときは判定しない（Firestore も読まない）
    if (cfg.issuerProofEnforce
        && !(await issuer.registrationAllowedByListingPolicy({ plans, payloadSha256, nowMs, isActive: lifecycle.isActive }))) {
      throw new QrMapError("REGISTRATION_NOT_ALLOWED", 409);
    }
    const regRef = registrations().doc(issuer.registrationDocId(payloadSha256));
    const counterRef = counters.doc("register-" + new Date(nowMs).toISOString().slice(0, 10));
    return db.runTransaction(async (tx) => {
      const regSnap = await tx.get(regRef);
      if (regSnap.exists) {
        if (regSnap.data().commitment === commitment) return { registered: true, replayed: true };
        throw new QrMapError("REGISTRATION_EXISTS", 409);
      }
      const counterSnap = await tx.get(counterRef);
      const count = counterSnap.exists ? counterSnap.data().count || 0 : 0;
      if (count >= cfg.dailyRegisterLimit) throw new QrMapError("REGISTER_LIMIT_REACHED", 503);
      tx.create(regRef, {
        schema: "qr_map_issuer_registration/1",
        commitment,
        registration_key_sha256: sha256Hex("qr25-registration-key/1:" + registrationKey),
        state: "active",
        created_at: ts(nowMs),
        state_changed_at: ts(nowMs),
        delete_after: ts(nowMs + CONSTANTS.ISSUER_REGISTRATION_DAYS * DAY_MS)
      });
      tx.set(counterRef, { count: count + 1, delete_after: ts(lifecycle.deleteAfterFrom(nowMs)) });
      return { registered: true, replayed: false };
    });
  }

  // 登録を引いて k を照合する。未登録・形が違う・不一致は同じ NOT_FOUND（存在を推測させない）
  async function matchedRegistration(tx, payloadSha256, issuerProof) {
    if (typeof payloadSha256 !== "string" || !issuer.HEX64_RE.test(payloadSha256)) throw NOT_FOUND();
    const regRef = registrations().doc(issuer.registrationDocId(payloadSha256));
    const snap = await tx.get(regRef);
    if (!snap.exists || !issuer.issuerProofMatches(issuerProof, snap.data().commitment)) throw NOT_FOUND();
    return { regRef, reg: snap.data() };
  }

  // op=register_release { payload_sha256, issuer_proof }（BR-HD-9 承認）: 「この QR は誰でも載せてよい」に戻す
  async function registerRelease({ payloadSha256, issuerProof, nowMs }) {
    requireRegisterEnabled();
    return db.runTransaction(async (tx) => {
      const { regRef, reg } = await matchedRegistration(tx, payloadSha256, issuerProof);
      if (reg.state === "released") return { released: true, changed: false };
      tx.update(regRef, { state: "released", state_changed_at: ts(currentMs(nowMs)) });
      return { released: true, changed: true };
    });
  }

  // op=issuer_unpublish { payload_sha256, issuer_proof }（HD-1 (ii)、BR-HD-6 承認 = unpublished）。
  // 同じ issuer_registration_id の published を、利用者の取り下げと同じ状態にする（期限切れは書かない）
  async function issuerUnpublish({ payloadSha256, issuerProof, nowMs }) {
    requireRegisterEnabled();
    const regId = await db.runTransaction(async (tx) => {
      const { regRef } = await matchedRegistration(tx, payloadSha256, issuerProof);
      return regRef.id;
    });
    const snap = await plans.where("issuer_registration_id", "==", regId).where("state", "==", "published")
      .limit(CONSTANTS.CLEANUP_BATCH_LIMIT).get();
    let changed = 0;
    for (const d of snap.docs) {
      const done = await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        if (!cur.exists) return false;
        const doc = cur.data();
        if (doc.state !== "published" || doc.issuer_registration_id !== regId) return false;
        const now = currentMs(nowMs);
        if (lifecycle.isExpired(doc, now)) return false;
        tx.update(d.ref, { state: "unpublished", state_changed_at: ts(now), delete_after: ts(lifecycle.deleteAfterFrom(now)) });
        return true;
      });
      if (done) changed += 1;
    }
    return { changed, more: snap.size >= CONSTANTS.CLEANUP_BATCH_LIMIT };
  }

  // 詳細を明示的に開く（= activity）。active でなければ NOT_FOUND
  async function openDetail({ planId, nowMs }) {
    if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) throw NOT_FOUND();
    const ref = plans.doc(planId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw NOT_FOUND();
      const doc = snap.data();
      const now = currentMs(nowMs);
      if (!lifecycle.isActive(doc, now)) throw NOT_FOUND();
      const expiresMs = lifecycle.extendedExpiresAt(doc, now);
      if (expiresMs !== null) {
        tx.update(ref, {
          last_activity_at: ts(now),
          expires_at: ts(expiresMs),
          delete_after: ts(lifecycle.deleteAfterFrom(expiresMs))
        });
      }
      return publicView(doc, true);
    });
  }

  // 1 data tile 分の公開中 PublicPlan（読むだけ。activity は更新しない）
  async function getTile({ z, x, y, nowMs = Date.now() }) {
    const tile = parseTileRequest(String(z), String(x), String(y));
    if (!tile) throw new QrMapError("INVALID_TILE", 400);
    const base = plans
      .where("state", "==", "published")
      .where(tile.field, "==", tile.key)
      .where("expires_at", ">", ts(nowMs));
    const snap = await base.limit(CONSTANTS.TILE_RESULT_LIMIT + 1).get();
    const docs = snap.docs.map((d) => d.data()).filter((doc) => lifecycle.isActive(doc, nowMs));
    const truncated = docs.length > CONSTANTS.TILE_RESULT_LIMIT;
    // β1.05（P4 K-1）: 新しい公開を受け付けているか。地図 page の案内だけに使う。env を読むだけで Firestore は読まない。
    // 個々の掲載や利用者には関係しない値なので、tile と同じ CDN cache（s-maxage=60）に載せてよい
    const result = {
      z: tile.z, x: tile.x, y: tile.y,
      truncated,
      publishing: readEnv(env).publishEnabled ? "open" : "closed",
      plans: docs.slice(0, CONSTANTS.TILE_RESULT_LIMIT).map((doc) => publicView(doc, false))
    };
    // 決定 185（β1.06）: 公開を受け付けている日に、その日（UTC の区切り＝日本時間 9:00）の件数が上限に達していれば
    // publish_limit_reached: true を足す（地図の案内だけに使う。新しい request・定期の通信は増やさない）。上限 0
    // （QR_MAP_DAILY_PUBLISH_LIMIT=0 の補助の停止）は「上限に達した」とは案内しない。読めなくても tile は返す
    const cfg = readEnv(env);
    if (result.publishing === "open" && cfg.dailyPublishLimit > 0) {
      try {
        const counterSnap = await counters.doc(dayKey(nowMs)).get();
        const count = counterSnap.exists ? counterSnap.data().count || 0 : 0;
        if (count >= cfg.dailyPublishLimit) result.publish_limit_reached = true;
      } catch (_) { /* 案内のためだけの値 */ }
    }
    if (truncated) {
      // 件数だけは集計 query で返す（document は読まない）。cluster 表示用
      const agg = await base.count().get();
      result.count = agg.data().count;
    } else {
      result.count = result.plans.length;
    }
    return result;
  }

  // 運営による掲載停止（HTTP には出さない。運用 script / test から呼ぶ）
  //   12-b（案 C・正式採用（Human 2026-12-12 10:26 PI-4））: 停止のくり返しや取り下げ後の停止で、削除を遅らせない
  //   - removed をもう一度停止: 何も書かない（changed: false）
  //   - unpublished（利用者が取り下げ済み）の停止: state = removed。delete_after = min(今の値, now + 30 日)、state_changed_at は書かない
  //   書く値の判定は lifecycle.operatorRemovalPatch（dry-run の previewRemoveByOperator と同じ）。
  //   J-14（決定 183）: expectVersion（dry-run で読んだ document の更新時刻）を渡すと、transaction の中で読んだ document が
  //   それと違えば書かずに STATE_CHANGED（409）。渡さなければ今までと同じ。
  async function removeByOperator({ planId, nowMs, expectVersion }) {
    const ref = plans.doc(planId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw NOT_FOUND();
      if (expectVersion !== undefined && versionOf(snap) !== expectVersion) throw new QrMapError("STATE_CHANGED", 409);
      const doc = snap.data();
      if (doc.state === "removed") return { plan_id: planId, state: "removed", changed: false };
      const now = currentMs(nowMs);
      const patch = lifecycle.operatorRemovalPatch(doc, now);
      // 期限切れ・取り下げ済みでは保存を延ばさない。state_changed_at を今にすると、cleanup が導く時刻（+30 日）で
      // delete_after の min が効かなくなるので書かない（公開時・取り下げ時の値のまま）
      const update = { state: "removed" };
      if (patch.stateChangedAtMs !== null) update.state_changed_at = ts(patch.stateChangedAtMs);
      update.delete_after = ts(patch.deleteAfterMs);
      tx.update(ref, update);
      return { plan_id: planId, state: "removed", changed: true };
    });
  }

  // document の更新時刻（dry-run と実行の間に変わっていないかの確認用）。Firestore の updateTime が無ければ ""
  function versionOf(snap) {
    const t = snap && snap.updateTime;
    return t && typeof t.seconds === "number" ? t.seconds + "." + String(t.nanoseconds).padStart(9, "0") : "";
  }

  // removeByOperator の dry-run（J-14 決定 183。読むだけで、Firestore へ一切書かない）。
  // 運営者が実行前に確かめる 7 項目（ID・撮影日時・被写体・撮影地点・現在の掲載状態・停止後の状態・削除予定日）と、
  // 実行で書く値を返す。fragment・manage_token・idempotency は返さない。
  async function previewRemoveByOperator({ planId, nowMs }) {
    if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) throw NOT_FOUND();
    const snap = await plans.doc(planId).get();
    if (!snap.exists) throw NOT_FOUND();
    const doc = snap.data();
    const now = currentMs(nowMs);
    const ms = (v) => { const n = lifecycle.toMs(v); return Number.isFinite(n) ? n : null; };
    const wellFormed = lifecycle.STATES.includes(doc.state);
    const patch = wellFormed ? lifecycle.operatorRemovalPatch(doc, now) : null;
    const after = patch && patch.changed
      ? { ...doc, state: "removed", delete_after: patch.deleteAfterMs,
          state_changed_at: patch.stateChangedAtMs !== null ? patch.stateChangedAtMs : doc.state_changed_at }
      : doc;
    // cleanup は state から導く時刻と delete_after の両方を待つ（planCleanupVerdict）
    const derived = lifecycle.deletionEligibleAtMs(after);
    const deletable = Math.max(derived, lifecycle.toMs(after.delete_after));
    const display = doc.display && typeof doc.display === "object" ? doc.display : {};
    return {
      plan_id: planId,
      version: versionOf(snap),
      checked_at: now,
      well_formed: wellFormed && Number.isFinite(deletable),
      changed: patch ? patch.changed : false,
      before: {
        state: doc.state,
        active: lifecycle.isActive(doc, now),
        expired: lifecycle.isExpired(doc, now),
        published_at: ms(doc.published_at),
        state_changed_at: ms(doc.state_changed_at),
        expires_at: ms(doc.expires_at),
        delete_after: ms(doc.delete_after)
      },
      after: {
        state: wellFormed ? "removed" : doc.state,
        state_changed_at: ms(after.state_changed_at),
        delete_after: ms(after.delete_after),
        deletable_at: Number.isFinite(deletable) ? deletable : null
      },
      display: {
        t_d: display.t_d === undefined ? null : display.t_d,
        genre_label: display.genre_label === undefined ? null : display.genre_label,
        target_label: display.target_label === undefined ? null : display.target_label,
        sky_object_label: display.sky_object_label === undefined ? null : display.sky_object_label,
        lat: typeof display.lat === "number" ? display.lat : null,
        lon: typeof display.lon === "number" ? display.lon : null,
        location_precision: doc.location_precision === undefined ? null : doc.location_precision
      }
    };
  }

  // 物理削除（HD-G1-005 → G-5.1 HD-PLANNERQRMAP-044）。Vercel Cron（api/qr-map-cleanup.js）から 1 日 1 回。
  //   - bounded: collection ごとに最大 CONSTANTS.CLEANUP_BATCH_LIMIT 件（それ以上は more: true、次回へ）
  //   - query（delete_after <= now）の結果を信用せず、1 件ずつ lifecycle の判定を通す（active は消さない）
  //   - 壊れた document は消さずに数える（1 件の異常で全体を止めない・誤って消さない）
  //   - 読んだ後に更新された document は消さない（lastUpdateTime 前提条件。例: 詳細を開いて延長された）
  //   - idempotent: 何度実行しても、消えるのは削除可能なものだけ。途中で失敗しても次回の実行で続きを消す
  async function cleanupEligible({ nowMs = Date.now(), limit = CONSTANTS.CLEANUP_BATCH_LIMIT } = {}) {
    const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, CONSTANTS.CLEANUP_BATCH_LIMIT) : CONSTANTS.CLEANUP_BATCH_LIMIT;
    const report = {
      deleted: { plans: 0, idempotency: 0, counters: 0 },
      kept: 0, malformed: 0, conflicts: 0, more: false
    };
    // PI-1: lock は plan と一緒に消す（lock の保存期間が plan を超えない。QR23 X1）。flag が OFF の間は読まず、report の形も今のまま
    const lockCleanup = readEnv(env).payloadLockEnabled;
    if (lockCleanup) report.deleted.locks = 0;
    async function deleteLockOf(planId, planDoc) {
      const sha = planDoc && planDoc.snapshot ? planDoc.snapshot.payload_sha256 : null;
      if (typeof sha !== "string" || !issuer.HEX64_RE.test(sha)) return;
      const ref = locks().doc(payloadLock.lockDocId(sha));
      try {
        const removed = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          // 別の plan に書き換わった lock は消さない（X1-7）
          if (!snap.exists || snap.data().plan_id !== planId) return false;
          tx.delete(ref);
          return true;
        });
        if (removed) report.deleted.locks += 1;
      } catch (_) {
        report.conflicts += 1;   // 次回の cleanup では plan が無いので、この lock は残る。lock の plan が無ければ publish は新しく作る（害は無い）
      }
    }
    for (const [name, col, verdictOf] of [
      ["plans", plans, lifecycle.planCleanupVerdict],
      ["idempotency", idempotency, lifecycle.auxCleanupVerdict],
      ["counters", counters, lifecycle.auxCleanupVerdict]
    ]) {
      const snap = await col.where("delete_after", "<=", ts(nowMs)).orderBy("delete_after", "asc").limit(max).get();
      if (snap.size >= max) report.more = true;
      for (const d of snap.docs) {
        const verdict = verdictOf(d.data(), nowMs);
        if (verdict === "malformed") { report.malformed += 1; continue; }
        if (verdict !== "delete") { report.kept += 1; continue; }
        try {
          await d.ref.delete({ lastUpdateTime: d.updateTime });
          report.deleted[name] += 1;
        } catch (_) {
          report.conflicts += 1; // 読んだ後に更新された・既に消えた: 消さない（次回の判定に任せる）
          continue;
        }
        if (lockCleanup && name === "plans") await deleteLockOf(d.id, d.data());
      }
    }
    // X-3（BR-HD-7 承認）: 発行者の登録。受け付けの flag が OFF の間は読まず、report の形も今のまま
    if (readEnv(env).issuerRegisterEnabled) {
      report.deleted.registrations = 0;
      const snap = await registrations().where("delete_after", "<=", ts(nowMs)).orderBy("delete_after", "asc").limit(max).get();
      if (snap.size >= max) report.more = true;
      for (const d of snap.docs) {
        const verdict = lifecycle.auxCleanupVerdict(d.data(), nowMs);
        if (verdict === "malformed") { report.malformed += 1; continue; }
        if (verdict !== "delete") { report.kept += 1; continue; }
        // 掲載中の plan がある登録は残す（1 年の期限を、その掲載の間は延ばすのと同じ効果）
        const listed = await plans.where("issuer_registration_id", "==", d.id).where("state", "==", "published").limit(5).get();
        if (listed.docs.some((p) => lifecycle.isActive(p.data(), nowMs))) { report.kept += 1; continue; }
        try {
          await d.ref.delete({ lastUpdateTime: d.updateTime });
          report.deleted.registrations += 1;
        } catch (_) {
          report.conflicts += 1;
        }
      }
    }
    return report;
  }

  // G-2 の呼び方（collection ごとの削除件数）。中身は cleanupEligible と同じ安全な判定
  async function deleteEligible(options = {}) {
    return (await cleanupEligible(options)).deleted;
  }

  return { publish, unpublish, openDetail, getTile, removeByOperator, previewRemoveByOperator, cleanupEligible, deleteEligible,
           register, registerRelease, issuerUnpublish };
}

module.exports = { createStore, QrMapError, publicView, idempotencyDocId, dayKey };

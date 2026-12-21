// β1.06 b-24（Human 決定 239）：既存の掲載の試験の正常系に要る、掲載モードと試験用の鍵の準備（決定 239 で承認）。
// 本番の鍵ではない（試験用の固定値。秘密ではない）。鍵の拒否（鍵なし・不一致・設定の欠落・不正なモード）は
// tests/qr_map/unit/test_publish_key_239.mjs と tests/qr_map/emulator/test_publish_key_239_emulator.mjs が確かめる。
import { createHash } from "node:crypto";

export const TEST_PUBLISH_KEY = "wqs-b24-test-publish-key-not-a-secret-0001";
export const TEST_PUBLISH_KEY_SHA256 = createHash("sha256").update(TEST_PUBLISH_KEY, "utf8").digest("hex");
export const PUBLISH_KEY_HEADER = "x-sidekick-publish-key";
// 試験の要求に足す header（publish 以外の op には効かない）
export const PUBLISH_KEY_HEADERS = Object.freeze({ [PUBLISH_KEY_HEADER]: TEST_PUBLISH_KEY });

// 限定掲載（β1.06 の完成形）と試験用の鍵の SHA-256 を env に置く
export function setLimitedPublishForTest(env = process.env) {
  env.QR_MAP_PUBLISH_MODE = "limited";
  env.QR_MAP_PUBLISH_KEY_SHA256 = TEST_PUBLISH_KEY_SHA256;
  return env;
}

# プランナーQRマップ G-5.1: Production Safety Infrastructure

- 自作 AI-ID: AI-17211 ／ Human Decision: `HD-PLANNERQRMAP-044`（G5-HQ-10、実装承認）・`-035` / `-036`（専用 project・id 候補）・`-038`（WAF 初期値）・`-041`（公開の有効化は Production Gate 後）
- 日付: 2026-10-06 ／ branch: `qr-map/g5-1-production-safety`（`qr-map/g3-map-viewer` `1a88659` から）
- 状態: **Production 接続 0**（Firebase project は未作成、credential なし、deploy なし、Vercel 設定の変更なし）

目的は「Production へまだ一度もつながずに、将来 Production 設定を入れたときの安全装置を完成させる」こと。

## 1. 本番接続の positive allow（`api/_qr_map/firestore.js` `resolveConnection`）

production を返すのは、次が **すべて** 揃ったときだけ。1 つでも欠ければ `QrMapConfigError`（API は 503 `QR_MAP_UNAVAILABLE`）。

1. `VERCEL_ENV === "production"`（Preview / Development / Vercel 外では、credential が入っていても接続しない）
2. `QR_MAP_PRODUCTION_FIRESTORE === "enabled"`（本番接続そのものの明示 switch。公開の switch とは別）
3. `QR_MAP_FIREBASE_PROJECT_ID` が `CONSTANTS.PRODUCTION_PROJECT_IDS`（= `["sidekick-map-prod"]`）に含まれる
4. `QR_MAP_FIREBASE_SERVICE_ACCOUNT` の `project_id` が 3 と一致
5. emulator 設定（`FIRESTORE_EMULATOR_HOST` / `QR_MAP_REQUIRE_EMULATOR=1`）・`NODE_ENV=test`・`demo-` project が無い

従来の守り（`sidekick-6cfee` 拒否・emulator は `demo-` だけ・名前付き app `qr-map`）は維持。追加で、Vercel の `production` / `preview` に emulator 設定が紛れ込んだ場合も拒否し、local 確認用 Origin（`QR_MAP_DEV_ALLOWED_ORIGINS`）は Vercel の `production` / `preview` では常に無視する。

## 2. Local / Preview / Production

| | LOCAL / TEST | PREVIEW | PRODUCTION |
|---|---|---|---|
| 接続 | Emulator（`demo-sidekick-qr-map`） | **無し**（条件 1 で必ず 503） | 専用 project（`sidekick-map-prod`、未作成） |
| Vercel env | — | `QR_MAP_*` を登録しない（登録しても条件 1 で拒否） | `QR_MAP_FIREBASE_PROJECT_ID` / `QR_MAP_FIREBASE_SERVICE_ACCOUNT` / `QR_MAP_PRODUCTION_FIRESTORE=enabled` / `QR_MAP_PUBLISH_ENABLED`（初回は未設定）/ `QR_MAP_DAILY_PUBLISH_LIMIT` / `QR_MAP_CLEANUP_ENABLED`（初回は未設定）/ `CRON_SECRET`（既存） |
| 書き込み先 | Emulator だけ | 無し | Production Firestore だけ |

## 3. Circuit breaker（運用で即時に止める）

| switch（文字列の完全一致だけ ON） | 止まるもの | 止まらないもの |
|---|---|---|
| `QR_MAP_PUBLISH_ENABLED` ≠ `"true"` | 新しい公開（publish、503 `PUBLISH_DISABLED`） | Map の tile・詳細（open）と activity 更新・**取り消し（unpublish）**・既存 QR・既存 Viewer |
| `QR_MAP_VIEW_ENABLED` ≠ `"true"`（β1.06 決定 184。未設定も停止） | 地図の tile・詳細（open）・新しい公開（publish）。いずれも 503 `MAP_STOPPED`（no-store、Firestore に接続しない）。地図の page は全体停止の案内を出す | 取り消し（unpublish）・運営の掲載停止（CLI）・cleanup・既存 QR・既存 Viewer・Planner の撮影計画と QR 共有 |
| `QR_MAP_DAILY_PUBLISH_LIMIT`（既定 200） | その日の上限を超えた公開（503 `PUBLISH_LIMIT_REACHED`） | 同上 |
| `QR_MAP_CLEANUP_ENABLED` ≠ `"true"` | 物理削除（503 `CLEANUP_DISABLED`、何も読まない） | それ以外すべて |
| `QR_MAP_PRODUCTION_FIRESTORE` ≠ `"enabled"` | QR Map の API 全体（503） | 既存 QR・既存 Viewer（Firestore を見ない） |

取り消しは公開停止中でも動かす（利用者が掲載を消せる方を優先。G-2 から既存の挙動で、G-5.1 で test に固定）。

## 4. 物理削除（cleanup）

- Firestore TTL は使わない（billing = Blaze 必須。Spark で MVP を始めるため）。
- `api/qr-map-cleanup.js`（新 function、GET、Vercel Cron が `Authorization: Bearer <CRON_SECRET>` を付けて 1 日 1 回）→ `store.cleanupEligible()`。
- 判定（`lifecycle.planCleanupVerdict`）: active（published かつ now < expires_at）は delete_after が何であっても残す ／ 削除は「state から導いた削除可能時刻（期限切れ・取り消し・運営停止とも ＋ 30 日。期限切れの 30 日は案 C／暫定）」と「保存された delete_after」の両方が now 以前のときだけ ／ state 不明・時刻欠落 / 非 Timestamp は malformed として数えるだけ。
- bounded: collection ごとに最大 `CLEANUP_BATCH_LIMIT`（200）件、超えれば `more: true` で次回へ。limit 引数も 200 に丸める。
- 読んだ後に更新された document は消さない（`lastUpdateTime` 前提条件。例: 詳細を開いて期限が延びた）。
- idempotent: 再実行で消えるのは削除可能なものだけ。応答は件数だけ（plan_id・座標・fragment を返さない）。
- 補助 document（`qr_map_idempotency`・`qr_map_counters`）は delete_after 以降に削除。
- 旧仕様の文書（β1.05 より前：`qr-map-consent/1`・掲載 180 日）も同じ判定で扱う。migration はしない。本番に残る取り消し済みの 2 件に相当する文書は、cleanup を ON にした最初の Cron で消え（取り消し＋30 日をすでに過ぎている）、対象外は消えないことを、隔離の emulator で確かめた（決定 186 T-9、`tests/qr_map/emulator/test_legacy_cleanup_186_emulator.mjs`）。本番データは読んでいない。
- Map の可視性は従来どおり query 時の即時判定（`state == published AND expires_at > now`）。activity は詳細を明示的に開いたときだけ。期限は暦の 6 か月で、更新は R11（`docs/QR_MAP_SERVER_CORE.md` §7）。

## 5. Cron

`vercel.json` の `crons` に `{ "path": "/api/qr-map-cleanup", "schedule": "50 18 * * *" }`（UTC 18:50 = JST 03:50、既存の Activity cleanup 18:30 とずらす。Hobby の 1 日 1 回に収まる）。**deploy していない**。Production で `QR_MAP_CLEANUP_ENABLED` を入れるまで、Cron が呼ばれても 503 で何もしない。

Function 数: 既存 7 ＋ `qr-map` ＋ `qr-map-cleanup` = 9（Hobby の上限 12 以内）。cleanup を別 function にしたのは、Cron の path に query を使わない・POST 用 WAF rate limit（`-038`）の対象から外すため。

## 6. tests

- unit（`tests/qr_map/unit/test_production_safety.mjs`、15 件）: positive allow・Preview / Development / Vercel 外・明示 switch・許可外 project・credential 欠落 / 不一致・矛盾した組み合わせ・LOCAL / TEST の emulator・Origin・switch の完全一致・cleanup 判定（active / 猶予 / 取り消し / malformed）・Cron endpoint（405 / 503 / 401 / 200、接続不可は 503、内部 error の詳細を出さない）。`test_core_pure.mjs` の本番接続 case を新条件に更新。
- emulator（`tests/qr_map/emulator/test_store_emulator.mjs` に 5 件追加）: cleanup の境界と再実行・malformed の skip・上限と more・補助 document・circuit breaker（公開だけ止まる）・HTTP 経由の Cron endpoint live smoke。

## 7. やっていないこと

Production Firebase project の作成・credential・接続・書き込み・deploy・Vercel の設定 / plan / WAF / Cron の登録・DNS・billing・Privacy / Terms の反映。Planner の code は変更していない（G-4 凍結）。

## 8. 運営の掲載停止 CLI（J-14、Human 決定 183、β1.06）

- 状態: **本番で実行したことはない**。試験は Firestore Emulator だけ。本番で使うには別の Human GO が要る。`tools/qr_map/` は `.vercelignore` で配信から外れていて、`api/` からは読まない。
- 元は f1e1849（β1.04 Q4c）の CLI。書く値は f1e1849 の規則ではなく、今の正本の **12-b**（`lifecycle.operatorRemovalPatch`、`store.removeByOperator` と dry-run が同じ関数を使う）。
- 起動：Windows では `tools/qr_map/launcher/` の 2 つの `.cmd` をダブルクリック（番号と ID を入れるだけ。引数を覚えなくてよい）。
  - `qrmap_operator_TEST_emulator.cmd`：試験環境（この PC の Firestore Emulator。青い画面）。本番には接続しない。練習用の掲載を作る・一覧を見る操作がある。
  - `qrmap_operator_PRODUCTION.cmd`：本番（`sidekick-map-prod`。赤い画面）。`PRODUCTION` と打たないと始まらない。service account の JSON の場所と、操作ごとに project id の入力を求める。一覧・検索は出さない（ID を指定して 1 件ずつ）。
- 直接の呼び方（launcher の中身）:

```
node tools/qr_map/operator_remove.mjs --project <id> --plan <plan_id> [--apply] [--service-account <path>] [--emulator] [--log-dir <dir>]
node tools/qr_map/operator_menu.mjs --env test|production [--log-dir <dir>]
```

- 誤操作の防止（決定 183 の 2）:
  1. 一度に止められるのは 1 件だけ（`--plan` は 1 つ。2 つ以上は拒否）。
  2. 実行前に 7 項目を表示：ID・撮影日時・被写体・撮影地点・現在の掲載状態・停止後の状態・削除予定日（＋掲載期限・確認した時刻、接続先が本番か試験環境か）。
  3. `--apply` でも、表示の後に **ID の末尾 8 文字** を入力したときだけ書く（空・違う入力は書かずに中止、終了コード 2）。
  4. dry-run で読んだ document の更新時刻を渡し、実行の時点で変わっていれば書かずに中止（`STATE_CHANGED`、終了コード 3）。もう一度確認からやり直す。
  5. 「停止は元に戻せません」を表示する。
  6. 操作記録：`--log-dir`（無ければ環境変数 `QR_MAP_OPERATOR_LOG_DIR`、それも無ければ `<home>\SidekickQrMapOperatorLog`）の `qr_map_operator_log.jsonl` に 1 行ずつ追記（dry-run・中止・拒否・失敗も記録。座標・fragment・token は書かない）。
- dry-run（既定）は Firestore へ一切書かない（読むだけ）。操作記録の file だけを手元に書く。
- 表示は stderr（日本語）、結果は stdout の JSON（状態と時刻だけ。fragment・token・座標は出さない）。
- 本番へ接続する条件は `tools/qr_map/operator_connection.mjs`（f1e1849 のまま）：`--project sidekick-map-prod`、service account の `project_id` の一致、stdin の project id の入力の一致、emulator・demo・`NODE_ENV=test`・`VERCEL_ENV` の設定が無いこと。`sidekick-6cfee` は常に拒否。
- 書く値（12-b）:

| 実行前の state | 書くもの | 削除予定日（cleanup が消せる時刻） |
|---|---|---|
| published（active） | state = removed、state_changed_at = now、delete_after = now + 30 日 | 停止から 30 日 |
| published（期限切れ） | state = removed、delete_after = min(今の値, now + 30 日)。state_changed_at は書かない | 延びない |
| unpublished（取り下げ済み） | 同上 | 取り下げから 30 日のまま |
| removed（停止済み） | 何も書かない | 変わらない |
| 不明（形が壊れている） | CLI は書かずに拒否（`MALFORMED_PLAN`） | — |

- 試験：`tests/qr_map/unit/test_operator_connection.mjs`（f1e1849 のまま）、`tests/qr_map/emulator/test_operator_remove_j14.mjs`（J14-1〜8）。f1e1849 の元の emulator 試験は `tests/qr_map/reference_f1e1849/` に変えずに残している（通常の試験の対象外。12-b と決定 183 の承認の入力で食い違う）。

## 9. 地図全体の停止と復旧（決定 184）・上限到達の案内（決定 185 の地図側）（β1.06）

- 閲覧スイッチ `QR_MAP_VIEW_ENABLED`：文字列 `"true"` のときだけ地図を出す。未設定・それ以外は停止（fail-closed）。止まるのは `op=tile`・`op=open`・`op=publish`（いずれも 503 `{ "error": "MAP_STOPPED" }`、method の確認の直後、Firestore に接続する前）。
  止めないもの：`op=unpublish`（利用者の取り消し）、X-3 の op、運営の掲載停止 CLI（§8）、cleanup（§4）。停止中の閲覧は掲載期限を延ばさない（open が届かないため）。
- 全体停止の手順：Human が `QR_MAP_VIEW_ENABLED=false` と `QR_MAP_PUBLISH_ENABLED=false` の**両方**を設定する。publish は VIEW だけでも止まるが、PUBLISH も false にしておくことで、閲覧の再開（VIEW を true）が新規掲載の再開にならない。
- 復旧の手順：閲覧の再開は `QR_MAP_VIEW_ENABLED=true`。新規掲載の再開は、別の判断で `QR_MAP_PUBLISH_ENABLED=true`。
- CDN のキャッシュ：200 の tile は `s-maxage=60` なので、停止が全員に効くまで最大 60 秒かかる（その間に表示されるのは停止前の公開情報）。503 は `no-store` なので、復旧はすぐ効く。
- 地図の page（`assets/planner-map/planner-map.js`）：tile か open で 503 `MAP_STOPPED` を受けると、marker と詳細を消し、`map-core.js` の `MAP_STOPPED_NOTICE` を出す。以後その page では要求しない（再読み込みで再確認）。
- Planner 側（W-QP）は publish の 503 `MAP_STOPPED` を「地図全体の停止」として扱う必要がある（`PUBLISH_DISABLED` と別の応答）。
- 上限到達の案内（決定 185）：公開を受け付けている日（`publishing: "open"`）で `QR_MAP_DAILY_PUBLISH_LIMIT` が 1 以上のとき、tile は当日（UTC の区切り＝日本時間 9:00）の counter を読み、件数が上限以上なら `publish_limit_reached: true` を足す。地図の page はこれで `PUBLISH_LIMIT_NOTICE` を出す。新しい request・定期の通信は増やさない（tile の応答に載せるだけ。tile と同じく最大 60 秒のキャッシュ）。counter が読めなくても tile は返す。
  上限 0（補助の停止）の間は「上限に達した」とは案内しない（地図には何も出ない）。
- 案内の文言（`MAP_STOPPED_NOTICE`・`PUBLISH_LIMIT_NOTICE`）は Human の確認待ち。
- dev server（`tools/qr_map/dev_server.mjs`、emulator 専用）は、未設定なら `QR_MAP_VIEW_ENABLED=true` にする。本番・Preview の環境変数は Human が設定する（このリポジトリの変更では設定しない）。
- tests：`tests/qr_map/unit/test_view_switch_184.mjs`、`tests/qr_map/emulator/test_view_switch_184_emulator.mjs`、`tests/qr_map/unit/test_limit_notice_185.mjs`、`tests/qr_map/emulator/test_limit_notice_185_emulator.mjs`、`tests/qr_map/browser_184/test_planner_map_stopped_184.py`。

## 10. 掲載モードと掲載鍵（b-24、Human 決定 239、β1.06）

- 取り決め：`BETA106_B24_PUBLISH_KEY_CONTRACT_20261221_v1.md`（site ↔ Planner）。実装：`api/_qr_map/publish_gate.js`。
- `QR_MAP_PUBLISH_MODE`
  - 値は `closed`（掲載停止）・`limited`（限定掲載、鍵が要る）・`open`（一般掲載）の 3 つだけ。
  - 未設定・空・上以外の値（大文字・空白入りを含む）は掲載を断る（`503 PUBLISH_DISABLED`）。設定の欠落や不正な値で一般掲載にはならない。
  - β1.06 の公開形態は `limited`（決定 239 の 2：掲載できるのは Human 本人だけ。地図と Viewer は誰でも閲覧できる）。
  - `open` にするのは、法的レビューなどの条件を満たした後に、Human が別に承認したときだけ。コードの変更は要らない。
- `QR_MAP_PUBLISH_KEY_SHA256`
  - 掲載鍵の SHA-256（64 桁の 16 進）。鍵そのものは置かない。
  - 鍵の差し替えの間だけ、`,` で区切って 2 つまで並べてよい。
  - 未設定・空・形の不正な値が 1 つでもあれば、`limited` の掲載はすべて断る（`503 PUBLISH_DISABLED`、server の log に理由だけ出す）。
- 鍵の header は `X-Sidekick-Publish-Key`。鍵が無い・形が不正・一致しないときは `403 PUBLISH_KEY_REQUIRED`（どの場合も同じ code）。
  比較は一定時間で行い、Firestore に接続する前に断る。断った要求は掲載・冪等・日次の数を何も書かない。
- 今までの停止手段との関係：
  - 全体停止（`QR_MAP_VIEW_ENABLED`）が先に効く（`503 MAP_STOPPED`）。
  - 鍵が通った後も、新規掲載の停止（`QR_MAP_PUBLISH_ENABLED`）と日次の上限は今までどおり store が判定する。
  - tile の `publishing`（地図の「受け付けていない」の帯）は、今までどおり `QR_MAP_PUBLISH_ENABLED` だけで決まる。
  - 取り消し（unpublish）・詳細（open）・tile・運営の掲載停止 CLI・cleanup は、モードと鍵の設定に関係なく動く。
- 鍵の作り方と置き場所（Human の作業。このリポジトリの変更では設定しない）：
  - 鍵は Human 本人の PC にだけ置く。Git・配布物・公開の JavaScript・log・QR・URL に入れない。
  - 作り方の例（Human の PC で、出力を Planner の鍵の欄へ入れる）：`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
  - SHA-256 の求め方の例：`node -e "process.stdin.once('data',d=>console.log(require('crypto').createHash('sha256').update(d.toString().trim()).digest('hex')))"` に鍵を入力する。
  - Vercel の Production に `QR_MAP_PUBLISH_MODE=limited` と `QR_MAP_PUBLISH_KEY_SHA256=<SHA-256>` を置き、再デプロイする。本番の設定の変更は、別の承認による。
  - 鍵の差し替え：新しい鍵の SHA-256 を `,` で足して再デプロイ → Planner の鍵を新しいものに替える → 古い SHA-256 を外して再デプロイ。
  - 鍵が漏れたとき：その SHA-256 を外して再デプロイする（急ぐときは `QR_MAP_PUBLISH_MODE=closed`）。
- dev server（emulator 専用）は、未設定なら `QR_MAP_PUBLISH_MODE=open` で動く。`limited` を試すときは、試験用の鍵の SHA-256 と一緒に渡す。
- tests：`tests/qr_map/unit/test_publish_key_239.mjs`、`tests/qr_map/emulator/test_publish_key_239_emulator.mjs`。
  既存の掲載の試験は、正常系の準備として `tests/qr_map/support/publish_key_setup.mjs`（試験用の鍵。秘密ではない）を使う（決定 239 で承認）。

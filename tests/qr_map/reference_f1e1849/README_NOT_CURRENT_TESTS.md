# reference_f1e1849 — 現行の試験ではありません（研究・開発の参照資産）

- 中身：commit f1e1849 の運営停止 CLI の emulator 試験 `test_operator_remove.mjs` を、変えずに置いたもの。
- 現行の試験：`tests/qr_map/emulator/test_operator_remove_j14.mjs`（J-14、Human 決定 183 の 12-b 規則・承認の入力・操作記録）。
- この folder は通常の試験の対象外です（`package.json` の glob は `tests/qr_map/unit/*.mjs` と `tests/qr_map/emulator/*.mjs` だけ）。
  流すと 6 件が FAIL します。期待どおりの FAIL で、理由は次の 2 つです。
  - 承認の入力が無い。
  - 12-b との食い違いがある（推定）。
  現行の期待値として扱わないでください。
- Human 決定 191 PJ-05：研究・開発の資産として残します。削除しません。
  - 本番への push の対象と配布物には含めません。
  - 配布物については、`.vercelignore` の `tests/` で、すでに配信の対象外です。

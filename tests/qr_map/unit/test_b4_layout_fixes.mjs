// B-4 修正（Q-1・Q-3・QM-375-F1/F3・I1）の静的・純関数の試験。見た目そのものは browser で Human が確認する（REPORT.md）。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const css = readFileSync(new URL("../../../assets/planner-map/planner-map.css", import.meta.url), "utf8");
const js = readFileSync(new URL("../../../assets/planner-map/planner-map.js", import.meta.url), "utf8");
const Filter = createRequire(import.meta.url)("../../../assets/planner-map/discovery-filter.js");
const rule = (sel) => { const i = css.indexOf(sel + " {"); assert.ok(i >= 0, sel); return css.slice(i, css.indexOf("}", i)); };

test("Q-1: 通知と案内は地図の下端の overlay に入り、上端（絞り込み・拡大縮小）を使わない", () => {
  assert.match(js, /overlayBottom\.appendChild\(statusEl\)/);
  assert.match(js, /overlayBottom\.appendChild\(cueEl\)/);
  assert.match(js, /map\.getContainer\(\)\.appendChild\(overlayBottom\)/);
  assert.match(js, /L\.DomEvent\.disableClickPropagation\(overlayBottom\)/);
  assert.doesNotMatch(rule(".pm-status"), /top:|left:\s*50%|translateX/);
  assert.doesNotMatch(rule(".pm-cue"), /top:|left:\s*50%|translateX|position:\s*absolute/);
  assert.match(rule(".pm-overlay-bottom"), /bottom:\s*28px/);
});

test("QM-375-F1: スマートフォン幅では地図の最小の高さを残し、panel の上限を下げた", () => {
  const mobile = css.slice(css.indexOf("@media (max-width: 700px)"));
  assert.match(mobile, /#pm-map \{ min-height: 220px; \}/);
  assert.match(mobile, /\.pm-panel \{[^}]*max-height: 38vh;/);
  assert.doesNotMatch(mobile, /max-height: 52vh/);
});

test("QM-375-F3: 閉じるの bar と見出しはスクロールしても貼り付く", () => {
  assert.match(rule(".pm-panel-bar"), /position:\s*sticky;[^}]*top:\s*0/);
  assert.match(rule(".pm-panel-bar"), /height:\s*52px/);
  assert.match(css, /#pm-panel-body > \.pm-panel-title:not\(\.pm-visually-hidden\) \{ position: sticky; top: 52px;/);
});

test("Q-3: 絞り込みの変更で、開いている一覧を条件に合わせる（0 件なら閉じる・詳細は触らない）", () => {
  assert.match(js, /function syncGroupPanel\(\)/);
  assert.match(js, /if \(panelMode !== "list" \|\| !lastGroup\) return;/);
  assert.match(js, /if \(keep\.length === 0\) hidePanel\(\);\s*else showGroup\(keep, lastGroupAt\);/);
  // applyFilter が render の後で呼ぶ
  assert.ok(js.indexOf("syncGroupPanel();") > js.indexOf("render(shown);"));
  // 詳細・通知では panelMode が "detail"、閉じると null
  assert.match(js, /panelMode = "detail";\s*\n\s*panelBody\.textContent = "";\s*\n\s*panelBody\.appendChild\(el\("p", "pm-loading"/);
  assert.match(js, /lastGroup = null;\s*\n\s*panelMode = null;/);
});

test("Q-3: 一覧の 1 件ずつの判定は、配列での絞り込みと同じ結果（過去の計画・分類）", () => {
  const now = Date.UTC(2026, 10, 23, 0, 0, 0);
  const mk = (id, t, cat) => ({ plan_id: id, t_d: new Date(t).toISOString(), categories: [cat], genre: "x" });
  const plans = [mk("a", now + 86400000 * 3, "diamond"), mk("b", now - 86400000 * 3, "diamond"), mk("c", now + 86400000 * 3, "pearl")];
  const states = [Filter.defaultState(), { ...Filter.defaultState(), categories: ["pearl"] }, { ...Filter.defaultState(), period: "past" },
    { ...Filter.defaultState(), categories: [] }];
  for (const st of states) {
    const whole = Filter.filterPlans(plans, st, now).map((p) => p.plan_id);
    const each = plans.filter((p) => Filter.filterPlans([p], st, now).length > 0).map((p) => p.plan_id);
    assert.deepEqual(each, whole);
  }
  assert.deepEqual(plans.filter((p) => Filter.filterPlans([p], { ...Filter.defaultState(), categories: [] }, now).length > 0), []);
});

test("QM-375-I1: 詳細へ進む前のスクロール位置を覚え、一覧へ戻ったら復元する", () => {
  assert.match(js, /if \(panelMode === "list"\) lastGroupScroll = panelEl\.scrollTop;/);
  assert.match(js, /showGroup\(group, groupAt\);\s*\n\s*panelEl\.scrollTop = scroll;/);
  assert.doesNotMatch(js, /panelBody\.scrollTop = 0/);   // 効かない対象（scroll するのは panelEl）だった
});

test("GAP-FIX: panel の上の padding は 0、bar は負の上 margin を持たない（sticky の bar の上に隙間を作らない）", () => {
  // sticky の top は scroll 容器（panel）の padding の内側から数えるため、上の padding があると bar の上に隙間が残り、中身が見える
  assert.match(rule(".pm-panel"), /padding:\s*0 14px 20px;/);
  assert.match(rule(".pm-panel-bar"), /margin:\s*0 -14px 4px;/);
  assert.doesNotMatch(rule(".pm-panel-bar"), /margin:\s*-/);
  const mobile = css.slice(css.indexOf("@media (max-width: 700px)"));
  assert.doesNotMatch(mobile, /\.pm-panel \{[^}]*padding/);   // 幅の狭い画面で padding を戻さない
});

"""決定 184（③-a、β1.06）・決定 185（上限到達の案内）の地図の画面の browser test（T-7・T-10 の site 側）。

`node tools/qr_map/run_browser_tests.mjs tests/qr_map/browser_184` から起動する（Firestore Emulator ＋ dev server ＋ seed）。
API の停止そのもの（503 MAP_STOPPED）は unit・emulator の試験で本物の api/qr-map.js を通して確かめている。ここでは
地図の page が、その応答を受けたときに「停止中の案内」を出し、通信の失敗・新規停止の案内と区別すること、
停止を知った後に追加の要求をしないことを、API の応答を route で差し替えて確かめる。
地理院タイルは 1×1 PNG に差し替え、他の外部 host への要求は止めて数える（0 件であること）。
"""
from __future__ import annotations

import base64
import json
import os
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import sync_playwright

BASE = os.environ.get("PLANNER_MAP_BASE_URL", "")
MANIFEST_PATH = os.environ.get("PLANNER_MAP_SEED_MANIFEST", "")
ARTIFACTS = Path(os.environ.get("PLANNER_MAP_ARTIFACTS", "."))
if not BASE or not MANIFEST_PATH:
    raise RuntimeError("node tools/qr_map/run_browser_tests.mjs tests/qr_map/browser_184 から起動する")
assert re.match(r"^http://127\.0\.0\.1:\d+$", BASE), BASE

MANIFEST = json.loads(Path(MANIFEST_PATH).read_text(encoding="utf-8"))
VISIBLE = [p for p in MANIFEST["plans"] if p["category"] == "visible"]
FUJI = next(p for p in VISIBLE if p["key"] == "diamond-a")
SAPPORO = next(p for p in VISIBLE if p["key"] == "trails-sapporo")   # 付近に他の計画が無い 1 件（pin を選ぶと詳細を開く）
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
STOPPED = "プランナーQRマップは、いま一時的に停止しています。"


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        yield b
        b.close()


def new_page(browser, api_override=None):
    """api_override(op) が (status, body) を返したら、その op の応答を差し替える。None なら本物の dev server へ。"""
    rec = {"api": [], "blocked": []}
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    context.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!cyberjapandata\.gsi\.go\.jp).*"),
                  lambda route: (rec["blocked"].append(route.request.url), route.abort()))
    context.route("https://cyberjapandata.gsi.go.jp/**",
                  lambda route: route.fulfill(status=200, content_type="image/png", body=PNG_1X1))

    def api(route):
        q = {k: v[0] for k, v in parse_qs(urlparse(route.request.url).query).items()}
        op = q.get("op")
        rec["api"].append(op)
        hit = api_override(op) if api_override else None
        if hit is None:
            route.continue_()
        else:
            status, body = hit
            route.fulfill(status=status, content_type="application/json", body=json.dumps(body))

    context.route(re.compile(r"^http://127\.0\.0\.1:\d+/api/qr-map\?.*"), api)
    page = context.new_page()
    return context, page, rec


def settle(page, timeout=10_000):
    page.wait_for_timeout(350)
    page.wait_for_function(
        "() => { const s = document.getElementById('pm-status'); return s && s.dataset.kind !== 'loading'; }",
        timeout=timeout)
    page.wait_for_timeout(150)


def goto_fuji(page, plan=None):
    plan = plan or FUJI
    page.goto(BASE + "/planner-map#lat=%.5f&lon=%.5f&z=12" % (plan["lat"], plan["lon"]))
    page.wait_for_function("() => window.PlannerMap && window.PlannerMap.map")
    settle(page)


def status_of(page):
    return page.evaluate("() => { const s = document.getElementById('pm-status'); return { kind: s.dataset.kind, text: s.innerText, hidden: s.hidden, buttons: s.querySelectorAll('button').length }; }")


ERROR_RGB = "rgb(163, 36, 46)"   # planner-map.css の --pm-error（#a3242e）


def not_red(page, element_id):
    """Human 決定 191 PJ-04：上限到達・一時停止の案内は赤い error 表示にしない（文字色・枠の色が --pm-error でない）。"""
    c = page.evaluate("(id) => { const s = getComputedStyle(document.getElementById(id)); return [s.color, s.borderTopColor]; }", element_id)
    assert ERROR_RGB not in c, c


def markers(page):
    return page.locator(".leaflet-marker-icon").count()


def test_s1_map_stopped_shows_stopped_notice_and_no_more_requests(browser):
    context, page, rec = new_page(browser, lambda op: (503, {"error": "MAP_STOPPED"}) if op in ("tile", "open") else None)
    goto_fuji(page)
    st = status_of(page)
    assert st["kind"] == "stopped", st
    assert STOPPED in st["text"]
    assert "QRコードでの共有" in st["text"]
    assert "読み込めませんでした" not in st["text"]
    assert st["buttons"] == 0, "停止中は［再試行］を出さない（くり返し要求させない）"
    not_red(page, "pm-status")
    assert markers(page) == 0
    assert page.locator("#pm-closed").is_hidden(), "新規停止の帯とは別"
    n = len(rec["api"])
    assert n >= 1
    for z in (11, 13, 12):
        page.evaluate("(z) => window.PlannerMap.map.setZoom(z, {animate: false})", z)
        page.wait_for_timeout(500)
    page.evaluate("() => window.PlannerMap.map.panBy([300, 200], {animate: false})")
    page.wait_for_timeout(800)
    assert len(rec["api"]) == n, "停止を知った後は tile を取りに行かない（定期の通信もしない）: %r" % rec["api"]
    assert status_of(page)["kind"] == "stopped"
    page.screenshot(path=str(ARTIFACTS / "s1_map_stopped.png"))
    assert rec["blocked"] == []
    context.close()


def test_s2_other_503_is_a_failure_not_a_stop(browser):
    context, page, rec = new_page(browser, lambda op: (503, {"error": "QR_MAP_UNAVAILABLE"}) if op == "tile" else None)
    goto_fuji(page)
    st = status_of(page)
    assert st["kind"] == "error", st
    assert "読み込めませんでした" in st["text"]
    assert STOPPED not in st["text"]
    assert st["buttons"] == 1, "通信の失敗は［再試行］を出す（今までどおり）"
    assert ERROR_RGB in page.evaluate("() => getComputedStyle(document.getElementById('pm-status')).color"), "通信の失敗は今までどおり error の色（停止・上限と区別）"
    context.close()


def test_s3_open_stopped_after_tiles_loaded(browser):
    context, page, rec = new_page(browser, lambda op: (503, {"error": "MAP_STOPPED"}) if op == "open" else None)
    goto_fuji(page, SAPPORO)
    assert markers(page) == 1, "本物の dev server（閲覧 ON）から tile を読めている（1 件）"
    page.locator(".leaflet-marker-icon").first.click()
    page.wait_for_function("() => document.getElementById('pm-status').dataset.kind === 'stopped'", timeout=5000)
    assert STOPPED in status_of(page)["text"]
    assert markers(page) == 0
    assert page.locator("#pm-panel").is_hidden()
    context.close()


def test_s4_view_on_normal_map_unchanged(browser):
    context, page, rec = new_page(browser)
    goto_fuji(page)
    assert markers(page) > 0
    assert status_of(page)["kind"] != "stopped"
    assert "tile" in rec["api"]
    assert rec["blocked"] == []
    context.close()


LIMIT = "本日の掲載受付は上限に達しました。日本時間の午前9時以降に再度お試しください。"


def test_s5_limit_reached_band_without_extra_requests(browser):
    """決定 185：tile の応答に publish_limit_reached が付いた日は、帯に上限到達の文を出す。要求の数は案内なしのときと同じ。"""
    counts = {}
    for name, flag in (("normal", False), ("limit", True)):
        context = browser.new_context(viewport={"width": 1280, "height": 800})
        api = []
        context.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!cyberjapandata\.gsi\.go\.jp).*"), lambda route: route.abort())
        context.route("https://cyberjapandata.gsi.go.jp/**",
                      lambda route: route.fulfill(status=200, content_type="image/png", body=PNG_1X1))

        def tile(route, _request=None, flag=flag, api=api):   # Playwright は引数が 2 つ以上なら (route, request) を渡す
            api.append(route.request.url)
            res = route.fetch()
            body = res.json()
            body["publishing"] = "open"   # dev server の新規受付の設定に依らず、上限の帯だけを比べる
            if flag:
                body["publish_limit_reached"] = True
            route.fulfill(status=res.status, content_type="application/json", body=json.dumps(body))

        context.route(re.compile(r"^http://127\.0\.0\.1:\d+/api/qr-map\?op=tile.*"), tile)
        page = context.new_page()
        goto_fuji(page)
        band = page.locator("#pm-closed")
        if flag:
            assert band.is_visible()
            assert band.inner_text().startswith(LIMIT)
            assert "QRコードでの共有" in band.inner_text()
            assert page.evaluate("() => document.getElementById('pm-closed').dataset.kind") == "limit"
            not_red(page, "pm-closed")
            assert markers(page) > 0, "上限に達しても地図は見られる"
            st = status_of(page)
            assert st["kind"] not in ("error", "stopped"), st
            page.screenshot(path=str(ARTIFACTS / "s5_limit_band.png"))
        else:
            assert band.is_hidden(), page.evaluate("() => { const b = document.getElementById('pm-closed'); return [b.dataset.kind, b.innerText]; }")
        page.wait_for_timeout(1500)
        counts[name] = len(api)
        context.close()
    assert counts["limit"] == counts["normal"], "案内のための追加の要求・定期の通信が無い: %r" % counts

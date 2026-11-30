"""プランナーQRマップ（G-3 Map Viewer）の browser test（Firestore Emulator 上の実データ）。

`npm run test:qr-map:browser` から起動される（tools/qr_map/run_browser_tests.mjs が dev server ＋ seed を用意し、
PLANNER_MAP_BASE_URL / PLANNER_MAP_SEED_MANIFEST を渡す）。単独では走らせない（skip ではなく FAIL）。

地理院タイルは context.route で 1×1 PNG に差し替える（要求先が cyberjapandata.gsi.go.jp であることは数えて確かめる）。
それ以外の外部 host への要求は止めて記録し、0 件であることを確かめる。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import sync_playwright

BASE = os.environ.get("PLANNER_MAP_BASE_URL", "")
MANIFEST_PATH = os.environ.get("PLANNER_MAP_SEED_MANIFEST", "")
ARTIFACTS = Path(os.environ.get("PLANNER_MAP_ARTIFACTS", "."))
if not BASE or not MANIFEST_PATH:
    raise RuntimeError("npm run test:qr-map:browser から起動する（Emulator ＋ dev server が要る）")
assert re.match(r"^http://127\.0\.0\.1:\d+$", BASE), BASE

MANIFEST = json.loads(Path(MANIFEST_PATH).read_text(encoding="utf-8"))
PLANS = {p["key"]: p for p in MANIFEST["plans"]}
VISIBLE = [p for p in MANIFEST["plans"] if p["category"] == "visible"]
HIDDEN = [p for p in MANIFEST["plans"] if p["category"] != "visible"]
VIEWER_SHA256 = "21510d7adb140b22155797fcf303f4e5073c39ee2c1ac3d588783835b4bf8ecd"  # この branch の Viewer（Planner master c9b21d5c7 の share_viewer.html、QRマップの入口あり）。本番の配置ではない
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


class Recorder:
    def __init__(self) -> None:
        self.api: list[dict] = []
        self.gsi: list[str] = []
        self.blocked: list[str] = []
        self.tile_bodies: list[str] = []

    def ops(self, op: str) -> list[dict]:
        return [r for r in self.api if r["op"] == op]


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        yield b
        b.close()


def new_page(browser, width=1280, height=800):
    rec = Recorder()
    context = browser.new_context(viewport={"width": width, "height": height})

    def gsi(route):
        rec.gsi.append(route.request.url)
        route.fulfill(status=200, content_type="image/png", body=PNG_1X1)

    def external(route):
        url = route.request.url
        host = urlparse(url).hostname or ""
        if host in ("127.0.0.1",):
            route.continue_()
        else:
            rec.blocked.append(url)
            route.abort()

    context.route(re.compile(r"^https?://(?!127\.0\.0\.1)(?!cyberjapandata\.gsi\.go\.jp).*"), external)
    context.route("https://cyberjapandata.gsi.go.jp/**", gsi)

    def on_request(req):
        u = urlparse(req.url)
        if u.path == "/api/qr-map":
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            rec.api.append({"op": q.get("op"), "q": q, "method": req.method, "body": req.post_data})

    def on_response(res):
        u = urlparse(res.url)
        if u.path == "/api/qr-map" and "op=tile" in u.query and res.status == 200:
            rec.tile_bodies.append(res.text())

    context.on("request", on_request)
    context.on("response", on_response)
    page = context.new_page()
    return context, page, rec


def settle(page, timeout=10_000):
    """debounce（200 ms）→ tile 取得 → 描画が終わるまで待つ。"""
    page.wait_for_timeout(350)
    page.wait_for_function(
        "() => { const s = document.getElementById('pm-status'); return s && s.dataset.kind !== 'loading'; }",
        timeout=timeout)
    page.wait_for_timeout(100)


def goto_map(page):
    page.goto(BASE + "/planner-map")
    page.wait_for_function("() => window.PlannerMap && window.PlannerMap.map")
    settle(page)


def set_view(page, lat, lon, zoom):
    page.evaluate("([lat, lon, z]) => window.PlannerMap.map.setView([lat, lon], z, {animate: false})", [lat, lon, zoom])
    settle(page)


def marker_ids(page) -> list[list[str]]:
    return page.eval_on_selector_all(
        ".leaflet-marker-icon", "els => els.map(e => (e.dataset.planIds || '').split(',').filter(Boolean))")


def all_marker_plan_ids(page) -> set[str]:
    return {pid for group in marker_ids(page) for pid in group}


def marker_for(page, plan_id):
    return page.locator(f".leaflet-marker-icon[data-plan-ids*='{plan_id}']")


# ---------------------------------------------------------------------------------------------
def test_01_03_page_loads_with_attribution_and_local_leaflet(browser):
    context, page, rec = new_page(browser)
    scripts = []
    page.on("request", lambda r: scripts.append(r.url) if r.resource_type == "script" else None)
    goto_map(page)
    assert page.locator("h1").count() == 1
    assert "プランナーQRマップ" in page.locator("h1").inner_text()   # G-3.3: h1 = 製品名（eyebrow）＋ 何ができるか（headline）
    attribution = page.locator(".leaflet-control-attribution")
    assert "地理院タイル" in attribution.inner_text()
    assert attribution.locator("a[href='https://maps.gsi.go.jp/development/ichiran.html']").count() == 1
    assert scripts and all(urlparse(u).hostname == "127.0.0.1" for u in scripts), scripts
    assert any(u.endswith("/assets/vendor/leaflet-1.9.4/leaflet.js") for u in scripts)
    assert rec.gsi and all(urlparse(u).hostname == "cyberjapandata.gsi.go.jp" and "/xyz/pale/" in u for u in rec.gsi)
    assert rec.blocked == []
    context.close()


def test_04_06_bounded_tiles_level_choice_and_dedup(browser):
    context, page, rec = new_page(browser)
    goto_map(page)  # z6
    first = rec.ops("tile")
    assert first and len(first) <= 30 and {r["q"]["z"] for r in first} == {"6"}
    for zoom, level in ((8, "6"), (11, "6"), (13, "10"), (15, "10"), (17, "14")):
        before = len(rec.ops("tile"))
        set_view(page, 35.418, 138.87, zoom)
        new = rec.ops("tile")[before:]
        assert all(r["q"]["z"] == level for r in new), (zoom, new)
        assert len(new) <= 30
    # 同じ範囲へ戻っても同じ tile は取り直さない（client cache / 実行中の要求の共有）
    set_view(page, 35.418, 138.87, 13)
    set_view(page, 35.0116, 135.7681, 13)
    set_view(page, 35.418, 138.87, 13)
    keys = [(r["q"]["z"], r["q"]["x"], r["q"]["y"]) for r in rec.ops("tile")]
    assert len(keys) == len(set(keys)), "同じ tile を 2 回要求した"
    # page 表示・pan・zoom・tile・marker では open しない
    assert rec.ops("open") == []
    context.close()


def test_07_10_only_active_plans_appear(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    for p in VISIBLE:
        set_view(page, p["lat"], p["lon"], 13)
        assert p["plan_id"] in all_marker_plan_ids(page), p["key"]
    for p in HIDDEN:
        set_view(page, p["lat"], p["lon"], 13)
        assert p["plan_id"] not in all_marker_plan_ids(page), p["key"]
        assert all(p["plan_id"] not in body for body in rec.tile_bodies), p["key"]
    assert rec.ops("open") == []
    context.close()


def test_11_12_tile_responses_expose_no_fragment_or_owner_fields(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    set_view(page, 35.418, 138.87, 13)
    assert rec.tile_bodies
    # G-6（HD-6）: Map discovery の分類 categories を追加（識別子の配列だけ。fragment / token / owner は引き続き出さない）
    allowed = {"plan_id", "lat", "lon", "genre", "genre_label", "target_label", "sky_object_label", "t_d", "location_precision",
               "categories"}
    for body in rec.tile_bodies:
        data = json.loads(body)
        assert set(data) <= {"z", "x", "y", "truncated", "count", "plans"}
        for plan in data["plans"]:
            assert set(plan) <= allowed, set(plan) - allowed
        for word in ("fragment", "manage_token", "owner", "snapshot", "idempotency", "delete_after", "expires_at"):
            assert word not in body, word
        for p in MANIFEST["plans"]:
            assert p["fragment"] not in body
    context.close()


def test_13_17_18_explicit_open_returns_fragment_and_existing_viewer_url(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    pearl = PLANS["pearl"]
    set_view(page, pearl["lat"], pearl["lon"], 13)
    assert rec.ops("open") == []                       # marker を描いただけでは open しない
    marker_for(page, pearl["plan_id"]).click()
    page.wait_for_selector(".pm-detail")
    opens = rec.ops("open")
    assert len(opens) == 1 and opens[0]["method"] == "POST"
    assert json.loads(opens[0]["body"]) == {"plan_id": pearl["plan_id"]}
    link = page.locator(".pm-detail a.pm-view")
    assert link.get_attribute("href") == "/share#" + pearl["fragment"]
    assert link.get_attribute("rel") == "noopener noreferrer"
    assert "パール" in page.locator(".pm-detail").inner_text()
    # 「計画を見る」→ 既存 Viewer がそのまま開く
    with page.expect_popup() as popup_info:
        link.click()
    viewer = popup_info.value
    viewer.wait_for_selector("#status.ok", timeout=15_000)
    assert viewer.url.endswith("/share#" + pearl["fragment"])
    context.close()


def test_19_viewer_itself_unchanged(browser):
    context, page, rec = new_page(browser)
    res = page.request.get(BASE + "/share")
    body = res.body().replace(b"\r\n", b"\n")
    assert hashlib.sha256(body).hexdigest() == VIEWER_SHA256
    context.close()


def test_20_21_nearby_plans_stay_individually_selectable(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    sm = PLANS["sunmoon"]
    near_keys = ["sunmoon", "milkyway", "starscape", "trails-near-40m", "trails-near-280m"]
    expected = {PLANS[k]["plan_id"] for k in near_keys}
    set_view(page, sm["lat"], sm["lon"], 13)
    groups = [set(g) for g in marker_ids(page) if expected & set(g)]
    assert groups == [expected], groups                 # 近い 5 件は 1 つにまとまって見える
    group_marker = marker_for(page, sm["plan_id"])
    assert group_marker.get_attribute("data-count") == "5"
    group_marker.click()
    page.wait_for_selector(".pm-card-list")
    assert rec.ops("open") == []                         # 一覧を出すだけでは open しない
    items = page.locator(".pm-group-item")
    assert items.count() == 5
    listed = {items.nth(i).get_attribute("data-plan-id") for i in range(5)}
    assert listed == expected                            # grouping で identity は変わらない
    opened = []
    for i in range(5):
        if i > 0:
            group_marker.click()
            page.wait_for_selector(".pm-card-list")
        page.locator(".pm-group-item").nth(i).locator("button.pm-open").click()
        page.wait_for_selector(".pm-detail")
        opened.append(page.locator(".pm-detail").get_attribute("data-plan-id"))
    assert set(opened) == expected and len(rec.ops("open")) == 5
    # 最大まで拡大すると 40 m・280 m の計画は別の pin になる（表示上の grouping だけ）
    set_view(page, sm["lat"], sm["lon"], 18)
    same_point = {PLANS[k]["plan_id"] for k in ("sunmoon", "milkyway", "starscape")}
    groups18 = [set(g) for g in marker_ids(page) if expected & set(g)]
    assert same_point in groups18 and {PLANS["trails-near-40m"]["plan_id"]} in groups18
    context.close()


def test_22_empty_area(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    set_view(page, 30.0, 150.0, 9)
    assert page.locator("#pm-status").get_attribute("data-kind") == "empty"
    assert "まだ掲載がありません" in page.locator("#pm-status").inner_text()
    context.close()


def test_23_api_error_and_detail_unavailable(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    page.route("**/api/qr-map?op=tile*", lambda route: route.fulfill(status=500, body="{}"))
    set_view(page, 33.59, 130.40, 13)  # 未取得の範囲（福岡）
    status = page.locator("#pm-status")
    assert status.get_attribute("data-kind") == "error"
    assert status.locator("button.pm-retry").count() == 1
    page.unroute("**/api/qr-map?op=tile*")
    kyoto = PLANS["trails-kyoto"]
    set_view(page, kyoto["lat"], kyoto["lon"], 13)
    page.route("**/api/qr-map?op=open", lambda route: route.fulfill(status=404, content_type="application/json", body='{"error":"NOT_FOUND"}'))
    marker_for(page, kyoto["plan_id"]).click()
    page.wait_for_selector("text=この計画は表示できません")
    context.close()


def test_24_desktop_smoke(browser):
    context, page, rec = new_page(browser, 1280, 800)
    goto_map(page)
    set_view(page, 35.40, 138.75, 10)
    assert page.locator(".leaflet-marker-icon").count() >= 3
    page.screenshot(path=str(ARTIFACTS / "desktop_1280x800.png"))
    assert rec.blocked == []
    context.close()


def test_25_mobile_width_smoke(browser):
    context, page, rec = new_page(browser, 390, 844)
    goto_map(page)
    pearl = PLANS["pearl"]
    set_view(page, pearl["lat"], pearl["lon"], 13)
    marker_for(page, pearl["plan_id"]).click()
    page.wait_for_selector(".pm-detail")
    map_box = page.locator("#pm-map").bounding_box()
    panel_box = page.locator("#pm-panel").bounding_box()
    assert map_box["height"] > 200 and panel_box["y"] >= map_box["y"] + map_box["height"] - 1
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.screenshot(path=str(ARTIFACTS / "mobile_390x844.png"))
    context.close()


def test_26_no_external_hosts_besides_gsi(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    set_view(page, 35.418, 138.87, 13)
    assert rec.blocked == []          # Firebase / Google / CDN 等への要求は 0（API は 127.0.0.1 の dev server だけ）
    assert all(urlparse(BASE).hostname == "127.0.0.1" for _ in rec.api)
    context.close()


# ---- G-3.1 Visual / UX Polish ----------------------------------------------------------------
EXPECTED_SYMBOL = {"diamond_fuji": "sun", "pearl_fuji": "moon", "solar_lunar": "sunmoon",
                   "star_landscape": "star", "star_trails": "trails"}


def test_31_pins_groups_and_genre_symbols(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    set_view(page, 35.40, 138.75, 10)
    singles = page.locator(".leaflet-marker-icon:has(.pm-pin-single)")
    groups = page.locator(".leaflet-marker-icon:has(.pm-pin-group)")
    assert singles.count() >= 2 and groups.count() >= 2
    for i in range(singles.count()):
        m = singles.nth(i)
        pin = m.locator(".pm-pin-single")
        assert m.locator("svg path.pm-pin-shape").count() == 1          # pin の形（先端が撮影地点）
        assert m.get_attribute("data-count") == "1"
        genre = pin.get_attribute("data-genre")
        assert pin.get_attribute("data-symbol") == EXPECTED_SYMBOL[genre]  # Planner 正本 ☀ / ☾ に合わせた記号
        assert m.locator(".pm-sym").count() == 1
        assert m.get_attribute("role") == "button" and m.get_attribute("tabindex") == "0"
        assert "撮影計画:" in m.get_attribute("aria-label")              # 名前は文字でも出す（色・形だけにしない）
    for i in range(groups.count()):
        m = groups.nth(i)
        count = m.get_attribute("data-count")
        assert int(count) > 1
        # G-3.2: 複数も pin（同じ path）の中に件数。後ろにもう 1 本重ねて 1 件と区別する
        assert m.locator("svg text.pm-group-count").text_content() == count
        assert m.locator("svg path.pm-pin-shape:not(.pm-pin-stack)").count() == 1
        assert m.locator("svg path.pm-pin-stack").count() == 1
        assert m.locator(".pm-sym").count() == 0                          # ジャンル記号の代わりに数字
        assert f"{count}件の撮影計画" in m.get_attribute("aria-label")
    # 同じ family: 前の pin の形（path）は 1 件と同じ
    single_d = singles.nth(0).locator("svg path.pm-pin-shape").get_attribute("d")
    group_d = groups.nth(0).locator("svg path.pm-pin-shape:not(.pm-pin-stack)").get_attribute("d")
    assert single_d == group_d
    assert rec.ops("open") == []
    context.close()


def test_32_selected_state_survives_pan_and_clears_on_close(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    pearl = PLANS["pearl"]
    set_view(page, pearl["lat"], pearl["lon"], 12)
    marker_for(page, pearl["plan_id"]).click()
    page.wait_for_selector(".pm-detail")
    selected = page.locator(".leaflet-marker-icon.pm-selected")
    assert selected.count() == 1 and pearl["plan_id"] in selected.get_attribute("data-plan-ids")
    assert selected.get_attribute("aria-pressed") == "true"
    others = page.locator(".leaflet-marker-icon:not(.pm-selected)")
    assert all(others.nth(i).get_attribute("data-selected") != "true" for i in range(others.count()))
    opens = len(rec.ops("open"))
    page.evaluate("() => window.PlannerMap.map.panBy([40, 30], {animate: false})")
    settle(page)
    assert marker_for(page, pearl["plan_id"]).get_attribute("data-selected") == "true"   # 再描画しても保つ
    assert len(rec.ops("open")) == opens                                                # pan では open しない
    page.locator("#pm-panel-close").click()
    page.wait_for_timeout(300)
    assert page.locator(".leaflet-marker-icon.pm-selected").count() == 0
    context.close()


def test_33_group_cards_back_and_keyboard(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    sm = PLANS["sunmoon"]
    set_view(page, sm["lat"], sm["lon"], 13)
    group = marker_for(page, sm["plan_id"])
    group.click()
    page.wait_for_selector(".pm-card-list")
    assert page.locator(".pm-card-list .pm-card").count() == 5
    assert group.get_attribute("data-selected") == "true"
    for i in range(5):
        card = page.locator(".pm-card-list .pm-card").nth(i)
        assert card.locator(".pm-card-genre-label").inner_text()
        assert card.locator(".pm-card-date").inner_text()
    assert rec.ops("open") == []
    page.locator(".pm-group-item button.pm-open").nth(2).click()
    page.wait_for_selector(".pm-detail")
    assert len(rec.ops("open")) == 1
    page.locator("button.pm-back").click()                       # 一覧へ戻る（open しない）
    page.wait_for_selector(".pm-card-list")
    assert len(rec.ops("open")) == 1
    # keyboard: 1 件の pin に focus して Enter で開く
    kyoto = PLANS["trails-kyoto"]
    set_view(page, kyoto["lat"], kyoto["lon"], 13)
    marker_for(page, kyoto["plan_id"]).focus()
    page.keyboard.press("Enter")
    page.wait_for_function(f"() => document.querySelector('.pm-detail[data-plan-id=\"{kyoto['plan_id']}\"]')")
    assert len(rec.ops("open")) == 2
    context.close()


def test_34_mobile_selected_point_stays_visible_and_tappable(browser):
    context, page, rec = new_page(browser, 375, 812)
    goto_map(page)
    sm = PLANS["sunmoon"]
    set_view(page, sm["lat"], sm["lon"], 13)
    group = marker_for(page, sm["plan_id"])
    box = group.bounding_box()
    assert box["width"] >= 44 and box["height"] >= 44                       # 指で選べる大きさ
    group.click()
    page.wait_for_selector(".pm-card-list")
    settle(page)
    sel = page.locator(".leaflet-marker-icon.pm-selected")
    assert sel.count() == 1
    mb = page.locator("#pm-map").bounding_box()
    sb = sel.bounding_box()
    assert mb["y"] <= sb["y"] and sb["y"] + sb["height"] <= mb["y"] + mb["height"] + 1   # 選んだ地点が地図の見える範囲にある
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.screenshot(path=str(ARTIFACTS / "mobile_group_selected.png"))
    assert rec.ops("open") == []
    context.close()


# ---- G-3.2 First Impression / Cluster Pin Polish ----------------------------------------------
def tip_offset(page, marker, lat, lon):
    """pin の先端（marker の下端中央付近）と、地点の画面座標とのずれ（px）。"""
    pt = page.evaluate("([a, b]) => { const p = window.PlannerMap.map.latLngToContainerPoint([a, b]);"
                       " const r = document.getElementById('pm-map').getBoundingClientRect();"
                       " return [p.x + r.left, p.y + r.top]; }", [lat, lon])
    svg_box = marker.locator("svg").bounding_box()
    return pt, svg_box


def test_41_pin_tips_point_at_the_location(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    pearl = PLANS["pearl"]
    set_view(page, pearl["lat"], pearl["lon"], 13)
    (px, py), box = tip_offset(page, marker_for(page, pearl["plan_id"]), pearl["lat"], pearl["lon"])
    # 1 件: svg（40×52）の先端 = (20, 50.5)
    assert abs(box["x"] + 20 - px) <= 2 and abs(box["y"] + 50.5 - py) <= 2
    sm = PLANS["sunmoon"]
    set_view(page, sm["lat"], sm["lon"], 18)
    group = marker_for(page, sm["plan_id"])
    assert int(group.get_attribute("data-count")) == 3                    # 同じ地点の 3 件
    (px, py), box = tip_offset(page, group, sm["lat"], sm["lon"])
    # 複数: svg（48×56）の前の pin の先端 = (20, 4 + 50.5)
    assert abs(box["x"] + 20 - px) <= 2 and abs(box["y"] + 54.5 - py) <= 2
    context.close()


@pytest.mark.parametrize("size", [(1280, 800), (1920, 1080), (375, 812)])
def test_42_initial_view_shows_real_plans_without_wide_warning(browser, size):
    context, page, rec = new_page(browser, *size)
    page.goto(BASE + "/planner-map")
    page.wait_for_function("() => window.PlannerMap && window.PlannerMap.map")
    settle(page)
    tiles = rec.ops("tile")
    assert tiles and len(tiles) <= 30 and {r["q"]["z"] for r in tiles} == {"6"}     # 対応している段（6）だけ
    status = page.locator("#pm-status")
    assert status.get_attribute("data-kind") not in ("hint", "error", "empty")      # 「拡大してください」から始まらない
    ids = all_marker_plan_ids(page)
    seeded = {p["plan_id"] for p in VISIBLE}
    assert ids and ids <= seeded                                                     # 実際に seed した PublicPlan
    mb = page.locator("#pm-map").bounding_box()
    shown = 0
    for m in page.locator(".leaflet-marker-icon").all():
        b = m.bounding_box()
        if b and mb["x"] <= b["x"] + b["width"] / 2 <= mb["x"] + mb["width"] and mb["y"] <= b["y"] + b["height"] <= mb["y"] + mb["height"]:
            shown += 1
    assert shown >= 1                                                                # 画面の中に見えている
    assert page.locator(".leaflet-marker-icon:has(.pm-pin-group)").count() >= 1     # 複数の pin も最初から見える
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    assert rec.ops("open") == []
    context.close()


def test_43_manual_zoom_out_shows_guidance_safely(browser):
    context, page, rec = new_page(browser, 1920, 1080)
    goto_map(page)
    before = len(rec.ops("tile"))
    set_view(page, 37.5, 137.8, 5)
    status = page.locator("#pm-status")
    assert status.get_attribute("data-kind") == "hint"
    assert "もう少し地図を拡大すると、撮影計画を表示できます。" in status.inner_text()
    assert page.locator(".leaflet-marker-icon").count() == 0
    assert len(rec.ops("tile")) == before                                            # 取りに行かない
    set_view(page, 37.5, 137.8, 6)                                                   # 大きな画面の日本全体 = 上限超え
    assert status.get_attribute("data-kind") == "hint"
    assert "もう少し地図を拡大すると" in status.inner_text()
    assert all(r["q"]["z"] == "6" for r in rec.ops("tile")) and len(rec.ops("tile")) - before <= 30
    assert rec.ops("open") == []
    context.close()


def test_44_group_pin_keyboard_selects_list_without_open(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    sm = PLANS["sunmoon"]
    set_view(page, sm["lat"], sm["lon"], 13)
    group = marker_for(page, sm["plan_id"])
    group.focus()
    page.keyboard.press("Enter")
    page.wait_for_selector(".pm-card-list")
    assert group.get_attribute("data-selected") == "true"
    assert group.get_attribute("aria-pressed") == "true"
    assert rec.ops("open") == []
    context.close()


# ---- G-3.3 First Visit UX / Introduction ------------------------------------------------------
HEADLINE = "みんなの撮影計画から、次に撮りたい場所を探そう。"


def test_51_intro_structure_and_reading_order(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    h1 = page.locator("h1")
    assert h1.count() == 1
    assert page.locator("h1 .pm-intro-eyebrow").inner_text() == "プランナーQRマップ"
    assert page.locator("h1 .pm-intro-headline").inner_text().replace("\n", "") == HEADLINE
    legend = page.locator(".pm-intro-legend li")
    assert legend.count() == 2
    # 文の span だけを読む（装飾の pin の SVG 内の数字は aria-hidden で読み上げないので含めない）
    text_of = lambda li: li.locator("> span:not(.pm-legend)").inner_text().replace("\n", "")
    assert text_of(legend.nth(0)) == "ピンを選ぶと、撮影日時・被写体・撮影計画を見ることができます。"
    assert text_of(legend.nth(1)) == "数字のピンは、この付近にある計画の数です。"
    assert page.locator(".pm-intro-legend .pm-legend[aria-hidden='true']").count() == 2   # 装飾の pin は読み上げない
    assert page.locator("#pm-cue").get_attribute("aria-hidden") == "true"                # cue は intro と重複するので読み上げない
    # headline は製品名より大きい（何ができるかを最も強く）
    sizes = page.evaluate("() => ['.pm-intro-eyebrow', '.pm-intro-headline'].map(s => parseFloat(getComputedStyle(document.querySelector(s)).fontSize))")
    assert sizes[1] > sizes[0] * 1.4
    # 見出し階層: h1 の次は panel の h2（飛ばさない）
    assert page.locator("h3, h4, h5, h6").count() == 0
    context.close()


@pytest.mark.parametrize("size,max_intro", [((1280, 800), 110), ((1920, 1080), 110), ((375, 812), 170)])
def test_52_intro_and_map_visible_together_on_first_view(browser, size, max_intro):
    context, page, rec = new_page(browser, *size)
    page.goto(BASE + "/planner-map")
    page.wait_for_function("() => window.PlannerMap && window.PlannerMap.map")
    settle(page)
    intro = page.locator(".pm-intro").bounding_box()
    headline = page.locator(".pm-intro-headline").bounding_box()
    mp = page.locator("#pm-map").bounding_box()
    assert intro["height"] <= max_intro                                         # 説明が地図を奪いすぎない
    assert headline["y"] >= 0 and headline["y"] + headline["height"] <= size[1]  # 開いた瞬間に main message が見える
    assert mp["y"] <= max_intro and mp["height"] >= size[1] * 0.6              # 地図が早い位置から大きく見える
    assert page.locator(".leaflet-marker-icon").count() >= 1                     # pin も同時に見える
    cue = page.locator("#pm-cue")
    assert cue.is_visible()
    cb = cue.bounding_box()
    assert mp["y"] <= cb["y"] and cb["y"] + cb["height"] <= mp["y"] + mp["height"]
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    assert rec.ops("open") == []
    context.close()


def test_53_cue_never_blocks_and_disappears_after_first_selection(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    cue = page.locator("#pm-cue")
    assert cue.is_visible()
    cb = cue.bounding_box()
    # cue の上で押しても cue ではなく地図に届く（操作を妨げない）
    hit = page.evaluate("([x, y]) => { const e = document.elementFromPoint(x, y); return !!(e && e.closest('#pm-map')) && !e.closest('#pm-cue'); }",
                        [cb["x"] + cb["width"] / 2, cb["y"] + cb["height"] / 2])
    assert hit
    page.evaluate("() => window.PlannerMap.map.panBy([30, 20], {animate: false})")
    settle(page)
    assert cue.is_visible()                                                     # pan だけでは消えない
    page.locator(".leaflet-marker-icon:has(.pm-pin-group)").first.click()        # 最初の選択（複数 pin）
    page.wait_for_selector(".pm-card-list")
    assert not cue.is_visible()
    assert rec.ops("open") == []                                                # cue も複数 pin も open しない
    page.locator("#pm-panel-close").click()
    page.wait_for_timeout(300)
    assert not cue.is_visible()                                                 # 一度選んだら、この page では出さない
    context.close()


# ---- HD-PLANNERQRMAPENTRY-001: hash の受け渡しと案内 ---------------------------------------------------
UNAVAILABLE_TITLE = "この計画は表示できません"
UNAVAILABLE_LINE = "掲載終了・期限切れ・撮影日が過去の可能性があります。"


def goto_hash(page, hash_text):
    page.goto(BASE + "/planner-map" + hash_text)
    page.wait_for_function("() => window.PlannerMap && window.PlannerMap.map")
    settle(page)


def map_view(page):
    return page.evaluate("() => { const m = window.PlannerMap.map, c = m.getCenter(); return [c.lat, c.lng, m.getZoom()]; }")


def plan_hash(plan, z=13):
    return f"#lat={plan['lat']}&lon={plan['lon']}&z={z}&plan={plan['plan_id']}"


def past_tile_route(page, plan_id):
    """tile の応答のうち、1 件の t_d だけを過去にする（seed は未来の計画なので）。"""
    def handler(route):
        res = route.fetch()
        data = res.json()
        for p in data["plans"]:
            if p["plan_id"] == plan_id:
                p["t_d"] = "2020-01-02T03:04:05Z"
        route.fulfill(response=res, body=json.dumps(data))
    page.route("**/api/qr-map?op=tile*", handler)


def test_61_hash_sets_the_view_and_invalid_values_use_the_initial_view(browser):
    context, page, rec = new_page(browser)
    goto_hash(page, "#lat=36.5&lon=139.25&z=11")
    assert map_view(page) == [36.5, 139.25, 11]
    goto_hash(page, "#lat=36.5&lon=139.25&z=99")   # goto は同じ document の hash 変更（hashchange）
    assert map_view(page)[2] == 18
    for bad in ("#lat=999&lon=139.25&z=11", "#lat=NaN&lon=139.25&z=11", "#lat=36.5&z=11"):
        context2, page2, _ = new_page(browser)
        goto_hash(page2, bad)
        assert map_view(page2)[2] == 8, bad        # INITIAL_VIEW
        assert page2.locator("#pm-panel").is_hidden(), bad
        context2.close()
    assert rec.ops("open") == []
    context.close()


def test_62_hashchange_moves_the_map_without_open(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    assert map_view(page)[2] == 8
    pearl = PLANS["pearl"]
    page.evaluate("h => { location.hash = h; }", plan_hash(pearl))
    settle(page)
    assert map_view(page)[2] == 13
    assert marker_for(page, pearl["plan_id"]).get_attribute("data-selected") == "true"
    page.evaluate("() => { location.hash = ''; }")
    settle(page)
    assert map_view(page)[2] == 8
    assert page.locator(".leaflet-marker-icon.pm-selected").count() == 0
    assert rec.ops("open") == []
    context.close()


def test_63_hash_plan_highlights_only_and_never_opens(browser):
    context, page, rec = new_page(browser)
    pearl = PLANS["pearl"]
    goto_hash(page, plan_hash(pearl))
    m = marker_for(page, pearl["plan_id"])
    assert m.get_attribute("data-selected") == "true"
    assert "pm-selected" in m.get_attribute("class")
    assert page.locator("#pm-panel").is_hidden()
    assert page.locator(".pm-detail").count() == 0
    # 再描画（pan）でも強調を保ち、open しない
    page.evaluate("() => window.PlannerMap.map.panBy([20, 10], {animate: false})")
    settle(page)
    assert marker_for(page, pearl["plan_id"]).get_attribute("data-selected") == "true"
    assert rec.ops("open") == []
    # 人が押したときだけ open
    marker_for(page, pearl["plan_id"]).click()
    page.wait_for_selector(".pm-detail")
    assert len(rec.ops("open")) == 1
    context.close()


def test_64_past_plan_shows_notice_and_button_only_then_shows_past(browser):
    context, page, rec = new_page(browser)
    kyoto = PLANS["trails-kyoto"]
    past_tile_route(page, kyoto["plan_id"])
    goto_hash(page, plan_hash(kyoto))
    assert page.locator(".pm-panel-title").inner_text() == "この計画の撮影日は過ぎています"
    button = page.locator("button.pm-plan-action")
    assert button.inner_text() == "過去も表示"
    assert marker_for(page, kyoto["plan_id"]).count() == 0       # 押すまで過去は出さない
    assert page.locator("#pm-past-notice").is_hidden()
    button.click()
    settle(page)
    assert marker_for(page, kyoto["plan_id"]).get_attribute("data-selected") == "true"
    assert page.locator("#pm-past-notice").is_visible()
    assert page.locator("#pm-panel").is_hidden()
    assert page.locator("input[name='pm-period'][value='past']").is_checked()
    assert rec.ops("open") == []
    context.close()


@pytest.mark.parametrize("key", ["expired-tokyo", "unpublished-nagoya", "removed-sendai"])
def test_65_expired_unpublished_removed_plan_shows_notice(browser, key):
    context, page, rec = new_page(browser)
    plan = PLANS[key]
    goto_hash(page, plan_hash(plan))
    assert page.locator(".pm-panel-title").inner_text() == UNAVAILABLE_TITLE
    assert page.locator(".pm-line").inner_text() == UNAVAILABLE_LINE
    assert page.locator("button.pm-plan-action").count() == 0
    assert rec.ops("open") == []
    context.close()


def test_66_unknown_plan_shows_notice_and_invalid_plan_shows_nothing(browser):
    context, page, rec = new_page(browser)
    goto_hash(page, "#lat=35.418&lon=138.87&z=13&plan=" + "0" * 32)
    assert page.locator(".pm-panel-title").inner_text() == UNAVAILABLE_TITLE
    assert page.locator(".leaflet-marker-icon").count() >= 1      # 地図の計画は通常どおり出る
    assert page.locator(".leaflet-marker-icon.pm-selected").count() == 0
    page.locator("#pm-panel-close").click()
    context2, page2, rec2 = new_page(browser)
    goto_hash(page2, "#lat=35.418&lon=138.87&z=13&plan=NOT-A-PLAN")
    assert page2.locator("#pm-panel").is_hidden()
    assert map_view(page2)[2] == 13
    assert rec.ops("open") == [] and rec2.ops("open") == []
    context2.close()
    context.close()


def test_67_plan_is_not_judged_until_the_tiles_are_read(browser):
    context, page, rec = new_page(browser, 1920, 1080)
    pearl = PLANS["pearl"]
    goto_hash(page, f"#lat={pearl['lat']}&lon={pearl['lon']}&z=5&plan={pearl['plan_id']}")   # 引きすぎて tile を取らない
    assert page.locator("#pm-panel").is_hidden()
    assert page.locator("#pm-status").get_attribute("data-kind") == "hint"
    set_view(page, pearl["lat"], pearl["lon"], 13)                                            # 拡大すると判定する
    assert marker_for(page, pearl["plan_id"]).get_attribute("data-selected") == "true"
    # 取得に失敗したときは「表示できません」と言わない
    context2, page2, _ = new_page(browser)
    page2.route("**/api/qr-map?op=tile*", lambda route: route.fulfill(status=500, body="{}"))
    goto_hash(page2, plan_hash(pearl))
    assert page2.locator("#pm-status").get_attribute("data-kind") == "error"
    assert page2.locator("#pm-panel").is_hidden()
    page2.unroute("**/api/qr-map?op=tile*")
    page2.locator("button.pm-retry").click()
    settle(page2)
    assert marker_for(page2, pearl["plan_id"]).get_attribute("data-selected") == "true"
    context2.close()
    assert rec.ops("open") == []
    context.close()


def test_68_filtered_out_plan_offers_reset(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    page.locator("#pm-filter-toggle").click()
    page.locator("input[type='checkbox'][value='other']").uncheck()
    page.locator("button.pm-filter-done").click()
    kyoto = PLANS["trails-kyoto"]                                # 星の軌跡 = 「その他」
    page.evaluate("h => { location.hash = h; }", plan_hash(kyoto))
    settle(page)
    assert page.locator(".pm-panel-title").inner_text() == "この計画は、いまの絞り込みでは表示されません"
    page.locator("button.pm-plan-action").click()
    settle(page)
    assert marker_for(page, kyoto["plan_id"]).get_attribute("data-selected") == "true"
    assert rec.ops("open") == []
    context.close()


def test_69_no_listings_at_all_shows_guidance(browser):
    context, page, rec = new_page(browser)
    def empty(route):
        q = parse_qs(urlparse(route.request.url).query)
        route.fulfill(status=200, content_type="application/json", body=json.dumps(
            {"z": int(q["z"][0]), "x": int(q["x"][0]), "y": int(q["y"][0]), "truncated": False, "count": 0, "plans": []}))
    page.route("**/api/qr-map?op=tile*", empty)
    goto_map(page)
    status = page.locator("#pm-status")
    assert status.get_attribute("data-kind") == "empty"
    assert "まだ掲載がありません" in status.inner_text()
    assert page.locator(".leaflet-marker-icon").count() == 0
    context.close()


def test_70_report_link_contains_only_the_plan_id(browser):
    context, page, rec = new_page(browser)
    pearl = PLANS["pearl"]
    goto_hash(page, plan_hash(pearl))
    assert page.locator("a.pm-report").count() == 0              # 詳細を開くまで出さない
    marker_for(page, pearl["plan_id"]).click()
    page.wait_for_selector(".pm-detail")
    link = page.locator(".pm-detail a.pm-report")
    assert link.inner_text() == "不適切な掲載を報告"
    href = link.get_attribute("href")
    u = urlparse(href)
    assert u.scheme == "mailto" and u.path == "murata@mbg.nifty.com"
    assert parse_qs(u.query) == {"subject": ["plan_id=" + pearl["plan_id"]], "body": ["plan_id=" + pearl["plan_id"]]}
    assert pearl["fragment"] not in href and str(pearl["lat"]) not in href
    assert rec.blocked == []
    context.close()


def test_71_title_has_no_dev_label_and_page_stays_noindex(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    assert "開発版" not in page.title()
    assert page.locator("meta[name='robots']").get_attribute("content") == "noindex, nofollow"
    assert page.locator("meta[name='referrer']").get_attribute("content") == "no-referrer"
    context.close()


def test_54_cue_hidden_when_no_pins_are_shown(browser):
    context, page, rec = new_page(browser)
    goto_map(page)
    set_view(page, 37.5, 137.8, 5)                                              # 引きすぎ（pin なし）
    assert not page.locator("#pm-cue").is_visible()
    set_view(page, 30.0, 150.0, 9)                                              # 計画の無い範囲
    assert not page.locator("#pm-cue").is_visible()
    set_view(page, 35.75, 138.6, 8)                                             # pin が戻れば cue も戻る（まだ選んでいない）
    assert page.locator("#pm-cue").is_visible()
    context.close()

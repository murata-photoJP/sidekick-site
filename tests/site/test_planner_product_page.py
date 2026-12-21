"""Sidekick Planner β1.00 製品ページ（/sidekick-planner, /en/sidekick-planner）と、
その配布導線（register-dl → dl-planner）の固定テスト。2026-09-20 新設
（Track planner-beta1-web-product-page、AI-10450）。

固定していること:

1. ページの基本（title / canonical / 相互 hreflang / h1 が 1 つ / OGP / CTA の URL）
2. 本文が canonical の事実と食い違わないこと（版・OS・提供期間・未署名・SHA-256 の表記）
3. Public Roadmap Concealment（HD-PLANNERBETA1GENERICSURFACE-009）:
   星景・天の川・将来ジャンルとしての「太陽・月」を製品ページに出さない。
   パールは「近日対応」の形でだけ出す。
4. 配布導線: 2026-09-20 の Distribution Unit（AI-10850）までは fail-closed（2 定数が空・.zip リンク 0）を
   固定していた。以後は「検証済みの versioned R2 object 1 つだけを指す」ことを固定する
   （test_dl_planner_points_at_the_verified_distribution_package）。
5. スクリーンショット画像が実在し、テンプレートが参照する path と一致すること。

リポジトリを読むだけで、何も書き込まない。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "build" / "site"))
import build_site as bs  # noqa: E402

JA_KEY = "sidekick-planner"
EN_KEY = "en/sidekick-planner"

# release_acceptance.json（record_version 4）の artifact_identity。ページ作成時に
# canonical の dist/rc13/Sidekick Planner/SidekickPlanner.exe で再計算して一致を確認した値。
RC13_EXE_SHA256 = "709afc4e8a7b3ecd0073fc3926566b570a8c0fc8519080231ba598f18c720af7"
PRODUCT_VERSION = "1.0.0-beta.7"   # β1.06 = build 1.0.0-beta.7+20261221T172218Z.gf44bd84（Human 決定 2026-12-22 02:18）。β1.05 = build 1.0.0-beta.6+20261216T004451Z.gf7132e1（Human 決定 108）。β1.04 = 1.0.0-beta.5 = RC28（2026-11-20 公開予定）。β1.03 = 1.0.0-beta.4 = 正式RC27（2026-10-27）。β1.02 = 1.0.0-beta.3 = RC15（自作 AI-16567）。β1.01 = 1.0.0-beta.2 / β1.00 = 1.0.0-beta.1 は history

# HD-PLANNERBETA1GENERICSURFACE-009: β1.00 の public surface に出さない語。
# β1.02（HD-PLANNERSHAREV2-034 / -037 で星景・風景が public、Human 指示 2026-10-02）: 星景・天の川・太陽・月・Milky Way・
# starscape は公開する機能の説明に使う。未公開のままの語だけを残す。
CONCEALED_TERMS = ("スキャン",)


@pytest.fixture(scope="module")
def rendered() -> dict[str, str]:
    return {
        JA_KEY: bs.render_all(JA_KEY)[Path("sidekick-planner.html")],
        EN_KEY: bs.render_all(EN_KEY)[Path("en", "sidekick-planner.html")],
    }


# ---------------------------------------------------------------------------
# 1. ページの基本
# ---------------------------------------------------------------------------

def test_registered_as_language_pair() -> None:
    assert JA_KEY in bs.PAGES and EN_KEY in bs.PAGES
    assert bs.PAGES[JA_KEY]["output"] == Path("sidekick-planner.html")
    assert bs.PAGES[EN_KEY]["output"] == Path("en", "sidekick-planner.html")
    assert bs.PAGES[JA_KEY]["context"]["en_redirect_url"] == "/en/sidekick-planner"
    assert bs.PAGES[JA_KEY]["context"]["enable_ogp"] is True
    assert bs.PAGES[EN_KEY]["context"]["enable_ogp"] is True


@pytest.mark.parametrize("key,canonical", [
    (JA_KEY, "https://www.sidekick-lab.com/sidekick-planner"),
    (EN_KEY, "https://www.sidekick-lab.com/en/sidekick-planner"),
])
def test_canonical_hreflang_h1_title(rendered: dict[str, str], key: str, canonical: str) -> None:
    html = rendered[key]
    assert f'<link rel="canonical" href="{canonical}">' in html
    assert '<link rel="alternate" hreflang="ja" href="https://www.sidekick-lab.com/sidekick-planner">' in html
    assert '<link rel="alternate" hreflang="en" href="https://www.sidekick-lab.com/en/sidekick-planner">' in html
    assert html.count("<h1") == 1, "1ページに h1 は 1 つ"
    assert "<title>Sidekick Planner" in html
    assert 'property="og:image" content="https://www.sidekick-lab.com/images/planner/planner-overview.jpg"' in html
    assert html.count("<html") == 1 and html.count("</html>") == 1


def test_ja_hero_copy_is_the_canonical_tagline(rendered: dict[str, str]) -> None:
    """中心コピー（beta_capability.PRODUCT_TAGLINE と同じ文言）が h1 にあること。"""
    html = rendered[JA_KEY]
    h1 = re.search(r"<h1>(.*?)</h1>", html, flags=re.S).group(1)
    assert "撮りたいイメージから" in h1 and "撮れる場所と日時を探す" in h1
    assert "Sidekick Planner" in h1


@pytest.mark.parametrize("key,href", [
    (JA_KEY, "/register-dl?product=planner&src=sidekick-planner"),
    (EN_KEY, "/register-dl?product=planner&src=sidekick-planner&lang=en"),
])
def test_cta_points_to_register_dl_with_planner_product(rendered: dict[str, str], key: str, href: str) -> None:
    html = rendered[key]
    assert html.count(f'href="{href}"') >= 2, "Hero と末尾 CTA の 2 箇所"
    assert "product=star" not in html


@pytest.mark.parametrize("key,terms,privacy", [
    (JA_KEY, "/planner-terms", "/privacy#planner"),
    (EN_KEY, "/en/planner-terms", "/en/privacy#planner"),
])
def test_legal_links_present(rendered: dict[str, str], key: str, terms: str, privacy: str) -> None:
    html = rendered[key]
    assert f'href="{terms}"' in html
    assert f'href="{privacy}"' in html


def test_internal_links_have_no_html_suffix(rendered: dict[str, str]) -> None:
    for key, html in rendered.items():
        hits = [h for h in re.findall(r'href="(/[^"#?]*)', html) if h.endswith(".html")]
        assert not hits, f"{key}: .html 付きの内部リンク {hits}"


# ---------------------------------------------------------------------------
# 2. canonical の事実との整合
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("key", [JA_KEY, EN_KEY])
def test_beta_facts(rendered: dict[str, str], key: str) -> None:
    html = rendered[key]
    assert PRODUCT_VERSION in html                    # 版
    assert "64-bit" in html                           # HD-OS-01
    assert "2027" in html and ("2027年3月31日" in html or "31 March 2027" in html)  # HD-LR-40 / HD-PLANNERBETAEXPIRYEXTENSION-001 / β1.05（Human 決定 106 ④・108）
    assert "SmartScreen" in html                      # HD-MC-13
    # 2026-09-20 Human Review（AI-11250）: SHA-256 はユーザー向け UI に出さない（内部検証には残す）
    assert "SHA-256" not in html.split("<main>", 1)[1]
    assert "2.4GB" in html or "2.4 GB" in html        # β1.06 の ZIP 2,412,020,500 B ≈ 2.4 GB（β1.05 の ZIP 2,411,994,126 B、Human 決定 108「配布サイズ：約2.4GB」）


def test_page_does_not_publish_a_download_url(rendered: dict[str, str]) -> None:
    """製品ページ自体に配布物への直リンクを置かない（配布は register-dl → dl-planner 経由）。"""
    for key, html in rendered.items():
        assert not re.search(r'https?://\S+\.zip', html), f"{key}: 配布 URL が製品ページにある"


# ---------------------------------------------------------------------------
# 3. Public Roadmap Concealment
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("key", [JA_KEY, EN_KEY])
def test_concealed_roadmap_terms_absent(rendered: dict[str, str], key: str) -> None:
    body = rendered[key].split("<main>", 1)[1].split("</main>", 1)[0]
    # HTML コメント・alt・caption も含めて本文全体を検査する
    for term in CONCEALED_TERMS:
        assert term not in body, f"{key}: 公開しない語 {term!r} が本文にある（HD-PLANNERBETA1GENERICSURFACE-009）"


def test_four_plan_types_are_described_as_beta_features(rendered: dict[str, str]) -> None:
    """β1.02: パールは「近日対応」ではなくβ機能。撮影計画 4 種（太陽 / パール / 星景 / 風景）を説明する。"""
    ja = rendered[JA_KEY]
    for term in ("パール（月 × 被写体）", "星景（地上の風景と星空の構図）", "風景（撮影地点から太陽・月を探す）", "天の川", "星の軌跡"):
        assert term in ja
    assert "近日対応" not in ja and "計算はまだ始められません" not in ja
    en = rendered[EN_KEY]
    for term in ("Pearl (moon × landmark)", "Starscape", "Landscape", "Milky Way", "Star trails"):
        assert term in en
    assert "coming soon" not in en and "cannot be started yet" not in en


@pytest.mark.parametrize("key", [JA_KEY, EN_KEY])
def test_beta_1_02_screens_and_mode_meanings(rendered: dict[str, str], key: str) -> None:
    """β1.02 Human Review（H-1 / H-3、2026-10-02）: 4 種の名前と意味の対応を導入に列挙し、
    星の軌跡［実在星］の新規画像を載せ、QR 共有の画像は QR＋プレビューの実画面（460×774）。"""
    html = rendered[key]
    assert html.count('src="/images/planner/star-trails-real.jpg" width="1440" height="900"') == 1
    assert 'src="/images/planner/qr-share.png" width="460" height="774"' in html
    if key == JA_KEY:
        for line in ("<strong>太陽</strong>（ダイヤモンド富士・太陽 × 被写体）", "<strong>パール</strong>（月 × 被写体）",
                     "<strong>星景</strong>（地上の風景と星空の構図）", "<strong>風景</strong>（撮影地点から太陽・月を探す）"):
            assert line in html
    else:
        for line in ("<strong>Sun</strong> (Diamond Fuji and sun × landmark)", "<strong>Pearl</strong> (moon × landmark)",
                     "<strong>Starscape</strong> (landscape and starry sky)", "<strong>Landscape</strong> (sun and moon from a shooting point)"):
            assert line in html
    assert "star-landscape-milky-way" not in html   # H-3: 天の川の screenshot は今回採用しない


# ---------------------------------------------------------------------------
# 4. 配布導線が fail-closed
# ---------------------------------------------------------------------------

def test_register_dl_maps_planner_to_dl_planner() -> None:
    source = (REPO_ROOT / "register-dl.html").read_text(encoding="utf-8")
    assert re.search(r"planner:\s*'/dl-planner'", source)
    assert re.search(r"planner:\s*'Sidekick_Planner'", source)
    assert re.search(r"planner:\s*'1\.0\.0-beta\.7'", source), "register-dl の PRODUCT_VERSIONS は release の product_version"
    assert "Sidekick Planner β1.06" in source
    assert (REPO_ROOT / "dl-planner.html").exists()


# β1.01 Release Unit（AI-13050、Human GO 2026-09-21）で確定した distribution package identity（RC14）。
# 正本は Planner 側 manifests/release/distribution_package_Sidekick_Planner_1.0.0-beta.2_c3faa92.identity.json。
# β1.00（Sidekick_Planner_1.0.0-beta.1_bea1697.zip / 93c27bf1…、AI-10850）は R2 に保存したまま配布導線から外した。
# β1.02 release candidate（自作 AI-16567）: RC15 の distribution package identity。正本は Planner 側
# manifests/release/distribution_package_Sidekick_Planner_1.0.0-beta.3_f07d84f.zip.identity.json。β1.01（RC14、a577b809…）は R2 に保存したまま導線から外す。
# β1.03 Web 候補（2026-10-27）: 正式RC27 の distribution package（Sidekick_Planner_1.0.0-beta.4_58f03e7.zip、64d44de4…、R2 upload・public 照合済み）。
# β1.02（RC15、340c2d93…）は R2 に保存したまま導線から外す。
# β1.04 Web 候補（2026-11-17）: RC28 の distribution package（Sidekick_Planner_1.0.0-beta.5_f4a3997.zip、1ac6e6a1…、R2 upload・public 全体 sha256 照合済み）。
# 正本は Planner 側 manifests/release/distribution_package_Sidekick_Planner_1.0.0-beta.5_f4a3997.identity.json（自作 c9b21d5c7）。β1.03（正式RC27、64d44de4…）は R2 に保存したまま導線から外す。
# β1.05 Web 候補（2026-12-16、Human 決定 108）: 正式 build の distribution package（Sidekick_Planner_1.0.0-beta.6_f7132e1.zip、
# 2,411,994,126 B、8e2317a0…）。R2 upload・public 照合は未実施（URL は反映前に upload 後の実 URL と照合して確定）。
# β1.04（RC28、1ac6e6a1…）は R2 に保存したまま導線から外す。
# β1.06 Web 候補（2026-12-22、Human 決定 2026-12-22 02:18）: 正式 build（master f44bd844e）の distribution package
# （Sidekick_Planner_1.0.0-beta.7_f44bd84.zip、2,412,020,500 B、2,702 entry、e19e7c49…）。2026-12-22 R2 upload・
# public URL から download した全体の sha256 照合済み（r2verify_beta106_20261222）。β1.05（8e2317a0…）は R2 に保存したまま導線から外す。
PLANNER_ZIP_URL = "https://pub-123781c638d64762ac2e397ce0e98259.r2.dev/Sidekick_Planner_1.0.0-beta.7_f44bd84.zip"
PLANNER_ZIP_SHA256 = "e19e7c499973e1a0abfe5a7c050d6f47804fac51ebe771103946293eee768215"


def test_dl_planner_points_at_the_verified_distribution_package() -> None:
    """配布開始後の形（2026-09-20 に意図的に更新。それまでは 2 定数が空の fail-closed を固定していた）:
    配布 URL は既存製品と同じ R2 bucket の versioned object 1 つだけ、ZIP hash は canonical record の値、
    準備中表示（fail-closed 経路）は残っていること。配布停止は 2 定数を空へ戻す。"""
    source = (REPO_ROOT / "dl-planner.html").read_text(encoding="utf-8")
    assert f"const PLANNER_DOWNLOAD_URL = '{PLANNER_ZIP_URL}';" in source
    assert f"const PLANNER_ZIP_SHA256 = '{PLANNER_ZIP_SHA256}';" in source
    zips = set(re.findall(r'https?://\S+?\.zip', source))
    assert zips == {PLANNER_ZIP_URL}, f"配布 URL は R2 の Planner object 1 つだけ: {zips}"
    assert "pub-123781c638d64762ac2e397ce0e98259.r2.dev" in PLANNER_ZIP_URL   # dl-star.html と同じ bucket
    assert "Sidekick_Planner_1.0.0-beta.7_f44bd84.zip" in source.split("setAttribute('download'")[1][:80]
    assert "Sidekick_Planner_1.0.0-beta.6_f7132e1.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert "8e2317a0da8dc667a36c431a67fec979e7c6c4cd6e7555e1042608e35a790e4e" not in source.split("const PLANNER_ZIP_SHA256")[1].split(";")[0]
    assert "未実施" not in source   # β1.05 の内部 comment「R2 upload・public 照合は未実施」を β1.06 で直した（BETA105_PUBLIC_RELEASE_RECORD §8）
    assert "Sidekick_Planner_1.0.0-beta.5_f4a3997.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert "Sidekick_Planner_1.0.0-beta.4_58f03e7.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert "Sidekick_Planner_1.0.0-beta.3_f07d84f.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert "Sidekick_Planner_1.0.0-beta.2_c3faa92.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert "Sidekick_Planner_1.0.0-beta.1_bea1697.zip" not in source.split("const PLANNER_DOWNLOAD_URL")[1].split(";")[0]
    assert 'id="pending-state"' in source and "配布は準備中" in source          # fail-closed 経路は残す
    assert source.count("<h1") == 1


def test_dl_planner_discloses_unsigned_build_per_hd_mc_13() -> None:
    """HD-MC-13 の disclosure（未署名・SmartScreen・証明書取得手続き中・公式配布元・security 無効化を案内しない）は維持。
    2026-09-20 Human Review（AI-11250）: SHA-256 の値と照合の案内は **ユーザー向け UI から外す**
    （dl-star 等の既存 DL ページと同じ）。hash は内部 gate（JS 定数）と canonical record にだけ残す。"""
    source = (REPO_ROOT / "dl-planner.html").read_text(encoding="utf-8")
    body = source.split("<body>", 1)[1].split("<script>", 1)[0]
    assert "SHA-256" not in body and "照合" not in body
    assert RC13_EXE_SHA256 not in body
    assert "SmartScreen" in body
    assert "署名されていません" in body
    assert "取得手続き中" in body
    assert "sidekick-lab.com" in body                          # 公式配布元
    assert "無効にする必要はありません" in body                 # security の無効化を案内しない
    assert 'href="/planner-terms"' in body and 'href="/privacy#planner"' in body
    # 既存製品と同じ方針（DL ページに hash を出さない）
    for name in ("dl-star.html", "dl-portrait.html", "dl-sky.html", "dl-ai.html"):
        assert "SHA-256" not in (REPO_ROOT / name).read_text(encoding="utf-8")


def test_dl_planner_redirects_unauthorized_to_its_own_product() -> None:
    source = (REPO_ROOT / "dl-planner.html").read_text(encoding="utf-8")
    match = re.search(r"location\.replace\('(/register-dl[^']*)'\)", source)
    assert match and "product=planner" in match.group(1)


def test_add_contact_and_tools_know_the_planner_key() -> None:
    add_contact = (REPO_ROOT / "api" / "add-contact.js").read_text(encoding="utf-8")
    assert re.search(r"planner:\s*'PLANNER'", add_contact)
    assert "'Sidekick_Planner':  'planner'" in add_contact or "'Sidekick_Planner': 'planner'" in add_contact
    attrs = (REPO_ROOT / "tools" / "create_brevo_attributes.py").read_text(encoding="utf-8")
    assert '"HAS_PLANNER"' in attrs and '"VER_PLANNER"' in attrs


# ---------------------------------------------------------------------------
# 5. スクリーンショット
# ---------------------------------------------------------------------------

def test_referenced_screenshots_exist(rendered: dict[str, str]) -> None:
    for key, html in rendered.items():
        srcs = set(re.findall(r'src="(/images/planner/[^"]+)"', html))
        assert srcs, f"{key}: スクリーンショットの参照が無い"
        for src in srcs:
            assert (REPO_ROOT / src.lstrip("/")).exists(), f"{key}: {src} が存在しない"


def test_every_screenshot_has_alt_text(rendered: dict[str, str]) -> None:
    for key, html in rendered.items():
        for tag in re.findall(r"<img[^>]*>", html):
            if "/images/planner/" not in tag:
                continue
            alt = re.search(r'alt="([^"]*)"', tag)
            assert alt and len(alt.group(1)) > 20, f"{key}: alt が無いか短すぎる: {tag[:80]}"


def test_screenshot_script_is_present_and_documented() -> None:
    script = REPO_ROOT / "tools" / "planner_product_page_screenshots.py"
    assert script.exists()
    text = script.read_text(encoding="utf-8")
    assert "--no-activity-upload" in text, "Activity の本番送信を止めて撮る手順であること"
    assert (REPO_ROOT / "docs" / "PLANNER_PRODUCT_PAGE.md").exists()


# ---------------------------------------------------------------------------
# 5. β1.01 beta expiry disclosure（HD-PLANNERBETA1EXPIRYLEGAL-001〜007、Legal FINAL 2026-09-21）
# ---------------------------------------------------------------------------

def _page(name: str) -> str:
    return (REPO_ROOT / "templates" / "site" / "pages" / name).read_text(encoding="utf-8")


def test_terms_section3_states_expiry_after_the_planned_end_date_ja_en() -> None:
    """Terms 第3条: 2026-10-31 日本時間、β1.01 以降は期限後起動不可、延長は新しいβ版、告知だけでは期限は変わらない。
    EN は JA の忠実 localization。β1.00 へ遡及しない（「β1.01 以降」/ "beta 1.01 and later"）。"""
    ja = _page("planner-terms.html"); en = _page("en/planner-terms.html")
    # β1.05（Human 決定 106 ④・108、2026-12-08 案 B）: 版ごとの利用期限。β1.05 は 2027-03-31、β1.04 は 2026-12-31 のまま。
    # β1.06（Human 決定 2026-12-22 02:18）: β1.06 も 2027-03-31（変更なし）。一覧は現在の版と一つ前の版、β1.04 は次の段落で 12-31 のまま。
    assert "β1.06（1.0.0-beta.7。現在配布している版）：<strong>2027年3月31日</strong>まで" in ja
    assert "<li>β1.05（1.0.0-beta.6）：<strong>2027年3月31日</strong>まで</li>" in ja
    assert "β1.04（1.0.0-beta.5）の利用期限は <strong>2026年12月31日</strong>です。β1.05・β1.06 を公開しても延びません。" in ja
    assert "β1.05（1.0.0-beta.6。現在配布している版）" not in ja
    assert "2027年3月31日</strong>。日本時間。現時点の終了予定日）" in ja
    assert "最終更新日：2026年12月22日" in ja   # 公開日に合わせて反映時に差し替える（β1.06 の公開日 2026-12-22）
    assert "利用期限を過ぎると、その版（β1.01 以降）は起動できなくなり、通常の機能を利用できなくなります。" in ja
    assert "延長後の終了予定日を組み込んだ新しいβ版を配布します" in ja
    assert "このページの告知だけでは変わりません" in ja
    assert "Beta 1.06 (1.0.0-beta.7, the version currently distributed): until <strong>March 31, 2027</strong>" in en
    assert "<li>Beta 1.05 (1.0.0-beta.6): until <strong>March 31, 2027</strong></li>" in en
    assert "The expiry date of beta 1.04 (1.0.0-beta.5) is <strong>December 31, 2026</strong>. Releasing beta 1.05 or 1.06 does not extend it." in en
    assert "Beta 1.05 (1.0.0-beta.6, the version currently distributed)" not in en
    assert "March 31, 2027</strong>, Japan time; the currently planned end date)" in en
    assert "Last updated: December 22, 2026" in en
    assert "After its expiry date, a version (beta 1.01 and later) can no longer be started and its normal functions can no longer be used." in en
    assert "we will distribute a new Beta version that carries the extended end date" in en
    assert "does not change by an announcement on this page alone" in en
    # 第2段落（新しい版で前の版の期限は変わらない。β1.05 以降すべてに 2027-03-31 を当てはめない＝12-08 Human）と第12条（免責、拡張なし）
    assert "新しい版をダウンロードしても、それまでお使いの版の利用期限は変わりません" in ja
    assert "新しい版の利用期限が前の版と同じになるとは限りません" in ja
    assert "Downloading a new version does not change the expiry date of the version you have been using" in en
    assert "a new version does not necessarily have the same expiry date as the previous one" in en
    assert "当方の故意または重大な過失による場合を除き" in ja


def test_privacy_9_1_discloses_local_last_seen_ja_en() -> None:
    """Privacy 9-1: PC 内のみ / 判定目的 / 外部送信なし / 9-3 に含めない / 識別目的でない。9-2 は不変。"""
    ja = _page("privacy.html"); en = _page("en/privacy.html")
    assert ja.count("β版の利用期限（利用条件 第3条）を判定するため") == 1
    assert "にのみ保存する場合があります。この情報は外部へ送信せず、9-3 の利用状況の記録にも含めません。利用者を識別するためのものではありません。" in ja
    assert en.count("To determine the Beta's period of use (Section 3 of the Terms of Use)") == 1
    assert "only on your PC" in en and "is not sent anywhere and is not included in the usage records described in 9-3. It is not used to identify you." in en
    assert "上記以外の外部通信（アクセス解析、広告、第三者の計測サービス）は組み込んでいません。" in ja   # 9-2 不変


@pytest.mark.parametrize("key", [JA_KEY, EN_KEY])
def test_product_page_discloses_expiry_and_beta_1_02(rendered: dict[str, str], key: str) -> None:
    html = rendered[key]
    if key == JA_KEY:
        assert "Sidekick Planner β1.06（1.0.0-beta.7）" in html
        assert "β1.06 は 2027年3月31日（日本時間、現時点の終了予定日）まで使えます。期限を過ぎると、この版は起動できなくなります。" in html
        assert "β1.05 の利用期限も 2027年3月31日（日本時間）で、β1.06 を公開しても変わりません。" in html
        assert "β1.04 の利用期限は 2026年12月31日（日本時間）で、β1.05・β1.06 を公開しても延びません。" in html
        assert "Sidekick Planner β1.05（1.0.0-beta.6）" not in html
        assert "延長する場合は新しいβ版を配布します" in html
        assert "β1.00" not in html.split("<main>", 1)[1]
    else:
        assert "Sidekick Planner Beta 1.06 (1.0.0-beta.7)" in html
        assert "Beta 1.06 can be used until 31 March 2027, Japan time (the currently planned end date); after that date this version can no longer be started." in html
        assert "Beta 1.05 can also be used until 31 March 2027, Japan time, and releasing beta 1.06 does not change it." in html
        assert "Beta 1.04 can be used until 31 December 2026, Japan time, and releasing beta 1.05 or 1.06 does not extend it." in html
        assert "Sidekick Planner Beta 1.05 (1.0.0-beta.6)" not in html
        assert "an extension is delivered as a new beta version" in html
        assert "1.00" not in html.split("<main>", 1)[1]


def test_dl_planner_discloses_expiry_and_beta_1_02() -> None:
    source = (REPO_ROOT / "dl-planner.html").read_text(encoding="utf-8")
    body = source.split("<body>", 1)[1].split("<script>", 1)[0]
    assert "<dt>利用期限</dt>" in body
    assert "2027年3月31日（日本時間）まで。期限を過ぎると、このβ版は起動できなくなります" in body
    assert "β1.05 の利用期限も 2027年3月31日（日本時間）です" in body
    assert "β1.04 の利用期限は 2026年12月31日（日本時間）で、β1.05・β1.06 を公開しても延びません" in body
    assert "Sidekick Planner β1.06（1.0.0-beta.7）" in body
    assert "Sidekick Planner β1.05（1.0.0-beta.6）" not in body
    assert "β1.00" not in body


def test_changelog_has_the_beta_1_02_release_entry_ja_en() -> None:
    ja = _page("changelog.html"); en = _page("en/changelog.html")
    assert "Sidekick Planner β1.02 を公開しました — 撮影計画は 4 種類に" in ja
    assert "すでに配布した β1.01 の利用期限（2026年10月31日）は変わりません" in ja
    assert "Sidekick Planner Beta 1.02 released — four plan types" in en
    assert "The expiry of beta 1.01 copies already distributed (31 October 2026) does not change" in en
    assert ja.index("β1.02 を公開しました") < ja.index("β1.01 を公開しました")   # 新しい entry が上


def test_changelog_has_the_beta_1_01_release_entry_ja_en() -> None:
    ja = _page("changelog.html"); en = _page("en/changelog.html")
    assert "Sidekick Planner β1.01 を公開しました — β版に利用期限を導入" in ja
    assert "すでに配布した β1.00 には利用期限の仕組みは含まれていませんが、利用条件上の提供期間は同じです" in ja
    assert "Sidekick Planner Beta 1.01 released — the beta now has an expiry date" in en
    assert "Beta 1.00 copies already distributed do not contain the expiry mechanism, but the beta period in the Terms of Use is the same" in en


def test_beta_1_03_known_issues_and_changelog_ja_en(rendered: dict[str, str]) -> None:
    """β1.03 Web 候補（2026-10-27、Human 承認「既知の問題と2026年11月30日までの試用期限を正確に記載」）:
    製品ページ JA/EN の「β1.03 について」に既知の問題の行、changelog JA/EN に β1.03 の entry（β1.02 より上、期限 11/30）。"""
    ja = rendered[JA_KEY]; en = rendered[EN_KEY]
    assert '<th scope="row">既知の問題</th>' in ja and "「この日の詳しいラインを表示」ボタンが出ない場合があります" in ja
    assert '<th scope="row">Known issues</th>' in en and "the popup may not show the button for the detailed line of that day" in en
    cja = _page("changelog.html"); cen = _page("en/changelog.html")
    assert "Sidekick Planner β1.03 を公開しました" in cja
    assert "β1.03 は 2026年11月30日（日本時間）までご利用いただけます" in cja
    assert "Sidekick Planner Beta 1.03 released" in cen
    assert "Beta 1.03 can be used until 30 November 2026 (Japan time)" in cen
    assert cja.index("β1.03 を公開しました") < cja.index("β1.02 を公開しました")   # 新しい entry が上
    assert cen.index("Beta 1.03 released") < cen.index("Beta 1.02 released")


@pytest.mark.parametrize("key,label", [
    ("index", '<div class="hc-name">Sidekick Planner β1.06</div>'),
    ("en/index", '<div class="hc-name">Sidekick Planner Beta 1.06</div>'),
    ("ichiro-murata", '<div class="prod-name">🗺️ Sidekick Planner β1.06</div>'),
    ("en/ichiro-murata", '<div class="prod-name">🗺️ Sidekick Planner Beta 1.06</div>'),
])
def test_product_cards_name_the_current_beta(key: str, label: str) -> None:
    """2026-10-27: β1.03 公開後もトップページと著者ページの製品カードが β1.00 のままだった（Human が本番で確認）。
    版を上げるときは製品ページ・dl-planner と一緒にこのカードも更新する。"""
    (html,) = bs.render_all(key).values()
    assert label in html
    body = re.sub(r"<!--.*?-->", "", html.split("<body", 1)[1], flags=re.S)   # 履歴コメントの β1.00 は対象外
    assert not re.search(r"Sidekick Planner (β|Beta )1\.0[0-5]\b", body)   # β1.05 で β1.04 も旧版（Human 決定 108）。β1.06 で β1.05 も旧版


@pytest.mark.parametrize("key", [JA_KEY, EN_KEY])
def test_head_meta_names_the_current_beta(rendered: dict[str, str], key: str) -> None:
    """meta description に β1.01 が残っていた（2026-10-27 発見）。<head> の版表記は現行版（β1.06）だけ。"""
    head = re.sub(r"<!--.*?-->|/\*.*?\*/", "", rendered[key].split("</head>", 1)[0], flags=re.S)
    assert not re.search(r"(β|[Bb]eta )1\.0[0-5]\b", head)   # β1.05 で β1.04 も旧版（Human 決定 108）。β1.06 で β1.05 も旧版


def test_beta_1_04_known_issues_and_changelog_ja_en(rendered: dict[str, str]) -> None:
    """β1.04 Web 候補（2026-11-17、Human 判断）: 既知の問題は β1.04 の 2 件（2026 年のパールの計算の制約、
    500mm の構図枠の表示）と、β1.03 からの継続確認事項（3 件、解消の個別の証拠が揃うまで残す）を分けて載せる。
    changelog JA/EN に β1.04 の entry（β1.03 より上、期限 12/31）。"""
    ja = rendered[JA_KEY]; en = rendered[EN_KEY]
    # β1.05（Human 決定 110、2026-12-16）：見出しは β1.05 の既知の問題 → 旧版（β1.04）からの継続確認事項 → ご案内（不具合ではない）。
    # β1.04 の 2 件は、パールの 2026 年の制約をご案内へ、500mm の構図枠を継続確認事項へ移した（決定 110 (3)(5)）。
    # β1.06（2026-12-22）：見出しは β1.06 の既知の問題 → 旧版（β1.05）からの継続確認事項 → ご案内。
    # 既知の問題：初めての撮影地点の星の軌跡 約 90 秒（Human 2026-12-21 17:39 H-3「既知の性能問題として記録」）を足し、
    # P-15（起動直後の QR）は修正の commit が無いので残す。地図の位置（A-01）は master d4fb75d08 で修正（再現試験つき）のため外す。
    # QR マップのご案内は「β1.05 では利用できません」から限定運用（運営者だけが掲載、Human 決定 239・241）へ。
    assert "β1.06 の既知の問題" in ja and "旧版（β1.05）からの継続確認事項" in ja
    assert "年間撮影計画データと操作についてのご案内" in ja
    assert ja.index("β1.06 の既知の問題") < ja.index("旧版（β1.05）からの継続確認事項") < ja.index("年間撮影計画データと操作についてのご案内")
    assert "β1.05 の既知の問題" not in ja and "旧版（β1.04）からの継続確認事項" not in ja
    assert "β1.04 の既知の問題" not in ja and "旧版（β1.03）からの継続確認事項" not in ja
    assert "初めて選んだ撮影地点では、星の軌跡が表示されるまでに約90秒かかることがあります" in ja
    assert ja.index("β1.06 の既知の問題") < ja.index("初めて選んだ撮影地点では") < ja.index("旧版（β1.05）からの継続確認事項")
    assert "取り込んだ計画が「無効」と表示されることがあります" in ja
    assert ja.index("β1.06 の既知の問題") < ja.index("取り込んだ計画が「無効」と表示されることがあります") < ja.index("旧版（β1.05）からの継続確認事項")
    assert "地図が元の位置に戻らないことがあります" not in ja
    assert "年間撮影計画データを使うパールの計算では、2026年の日付を含む計算はできません" in ja
    assert "地図上の参考ラインの欄に表示します" in ja and "地図右上" not in ja
    assert "この富士山の2026年データは、β1.04から継続して提供しているものです。撮影地点の品質については、一部未評価の項目があります。" in ja
    assert "QR マップ（地図への掲載）は、β1.05 では利用できません" not in ja
    assert "プランナーQRマップは現在、限定運用中です。地図へ撮影計画を掲載できるのは運営者だけで、一般の利用者は掲載できません。" in ja
    assert "地図を見ること、QR コードや共有 URL での共有、スマートフォン用ビューアーは、どなたでもお使いいただけます。" in ja
    assert ja.index("年間撮影計画データと操作についてのご案内") < ja.index("プランナーQRマップは現在、限定運用中です")
    assert "保存した計画やデータが消えることはありません" not in ja   # 決定 110 (7)：確認した範囲だけ
    assert "500mm などの望遠に切り替えると、構図枠が正しく表示されないことがあります" in ja
    assert ja.index("旧版（β1.05）からの継続確認事項") < ja.index("500mm などの望遠に切り替えると")
    assert "撮影方向・焦点距離・QR の内容には影響しません" in ja
    # β1.03 の 3 件のうち、日付入力（1）と未完成の日付（2）は β1.04 で修正済みとして削除（Human 2026-11-17、merge 64c7a0b3b）。
    # 候補点の吹き出しのボタン（3）は修正確認の証拠がないので継続確認事項として残す。
    assert "「この日の詳しいラインを表示」ボタンが出ない場合があります" in ja
    assert "日付を正しく入力し直すと再表示されます" not in ja
    assert "「星の軌跡」の日付入力について" not in ja
    assert "Known issues in beta 1.06" in en and "Carried over from beta 1.05 (still being checked)" in en
    assert "About the annual planning data and how to use it" in en
    assert en.index("Known issues in beta 1.06") < en.index("Carried over from beta 1.05") < en.index("About the annual planning data and how to use it")
    assert "Known issues in beta 1.05" not in en and "Carried over from beta 1.04" not in en
    assert "Known issues in beta 1.04" not in en and "Carried over from beta 1.03" not in en
    assert "it may take about 90 seconds before the star trails are shown" in en
    assert en.index("Known issues in beta 1.06") < en.index("it may take about 90 seconds") < en.index("Carried over from beta 1.05")
    assert "the imported plan may be shown as 「無効」 (invalid)" in en
    assert en.index("Known issues in beta 1.06") < en.index("the imported plan may be shown as 「無効」 (invalid)") < en.index("Carried over from beta 1.05")
    assert "the map may not go back to where it was" not in en
    assert "Pearl calculations that use the annual planning data therefore cannot include a date in 2026" in en
    assert "the reason is shown in the reference-line box on the map" in en and "top right of the map" not in en
    assert "The Mount Fuji 2026 data is carried over from beta 1.04, and some items on the quality of its shooting locations have not been evaluated" in en
    assert "The QR map (posting to the map) is not available in beta 1.05" not in en
    assert "The Planner QR Map is currently in its operator-only stage. Only the operator can list shooting plans on the map; general users cannot list them." in en
    assert "Anyone can view the map, share plans by QR code or share URL, and use the smartphone viewer." in en
    assert en.index("About the annual planning data and how to use it") < en.index("The Planner QR Map is currently in its operator-only stage")
    assert "Saved plans and data are not lost" not in en
    assert "switch to a telephoto lens such as 500mm, the frame may not be shown correctly" in en
    assert en.index("Carried over from beta 1.05") < en.index("switch to a telephoto lens such as 500mm")
    assert "The shooting direction, focal length and QR contents are not affected" in en
    assert "the popup may not show the button for the detailed line of that day" in en
    assert "It reappears when you enter the date correctly" not in en
    assert 'Date entry in "Star trails"' not in en
    cja = _page("changelog.html"); cen = _page("en/changelog.html")
    assert "Sidekick Planner β1.04 を公開しました" in cja
    assert "β1.04 は 2026年12月31日（日本時間）までご利用いただけます" in cja
    assert "Sidekick Planner Beta 1.04 released" in cen
    assert "Beta 1.04 can be used until 31 December 2026 (Japan time)" in cen
    assert cja.index("β1.04 を公開しました") < cja.index("β1.03 を公開しました")   # 新しい entry が上
    assert cen.index("Beta 1.04 released") < cen.index("Beta 1.03 released")
    # 360° は焦点距離ではなく全方位の構図表示（Human 2026-11-17）。QR マップは β1.05 へ延期のため β1.04 の entry に書かない。
    entry_ja = cja.split("Sidekick Planner β1.04 を公開しました", 1)[1].split("</ul>", 1)[0]
    entry_en = cen.split("Sidekick Planner Beta 1.04 released", 1)[1].split("</ul>", 1)[0]
    assert "360°（全方位）の構図表示" in entry_ja and "360mm ではなく" in entry_ja
    assert "360° (all-around) composition view" in entry_en and "not a 360mm focal length" in entry_en
    assert "QRマップ" not in entry_ja and "QR マップ" not in entry_ja and "QR map" not in entry_en
    # β1.05 の entry（Human 決定 110 (1)(2)(4)）：日の出・日の入りの基準、QR マップは使えない、年間データは目安。
    e105_ja = cja.split("Sidekick Planner β1.05 を公開しました", 1)[1].split("</ul>", 1)[0]
    e105_en = cen.split("Sidekick Planner Beta 1.05 released", 1)[1].split("</ul>", 1)[0]
    assert "標準的な大気差と太陽の視半径を考慮した時刻（太陽中心の高度−0.8333°）を採用しました" in e105_ja
    assert "the centre of the sun at an altitude of −0.8333°" in e105_en
    assert "QR マップ（地図への掲載）は、β1.05 では利用できません" in e105_ja
    assert "The QR map (posting to the map) is not available in beta 1.05" in e105_en
    assert "年間撮影計画データは、撮影地点や構図を検討するための目安です" in e105_ja
    assert "The annual planning data is a guide for considering shooting locations and compositions" in e105_en
    # β1.06 の entry（2026-12-22）：β1.05 より上、期限は β1.05 と同じ 2027-03-31、QR マップは限定運用（運営者だけが掲載）。
    assert cja.index("Sidekick Planner β1.06 を公開しました") < cja.index("Sidekick Planner β1.05 を公開しました")
    assert cen.index("Sidekick Planner Beta 1.06 released") < cen.index("Sidekick Planner Beta 1.05 released")
    e106_ja = cja.split("Sidekick Planner β1.06 を公開しました", 1)[1].split("</ul>", 1)[0]
    e106_en = cen.split("Sidekick Planner Beta 1.06 released", 1)[1].split("</ul>", 1)[0]
    assert "β1.06（1.0.0-beta.7）の配布を開始しました" in e106_ja
    assert "Beta 1.06 (1.0.0-beta.7) is now available" in e106_en
    assert "β1.06 は 2027年3月31日（日本時間）までご利用いただけます（β1.05 と同じです）" in e106_ja
    assert "Beta 1.06 can be used until 31 March 2027 (Japan time), the same as beta 1.05" in e106_en
    assert "β1.04 の利用期限は 2026年12月31日（日本時間）のまま変わりません" in e106_ja
    assert "The expiry date of beta 1.04 remains 31 December 2026 (Japan time)" in e106_en
    assert "地図へ撮影計画を掲載できるのは運営者だけで、一般の利用者は掲載できません" in e106_ja
    assert "Only the operator can list shooting plans on the map; general users cannot list them" in e106_en
    assert "では利用できません" not in e106_ja and "is not available in beta 1.06" not in e106_en

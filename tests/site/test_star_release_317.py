"""Sidekick Star の公開の回帰試験。Ver.3.17（2026-12-03版）の公開再開で作り、Ver.3.18（2026-12-05版）に合わせて更新した。

2026-10-28 の配布停止（5b6afb7・0cbc032）を revert し、修正版を公開する状態を確かめる。

- vercel.json：/dl-star・/buy-star・/register-dl をお知らせへ転送する redirect が無い（307 にならない）。
- register-dl.html：Star の停止 guard が無く、VER_STAR に入る PRODUCT_VERSIONS.star が '3.18'。
- 製品頁・LP・トップ・一覧（JA/EN）に停止の帯・停止ボタンが残っていない。
- お知らせの頁 /star-download-paused（JA/EN）は残り、h1 が 1 つ、サイト内リンクが切れていない、sitemap にある。
- サイトの日本語版マニュアル PDF が承認済みの v8（sha256 9b4e790b…）。クイックスタートガイド PDF（sha256 242cbf56…）があり、dl-star・製品頁・LP・更新履歴から開ける。
- 告知帯は Ver.3.18 の文（star-v318-notice）。
"""
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest

REPO = Path(__file__).resolve().parents[2]

JA_MANUAL = REPO / "manual" / "マニュアル_SideKick_Star_JA.pdf"
JA_MANUAL_SHA256 = "9b4e790b3d021d2de877a1b2a9bcd1dbf0578e47eb344d1360c4e23a7abb30f2"
QS_GUIDE = REPO / "manual" / "クイックスタートガイド_SideKick_Star_JA.pdf"
QS_GUIDE_SHA256 = "242cbf569c502553ed034dea254fc13054d61b6bedbcbd81f6508d072f7baea3"

NOTICE_PAGES = ["star-download-paused.html", "en/star-download-paused.html"]

PAUSE_MARK_PAGES = [
    "index.html", "en/index.html",
    "sidekick.html", "en/sidekick.html",
    "sidekick-star.html", "en/sidekick-star.html",
    "lp-star.html", "en/lp-star.html",
]


def _read(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def test_vercel_has_no_star_pause_redirect():
    cfg = json.loads(_read("vercel.json"))
    for r in cfg.get("redirects", []):
        assert "star-download-paused" not in r.get("destination", ""), r
        assert not re.match(r"^/(dl-star|buy-star|register-dl)\b", r.get("source", "")), r


def test_register_dl_star_version_and_no_pause_guard():
    html = _read("register-dl.html")
    assert "STAR_PAUSED" not in html
    assert "star-download-paused" not in html
    m = re.search(r"const PRODUCT_VERSIONS = \{(.*?)\};", html, re.S)
    assert m, "PRODUCT_VERSIONS not found"
    star = re.search(r"^\s*star:\s*'([^']*)'", m.group(1), re.M)
    assert star and star.group(1) == "3.18"


@pytest.mark.parametrize("rel", PAUSE_MARK_PAGES)
def test_no_pause_banner_or_paused_buttons(rel):
    html = _read(rel)
    assert "star-download-paused-notice" not in html
    assert 'data-star-paused' not in html
    # お知らせへのリンクは、公開の告知帯（star-v318-notice）の中だけ。ボタン等はお知らせへ向けない。
    outside = re.sub(r'<div id="star-v318-notice"[^>]*>.*?</div>', "", html, flags=re.S)
    assert "/star-download-paused" not in outside


def test_dl_star_size_and_manual_link():
    html = _read("dl-star.html")
    assert "約3.3GB" in html
    assert "Ver.3.18" in html
    assert "Ver.3.17" not in html
    assert 'href="/manual/マニュアル_SideKick_Star_JA.pdf"' in html
    assert 'href="/manual/クイックスタートガイド_SideKick_Star_JA.pdf"' in html
    assert "Sidekick_Star.zip" in html  # R2 の object 名は変えない（H-11）


def test_ja_manual_is_v8():
    assert hashlib.sha256(JA_MANUAL.read_bytes()).hexdigest() == JA_MANUAL_SHA256


def test_quickstart_guide_pdf_and_links():
    assert hashlib.sha256(QS_GUIDE.read_bytes()).hexdigest() == QS_GUIDE_SHA256
    for rel in ("sidekick-star.html", "lp-star.html", "templates/site/pages/sidekick-star.html", "templates/site/pages/lp-star.html"):
        assert 'href="manual/クイックスタートガイド_SideKick_Star_JA.pdf"' in _read(rel), rel
    for rel in ("en/sidekick-star.html", "en/lp-star.html", "templates/site/pages/en/sidekick-star.html", "templates/site/pages/en/lp-star.html"):
        assert 'href="../manual/クイックスタートガイド_SideKick_Star_JA.pdf"' in _read(rel), rel
    for rel in ("changelog.html", "en/changelog.html"):
        html = _read(rel)
        assert "Ver.3.18" in html and 'href="/manual/クイックスタートガイド_SideKick_Star_JA.pdf"' in html, rel


def _local_target_exists(href):
    path = unquote(urlsplit(href).path)
    if not path.startswith("/"):
        return True  # 相対リンクはこの頁には無い前提（下で別に確かめる）
    rel = path.lstrip("/")
    if rel == "" or rel.endswith("/"):
        return (REPO / rel / "index.html").exists()
    p = REPO / rel
    return p.exists() or p.with_suffix(".html").exists() or (REPO / (rel + ".html")).exists()


@pytest.mark.parametrize("rel", NOTICE_PAGES)
def test_notice_page_kept_and_links_resolve(rel):
    html = _read(rel)
    assert len(re.findall(r"<h1[\s>]", html)) == 1
    assert "Ver.3.17" in html
    assert "Ver.3.18" in html
    hrefs = re.findall(r'href="([^"]+)"', html)
    internal = [h for h in hrefs if not h.startswith(("http://", "https://", "mailto:"))]
    assert internal
    for h in internal:
        assert h.startswith("/"), h
        assert _local_target_exists(h), h


def test_sitemap_lists_notice_pages():
    xml = _read("sitemap.xml")
    assert "<loc>https://www.sidekick-lab.com/star-download-paused</loc>" in xml
    assert "<loc>https://www.sidekick-lab.com/en/star-download-paused</loc>" in xml


# 公開の告知帯（Ver.3.18、2026-12-05 Human「既存の重要告知帯を Ver.3.18 に対応させる。旧版利用者に最新版への入れ替えを案内する」）。停止用の帯ではない。
V318_BANNER_JA = ("【重要】Sidekick Star Ver.3.18を公開しました。"
                  "旧版をお使いの方は、最新版への入れ替えをお願いします。")
V318_BANNER_EN = ("Important: Sidekick Star Ver.3.18 is now available. "
                  "If you are using an earlier version, please replace it with the latest version.")
BANNER_PAGES = {
    "index.html": ("ja", "/star-download-paused", "［詳細］"),
    "sidekick-star.html": ("ja", "/star-download-paused", "［詳細］"),
    "lp-star.html": ("ja", "/star-download-paused", "［詳細］"),
    "en/index.html": ("en", "/en/star-download-paused", "[Details]"),
    "en/sidekick-star.html": ("en", "/en/star-download-paused", "[Details]"),
    "en/lp-star.html": ("en", "/en/star-download-paused", "[Details]"),
}


def _banner(html):
    m = re.search(r'<div id="star-v318-notice"[^>]*>(.*?)</div>', html, re.S)
    return m


@pytest.mark.parametrize("rel", sorted(BANNER_PAGES))
def test_v318_banner_shown_and_links_to_notice(rel):
    lang, href, label = BANNER_PAGES[rel]
    for path in (rel, "templates/site/pages/" + rel):
        html = _read(path)
        assert html.count('id="star-v318-notice"') == 1, path
        assert "star-v317-notice" not in html, path
        m = _banner(html)
        assert m, path
        whole = m.group(0)
        assert "data-star-paused" not in whole
        assert 'role="alert"' not in whole
        text = re.sub(r"<[^>]+>", "", m.group(1))
        expected = (V318_BANNER_JA if lang == "ja" else V318_BANNER_EN + " ") + label
        assert text == expected, path
        links = re.findall(r'<a href="([^"]+)"', whole)
        assert links == [href], path
        assert (REPO / (href.lstrip("/") + ".html")).exists()


def test_v318_banner_not_on_other_pages():
    for rel in ("sidekick.html", "en/sidekick.html", "dl-star.html", "buy-star.html", "register-dl.html"):
        assert "star-v318-notice" not in _read(rel), rel
        assert "star-v317-notice" not in _read(rel), rel

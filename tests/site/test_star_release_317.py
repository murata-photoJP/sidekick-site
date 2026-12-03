"""Sidekick Star Ver.3.17（2026-12-03版）の公開再開の回帰試験。

2026-10-28 の配布停止（5b6afb7・0cbc032）を revert し、修正版を公開する状態を確かめる。

- vercel.json：/dl-star・/buy-star・/register-dl をお知らせへ転送する redirect が無い（307 にならない）。
- register-dl.html：Star の停止 guard が無く、VER_STAR に入る PRODUCT_VERSIONS.star が '3.17'。
- 製品頁・LP・トップ・一覧（JA/EN）に停止の帯・停止ボタンが残っていない。
- お知らせの頁 /star-download-paused（JA/EN）は残り、h1 が 1 つ、サイト内リンクが切れていない、sitemap にある。
- サイトの日本語版マニュアル PDF が承認済みの v7（sha256 4d78446b…）。
"""
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest

REPO = Path(__file__).resolve().parents[2]

JA_MANUAL = REPO / "manual" / "マニュアル_SideKick_Star_JA.pdf"
JA_MANUAL_SHA256 = "4d78446baebfe948fea9322db2501573ff8d0a55508c78cf3c25af52d8556980"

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
    assert star and star.group(1) == "3.17"


@pytest.mark.parametrize("rel", PAUSE_MARK_PAGES)
def test_no_pause_banner_or_paused_buttons(rel):
    html = _read(rel)
    assert "star-download-paused-notice" not in html
    assert 'data-star-paused' not in html
    assert "/star-download-paused" not in html


def test_dl_star_size_and_manual_link():
    html = _read("dl-star.html")
    assert "約3.3GB" in html
    assert "Ver.3.17" in html
    assert 'href="/manual/マニュアル_SideKick_Star_JA.pdf"' in html
    assert "Sidekick_Star.zip" in html  # R2 の object 名は変えない（H-11）


def test_ja_manual_is_v7():
    assert hashlib.sha256(JA_MANUAL.read_bytes()).hexdigest() == JA_MANUAL_SHA256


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

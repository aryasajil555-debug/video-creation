import asyncio
import sys
import unittest
from email.message import Message
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))

from capture_site import MAX_PAGES, MAX_SITEMAP_DOCUMENTS, PAGE_TIMEOUT_MS, _image_dimensions, _is_public_host_cached, _start_url_candidates, download_source_images, extract_page, parse_sitemap_xml, rank_images, rank_pages, resolve_public_redirect, validate_public_url  # noqa: E402

FIXTURE_DIR = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "capture"


class WebsiteExtractionFixtures(unittest.TestCase):
    def extract(self, filename: str, url: str, prompt: str, host: str):
        html = (FIXTURE_DIR / filename).read_text(encoding="utf-8")
        return extract_page(html, url, prompt, host)

    def test_ecommerce_product_page_extracts_product_details_and_images(self):
        page = self.extract("ecommerce-product.html", "https://shop.example/products/trail-bottle", "Promote an insulated hiking water bottle", "shop.example")
        self.assertIn("Trail Bottle", page["headings"])
        self.assertIn("stainless steel", page["text"])
        self.assertEqual(page["structuredDetails"][0]["sku"], "TB-20")
        self.assertEqual(page["structuredDetails"][0]["priceCurrency"], "USD")
        self.assertEqual(page["images"][0]["alt"], "Blue Trail Bottle on a hiking pack")
        self.assertNotIn("cookie", page["text"].lower())
        self.assertNotIn("advertisement", page["text"].lower())
        self.assertNotIn("Shop Account Cart", page["text"])
        self.assertTrue(all("shop.example" in link["url"] for link in page["links"]))

    def test_extracts_social_metadata_responsive_images_and_filters_decorative_assets(self):
        html = """<html><head><title>Trail Bottle</title>
        <meta property='og:image' content='/media/trail-bottle-hero.jpg'>
        <meta property='og:image:alt' content='Insulated Trail Bottle in use'>
        <meta name='twitter:image' content='/media/trail-bottle-social.jpg'></head>
        <body><main><section><h1>Trail Bottle</h1><p>A steel bottle made for outdoor hiking.</p>
        <img alt='Bottle on a hiking pack' data-src='/media/bottle-small.jpg' srcset='/media/bottle-800.jpg 800w, /media/bottle-400.jpg 400w'>
        <img alt='Company logo' src='/brand/company-logo.png'>
        <img alt='Tracking pixel' width='1' height='1' src='/pixel.gif'></section></main></body></html>"""
        page = extract_page(html, "https://shop.example/products/trail-bottle", "Promote the hiking bottle", "shop.example")
        urls = [image["url"] for image in page["images"]]
        self.assertIn("https://shop.example/media/trail-bottle-hero.jpg", urls)
        self.assertIn("https://shop.example/media/trail-bottle-social.jpg", urls)
        self.assertIn("https://shop.example/media/bottle-800.jpg", urls)
        self.assertNotIn("https://shop.example/brand/company-logo.png", urls)
        self.assertNotIn("https://shop.example/pixel.gif", urls)
        hero = next(image for image in page["images"] if image["source"] == "open-graph")
        self.assertEqual(hero["alt"], "Insulated Trail Bottle in use")
        self.assertIn("Trail Bottle", hero["sectionContext"])

    def test_saas_page_extracts_features_and_structured_application_details(self):
        page = self.extract("saas.html", "https://flowdesk.example/", "Explain team project planning and workflow automation software", "flowdesk.example")
        self.assertIn("One view of every project", page["headings"])
        self.assertIn("no-code workflows", page["text"])
        self.assertEqual(page["structuredDetails"][0]["applicationCategory"], "BusinessApplication")
        self.assertNotIn("cookie", page["text"].lower())
        self.assertNotIn("newsletter", page["text"].lower())
        self.assertNotIn("Book a demo", page["text"])

    def test_company_page_extracts_company_services_and_project_links(self):
        page = self.extract("company.html", "https://acme.example/", "Introduce renewable energy infrastructure engineering services", "acme.example")
        self.assertIn("Building resilient energy systems", page["headings"])
        self.assertIn("Grid-scale storage", page["headings"])
        self.assertIn("utilities and communities", page["text"])
        self.assertNotIn("Sponsored content", page["text"])
        self.assertNotIn("privacy choices", page["text"].lower())
        self.assertTrue(any("Energy projects" in link["text"] for link in page["links"]))

    def test_text_only_business_page_extracts_content_without_requiring_images(self):
        html = """<html><head><title>FieldPlan Systems</title><meta name='description' content='Project scheduling for regional construction teams.'></head><body><main><h1>Plan work across every site</h1><h2>For contractors and project owners</h2><p>FieldPlan turns project briefs into practical schedules and helps teams surface resource conflicts before work begins.</p><p>Request a product demonstration.</p></main></body></html>"""
        page = extract_page(html, "https://fieldplan.example/", "Promote construction scheduling", "fieldplan.example")
        self.assertIn("FieldPlan Systems", page["title"])
        self.assertIn("Plan work across every site", page["headings"])
        self.assertIn("regional construction teams", page["facts"][0]["text"])
        self.assertIn("resource conflicts", page["text"])
        self.assertTrue(any("demonstration" in fact["text"].lower() for fact in page["facts"]))
        self.assertEqual(page["images"], [])

    def test_nested_noise_pruning_skips_already_decomposed_children(self):
        html = """<html><head><title>Acme Engineering</title></head><body><main><h1>Engineering services</h1><p>We design renewable infrastructure for utilities.</p></main><div class='cookie-banner'><div><span>Privacy settings</span></div></div></body></html>"""
        page = extract_page(html, "https://acme.example/", "Introduce engineering services", "acme.example")
        self.assertIn("Engineering services", page["headings"])
        self.assertNotIn("Privacy settings", page["text"])

    def test_extracted_facts_have_stable_source_ids_and_video_poster_references(self):
        html = """<html><head><title>Acme Engineering</title><meta name='description' content='Renewable energy engineering.'></head><body><main><h1>Grid storage</h1><p>We design battery storage infrastructure for utilities.</p><video poster='/images/storage-poster.jpg'><source src='/media/tour.mp4' type='video/mp4'></video></main></body></html>"""
        page = extract_page(html, "https://acme.example/", "Promote battery storage engineering", "acme.example")
        fact = next(item for item in page["facts"] if item["kind"] == "page-copy")
        self.assertRegex(fact["evidenceId"], r"^fact-[a-f0-9]{14}$")
        self.assertEqual(fact["sourceUrl"], page["url"])
        self.assertIn("storage-poster.jpg", page["videos"][0]["poster"])
        self.assertIn("tour.mp4", page["videos"][0]["url"])

    def test_image_ranking_uses_alt_text_and_page_context(self):
        pages = [
            {"url": "https://shop.example/", "title": "Store", "description": "", "relevance": 0, "images": [{"alt": "company logo", "url": "https://shop.example/logo.png"}]},
            {"url": "https://shop.example/products/bottle", "title": "Insulated Trail Bottle", "description": "Steel water bottle", "relevance": 8, "images": [{"alt": "Blue insulated hiking bottle", "url": "https://shop.example/bottle.png"}]},
        ]
        ranked = rank_images(pages, "Promote an insulated hiking water bottle")
        self.assertEqual(ranked[0]["url"], "https://shop.example/bottle.png")
        self.assertNotIn("https://shop.example/logo.png", [image["url"] for image in ranked])

    def test_source_image_download_checks_host_mime_signature_and_bounds(self):
        png = b"\x89PNG\r\n\x1a\n" + b"fixture image bytes"
        headers = Message()
        headers["Content-Type"] = "image/png"
        headers["Content-Length"] = str(len(png))

        class FakeResponse:
            def __enter__(self): return self
            def __exit__(self, *_args): return None
            def geturl(self): return "https://shop.example/product.png"
            def read(self, limit): return png[:limit]
            @property
            def headers(self): return headers
            @property
            def status(self): return 200

        class FakeOpener:
            def open(self, request, timeout): return FakeResponse()

        with TemporaryDirectory() as temp_dir:
            with patch("capture_site._hostname_is_public", return_value=True), patch("capture_site.urllib.request.build_opener", return_value=FakeOpener()):
                assets, events = download_source_images([{"url": "https://shop.example/product.png", "alt": "product"}], "https://shop.example/", Path(temp_dir))
            self.assertEqual(len(assets), 1)
            self.assertRegex(assets[0]["assetId"], r"^img-[a-f0-9]{16}$")
            self.assertTrue((Path(temp_dir) / Path(assets[0]["localPath"]).name).exists())
            self.assertEqual(assets[0]["mimeType"], "image/png")
            self.assertEqual(events[0]["level"], "info")

        with TemporaryDirectory() as temp_dir:
            with patch("capture_site._hostname_is_public", return_value=True):
                assets, events = download_source_images([{"url": "https://cdn.example/product.png", "alt": "product"}], "https://shop.example/", Path(temp_dir))
            self.assertEqual(assets, [])
            self.assertIn("Not on the submitted", events[0]["message"])

    def test_decoded_tiny_raster_is_filtered_even_without_html_dimensions(self):
        tiny_png = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + (1).to_bytes(4, "big") + (1).to_bytes(4, "big")
        self.assertEqual(_image_dimensions("image/png", tiny_png), (1, 1))

        headers = Message()
        headers["Content-Type"] = "image/png"

        class FakeResponse:
            def __enter__(self): return self
            def __exit__(self, *_args): return None
            def geturl(self): return "https://shop.example/pixel.png"
            def read(self, limit): return tiny_png[:limit]
            @property
            def headers(self): return headers
            @property
            def status(self): return 200

        class FakeOpener:
            def open(self, request, timeout): return FakeResponse()

        with TemporaryDirectory() as temp_dir:
            with patch("capture_site._hostname_is_public", return_value=True), patch("capture_site.urllib.request.build_opener", return_value=FakeOpener()):
                assets, events = download_source_images([{"url": "https://shop.example/pixel.png", "alt": ""}], "https://shop.example/", Path(temp_dir))
        self.assertEqual(assets, [])
        self.assertIn("too small", events[0]["message"])

    def test_prompt_ranks_relevant_pages_ahead_of_generic_pages(self):
        pages = [
            {"url": "https://shop.example/", "title": "Welcome", "description": "Our company", "headings": [], "text": "Welcome to our store."},
            {"url": "https://shop.example/products/trail-bottle", "title": "Trail Bottle", "description": "Insulated water bottle for hiking", "headings": ["Keep water cold"], "text": "Stainless steel hiking bottle."},
        ]
        ranked = rank_pages(pages, "Promote an insulated hiking water bottle")
        self.assertEqual(ranked[0]["url"], "https://shop.example/products/trail-bottle")

    def test_sitemap_parsing_keeps_only_same_host_public_pages(self):
        xml = b'''<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://shop.example/products/trail-bottle</loc></url><url><loc>https://other.example/private</loc></url><url><loc>http://127.0.0.1/admin</loc></url></urlset>'''
        pages = parse_sitemap_xml(xml, "https://shop.example/", "shop.example")
        self.assertEqual(pages, ["https://shop.example/products/trail-bottle"])

    def test_sitemap_index_exposes_nested_sitemap_urls(self):
        xml = b'''<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://shop.example/sitemap-products.xml</loc></sitemap></sitemapindex>'''
        nested = parse_sitemap_xml(xml, "https://shop.example/", "shop.example")
        self.assertEqual(nested, ["https://shop.example/sitemap-products.xml"])

    def test_url_validation_rejects_non_web_and_local_targets(self):
        for url in ("file:///etc/passwd", "http://127.0.0.1/", "http://[::1]/", "http://user:pass@example.com/"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_public_url(url)
        with self.assertRaises(ValueError):
            validate_public_url("https://other.example/", "shop.example")

    def test_url_validation_allows_only_the_submitted_domains_www_alias(self):
        self.assertEqual(validate_public_url("https://www.aibqs.com/", "aibqs.com"), "https://www.aibqs.com/")
        self.assertEqual(validate_public_url("https://aibqs.com/", "www.aibqs.com"), "https://aibqs.com/")
        with self.assertRaisesRegex(ValueError, "submitted host"):
            validate_public_url("https://www.other.example/", "aibqs.com")

    def test_start_address_fallbacks_cover_www_and_scheme_variants(self):
        self.assertEqual(_start_url_candidates("https://aibqs.com/"), [
            "https://aibqs.com/",
            "https://www.aibqs.com/",
            "http://aibqs.com/",
            "http://www.aibqs.com/",
        ])

    def test_redirect_resolver_uses_public_canonical_final_url_and_fallback(self):
        calls = []

        class FakeResponse:
            status = 200
            def __init__(self, url): self.url = url
            def __enter__(self): return self
            def __exit__(self, *_args): return None
            def geturl(self): return self.url

        class FakeOpener:
            def open(self, request, timeout):
                calls.append(request.full_url)
                if request.full_url == "https://aibqs.com/":
                    raise OSError("temporary apex probe failure")
                return FakeResponse("https://www.aibqs.com/")

        with patch("capture_site._hostname_is_public", return_value=True), patch("capture_site.urllib.request.build_opener", return_value=FakeOpener()):
            resolved = resolve_public_redirect("https://aibqs.com/")
        self.assertEqual(resolved, "https://www.aibqs.com/")
        self.assertEqual(calls[:2], ["https://aibqs.com/", "https://www.aibqs.com/"])

    def test_headless_chromium_extracts_javascript_rendered_content(self):
        async def render_fixture():
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
                try:
                    page = await browser.new_page()
                    await page.set_content("<html><body><main><h1>Loading</h1><p id='feature'></p><script>document.querySelector('h1').textContent='Rendered product'; document.querySelector('#feature').textContent='JavaScript-rendered product information for a browser test.';</script></main></body></html>")
                    html = await page.content()
                    return extract_page(html, "https://shop.example/products/rendered", "Explain product information", "shop.example")
                finally:
                    await browser.close()

        page = asyncio.run(render_fixture())
        self.assertIn("Rendered product", page["headings"])
        self.assertIn("JavaScript-rendered product information", page["text"])

    def test_request_dns_checks_are_offloaded_and_deduplicated(self):
        async def verify_cache():
            calls = []

            def fake_resolver(host):
                calls.append(host)
                return True

            cache = {}
            with patch("capture_site._hostname_is_public", fake_resolver):
                results = await asyncio.gather(*[
                    _is_public_host_cached("cdn.example", cache)
                    for _ in range(20)
                ])
                self.assertTrue(await _is_public_host_cached("CDN.EXAMPLE.", cache))
            self.assertTrue(all(results))
            self.assertEqual(calls, ["cdn.example"])

        asyncio.run(verify_cache())

    def test_capture_work_is_bounded_for_frontend_use(self):
        self.assertEqual(MAX_PAGES, 3)
        self.assertEqual(MAX_SITEMAP_DOCUMENTS, 4)
        self.assertLessEqual(PAGE_TIMEOUT_MS, 12_000)


if __name__ == "__main__":
    unittest.main()

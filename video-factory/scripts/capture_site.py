#!/usr/bin/env python3
"""Bounded, local Playwright + BeautifulSoup website capture for Video Factory."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import ipaddress
import json
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from bs4 import BeautifulSoup
from playwright.async_api import BrowserContext, Playwright, Request, Route, async_playwright

MAX_PAGES = 3
MAX_SITEMAP_BYTES = 1_000_000
MAX_SITEMAP_URLS = 120
MAX_SITEMAP_DOCUMENTS = 4
SITEMAP_REQUEST_TIMEOUT_SECONDS = 1.5
SITEMAP_BUDGET_SECONDS = 7
MAX_PAGE_TEXT = 8_000
MAX_TOTAL_TEXT = 38_000
MAX_IMAGE_ASSETS = 6
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_ASSET_TOTAL_BYTES = 20 * 1024 * 1024
PAGE_TIMEOUT_MS = 12_000
REDIRECT_PROBE_TIMEOUT_SECONDS = 7
TOTAL_TIMEOUT_SECONDS = 45
BLOCKED_RESOURCE_TYPES = {"image", "media", "font"}
ALLOWED_IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/avif": ".avif"}
STOP_WORDS = set("a an and are as at be by for from has have in into is it its of on or that the their this to was were what when where which who with about your video make create tell explain introduce promote company product service user customer".split())


def normalize_url(raw_url: str) -> str:
    value = raw_url.strip()
    if not re.match(r"^[a-z][a-z\d+.-]*://", value, re.I):
        value = f"https://{value}"
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Use a public HTTP or HTTPS website without embedded credentials.")
    if parsed.port and not 1 <= parsed.port <= 65535:
        raise ValueError("The website URL contains an invalid port.")
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", parsed.query, ""))


def _hostname_is_public(hostname: str) -> bool:
    host = hostname.rstrip(".").lower()
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".test", ".invalid")):
        return False
    try:
        addresses = {ipaddress.ip_address(host.split("%", 1)[0])}
    except ValueError:
        try:
            records = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        except OSError as error:
            raise ValueError(f"Could not resolve website host '{host}': {error}") from error
        addresses = {ipaddress.ip_address(record[4][0].split("%", 1)[0]) for record in records}
    if not addresses or any(not address.is_global for address in addresses):
        return False
    return True


def _same_site_host(hostname: str, expected_host: str) -> bool:
    """Accept only the submitted host or its exact www/non-www counterpart."""
    host = hostname.lower().rstrip(".")
    expected = expected_host.lower().rstrip(".")
    if host == expected:
        return True
    if expected.startswith("www."):
        return host == expected[4:]
    return host == f"www.{expected}"


def validate_public_url(raw_url: str, expected_host: str | None = None) -> str:
    url = normalize_url(raw_url)
    parsed = urllib.parse.urlsplit(url)
    hostname = parsed.hostname or ""
    if expected_host and not _same_site_host(hostname, expected_host):
        raise ValueError("Website navigation is limited to the submitted host and its www alias.")
    if not _hostname_is_public(hostname):
        raise ValueError("Local, private, and non-public network addresses cannot be captured.")
    return url


def _same_host_url(raw_url: str, base_url: str, expected_host: str) -> str:
    url = normalize_url(urllib.parse.urljoin(base_url, raw_url))
    hostname = urllib.parse.urlsplit(url).hostname or ""
    if not _same_site_host(hostname, expected_host):
        raise ValueError("Website links are limited to the submitted host and its www alias.")
    return url


def _tokens(text: str) -> set[str]:
    return {token.lower() for token in re.findall(r"[\w]+", text, flags=re.UNICODE) if len(token) > 2 and token.lower() not in STOP_WORDS}


def relevance_score(prompt: str, text: str) -> int:
    prompt_tokens = _tokens(prompt)
    if not prompt_tokens:
        return 0
    candidate = _tokens(text)
    return sum(3 if token in text.lower() else 1 for token in prompt_tokens if token in candidate)


def _image_srcset_urls(value: Any) -> list[str]:
    if not isinstance(value, str):
        return []
    candidates = []
    for candidate in value.split(","):
        parts = candidate.strip().split()
        url = parts[0] if parts else ""
        if url and not url.startswith("data:"):
            descriptor = parts[1] if len(parts) > 1 else "1x"
            match = re.match(r"([\d.]+)(w|x)$", descriptor)
            scale = float(match.group(1)) if match else 1
            candidates.append((scale, url))
    return [url for _, url in sorted(candidates, reverse=True)]


def _image_is_decorative(image: dict[str, Any]) -> bool:
    identity = " ".join(str(image.get(key, "")) for key in ("alt", "title", "url", "class", "role", "source"))
    if str(image.get("aria-hidden", "")).lower() == "true" or str(image.get("role", "")).lower() == "presentation":
        return True
    if re.search(r"(?:^|[\W_])(?:logo|icon|favicon|sprite|avatar|pixel|tracking|analytics|beacon|badge|spinner|loader|placeholder|decorative|decoration|ornament)(?:$|[\W_])", identity, re.I):
        return True
    width = image.get("width")
    height = image.get("height")
    try:
        if width and height and (int(width) < 96 or int(height) < 72):
            return True
    except (TypeError, ValueError):
        pass
    return False


def rank_images(pages: list[dict[str, Any]], prompt: str) -> list[dict[str, Any]]:
    candidates = []
    seen = set()
    for page in pages:
        for image in page.get("images", []):
            url = image.get("url", "")
            if not url or url in seen or _image_is_decorative(image):
                continue
            seen.add(url)
            description = " ".join((image.get("alt", ""), image.get("sectionContext", ""), page.get("title", ""), page.get("description", "")))
            parsed = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qs(parsed.query)
            if "url" in query:
                description += " " + urllib.parse.unquote(query["url"][0])
            description += " " + urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1]).replace("-", " ").replace("_", " ")
            score = relevance_score(prompt, description) + int(page.get("relevance", 0))
            candidates.append({**image, "pageUrl": page.get("url", ""), "pageTitle": page.get("title", ""), "relevance": score})
    return sorted(candidates, key=lambda image: (image["relevance"], bool(image.get("alt"))), reverse=True)


class _SameHostRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, expected_host: str):
        super().__init__()
        self.expected_host = expected_host.lower().rstrip(".")

    def redirect_request(self, request: Any, response: Any, code: int, message: str, headers: Any, new_url: str) -> Any:
        target = validate_public_url(new_url, self.expected_host)
        return super().redirect_request(request, response, code, message, headers, target)


class _PublicRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow public canonical redirects before the browser host lock is set."""

    def redirect_request(self, request: Any, response: Any, code: int, message: str, headers: Any, new_url: str) -> Any:
        target = validate_public_url(new_url)
        return super().redirect_request(request, response, code, message, headers, target)


def _start_url_candidates(raw_url: str) -> list[str]:
    """Try the submitted URL first, then common www and scheme fallbacks."""
    original = normalize_url(raw_url)
    parsed = urllib.parse.urlsplit(original)
    hostname = parsed.hostname or ""
    hosts = [hostname]
    if hostname.lower().startswith("www."):
        hosts.append(hostname[4:])
    elif not _is_ip_literal(hostname):
        hosts.append(f"www.{hostname}")
    schemes = [parsed.scheme]
    if parsed.scheme == "https":
        schemes.append("http")
    elif parsed.scheme == "http":
        schemes.append("https")
    candidates = [original]
    netloc_suffix = f":{parsed.port}" if parsed.port else ""
    for scheme in schemes:
        for host in hosts:
            host_authority = f"[{host}]" if ":" in host and not host.startswith("[") else host
            candidate = urllib.parse.urlunsplit((scheme, f"{host_authority}{netloc_suffix}", parsed.path or "/", parsed.query, ""))
            if candidate not in candidates:
                candidates.append(candidate)
    return candidates[:4]


def _is_ip_literal(hostname: str) -> bool:
    try:
        ipaddress.ip_address(hostname.split("%", 1)[0])
        return True
    except ValueError:
        return False


def resolve_public_redirect(raw_url: str) -> str:
    """Resolve public canonical redirects and fall back across www/scheme variants."""
    candidates = _start_url_candidates(raw_url)
    opener = urllib.request.build_opener(_PublicRedirectHandler())
    for candidate in candidates:
        try:
            safe_candidate = validate_public_url(candidate)
            request = urllib.request.Request(
                safe_candidate,
                headers={"User-Agent": "VideoFactoryLocal/1.0", "Accept": "text/html,*/*;q=0.1", "Range": "bytes=0-0"},
            )
            try:
                response = opener.open(request, timeout=REDIRECT_PROBE_TIMEOUT_SECONDS)
            except urllib.error.HTTPError as error:
                # HTTP errors still reveal the canonical final URL; try another
                # standard alias before allowing Chromium to make the real request.
                response = error
            with response:
                final_url = validate_public_url(response.geturl())
                if getattr(response, "status", 200) < 400:
                    return final_url
        except ValueError as error:
            # A redirect to a private/non-public host is a security rejection,
            # not a reason to try a less safe fallback.
            if "Local, private, and non-public" in str(error) or "limited to the submitted host" in str(error):
                raise
            continue
        except (OSError, urllib.error.URLError, TimeoutError):
            continue
    # Let the browser surface the original site error if all probes were
    # inconclusive; the route still blocks non-public targets and host escapes.
    return validate_public_url(candidates[0])


def _image_signature_matches(mime: str, content: bytes) -> bool:
    return (
        (mime == "image/jpeg" and content.startswith(b"\xff\xd8\xff"))
        or (mime == "image/png" and content.startswith(b"\x89PNG\r\n\x1a\n"))
        or (mime == "image/webp" and content[:4] == b"RIFF" and content[8:12] == b"WEBP")
        or (mime == "image/avif" and b"ftypavif" in content[:32])
    )


def _image_dimensions(mime: str, content: bytes) -> tuple[int, int] | None:
    if mime == "image/png" and len(content) >= 24:
        return int.from_bytes(content[16:20], "big"), int.from_bytes(content[20:24], "big")
    if mime == "image/jpeg":
        offset = 2
        while offset + 9 < len(content):
            if content[offset] != 0xFF:
                offset += 1
                continue
            marker = content[offset + 1]
            offset += 2
            if marker in {0xD8, 0xD9} or 0xD0 <= marker <= 0xD7:
                continue
            if offset + 2 > len(content):
                break
            size = int.from_bytes(content[offset:offset + 2], "big")
            if marker in {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF} and size >= 7 and offset + 7 <= len(content):
                return int.from_bytes(content[offset + 5:offset + 7], "big"), int.from_bytes(content[offset + 3:offset + 5], "big")
            offset += max(2, size)
    if mime == "image/webp" and len(content) >= 30 and content[:4] == b"RIFF":
        chunk = content[12:16]
        if chunk == b"VP8X":
            return 1 + int.from_bytes(content[24:27], "little"), 1 + int.from_bytes(content[27:30], "little")
        if chunk == b"VP8L" and content[20] == 0x2F:
            bits = int.from_bytes(content[21:25], "little")
            return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
        if chunk == b"VP8 " and len(content) >= 30 and content[23:26] == b"\x9d\x01\x2a":
            return int.from_bytes(content[26:28], "little") & 0x3FFF, int.from_bytes(content[28:30], "little") & 0x3FFF
    if mime == "image/avif":
        position = content.find(b"ispe")
        if position >= 0 and position + 16 <= len(content):
            return int.from_bytes(content[position + 8:position + 12], "big"), int.from_bytes(content[position + 12:position + 16], "big")
    return None


def download_source_images(images: list[dict[str, Any]], base_url: str, assets_dir: Path) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    expected_host = urllib.parse.urlsplit(base_url).hostname or ""
    base_origin = urllib.parse.urlsplit(base_url)
    opener = urllib.request.build_opener(_SameHostRedirectHandler(expected_host))
    saved = []
    events = []
    total_bytes = 0
    assets_dir.mkdir(parents=True, exist_ok=True)
    for image in images:
        if len(saved) >= MAX_IMAGE_ASSETS or total_bytes >= MAX_ASSET_TOTAL_BYTES:
            events.append({"level": "info", "message": "Image download limit reached; remaining source images left as references."})
            break
        asset = {**image, "assetId": "", "localPath": "", "mimeType": "", "sizeBytes": 0, "downloadError": ""}
        try:
            raw_url = image["url"]
            parsed = urllib.parse.urlsplit(raw_url)
            if parsed.scheme not in {"http", "https"} or not _same_site_host(parsed.hostname or "", expected_host):
                raise ValueError("Not on the submitted website host; kept as a remote reference only.")
            safe_url = validate_public_url(raw_url, expected_host)
            request = urllib.request.Request(safe_url, headers={"User-Agent": "VideoFactoryLocal/1.0", "Accept": ",".join(ALLOWED_IMAGE_TYPES)})
            with opener.open(request, timeout=2) as response:
                final = urllib.parse.urlsplit(response.geturl())
                if final.hostname is None or not _same_site_host(final.hostname, expected_host) or final.scheme != base_origin.scheme:
                    raise ValueError("Image redirect left the submitted website host or scheme.")
                mime = response.headers.get_content_type().lower()
                if mime not in ALLOWED_IMAGE_TYPES:
                    raise ValueError(f"Unsupported image content type: {mime}.")
                declared = int(response.headers.get("Content-Length", "0") or 0)
                if declared > MAX_IMAGE_BYTES or total_bytes + declared > MAX_ASSET_TOTAL_BYTES:
                    raise ValueError("Image exceeds the local download size limit.")
                content = response.read(min(MAX_IMAGE_BYTES, MAX_ASSET_TOTAL_BYTES - total_bytes) + 1)
            if not content or len(content) > MAX_IMAGE_BYTES or len(content) + total_bytes > MAX_ASSET_TOTAL_BYTES:
                raise ValueError("Image exceeds the local download size limit or was empty.")
            if not _image_signature_matches(mime, content):
                raise ValueError("Image signature does not match its content type.")
            dimensions = _image_dimensions(mime, content)
            if dimensions and (dimensions[0] < 96 or dimensions[1] < 72 or dimensions[0] * dimensions[1] < 10_000):
                raise ValueError(f"Image is too small to be a useful visual reference ({dimensions[0]}×{dimensions[1]} pixels).")
            digest = hashlib.sha256(content).hexdigest()[:16]
            asset_id = f"img-{digest}"
            filename = f"{asset_id}{ALLOWED_IMAGE_TYPES[mime]}"
            (assets_dir / filename).write_bytes(content)
            asset.update({"assetId": asset_id, "localPath": f"capture/assets/images/{filename}", "mimeType": mime, "sizeBytes": len(content), "width": dimensions[0] if dimensions else 0, "height": dimensions[1] if dimensions else 0})
            total_bytes += len(content)
            saved.append(asset)
        except (OSError, ValueError, urllib.error.URLError, TimeoutError, KeyError) as error:
            asset["downloadError"] = str(error)[:300]
        events.append({"level": "info" if asset["assetId"] else "warning", "url": image.get("url", "")[:300], "message": f"Downloaded {asset['assetId']} ({asset['sizeBytes']} bytes)." if asset["assetId"] else f"Kept image reference: {asset['downloadError']}"})
    return saved, events


def _clean_soup(soup: BeautifulSoup) -> None:
    for header in list(soup.select("header")):
        if header.find("nav"):
            header.decompose()
    for node in list(soup.select("script, style, noscript, svg, iframe, canvas, form, nav, footer, [role='navigation'], [role='contentinfo'], [aria-hidden='true']")):
        node.decompose()
    noise = re.compile(r"(?:cookie|consent|privacy-banner|advert(?:isement)?|\bad[-_ ]|promo(?:tion)?[-_ ]?popup|newsletter[-_ ]?popup|social[-_ ]?share|breadcrumb|site[-_ ]?menu|primary[-_ ]?nav|sticky[-_ ]?header)", re.I)
    for node in list(soup.find_all(True)):
        if node.attrs is None:
            continue
        identity = " ".join([str(node.get("id", "")), " ".join(node.get("class") or []), str(node.get("aria-label", ""))])
        if identity and noise.search(identity):
            node.decompose()


def _json_ld_products(soup: BeautifulSoup) -> list[dict[str, Any]]:
    details: list[dict[str, Any]] = []

    def visit(value: Any) -> None:
        if isinstance(value, list):
            for item in value:
                visit(item)
        elif isinstance(value, dict):
            kind = value.get("@type", [])
            kinds = {kind} if isinstance(kind, str) else set(kind) if isinstance(kind, list) else set()
            if kinds.intersection({"Product", "SoftwareApplication", "Organization", "Service"}):
                item: dict[str, Any] = {}
                for key in ("name", "description", "brand", "category", "sku", "model", "applicationCategory", "operatingSystem", "color", "material", "size", "weight", "manufacturer", "mpn"):
                    field = value.get(key)
                    if isinstance(field, (str, int, float)):
                        item[key] = str(field)[:700]
                    elif isinstance(field, dict) and isinstance(field.get("name"), str):
                        item[key] = field["name"][:300]
                offers = value.get("offers")
                if isinstance(offers, dict):
                    for key in ("price", "priceCurrency", "availability"):
                        if isinstance(offers.get(key), (str, int, float)):
                            item[key] = str(offers[key])[:100]
                properties = value.get("additionalProperty")
                if isinstance(properties, dict):
                    properties = [properties]
                if isinstance(properties, list):
                    item["specifications"] = [
                        {"name": str(prop.get("name", ""))[:160], "value": str(prop.get("value", ""))[:300]}
                        for prop in properties
                        if isinstance(prop, dict) and prop.get("name") and prop.get("value") is not None
                    ][:30]
                if item:
                    details.append(item)
            for key, child in value.items():
                if key in {"@graph", "mainEntity", "hasOfferCatalog"}:
                    visit(child)

    for script in soup.select('script[type="application/ld+json"]'):
        try:
            visit(json.loads(script.string or script.get_text()))
        except (json.JSONDecodeError, TypeError):
            continue
    return details[:20]


def extract_page(html: str, page_url: str, prompt: str, expected_host: str) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    structured_details = _json_ld_products(soup)
    title = soup.title.get_text(" ", strip=True) if soup.title else ""
    description = ""
    for selector, attribute in (("meta[name='description']", "content"), ("meta[property='og:description']", "content")):
        tag = soup.select_one(selector)
        if tag and tag.get(attribute):
            description = str(tag.get(attribute)).strip()
            break

    _clean_soup(soup)
    main = soup.select_one("main, article, [role='main']") or soup.body or soup
    headings = [tag.get_text(" ", strip=True) for tag in main.select("h1, h2, h3")]
    headings = [text for text in headings if text][:45]
    paragraphs = []
    for tag in main.select("p, li, dt, dd, blockquote, [itemprop='description']"):
        text = re.sub(r"\s+", " ", tag.get_text(" ", strip=True)).strip()
        if len(text) >= 24 and text not in paragraphs:
            paragraphs.append(text[:1200])
    body_text = re.sub(r"\s+", " ", main.get_text(" ", strip=True)).strip()

    links: list[dict[str, str]] = []
    seen_links: set[str] = set()
    for anchor in soup.select("a[href]"):
        label = re.sub(r"\s+", " ", anchor.get_text(" ", strip=True)).strip()
        try:
            href = _same_host_url(str(anchor.get("href")), page_url, expected_host)
        except (ValueError, OSError):
            continue
        normalized = urllib.parse.urlsplit(href)
        href = urllib.parse.urlunsplit((normalized.scheme, normalized.netloc, normalized.path.rstrip("/") or "/", normalized.query, ""))
        if href not in seen_links and href != page_url and label:
            links.append({"text": label[:180], "url": href})
            seen_links.add(href)

    images: list[dict[str, Any]] = []
    seen_images: set[str] = set()
    og_alt_tag = soup.select_one("meta[property='og:image:alt']")
    og_alt = str(og_alt_tag.get("content", "")) if og_alt_tag else ""
    for tag in soup.select("meta[property='og:image'], meta[name='twitter:image'], meta[property='twitter:image'], link[rel='image_src']"):
        src = tag.get("content") or tag.get("href")
        if not src:
            continue
        absolute = urllib.parse.urljoin(page_url, str(src))
        parsed = urllib.parse.urlsplit(absolute)
        if parsed.scheme in {"http", "https"} and parsed.hostname and absolute not in seen_images:
            candidate = {
                "alt": og_alt[:240],
                "url": absolute[:1200],
                "source": "open-graph" if tag.get("property") == "og:image" else "social-metadata",
                "sectionContext": f"{title} {description}"[:600],
            }
            if not _image_is_decorative(candidate):
                images.append(candidate)
                seen_images.add(absolute)

    for image in soup.select("img, picture source"):
        sources = []
        if image.get("data-rendered-src"):
            sources.append(str(image.get("data-rendered-src")))
        for attribute in ("srcset", "data-srcset", "data-lazy-srcset"):
            sources.extend(_image_srcset_urls(image.get(attribute)))
        for attribute in ("data-src", "data-lazy-src", "data-original"):
            if image.get(attribute):
                sources.append(str(image.get(attribute)))
        if image.get("src"):
            sources.append(str(image.get("src")))
        parent = image.find_parent(["figure", "article", "section", "li"]) or image.parent
        section_context = re.sub(r"\s+", " ", parent.get_text(" ", strip=True))[:600] if parent else ""
        identity = " ".join(str(image.get(key, "")) for key in ("class", "id", "role", "aria-label"))
        label = str(image.get("alt") or image.get("title") or image.get("aria-label") or "").strip()
        for src in sources:
            absolute = urllib.parse.urljoin(page_url, src)
            parsed = urllib.parse.urlsplit(absolute)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname or absolute in seen_images:
                continue
            candidate = {
                "alt": label[:240],
                "url": absolute[:1200],
                "source": "rendered-image" if image.name == "img" else "picture-source",
                "sectionContext": section_context,
                "class": identity[:240],
                "role": str(image.get("role", "")),
                "aria-hidden": str(image.get("aria-hidden", "")),
                "width": image.get("width", ""),
                "height": image.get("height", ""),
            }
            if not _image_is_decorative(candidate):
                images.append(candidate)
                seen_images.add(absolute)
            break

    for element in soup.select("[style*='background-image']"):
        style = str(element.get("style", ""))
        urls = re.findall(r"url\([\"']?([^\"')]+)", style, re.I)
        label = str(element.get("aria-label") or element.get("title") or "").strip()
        section_context = re.sub(r"\s+", " ", element.get_text(" ", strip=True))[:600]
        for src in urls:
            absolute = urllib.parse.urljoin(page_url, src)
            parsed = urllib.parse.urlsplit(absolute)
            candidate = {"alt": label[:240], "url": absolute[:1200], "source": "css-background", "sectionContext": section_context}
            if parsed.scheme in {"http", "https"} and parsed.hostname and absolute not in seen_images and not _image_is_decorative(candidate):
                images.append(candidate)
                seen_images.add(absolute)

    videos: list[dict[str, str]] = []
    seen_videos: set[str] = set()
    for video in soup.select("video"):
        poster = urllib.parse.urljoin(page_url, str(video.get("poster", ""))) if video.get("poster") else ""
        label = str(video.get("aria-label") or video.get("title") or "Video poster").strip()
        if poster and poster not in seen_images:
            parsed_poster = urllib.parse.urlsplit(poster)
            if parsed_poster.scheme in {"http", "https"} and parsed_poster.hostname:
                images.append({"alt": label[:240], "url": poster[:1200], "source": "video-poster", "sectionContext": ""})
                seen_images.add(poster)
        video_sources = [str(video.get("src", ""))] if video.get("src") else []
        video_sources.extend(str(source.get("src", "")) for source in video.select("source[src]"))
        for source in video_sources:
            absolute = urllib.parse.urljoin(page_url, source)
            parsed = urllib.parse.urlsplit(absolute)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname or absolute in seen_videos:
                continue
            videos.append({"url": absolute[:1200], "poster": poster[:1200]})
            seen_videos.add(absolute)

    page = {
        "url": page_url,
        "title": title[:300],
        "description": description[:1200],
        "headings": headings,
        "text": body_text[:MAX_PAGE_TEXT],
        "paragraphs": paragraphs[:80],
        "structuredDetails": structured_details,
        "links": links[:100],
        "images": images[:100],
        "videos": videos[:30],
    }
    page["relevance"] = relevance_score(prompt, " ".join([title, description, *headings, body_text[:5000], json.dumps(structured_details, ensure_ascii=False)]))
    raw_facts = (
        [{"kind": "page-description", "text": description}] if description else []
    ) + [
        {"kind": "heading", "text": heading} for heading in headings
    ] + [
        {"kind": "page-copy", "text": paragraph} for paragraph in paragraphs
    ] + [
        {"kind": "structured-detail", "text": f"{key}: {value}"}
        for item in structured_details for key, value in item.items()
    ]
    page["facts"] = [
        {"evidenceId": f"fact-{hashlib.sha256((page_url + fact['kind'] + fact['text']).encode('utf-8')).hexdigest()[:14]}", **fact, "sourceUrl": page_url}
        for fact in raw_facts
    ]
    return page


def _parse_sitemap_document(data: bytes, base_url: str, expected_host: str) -> tuple[list[str], bool]:
    if len(data) > MAX_SITEMAP_BYTES or b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        return [], False
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return [], False
    is_index = root.tag.rsplit("}", 1)[-1].lower() == "sitemapindex"
    urls: list[str] = []
    for element in root.iter():
        if element.tag.rsplit("}", 1)[-1].lower() != "loc" or not element.text:
            continue
        try:
            candidate = _same_host_url(element.text.strip(), base_url, expected_host)
        except ValueError:
            continue
        if candidate not in urls:
            urls.append(candidate)
        if len(urls) >= MAX_SITEMAP_URLS:
            break
    return urls, is_index


def parse_sitemap_xml(data: bytes, base_url: str, expected_host: str) -> list[str]:
    return _parse_sitemap_document(data, base_url, expected_host)[0]


def rank_pages(pages: list[dict[str, Any]], prompt: str) -> list[dict[str, Any]]:
    ranked = [dict(page) for page in pages]
    for page in ranked:
        page["relevance"] = relevance_score(prompt, " ".join([
            str(page.get("title", "")), str(page.get("description", "")),
            " ".join(page.get("headings", [])), str(page.get("text", "")),
            json.dumps(page.get("structuredDetails", []), ensure_ascii=False),
        ]))
    return sorted(ranked, key=lambda page: (page["relevance"], page.get("url", "")), reverse=True)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, expected_host: str):
        super().__init__()
        self.expected_host = expected_host

    def redirect_request(self, request: Any, response: Any, code: int, message: str, headers: Any, new_url: str) -> Any:
        validate_public_url(new_url, self.expected_host)
        return super().redirect_request(request, response, code, message, headers, new_url)


def _download_sitemap(url: str, expected_host: str) -> bytes:
    safe_url = validate_public_url(url, expected_host)
    opener = urllib.request.build_opener(_SafeRedirectHandler(expected_host))
    request = urllib.request.Request(safe_url, headers={"User-Agent": "VideoFactoryLocal/1.0", "Accept": "application/xml,text/xml;q=0.9,*/*;q=0.1"})
    with opener.open(request, timeout=SITEMAP_REQUEST_TIMEOUT_SECONDS) as response:
        if response.status >= 400:
            return b""
        data = response.read(MAX_SITEMAP_BYTES + 1)
    if len(data) > MAX_SITEMAP_BYTES or b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        return b""
    return data


def discover_sitemap_urls(base_url: str, expected_host: str) -> list[str]:
    robots_url = urllib.parse.urljoin(base_url, "/robots.txt")
    sitemap_urls = [urllib.parse.urljoin(base_url, "/sitemap.xml")]
    try:
        robots = _download_sitemap(robots_url, expected_host).decode("utf-8", errors="replace")
        sitemap_urls.extend(re.findall(r"(?im)^\s*sitemap:\s*(\S+)", robots)[:5])
    except (OSError, ValueError, urllib.error.URLError, TimeoutError):
        pass

    found: list[str] = []
    seen_sitemaps: set[str] = set()
    sitemap_queue = list(sitemap_urls)
    sitemap_started = time.monotonic()
    while (sitemap_queue and len(seen_sitemaps) < MAX_SITEMAP_DOCUMENTS
           and len(found) < MAX_SITEMAP_URLS
           and time.monotonic() - sitemap_started < SITEMAP_BUDGET_SECONDS):
        sitemap_url = sitemap_queue.pop(0)
        try:
            normalized_sitemap = _same_host_url(sitemap_url, base_url, expected_host)
            if normalized_sitemap in seen_sitemaps:
                continue
            seen_sitemaps.add(normalized_sitemap)
            data = _download_sitemap(normalized_sitemap, expected_host)
            if not data:
                continue
            candidates, is_index = _parse_sitemap_document(data, base_url, expected_host)
            if is_index:
                sitemap_queue.extend(candidate for candidate in candidates if candidate not in seen_sitemaps)
            else:
                found.extend(candidate for candidate in candidates if candidate not in found)
        except (OSError, ValueError, urllib.error.URLError, TimeoutError):
            continue
    return found


async def _is_public_host_cached(hostname: str, cache: dict[str, asyncio.Task[bool]], resolver=None) -> bool:
    normalized = hostname.lower().rstrip(".")
    task = cache.get(normalized)
    if task is None:
        check = resolver or _hostname_is_public
        task = asyncio.create_task(asyncio.to_thread(check, normalized))
        cache[normalized] = task
    try:
        return await task
    except Exception:
        cache.pop(normalized, None)
        return False


async def _route_request(route: Route, request: Request, expected_host: str, host_cache: dict[str, asyncio.Task[bool]]) -> None:
    parsed = urllib.parse.urlsplit(request.url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        await route.abort()
        return
    hostname = parsed.hostname.lower().rstrip(".")
    if request.resource_type in BLOCKED_RESOURCE_TYPES:
        await route.abort("blockedbyclient")
        return
    try:
        is_public = await _is_public_host_cached(hostname, host_cache)
    except (ValueError, OSError):
        is_public = False
    if not is_public:
        await route.abort("blockedbyclient")
        return
    # The browser only navigates on the resolved canonical host or its exact
    # www/non-www counterpart. Other public hosts are allowed for page resources,
    # while local/private targets are blocked for every request.
    if request.is_navigation_request() and not _same_site_host(hostname, expected_host):
        await route.abort("blockedbyclient")
        return
    await route.continue_()


async def capture_site(raw_url: str, prompt: str, output_dir: Path) -> dict[str, Any]:
    submitted_url = validate_public_url(raw_url)
    base_url = await asyncio.wait_for(
        asyncio.to_thread(resolve_public_redirect, submitted_url),
        timeout=REDIRECT_PROBE_TIMEOUT_SECONDS * 4 + 1,
    )
    expected_host = urllib.parse.urlsplit(base_url).hostname or ""
    started = time.monotonic()
    if base_url != submitted_url:
        print(f"CAPTURE_PROGRESS Resolved the submitted address to its public canonical URL: {base_url}", flush=True)
    print("CAPTURE_PROGRESS Checking robots.txt and sitemap for relevant pages.", flush=True)
    try:
        sitemap_urls = await asyncio.wait_for(
            asyncio.to_thread(discover_sitemap_urls, base_url, expected_host),
            timeout=SITEMAP_BUDGET_SECONDS + 1,
        )
    except (TimeoutError, asyncio.TimeoutError):
        sitemap_urls = []
        print("CAPTURE_PROGRESS Sitemap check timed out; continuing with internal links.", flush=True)
    browser: Any = None
    context: BrowserContext | None = None
    playwright: Playwright | None = None
    pages: list[dict[str, Any]] = []
    brand_style: dict[str, Any] = {}
    queue: list[tuple[int, str]] = []
    queued = {base_url}
    try:
        playwright = await async_playwright().start()
        browser = await playwright.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking", "--disable-extensions"])
        context = await browser.new_context(java_script_enabled=True, service_workers="block", viewport={"width": 1365, "height": 900}, device_scale_factor=1)
        host_cache: dict[str, asyncio.Task[bool]] = {}
        await context.route("**/*", lambda route, request: _route_request(route, request, expected_host, host_cache))
        page = await context.new_page()
        candidates = sorted(sitemap_urls, key=lambda url: relevance_score(prompt, url), reverse=True)
        queue.extend((relevance_score(prompt, url), url) for url in candidates)
        queue.insert(0, (10_000, base_url))

        while queue and len(pages) < MAX_PAGES and time.monotonic() - started < TOTAL_TIMEOUT_SECONDS:
            queue.sort(key=lambda entry: entry[0], reverse=True)
            _, target = queue.pop(0)
            if target in {page["url"] for page in pages}:
                continue
            try:
                safe_target = validate_public_url(target, expected_host)
                print(f"CAPTURE_PROGRESS Reading page {len(pages) + 1} of {MAX_PAGES}: {urllib.parse.urlsplit(safe_target).path or '/'}", flush=True)
                response = await page.goto(safe_target, wait_until="domcontentloaded", timeout=PAGE_TIMEOUT_MS)
                if response is not None and response.status >= 400:
                    continue
                final_url = validate_public_url(page.url, expected_host)
                await page.wait_for_timeout(250)
                html = await page.content()
                try:
                    await page.evaluate("""() => document.querySelectorAll('img').forEach((image) => {
                      if (image.currentSrc) image.setAttribute('data-rendered-src', image.currentSrc);
                    })""")
                    html = await page.content()
                    if not brand_style:
                        brand_style = await page.evaluate("""() => {
                          const metaTheme = document.querySelector('meta[name="theme-color"]')?.getAttribute('content') || '';
                          const bodyStyle = getComputedStyle(document.body || document.documentElement);
                          const heading = document.querySelector('h1, h2');
                          const fontSource = heading ? getComputedStyle(heading).fontFamily : bodyStyle.fontFamily;
                          const fontFamily = String(fontSource || '').split(',')[0].replace(/["']/g, '').trim();
                          const candidates = [...document.querySelectorAll('a[href], button, [role="button"]')].slice(0, 40);
                          let accentColor = '';
                          for (const el of candidates) {
                            const bg = getComputedStyle(el).backgroundColor;
                            if (bg && !/^rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(bg) && !/^rgb\(\s*(?:255,\s*255,\s*255|0,\s*0,\s*0|24[0-9],\s*24[0-9],\s*24[0-9])\s*\)$/i.test(bg)) {
                              accentColor = bg;
                              break;
                            }
                          }
                          return { themeColor: metaTheme.trim(), accentColor, fontFamily };
                        }""") or {}
                except Exception:  # noqa: BLE001 - markup extraction still works without browser image state
                    pass
                extracted = extract_page(html, final_url, prompt, expected_host)
                pages.append(extracted)
                print(f"CAPTURE_PROGRESS Read page {len(pages)} of {MAX_PAGES}.", flush=True)
                for link in extracted["links"]:
                    link_url = link["url"]
                    if link_url in queued or len(queued) >= MAX_SITEMAP_URLS + MAX_PAGES * 30:
                        continue
                    queued.add(link_url)
                    score = relevance_score(prompt, f"{link['text']} {link_url}")
                    if score > 0:
                        queue.append((score, link_url))
            except Exception as error:  # noqa: BLE001 - individual pages are best-effort
                print(f"Skipped {target}: {error}", file=sys.stderr)
                continue

        if not pages:
            raise RuntimeError("The website did not return any extractable pages. Check its address and try again.")
        selected = rank_pages(pages, prompt)[:MAX_PAGES]
        total_remaining = MAX_TOTAL_TEXT
        for page_data in selected:
            page_data["text"] = page_data["text"][: min(MAX_PAGE_TEXT, total_remaining)]
            total_remaining -= len(page_data["text"])

        output_dir.mkdir(parents=True, exist_ok=True)
        extracted_dir = output_dir / "extracted"
        extracted_dir.mkdir(parents=True, exist_ok=True)
        crawl_events = [
            {"level": "info", "message": f"Started Chromium capture for {base_url}.", "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
            {"level": "info", "message": f"Sitemap candidates found: {len(sitemap_urls)}."},
            *[{"level": "info", "message": f"Captured page (relevance {page['relevance']}): {page['url']}"} for page in pages],
        ]
        ranked_assets = rank_images(selected, prompt)
        local_assets, asset_events = await asyncio.to_thread(
            download_source_images,
            ranked_assets,
            base_url,
            output_dir / "assets" / "images",
        )
        crawl_events.extend(asset_events)
        assets_by_url = {asset["url"]: asset for asset in local_assets}
        for page_data in selected:
            for image in page_data["images"]:
                downloaded = assets_by_url.get(image["url"])
                if downloaded:
                    image.update({key: downloaded[key] for key in ("assetId", "localPath", "mimeType", "sizeBytes")})
        (extracted_dir / "site-content.json").write_text(json.dumps({
            "sourceUrl": base_url,
            "prompt": prompt[:1000],
            "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "pagesVisited": len(pages),
            "pages": selected,
            "assets": local_assets,
            **({"brandStyle": brand_style} if brand_style else {}),
            "assetPolicy": {"maxAssets": MAX_IMAGE_ASSETS, "maxFileBytes": MAX_IMAGE_BYTES, "maxTotalBytes": MAX_ASSET_TOTAL_BYTES, "origin": "same-host only"},
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (extracted_dir / "capture-log.jsonl").write_text("\n".join(json.dumps(event, ensure_ascii=False) for event in crawl_events) + "\n", encoding="utf-8")

        lines = [f"Website: {base_url}", f"Video brief: {prompt.strip()}", "", "Relevant pages, ranked against the brief:"]
        lines.append(f"Capture summary: {len(pages)} rendered pages visited; {len(local_assets)} same-host images downloaded; up to {MAX_IMAGE_ASSETS} assets / {MAX_IMAGE_BYTES // (1024 * 1024)} MB per asset.")
        for index, page_data in enumerate(selected, 1):
            lines.extend(["", f"## Page {index}: {page_data['title'] or page_data['url']}", f"URL: {page_data['url']}"])
            if page_data["description"]:
                lines.append(f"Description: {page_data['description']}")
            if page_data["headings"]:
                lines.append("Headings: " + " | ".join(page_data["headings"][:20]))
            if page_data["structuredDetails"]:
                lines.append("Structured product/company details (source metadata): " + json.dumps(page_data["structuredDetails"], ensure_ascii=False))
            for fact in page_data["facts"][:80]:
                lines.append(f"[EVIDENCE {fact['evidenceId']} · SOURCE {fact['sourceUrl']} · {fact['kind']}] {fact['text']}")
            if page_data["text"]:
                lines.extend(["", page_data["text"]])
            if page_data["links"]:
                lines.append("Relevant internal links: " + " | ".join(f"{link['text']} ({link['url']})" for link in page_data["links"][:20]))
            if page_data["images"]:
                descriptive_images = [
                    f"{image.get('assetId', 'reference-only')}: {image['alt']} ({image['url']})" if image["alt"] else f"{image.get('assetId', 'reference-only')}: {image['url']}"
                    for image in page_data["images"][:20]
                ]
                lines.append("Website image assets (asset IDs are downloaded/available when not reference-only; use actual imagery only when it fits the scene): " + " | ".join(descriptive_images))
            if page_data["videos"]:
                lines.append("Website video references (large video files are not downloaded; use a poster only when it was captured as an approved image asset): " + " | ".join(video["url"] for video in page_data["videos"][:8]))
        (extracted_dir / "visible-text.txt").write_text("\n".join(lines)[:MAX_TOTAL_TEXT] + "\n", encoding="utf-8")
        return {"pagesVisited": len(pages), "selectedPages": len(selected), "elapsedSeconds": round(time.monotonic() - started, 2), "output": str(output_dir)}
    finally:
        if context is not None:
            try:
                await context.close()
            except Exception:  # noqa: BLE001 - continue releasing browser resources
                pass
        if browser is not None:
            try:
                await browser.close()
            except Exception:  # noqa: BLE001 - continue releasing the Playwright driver
                pass
        if playwright is not None:
            try:
                await playwright.stop()
            except Exception:  # noqa: BLE001 - cleanup must not mask capture results
                pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Capture relevant rendered website content for Video Factory.")
    parser.add_argument("url")
    parser.add_argument("prompt")
    parser.add_argument("output_dir", type=Path)
    args = parser.parse_args()
    try:
        result = asyncio.run(asyncio.wait_for(capture_site(args.url, args.prompt, args.output_dir), timeout=TOTAL_TIMEOUT_SECONDS + 15))
    except (ValueError, RuntimeError, asyncio.TimeoutError) as error:
        print(f"Website capture failed: {error}", file=sys.stderr)
        return 1
    except Exception as error:  # noqa: BLE001 - make CLI failures clear to the frontend
        print(f"Website capture failed: {error}", file=sys.stderr)
        return 1
    result_path = args.output_dir / "extracted" / "capture-result.json"
    result_path.write_text(json.dumps({"status": "complete", **result}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

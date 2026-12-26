"""The HTTP endpoint: receive, check, store. Never log or echo what people wrote."""

import asyncio
import hashlib
import json
import logging
import re
from collections.abc import Awaitable, Callable, Collection, Hashable
from dataclasses import dataclass, replace
from importlib.resources import files
from ipaddress import IPv6Address, IPv6Network, ip_address
from typing import cast
from uuid import UUID

from fastapi import APIRouter, Request, Response
from starlette.background import BackgroundTask
from starlette.requests import ClientDisconnect

from feedback_kit.limits import Limits
from feedback_kit.store import Entry, Store

log = logging.getLogger("feedback_kit")

BODY_BYTES = 32 * 1024
BODY_SECONDS = 10
MESSAGE_CHARS = 4000
PAGE_CHARS = 500
EMAIL_CHARS = 254
CONTEXT_FIELDS = 10
LABEL_CHARS = 40
VALUE_CHARS = 1000
# One entry at a time, so a slow database holds at most one of the host's connections.
SLOTS = 1
WAITING = 10
WAIT_SECONDS = 3
STORE_SECONDS = 5
ACCOUNT_SECONDS = 10
NOTIFY_SECONDS = 10

APP = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
KIND = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}")
ORIGIN = re.compile(r"https?://[^/?#@\s]+")
# Nothing that could add recipients or headers to a mailto: link.
EMAIL = re.compile(r"[^@\s?&,;:<>()\[\]\\\"/]+@[^@\s?&,;:<>()\[\]\\\"/]+")
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# Lone surrogates cannot be stored as UTF-8, NUL not at all.
LINE_BREAKING = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
TEXT_BREAKING = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]")
FIELDS = {"id", "app", "kind", "message", "page", "context", "email", "contact"}


@dataclass(frozen=True)
class Notice:
    """What a notification gets: never the content."""

    id: UUID
    app: str
    kind: str


def peer(request: Request) -> Hashable:
    """The direct peer's address, with IPv6 grouped by /64, which one subscriber usually holds."""
    host = request.client.host if request.client else ""
    try:
        address = ip_address(host)
    except ValueError:
        return host
    if isinstance(address, IPv6Address):
        return address.ipv4_mapped or IPv6Network((int(address), 64), strict=False)
    return address


def _answer(
    status: int, error: str = "", headers: dict[str, str] | None = None, *, retry_after: int = 0
) -> Response:
    headers = dict(headers or {})
    if retry_after:
        headers["Retry-After"] = str(retry_after)
    body = json.dumps({"error": error}) if error else None
    return Response(body, status, headers, media_type="application/json" if body else None)


def _line(value: object, most: int, *, empty: bool = True) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    if len(value) > most or LINE_BREAKING.search(value) or (not value and not empty):
        return None
    return value


def _parse(data: object, apps: Collection[str], accounts: bool) -> tuple[Entry, bool] | str:
    """Return the entry and whether the person may be contacted through their account, or the name
    of the first field that is wrong."""
    if not isinstance(data, dict) or not set(cast(dict[str, object], data)) <= FIELDS:
        return "body"
    fields = cast(dict[str, object], data)
    app = fields.get("app")
    if not isinstance(app, str) or app not in apps:
        return "app"
    kind = fields.get("kind")
    if not isinstance(kind, str) or not KIND.fullmatch(kind):
        return "kind"
    message = fields.get("message")
    if not isinstance(message, str):
        return "message"
    message = message.strip()
    if not message or len(message) > MESSAGE_CHARS or TEXT_BREAKING.search(message):
        return "message"
    page = _line(fields.get("page", ""), PAGE_CHARS * 2)
    if page is None:
        return "page"
    page = re.split(r"[?#]", page, maxsplit=1)[0]
    # A path on the app's own site: //host and backslashes lead elsewhere.
    if len(page) > PAGE_CHARS or (page and (page[:1] != "/" or page[:2] == "//" or "\\" in page)):
        return "page"
    context: dict[str, str] = {}
    supplied = fields.get("context", {})
    if not isinstance(supplied, dict) or len(cast(dict[str, object], supplied)) > CONTEXT_FIELDS:
        return "context"
    for label, value in cast(dict[str, object], supplied).items():
        label = _line(label, LABEL_CHARS, empty=False)
        if (
            label is None
            or not isinstance(value, str)
            or len(value) > VALUE_CHARS
            or TEXT_BREAKING.search(value)
        ):
            return "context"
        context[label] = value
    email = _line(fields.get("email", ""), EMAIL_CHARS)
    if email is None or (email and not EMAIL.fullmatch(email)):
        return "email"
    # Either an address or the account, and the account only where the host can check it.
    contact = fields.get("contact", False)
    if not isinstance(contact, bool) or (contact and (email or not accounts)):
        return "contact"
    id = fields.get("id")
    if id is None:
        return Entry(app, kind, message, page, context, email or None), contact
    if not isinstance(id, str) or not ID.fullmatch(id):
        return "id"
    return Entry(app, kind, message, page, context, email or None, id=UUID(id)), contact


async def _read(request: Request) -> bytes | None:
    """The body, or None if it is larger than allowed. Counts what arrives, not what is claimed."""
    length = request.headers.get("content-length", "")
    if length and (not length.isdigit() or int(length) > BODY_BYTES):
        return None
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > BODY_BYTES:
            return None
    return bytes(body)


def _widget() -> tuple[bytes, str] | None:
    try:
        source = files("feedback_kit").joinpath("widget.js").read_bytes()
    except FileNotFoundError:
        # Built from a checkout without scripts/build.sh. The endpoint still works.
        log.warning("feedback widget.js is missing from the package: run scripts/build.sh")
        return None
    return source, '"' + hashlib.sha256(source).hexdigest()[:16] + '"'


def router(
    store: Store,
    *,
    apps: Collection[str],
    origins: Collection[str] = (),
    client: Callable[[Request], Hashable] = peer,
    per_day: int = 1000,
    notify: Callable[[Notice], Awaitable[None]] | None = None,
    account: Callable[[Request], Awaitable[str | None]] | None = None,
) -> APIRouter:
    """Mount with a prefix, such as /api/feedback.

    origins: pages on other origins that may send. Pages on the endpoint's own host always may.
    client: the visitor's address, for limits only. Behind a proxy, take it from what the proxy
    sets, never from a header a browser can forge.
    account: the signed-in visitor's account, or None if their session is over. Called only for a
    person who ticks that they may be contacted through it, which is refused without this.
    """
    apps = frozenset(apps)
    origins = frozenset(origins)
    for app in apps:
        if not APP.fullmatch(app):
            raise ValueError(f"app names are lowercase letters, digits, - and _, not {app!r}")
    for origin in origins:
        if not ORIGIN.fullmatch(origin):
            raise ValueError(f"an origin is scheme://host[:port], not {origin!r}")
    limits = Limits(per_day)
    slots = asyncio.Semaphore(SLOTS)
    waiting = 0
    # Read when first asked for, so a host that bundles the widget itself never needs the file.
    widget: list[tuple[bytes, str] | None] = []
    api = APIRouter()

    def allowed(request: Request) -> tuple[bool, dict[str, str]]:
        """Whether the page may send, and the CORS headers for its answer."""
        supplied = request.headers.getlist("origin")
        if len(supplied) != 1:
            return False, {}
        [origin] = supplied
        if origin in origins:
            return True, {
                "Access-Control-Allow-Origin": origin,
                # So the widget can wait as long as it is asked to.
                "Access-Control-Expose-Headers": "Retry-After",
                "Vary": "Origin",
            }
        host = request.headers.getlist("host")
        return host == [origin.partition("://")[2]] and origin != "null", {"Vary": "Origin"}

    @api.get("/widget.js", include_in_schema=False)
    async def script(request: Request) -> Response:  # pyright: ignore[reportUnusedFunction]
        if not widget:
            widget.append(_widget())
        if widget[0] is None:
            return Response(status_code=404)
        source, etag = widget[0]
        headers = {
            "ETag": etag,
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "cross-origin",
        }
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return Response(source, headers=headers, media_type="text/javascript; charset=utf-8")

    @api.options("", include_in_schema=False)
    async def preflight(request: Request) -> Response:  # pyright: ignore[reportUnusedFunction]
        ok, headers = allowed(request)
        if not ok or "Access-Control-Allow-Origin" not in headers:
            return _answer(403, "origin", headers)
        headers |= {
            "Access-Control-Allow-Methods": "POST",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "86400",
        }
        return _answer(204, "", headers)

    @api.post("", include_in_schema=False)
    async def receive(request: Request) -> Response:  # pyright: ignore[reportUnusedFunction]
        nonlocal waiting
        ok, cors = allowed(request)
        if not ok:
            return _answer(403, "origin", cors)
        visitor = client(request)
        if wait := limits.visitor(visitor):
            return _answer(429, "rate_limited", cors, retry_after=wait)
        content_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
        if content_type != "application/json":
            return _answer(415, "content_type", cors)
        try:
            async with asyncio.timeout(BODY_SECONDS):
                body = await _read(request)
        except TimeoutError:
            return _answer(408, "timeout", cors)
        except ClientDisconnect:
            return _answer(400, "body", cors)
        if body is None:
            return _answer(413, "too_large", cors)
        try:
            data: object = json.loads(body)
        except (ValueError, RecursionError):
            return _answer(400, "body", cors)
        parsed = _parse(data, apps, account is not None)
        if isinstance(parsed, str):
            return _answer(400, parsed, cors)
        entry, contact = parsed
        # The browser sends its cookie only to its own host, so other origins never link an account.
        if contact and "Access-Control-Allow-Origin" in cors:
            return _answer(400, "contact", cors)
        if wait := limits.app(entry.app):
            return _answer(429, "rate_limited", cors, retry_after=wait)
        if contact and account:
            # Before the database slot, so a slow check never holds it.
            try:
                async with asyncio.timeout(ACCOUNT_SECONDS):
                    found = await account(request)
            except Exception as error:
                log.warning("feedback account not checked: %s", type(error).__name__)
                limits.refund(visitor, entry.app)
                return _answer(503, "unavailable", cors, retry_after=WAIT_SECONDS)
            if found is None:
                return _answer(401, "signed_out", cors)
            entry = replace(entry, account=found)
        if waiting >= WAITING:
            return _answer(503, "busy", cors, retry_after=WAIT_SECONDS)
        waiting += 1
        try:
            async with asyncio.timeout(WAIT_SECONDS):
                await slots.acquire()
        except TimeoutError:
            return _answer(503, "busy", cors, retry_after=WAIT_SECONDS)
        finally:
            waiting -= 1
        try:
            async with asyncio.timeout(STORE_SECONDS):
                new = await store.add(entry)
        except Exception as error:
            # Database errors can quote stored values, so only the type is logged. After a
            # timeout the commit may still happen: the widget's repeat then finds the entry.
            log.warning("feedback not confirmed: %s", type(error).__name__)
            # A failing database is not the visitor's doing. A full queue is not refunded,
            # so a flood cannot keep it full.
            limits.refund(visitor, entry.app)
            return _answer(503, "unavailable", cors, retry_after=WAIT_SECONDS)
        finally:
            slots.release()
        # A repeated ID gets the same answer, whether it was stored now or before, and by whom.
        response = Response(json.dumps({"id": str(entry.id)}), 201, cors, "application/json")
        if not new:
            return response
        log.info("feedback stored: %s app=%s kind=%s", entry.id, entry.app, entry.kind)
        if notify:
            notice = Notice(entry.id, entry.app, entry.kind)
            response.background = BackgroundTask(_notify, notify, notice)
        return response

    return api


async def _notify(notify: Callable[[Notice], Awaitable[None]], notice: Notice) -> None:
    try:
        async with asyncio.timeout(NOTIFY_SECONDS):
            await notify(notice)
    except Exception as error:
        log.warning("feedback notification failed: %s", type(error).__name__)

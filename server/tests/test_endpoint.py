import asyncio
import json
import logging
import sys
import time
from collections.abc import Hashable
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from fastapi import Request
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from feedback_kit import Notice, Store, peer
from tests.conftest import ADMIN_URL, Serve, engine_as

ENTRY = {"app": "demo", "kind": "general", "message": "The search is slow", "page": "/papers"}


@pytest.mark.parametrize(
    ("host", "key"),
    [
        ("203.0.113.9", "203.0.113.9"),
        ("::ffff:203.0.113.9", "203.0.113.9"),
        ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
        ("fe80::1%eth0", "fe80::/64"),
    ],
)
def test_groups_a_visitor_by_subscriber(host: str, key: str) -> None:
    request = Request({"type": "http", "client": (host, 1234), "headers": []})
    assert str(peer(request)) == key


def anyone(_: Request) -> Hashable:
    return uuid4()


async def rows(admin: AsyncEngine) -> list[dict[str, Any]]:
    async with admin.connect() as connection:
        result = await connection.execute(
            text("SELECT * FROM feedback.entries ORDER BY created_at")
        )
        return [dict(row) for row in result.mappings()]


async def test_stores_what_the_form_showed(serve: Serve, clean: AsyncEngine) -> None:
    client = await serve()
    entry = ENTRY | {
        "page": "/papers/42?q=private#top",
        "context": {"Paper ID": "42", "search": "graph\nneural"},
        "email": " ada@example.org ",
    }
    response = await client.post("/api/feedback", json=entry)
    assert response.status_code == 201
    [row] = await rows(clean)
    assert str(row["id"]) == response.json()["id"]
    assert row["page"] == "/papers/42"
    assert row["context"] == {"Paper ID": "42", "search": "graph\nneural"}
    assert (row["app"], row["kind"], row["email"], row["status"]) == (
        "demo",
        "general",
        "ada@example.org",
        "new",
    )
    assert "access-control-allow-origin" not in response.headers


async def test_stores_no_email_when_none_is_given(serve: Serve, clean: AsyncEngine) -> None:
    client = await serve()
    assert (await client.post("/api/feedback", json=ENTRY | {"email": ""})).status_code == 201
    [row] = await rows(clean)
    assert row["email"] is None and row["context"] == {}


async def test_stores_a_repeated_id_once_and_answers_alike(
    serve: Serve, clean: AsyncEngine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO, "feedback_kit")
    client = await serve()
    id = str(uuid4())
    first = await client.post("/api/feedback", json=ENTRY | {"id": id})
    again = await client.post("/api/feedback", json=ENTRY | {"id": id})
    other = await client.post("/api/feedback", json=ENTRY | {"id": id, "message": "Someone else"})
    assert [r.status_code for r in (first, again, other)] == [201] * 3
    assert first.json() == again.json() == other.json() == {"id": id}
    assert dict(first.headers) | {"date": ""} == dict(other.headers) | {"date": ""}
    assert [(str(row["id"]), row["message"]) for row in await rows(clean)] == [
        (id, ENTRY["message"])
    ]
    assert caplog.text.count("feedback stored") == 1


async def test_serves_the_widget(serve: Serve) -> None:
    client = await serve()
    response = await client.get("/api/feedback/widget.js")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/javascript")
    again = await client.get(
        "/api/feedback/widget.js", headers={"If-None-Match": response.headers["etag"]}
    )
    assert again.status_code == 304 and not again.content


async def test_works_without_the_built_widget(
    serve: Serve, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def missing(_: str) -> Path:
        return Path("/nonexistent")

    # By object: the package exports a function of the same name as the module.
    monkeypatch.setattr(sys.modules["feedback_kit.router"], "files", missing)
    client = await serve()
    sent = await client.post(
        "/api/feedback", json={"app": "demo", "kind": "general", "message": "No widget"}
    )
    assert sent.status_code == 201
    assert "widget.js is missing" not in caplog.text
    assert (await client.get("/api/feedback/widget.js")).status_code == 404
    assert "widget.js is missing" in caplog.text


@pytest.mark.parametrize("origin", [None, "https://evil.example", "null"])
async def test_refuses_other_origins(serve: Serve, clean: AsyncEngine, origin: str | None) -> None:
    client = await serve(origins={"https://app.example"})
    headers = {"Origin": origin} if origin else {}
    if origin is None:
        del client.headers["Origin"]
    response = await client.post("/api/feedback", json=ENTRY, headers=headers)
    assert response.status_code == 403
    assert "access-control-allow-origin" not in response.headers
    preflight = await client.options("/api/feedback", headers=headers)
    assert preflight.status_code == 403
    assert await rows(clean) == []


async def test_lets_listed_origins_send_across(serve: Serve) -> None:
    client = await serve(origins={"https://app.example"})
    headers = {"Origin": "https://app.example"}
    preflight = await client.options(
        "/api/feedback",
        headers=headers | {"Access-Control-Request-Method": "POST"},
    )
    assert preflight.status_code == 204
    assert preflight.headers["access-control-allow-origin"] == "https://app.example"
    assert preflight.headers["access-control-allow-headers"] == "Content-Type"
    assert "access-control-allow-credentials" not in preflight.headers
    response = await client.post("/api/feedback", json=ENTRY, headers=headers)
    assert response.status_code == 201
    assert response.headers["access-control-allow-origin"] == "https://app.example"
    assert response.headers["access-control-expose-headers"] == "Retry-After"


async def test_needs_no_preflight_from_its_own_host(serve: Serve) -> None:
    client = await serve()
    assert (await client.options("/api/feedback")).status_code == 403


BIG = "x" * (40 * 1024)


@pytest.mark.parametrize(
    ("body", "status", "error"),
    [
        (ENTRY | {"app": "other"}, 400, "app"),
        (ENTRY | {"app": ["demo"]}, 400, "app"),
        (ENTRY | {"kind": "Bad Kind"}, 400, "kind"),
        (ENTRY | {"message": "   \n "}, 400, "message"),
        (ENTRY | {"message": "x" * 4001}, 400, "message"),
        (ENTRY | {"message": "nul \x00 byte"}, 400, "message"),
        (ENTRY | {"page": "https://elsewhere.example/"}, 400, "page"),
        (ENTRY | {"page": "//elsewhere.example/login"}, 400, "page"),
        (ENTRY | {"page": "/\\elsewhere.example"}, 400, "page"),
        (ENTRY | {"email": "ada@example.org\r\nBcc: x@y.z"}, 400, "email"),
        (ENTRY | {"email": "no-at-sign"}, 400, "email"),
        (ENTRY | {"email": "ada@example.org?bcc=x@y.z"}, 400, "email"),
        (ENTRY | {"email": "ada@example.org,x@y.z"}, 400, "email"),
        (ENTRY | {"context": {str(n): "v" for n in range(11)}}, 400, "context"),
        (ENTRY | {"context": {"paper": 42}}, 400, "context"),
        (ENTRY | {"context": {"": "v"}}, 400, "context"),
        (ENTRY | {"context": ["a"]}, 400, "context"),
        (ENTRY | {"ip": "1.2.3.4"}, 400, "body"),
        (ENTRY | {"account": "someone-else"}, 400, "body"),
        # This host checks no accounts.
        (ENTRY | {"contact": True}, 400, "contact"),
        (ENTRY | {"contact": "yes"}, 400, "contact"),
        (ENTRY | {"id": "1"}, 400, "id"),
        (ENTRY | {"id": "6F9619FF-8B86-D011-B42D-00C04FC964FF"}, 400, "id"),
        (["not", "an", "object"], 400, "body"),
    ],
)
async def test_refuses_odd_input(
    serve: Serve, clean: AsyncEngine, body: object, status: int, error: str
) -> None:
    client = await serve(client=anyone)
    response = await client.post("/api/feedback", json=body)
    assert (response.status_code, response.json()) == (status, {"error": error})
    assert await rows(clean) == []


@pytest.mark.parametrize(
    ("content", "content_type", "status"),
    [
        (b'{"app": "demo", "message": "\\ud800"}', "application/json", 400),
        (b"[" * 20_000, "application/json", 400),
        (b"{not json", "application/json", 400),
        (json.dumps(ENTRY).encode(), "text/plain", 415),
        (json.dumps(ENTRY | {"message": BIG}).encode(), "application/json", 413),
    ],
)
async def test_refuses_broken_bodies(
    serve: Serve, clean: AsyncEngine, content: bytes, content_type: str, status: int
) -> None:
    client = await serve(client=anyone)
    response = await client.post(
        "/api/feedback", content=content, headers={"Content-Type": content_type}
    )
    assert response.status_code == status
    assert await rows(clean) == []


async def test_links_the_account_only_for_a_person_who_ticks_it(
    serve: Serve, clean: AsyncEngine
) -> None:
    asked: list[str] = []

    async def account(request: Request) -> str | None:
        session = request.headers.get("cookie", "")
        asked.append(session)
        if session == "broken":
            raise RuntimeError
        return "account-7" if session == "valid" else None

    client = await serve(client=anyone, account=account)

    async def send(entry: dict[str, Any], cookie: str = "valid") -> tuple[int, object]:
        response = await client.post("/api/feedback", json=entry, headers={"Cookie": cookie})
        return response.status_code, response.json()

    ticked = ENTRY | {"id": str(uuid4()), "contact": True}
    for _ in range(2):
        assert await send(ticked) == (201, {"id": ticked["id"]})
    assert (await send(ENTRY | {"message": "not ticked"}))[0] == 201
    assert await send(ENTRY | {"message": "over", "contact": True}, "ended") == (
        401,
        {"error": "signed_out"},
    )
    assert (await send(ENTRY | {"message": "broken", "contact": True}, "broken"))[0] == 503
    both = ENTRY | {"contact": True, "email": "ada@example.org"}
    assert await send(both) == (400, {"error": "contact"})
    assert asked == ["valid", "valid", "ended", "broken"]
    assert [(row["message"], row["account"]) for row in await rows(clean)] == [
        (ENTRY["message"], "account-7"),
        ("not ticked", None),
    ]


async def test_never_links_an_account_from_a_listed_origin(serve: Serve) -> None:
    async def account(_: Request) -> str | None:
        return "account-7"

    client = await serve(origins={"https://app.example"}, account=account)
    ticked = ENTRY | {"contact": True}
    across = await client.post(
        "/api/feedback", json=ticked, headers={"Origin": "https://app.example"}
    )
    assert (across.status_code, across.json()) == (400, {"error": "contact"})
    assert (await client.post("/api/feedback", json=ticked)).status_code == 201


async def test_counts_streamed_bytes_without_a_length(serve: Serve) -> None:
    client = await serve(client=anyone)

    async def chunks():
        for _ in range(64):
            yield b" " * 1024

    response = await client.post(
        "/api/feedback", content=chunks(), headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413


async def test_limits_each_visitor(serve: Serve) -> None:
    client = await serve()
    forged = {"X-Forwarded-For": "203.0.113.9", "X-Real-IP": "203.0.113.9"}
    codes = [(await client.post("/api/feedback", json=ENTRY)).status_code for _ in range(5)]
    assert codes == [201] * 5
    refused = await client.post("/api/feedback", json=ENTRY, headers=forged)
    assert refused.status_code == 429
    assert 0 < int(refused.headers["retry-after"]) <= 360


async def test_takes_the_visitor_from_the_host(serve: Serve) -> None:
    def from_proxy(request: Request) -> Hashable:
        return request.headers["x-test-client"]

    client = await serve(client=from_proxy)
    for _ in range(5):
        await client.post("/api/feedback", json=ENTRY, headers={"x-test-client": "a"})
    a = await client.post("/api/feedback", json=ENTRY, headers={"x-test-client": "a"})
    b = await client.post("/api/feedback", json=ENTRY, headers={"x-test-client": "b"})
    assert (a.status_code, b.status_code) == (429, 201)


async def test_limits_each_app_per_day(serve: Serve) -> None:
    client = await serve(client=anyone, per_day=2)
    codes = [(await client.post("/api/feedback", json=ENTRY)).status_code for _ in range(3)]
    assert codes == [201, 201, 429]


async def test_a_locked_table_holds_one_connection_and_never_the_host(
    serve: Serve, clean: AsyncEngine
) -> None:
    client = await serve(client=anyone)
    locker = create_async_engine(ADMIN_URL)
    async with locker.connect() as lock:
        transaction = await lock.begin()
        await lock.execute(text("LOCK TABLE feedback.entries IN ACCESS EXCLUSIVE MODE"))
        started = time.monotonic()
        sends = [asyncio.create_task(client.post("/api/feedback", json=ENTRY)) for _ in range(15)]
        await asyncio.sleep(0.5)
        ping = await client.get("/api/ping")
        assert ping.status_code == 200 and time.monotonic() - started < 2
        async with engine_as("reader").connect() as watch:
            held = await watch.execute(
                text("SELECT count(*) FROM pg_stat_activity WHERE usename = 'writer'")
            )
            assert held.scalar_one() <= 2
        codes = sorted([(await send).status_code for send in sends])
        await transaction.rollback()
    await locker.dispose()
    assert set(codes) == {503}
    assert time.monotonic() - started < 15
    assert (await client.post("/api/feedback", json=ENTRY)).status_code == 201


async def test_keeps_content_out_of_logs_and_answers(
    serve: Serve, clean: AsyncEngine, caplog: pytest.LogCaptureFixture
) -> None:
    async with clean.connect() as connection:
        await connection.execute(
            text(
                "ALTER TABLE feedback.entries"
                " ADD CONSTRAINT no_secret CHECK (message <> 'secret 7')"
            )
        )
    try:
        client = await serve()
        response = await client.post("/api/feedback", json=ENTRY | {"message": "secret 7"})
    finally:
        async with clean.connect() as connection:
            await connection.execute(text("ALTER TABLE feedback.entries DROP CONSTRAINT no_secret"))
    assert response.status_code == 503
    assert "secret" not in response.text
    assert "secret" not in caplog.text
    assert "feedback not confirmed: IntegrityError" in caplog.text


async def test_a_failing_database_spends_no_sends(serve: Serve, clean: AsyncEngine) -> None:
    async with clean.connect() as connection:
        await connection.execute(
            text("ALTER TABLE feedback.entries ADD CONSTRAINT fails CHECK (message <> 'fail')")
        )
    try:
        client = await serve(per_day=3)
        codes = [
            (await client.post("/api/feedback", json=ENTRY | {"message": "fail"})).status_code
            for _ in range(8)
        ]
    finally:
        async with clean.connect() as connection:
            await connection.execute(text("ALTER TABLE feedback.entries DROP CONSTRAINT fails"))
    assert codes == [503] * 8
    assert (await client.post("/api/feedback", json=ENTRY)).status_code == 201


async def test_a_locked_expired_entry_never_holds_up_a_new_one(
    serve: Serve, clean: AsyncEngine
) -> None:
    async with clean.connect() as connection:
        await connection.execute(
            text(
                "INSERT INTO feedback.entries (id, app, kind, message, created_at)"
                " SELECT gen_random_uuid(), 'demo', 'general', 'old', now() - make_interval("
                "days => 31, hours => n) FROM generate_series(0, 5) AS n"
            )
        )
    locker = create_async_engine(ADMIN_URL)
    async with locker.connect() as connection:
        transaction = await connection.begin()
        await connection.execute(text("SELECT 1 FROM feedback.entries FOR UPDATE"))
        client = await serve(retention_days=30)
        started = time.monotonic()
        assert (await client.post("/api/feedback", json=ENTRY)).status_code == 201
        assert time.monotonic() - started < 4
        await transaction.rollback()
    await locker.dispose()
    writer = engine_as("writer")
    await Store(writer, retention_days=30).purge()
    await writer.dispose()
    assert [row["message"] for row in await rows(clean)] == [ENTRY["message"]]


async def test_a_slow_purge_never_costs_the_entry_within_the_hosts_timeouts(
    serve: Serve, clean: AsyncEngine
) -> None:
    async with clean.connect() as connection:
        await connection.execute(
            text(
                "INSERT INTO feedback.entries (id, app, kind, message, created_at)"
                " SELECT gen_random_uuid(), 'demo', 'general', 'old', now() - make_interval("
                "days => 31, mins => n) FROM generate_series(0, 5) AS n"
            )
        )
        await connection.execute(
            text(
                "CREATE FUNCTION feedback.slow() RETURNS trigger LANGUAGE plpgsql"
                " AS 'BEGIN PERFORM pg_sleep(0.5); RETURN OLD; END'"
            )
        )
        await connection.execute(
            text(
                "CREATE TRIGGER slow BEFORE DELETE ON feedback.entries"
                " FOR EACH ROW EXECUTE FUNCTION feedback.slow()"
            )
        )
    try:
        # A host's client timeout below the kit's own 3 s, as asyncpg's command_timeout.
        client = await serve(retention_days=30, connect={"command_timeout": 2.5})
        assert (await client.post("/api/feedback", json=ENTRY)).status_code == 201
    finally:
        async with clean.connect() as connection:
            await connection.execute(text("DROP TRIGGER slow ON feedback.entries"))
            await connection.execute(text("DROP FUNCTION feedback.slow()"))
    assert sorted(row["message"] for row in await rows(clean)) == [ENTRY["message"]] + ["old"] * 6


async def test_deletes_expired_entries(serve: Serve, clean: AsyncEngine) -> None:
    async with clean.connect() as connection:
        await connection.execute(
            text(
                "INSERT INTO feedback.entries (id, app, kind, message, created_at) VALUES"
                " (gen_random_uuid(), 'demo', 'general', 'old', now() - interval '31 days'),"
                " (gen_random_uuid(), 'demo', 'general', 'recent', now() - interval '29 days')"
            )
        )
    client = await serve(retention_days=30)
    assert (await client.post("/api/feedback", json=ENTRY)).status_code == 201
    assert [row["message"] for row in await rows(clean)] == ["recent", ENTRY["message"]]


async def test_notifies_without_content(serve: Serve, caplog: pytest.LogCaptureFixture) -> None:
    notices: list[Notice] = []

    async def notify(notice: Notice) -> None:
        notices.append(notice)
        raise RuntimeError(ENTRY["message"])

    client = await serve(notify=notify)
    response = await client.post("/api/feedback", json=ENTRY)
    await asyncio.sleep(0.1)
    assert [(str(n.id), n.app, n.kind) for n in notices] == [
        (response.json()["id"], "demo", "general")
    ]
    assert "feedback notification failed: RuntimeError" in caplog.text
    assert ENTRY["message"] not in caplog.text


async def test_the_writer_cannot_read_what_people_wrote(serve: Serve) -> None:
    client = await serve()
    await client.post("/api/feedback", json=ENTRY)
    async with engine_as("writer").connect() as connection:
        with pytest.raises(ProgrammingError, match="permission denied"):
            await connection.execute(text("SELECT message FROM feedback.entries"))


async def test_the_reader_sets_status_and_deletes(serve: Serve, clean: AsyncEngine) -> None:
    client = await serve()
    await client.post("/api/feedback", json=ENTRY | {"email": "ada@example.org"})
    async with engine_as("reader").begin() as connection:
        await connection.execute(text("UPDATE feedback.entries SET status = 'done'"))
        with pytest.raises(ProgrammingError, match="permission denied"):
            async with connection.begin_nested():
                await connection.execute(text("UPDATE feedback.entries SET message = 'x'"))
        await connection.execute(
            text("DELETE FROM feedback.entries WHERE lower(email) = lower('ADA@example.org')")
        )
    assert await rows(clean) == []

"""A real Postgres with the documented roles, and the endpoint behind a real uvicorn server."""

import asyncio
import os
import socket
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi import FastAPI
from sqlalchemy import make_url, text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from feedback_kit import Store, router

ADMIN_URL = make_url(os.environ["DATABASE_URL"]).set(drivername="postgresql+asyncpg")
SCHEMA = (Path(__file__).parents[1] / "schema.sql").read_text()
PASSWORD = "test-only"

type Serve = Callable[..., Awaitable[httpx.AsyncClient]]


@pytest.fixture(scope="session")
async def admin() -> AsyncGenerator[AsyncEngine]:
    engine = create_async_engine(ADMIN_URL, isolation_level="AUTOCOMMIT")
    async with engine.connect() as connection:
        await connection.execute(text("DROP SCHEMA IF EXISTS feedback CASCADE"))
        for role in ("writer", "reader", "feedback_writer", "feedback_reader"):
            await connection.execute(text(f"DROP ROLE IF EXISTS {role}"))
        await connection.execute(text("CREATE ROLE feedback_writer NOLOGIN"))
        await connection.execute(text("CREATE ROLE feedback_reader NOLOGIN"))
        await connection.execute(text("CREATE SCHEMA feedback"))
        # The file has several statements, which only asyncpg's simple protocol takes at once.
        raw = await connection.get_raw_connection()
        await raw.driver_connection.execute(SCHEMA)  # pyright: ignore[reportOptionalMemberAccess, reportUnknownMemberType]
        await connection.execute(
            text(f"CREATE ROLE writer LOGIN PASSWORD '{PASSWORD}' IN ROLE feedback_writer")
        )
        await connection.execute(
            text(f"CREATE ROLE reader LOGIN PASSWORD '{PASSWORD}' IN ROLE feedback_reader")
        )
    yield engine
    await engine.dispose()


@pytest.fixture
async def clean(admin: AsyncEngine) -> AsyncEngine:
    async with admin.connect() as connection:
        await connection.execute(text("TRUNCATE feedback.entries"))
    return admin


def engine_as(role: str, **connect: Any) -> AsyncEngine:
    """Like a host app's engine: a small pool."""
    url = ADMIN_URL.set(username=role, password=PASSWORD)
    return create_async_engine(
        url, pool_size=2, max_overflow=0, pool_timeout=5, connect_args=connect
    )


@asynccontextmanager
async def running(app: FastAPI) -> AsyncGenerator[str]:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(
        uvicorn.Config(
            # Uvicorn trusts X-Forwarded-For from loopback, where these tests connect from.
            app,
            log_level="warning",
            access_log=False,
            proxy_headers=False,
        )
    )
    task = asyncio.create_task(server.serve(sockets=[sock]))
    while not server.started:
        await asyncio.sleep(0.01)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await task


@pytest.fixture
async def serve(clean: AsyncEngine) -> AsyncGenerator[Serve]:
    """Start a host app with the endpoint at /api/feedback and a route of its own at /api/ping."""
    stack: list[tuple[Any, AsyncEngine, httpx.AsyncClient]] = []

    async def start(
        *,
        role: str = "writer",
        retention_days: int = 365,
        connect: dict[str, Any] | None = None,
        **options: Any,
    ) -> httpx.AsyncClient:
        engine = engine_as(role, **(connect or {}))
        app = FastAPI()
        app.include_router(
            router(Store(engine, retention_days=retention_days), apps={"demo"}, **options),
            prefix="/api/feedback",
        )

        @app.get("/api/ping")
        async def ping() -> int:  # pyright: ignore[reportUnusedFunction]
            async with engine.connect() as connection:
                return (await connection.execute(text("SELECT 1"))).scalar_one()

        context = running(app)
        base = await context.__aenter__()
        client = httpx.AsyncClient(
            base_url=base, headers={"Origin": base}, timeout=httpx.Timeout(30)
        )
        stack.append((context, engine, client))
        return client

    yield start
    for context, engine, client in reversed(stack):
        await client.aclose()
        await context.__aexit__(None, None, None)
        await engine.dispose()

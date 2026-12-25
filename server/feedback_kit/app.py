"""The endpoint on its own, configured from the environment. Run with uvicorn --factory."""

import logging
import os
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from sqlalchemy import make_url
from sqlalchemy.exc import ArgumentError
from sqlalchemy.ext.asyncio import create_async_engine

from feedback_kit.router import log, router
from feedback_kit.store import Store


def _setting(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if value is None:
        raise SystemExit(f"{name} is not set")
    return value


def _list(name: str, default: str | None = None) -> list[str]:
    return [item.strip() for item in _setting(name, default).split(",") if item.strip()]


def _number(name: str, default: str) -> int:
    value = _setting(name, default)
    if not value.isdigit():
        raise SystemExit(f"{name} must be a whole number")
    return int(value)


def create_app() -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        # The error would quote the URL with its password.
        url = make_url(_setting("DATABASE_URL")).set(drivername="postgresql+asyncpg")
    except ArgumentError:
        raise SystemExit("DATABASE_URL is not a database URL") from None
    engine = create_async_engine(
        url,
        pool_size=2,
        max_overflow=0,
        pool_timeout=5,
        pool_pre_ping=True,
        hide_parameters=True,
        connect_args={"timeout": 5, "command_timeout": 5},
    )
    store = Store(engine, retention_days=_number("FEEDBACK_RETENTION_DAYS", "365"))

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncGenerator[None]:
        try:
            await store.purge()
        except Exception as error:
            log.warning("expired feedback not deleted: %s", type(error).__name__)
        yield
        await engine.dispose()

    app = FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)
    app.include_router(
        router(
            store,
            apps=_list("FEEDBACK_APPS"),
            origins=_list("FEEDBACK_ORIGINS", ""),
            per_day=_number("FEEDBACK_PER_DAY", "1000"),
        ),
        prefix="/api/feedback",
    )
    return app

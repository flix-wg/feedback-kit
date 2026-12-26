"""Entries in Postgres, through the host's async engine."""

import json
import logging
from dataclasses import dataclass, field
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

log = logging.getLogger("feedback_kit")


@dataclass(frozen=True)
class Entry:
    app: str
    kind: str
    message: str
    page: str = ""
    context: dict[str, str] = field(default_factory=dict[str, str])
    email: str | None = None
    # Only if the person ticked that they may be contacted through their account.
    account: str | None = None
    # Made by the sender, so a repeat after a lost answer is stored once.
    id: UUID = field(default_factory=uuid4)


# Server-side limits, so a slow or locked table never holds a connection for long.
_LIMITS = (text("SET LOCAL statement_timeout = '3s'"), text("SET LOCAL lock_timeout = '2s'"))
# Shorter for the purge, below any host's own client timeout, so the server gives it up first.
_PURGE_LIMITS = (
    text("SET LOCAL statement_timeout = '1s'"),
    text("SET LOCAL lock_timeout = '500ms'"),
)
# At most the oldest hour of expired entries at a time, so a backlog never takes long.
_PURGE = text(
    "DELETE FROM feedback.entries WHERE created_at < LEAST("
    "now() - make_interval(days => :days),"
    " (SELECT min(created_at) FROM feedback.entries) + interval '1 hour')"
)
_INSERT = text(
    "INSERT INTO feedback.entries (id, app, kind, message, page, context, email, account)"
    " VALUES (:id, :app, :kind, :message, :page, CAST(:context AS jsonb), :email, :account)"
    # Without a conflict target, which would need SELECT on id. The ID is the only unique column.
    " ON CONFLICT DO NOTHING"
)


class Store:
    def __init__(self, engine: AsyncEngine, *, retention_days: int = 365) -> None:
        if retention_days < 1:
            raise ValueError("retention_days must be at least 1")
        self._engine = engine
        self._days = retention_days

    async def add(self, entry: Entry) -> bool:
        """Store the entry, delete some expired ones, commit. False if the ID was stored before."""
        async with self._engine.begin() as connection:
            for limit in _LIMITS:
                await connection.execute(limit)
            result = await connection.execute(
                _INSERT,
                {
                    "id": entry.id,
                    "app": entry.app,
                    "kind": entry.kind,
                    "message": entry.message,
                    "page": entry.page,
                    "context": json.dumps(entry.context, ensure_ascii=False),
                    "email": entry.email,
                    "account": entry.account,
                },
            )
            # After the entry, and given up when locked or slow, so it never costs the entry.
            try:
                async with connection.begin_nested():
                    for limit in _PURGE_LIMITS:
                        await connection.execute(limit)
                    await self._purge(connection)
            except DBAPIError as error:
                log.warning("feedback purge failed: %s", type(error).__name__)
        return result.rowcount == 1

    async def purge(self) -> None:
        """Delete every expired entry, an hour of them per transaction."""
        while True:
            async with self._engine.begin() as connection:
                for limit in _LIMITS:
                    await connection.execute(limit)
                if not await self._purge(connection):
                    return

    async def _purge(self, connection: AsyncConnection) -> int:
        return (await connection.execute(_PURGE, {"days": self._days})).rowcount

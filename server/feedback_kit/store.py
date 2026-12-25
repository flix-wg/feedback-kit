"""Entries in Postgres, through the host's async engine."""

import json
from dataclasses import dataclass, field
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine


@dataclass(frozen=True)
class Entry:
    app: str
    kind: str
    message: str
    page: str = ""
    context: dict[str, str] = field(default_factory=dict[str, str])
    email: str | None = None
    # Made by the sender, so a repeat after a lost answer is stored once.
    id: UUID = field(default_factory=uuid4)


# Server-side limits, so a slow or locked table never holds a connection for long.
_LIMITS = (text("SET LOCAL statement_timeout = '3s'"), text("SET LOCAL lock_timeout = '2s'"))
_PURGE = text(
    "DELETE FROM feedback.entries WHERE created_at < now() - make_interval(days => :days)"
)
_INSERT = text(
    "INSERT INTO feedback.entries (id, app, kind, message, page, context, email)"
    " VALUES (:id, :app, :kind, :message, :page, CAST(:context AS jsonb), :email)"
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
        """Store the entry, delete expired ones, commit. False if the ID was stored before."""
        async with self._engine.begin() as connection:
            await self._purge(connection)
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
                },
            )
        return result.rowcount == 1

    async def purge(self) -> None:
        """Delete expired entries. Adding an entry does this too."""
        async with self._engine.begin() as connection:
            await self._purge(connection)

    async def _purge(self, connection: AsyncConnection) -> None:
        for limit in _LIMITS:
            await connection.execute(limit)
        await connection.execute(_PURGE, {"days": self._days})

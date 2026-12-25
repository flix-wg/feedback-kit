"""Send budgets, in the memory of one process."""

from collections import OrderedDict
from collections.abc import Callable, Hashable
from datetime import UTC, date, datetime, time, timedelta
from math import ceil
from time import monotonic

# Five at once, then one every six minutes: ten in the first hour.
VISITOR_BURST = 5
VISITOR_INTERVAL = 360.0
# Enough for everyone behind one large network, few enough to stay small under a flood.
VISITORS = 10_000


class Limits:
    def __init__(
        self,
        per_day: int,
        *,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        if per_day < 1:
            raise ValueError("per_day must be at least 1")
        self._per_day = per_day
        self._clock = clock
        # When each visitor's budget is full again, least recently seen first.
        self._full_at: OrderedDict[Hashable, float] = OrderedDict()
        self._days: dict[str, tuple[date, int]] = {}

    def visitor(self, key: Hashable) -> int:
        """Spend one send. Return 0, or the seconds until the next one is allowed."""
        now = self._clock()
        full_at = max(now, self._full_at.pop(key, now))
        spent = round((full_at - now) / VISITOR_INTERVAL, 6)
        if spent > VISITOR_BURST - 1:
            self._full_at[key] = full_at
            return ceil((spent - VISITOR_BURST + 1) * VISITOR_INTERVAL)
        self._full_at[key] = full_at + VISITOR_INTERVAL
        while len(self._full_at) > VISITORS:
            self._full_at.popitem(last=False)
        return 0

    def refund(self, key: Hashable, app: str) -> None:
        """Give back a send that was spent but not stored."""
        if key in self._full_at:
            self._full_at[key] -= VISITOR_INTERVAL
        day, count = self._days.get(app, (date.min, 0))
        if count:
            self._days[app] = (day, count - 1)

    def app(self, app: str) -> int:
        """Spend one of the app's sends of this UTC day. Return 0, or the seconds until tomorrow."""
        now = datetime.now(UTC)
        today = now.date()
        day, count = self._days.get(app, (today, 0))
        if day != today:
            count = 0
        if count >= self._per_day:
            midnight = datetime.combine(today, time(), UTC) + timedelta(days=1)
            return max(1, ceil((midnight - now).total_seconds()))
        self._days[app] = (today, count + 1)
        return 0

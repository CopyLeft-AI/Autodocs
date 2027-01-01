"""Pure helpers that derive live figures (elapsed time, ETA) from a job snapshot."""

from datetime import datetime, timezone
from typing import Any

# An ETA from too little data is noise, so wait for both a minimum amount of
# finished work and a minimum amount of running time before showing one.
MINIMUM_PERCENT_FOR_ETA = 5
MINIMUM_ACTIVE_SECONDS_FOR_ETA = 30


def active_seconds(state: dict[str, Any], now: datetime | None = None) -> float:
    """Seconds the job has actually been running: excludes queue time and pauses."""
    started_at = state.get("startedAt")
    if not started_at:
        return 0.0
    now = now or datetime.now(timezone.utc)
    # While paused the clock is frozen at the moment the pause began.
    paused_at = state.get("pausedAt")
    end = datetime.fromisoformat(paused_at) if paused_at else now
    elapsed = (end - datetime.fromisoformat(started_at)).total_seconds()
    return max(0.0, elapsed - state.get("pausedSeconds", 0.0))


def measured_work(state: dict[str, Any]) -> tuple[float, float | None] | None:
    """Seconds that the model has worked, and those still to come (None: not known yet).

    A label can take much longer than finding an event, so each step counts with its own
    speed. None when the steps were not measured, as with requests in parallel.
    """
    stages = [stage for stage in state.get("stages", []) if "seconds" in stage]
    if not stages:
        return None
    done = sum(stage["seconds"] for stage in stages)
    if any(stage["status"] == "running" and not stage["current"] for stage in stages):
        return done, None
    return done, sum(
        stage["seconds"] / stage["current"] * max(0, stage["total"] - stage["current"])
        for stage in stages if stage["status"] == "running"
    )


def live_percent(state: dict[str, Any]) -> int:
    """How much of the time is over, where it was measured; otherwise the share of the steps."""
    work = measured_work(state) if state.get("status") in ("running", "paused") else None
    if work is None or work[1] is None or not sum(work):
        return state["percent"]
    done, left = work
    return min(99, int(100 * done / (done + left)))


def estimate_remaining_seconds(state: dict[str, Any], now: datetime | None = None) -> int | None:
    """The remaining run time, or None while unreliable."""
    if state.get("status") not in ("running", "paused"):
        return None
    if work := measured_work(state):
        return None if work[1] is None else round(work[1])
    percent = state.get("percent", 0)
    elapsed = active_seconds(state, now)
    if percent < MINIMUM_PERCENT_FOR_ETA or elapsed < MINIMUM_ACTIVE_SECONDS_FOR_ETA:
        return None
    return round(elapsed * (100 - percent) / percent)

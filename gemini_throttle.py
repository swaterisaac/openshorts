"""Process-wide sliding-window rate limiter for Gemini API calls.

Free-tier keys allow only 15 generateContent requests per minute per model.
OpenShorts fans out scoring/detail/layout calls in parallel, so without a
shared limiter a long video trips 429 RESOURCE_EXHAUSTED immediately.
"""
import collections
import os
import threading
import time

_LOCK = threading.Lock()
_TIMES = collections.deque()


def _rpm():
    try:
        return max(1, int(os.environ.get("GEMINI_RPM", "10") or 10))
    except ValueError:
        return 10


def wait():
    """Block until a request slot is available, then reserve it."""
    limit = _rpm()
    while True:
        with _LOCK:
            now = time.monotonic()
            while _TIMES and now - _TIMES[0] >= 60.0:
                _TIMES.popleft()
            if len(_TIMES) < limit:
                _TIMES.append(now)
                return
            delay = 60.0 - (now - _TIMES[0]) + 0.5
        time.sleep(max(0.1, delay))

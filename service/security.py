"""Framework-independent security helpers.

Kept free of FastAPI/Supabase imports so they can be unit-tested in isolation:
filename sanitising, PDF upload validation, an in-memory rate limiter and a
tiny TTL cache.
"""

from __future__ import annotations

import re
import threading
import time
from collections import deque
from io import BytesIO
from typing import Any, Optional

from pypdf import PdfReader


class UploadRejected(Exception):
    """Raised when an uploaded file fails validation."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


# --------------------------------------------------------------------------
# Filenames
# --------------------------------------------------------------------------

_UNSAFE_CHARS = re.compile(r"[^A-Za-z0-9._-]+")


def _basename(name: Optional[str]) -> str:
    return (name or "").replace("\\", "/").rsplit("/", 1)[-1]


def safe_storage_filename(name: Optional[str], max_len: int = 100) -> str:
    """Filename that is safe to embed in a storage object path (always *.pdf)."""
    base = _basename(name)
    if base.lower().endswith(".pdf"):
        base = base[:-4]
    stem = _UNSAFE_CHARS.sub("_", base).strip("._-") or "document"
    return f"{stem[: max_len - 4]}.pdf"


def display_name(name: Optional[str], max_len: int = 255) -> str:
    """Human-readable name for the UI: no path parts, no control characters."""
    cleaned = "".join(ch for ch in _basename(name) if ch.isprintable()).strip()
    return (cleaned or "document.pdf")[:max_len]


# --------------------------------------------------------------------------
# PDF validation
# --------------------------------------------------------------------------


def validate_pdf(contents: bytes, max_bytes: int, max_pages: int) -> int:
    """Validate raw upload bytes and return the page count.

    Does not trust the client-declared content type: checks size, the %PDF-
    header, that the file parses, that it is not encrypted, and the page count.
    """
    if not contents:
        raise UploadRejected(422, "The file is empty.")
    if len(contents) > max_bytes:
        raise UploadRejected(
            413, f"File is too large. The maximum size is {max_bytes // (1024 * 1024)} MB."
        )
    if b"%PDF-" not in contents[:1024]:
        raise UploadRejected(422, "Only PDF files are supported.")

    try:
        reader = PdfReader(BytesIO(contents))
        if reader.is_encrypted:
            raise UploadRejected(422, "Password-protected PDFs are not supported.")
        pages = len(reader.pages)
    except UploadRejected:
        raise
    except Exception:
        raise UploadRejected(422, "This file could not be read as a PDF.")

    if pages == 0:
        raise UploadRejected(422, "This PDF has no pages.")
    if pages > max_pages:
        raise UploadRejected(
            422, f"This PDF has {pages} pages. The maximum is {max_pages}."
        )
    return pages


# --------------------------------------------------------------------------
# Rate limiting (in-memory, per process)
# --------------------------------------------------------------------------


class RateLimiter:
    """Sliding-window limiter.

    In-memory, so limits are per server instance. Fine for a single instance;
    move to Redis/Upstash if you scale horizontally or run serverless.
    """

    def __init__(self, max_keys: int = 10_000):
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()
        self._max_keys = max_keys
        self._max_window = 1.0

    def hit(
        self, key: str, limit: int, window_seconds: float, now: Optional[float] = None
    ) -> int:
        """Record a request. Returns 0 if allowed, else seconds until retry."""
        now = time.monotonic() if now is None else now
        with self._lock:
            self._max_window = max(self._max_window, window_seconds)
            q = self._hits.setdefault(key, deque())
            cutoff = now - window_seconds
            while q and q[0] <= cutoff:
                q.popleft()
            if len(q) >= limit:
                return max(1, int(q[0] + window_seconds - now) + 1)
            q.append(now)
            if len(self._hits) > self._max_keys:
                self._prune(now)
            return 0

    def _prune(self, now: float) -> None:
        cutoff = now - self._max_window
        for k in [k for k, q in self._hits.items() if not q or q[-1] <= cutoff]:
            del self._hits[k]


# --------------------------------------------------------------------------
# TTL cache
# --------------------------------------------------------------------------


class TTLCache:
    def __init__(self, ttl_seconds: float, max_items: int = 1000):
        self._ttl = ttl_seconds
        self._max = max_items
        self._data: dict[str, tuple[float, Any]] = {}
        self._lock = threading.Lock()

    def get(self, key: str, now: Optional[float] = None) -> Optional[Any]:
        now = time.monotonic() if now is None else now
        with self._lock:
            item = self._data.get(key)
            if item is None:
                return None
            expires, value = item
            if expires <= now:
                del self._data[key]
                return None
            return value

    def set(self, key: str, value: Any, now: Optional[float] = None) -> None:
        now = time.monotonic() if now is None else now
        with self._lock:
            self._data[key] = (now + self._ttl, value)
            if len(self._data) > self._max:
                for k in [k for k, (exp, _) in self._data.items() if exp <= now]:
                    del self._data[k]
                while len(self._data) > self._max:
                    self._data.pop(next(iter(self._data)))

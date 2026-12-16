"""Test setup: fake Supabase + env, so importing main.py needs no network."""

import copy
import os
import sys
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

os.environ.update(
    SUPABASE_URL="http://supabase.test",
    SUPABASE_SERVICE_KEY="service-key",
    OPENAI_API_KEY="sk-test",
)
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

USERS = {
    "token-alice": "11111111-1111-4111-8111-111111111111",
    "token-bob": "22222222-2222-4222-8222-222222222222",
}


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, name):
        self.rows = db.tables.setdefault(name, [])
        self.op = "select"
        self.filters = []
        self.order_by = None
        self.max_rows = None
        self.new_row = None

    def select(self, *_):
        self.op = "select"
        return self

    def insert(self, row):
        self.op, self.new_row = "insert", row
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        self.filters.append(lambda r: r.get(col) in vals)
        return self

    def order(self, col, desc=False):
        self.order_by = (col, desc)
        return self

    def limit(self, n):
        self.max_rows = n
        return self

    def execute(self):
        if self.op == "insert":
            row = {
                "id": str(uuid.uuid4()),
                "created_at": datetime.now(timezone.utc).isoformat(),
                **self.new_row,
            }
            self.rows.append(row)
            return _Result([copy.deepcopy(row)])
        out = [r for r in self.rows if all(f(r) for f in self.filters)]
        if self.order_by:
            col, desc = self.order_by
            out.sort(key=lambda r: r.get(col) or "", reverse=desc)
        if self.max_rows is not None:
            out = out[: self.max_rows]
        return _Result(copy.deepcopy(out))


class _Bucket:
    def __init__(self, db):
        self.db = db

    def upload(self, path, file, file_options=None):
        self.db.files[path] = (file, file_options)
        return SimpleNamespace(path=path)

    def download(self, path):
        return self.db.files[path][0]


class FakeSupabase:
    def __init__(self):
        self.tables = {}
        self.files = {}
        self.storage = SimpleNamespace(from_=lambda _bucket: _Bucket(self))

        def get_user(token):
            uid = USERS.get(token)
            return SimpleNamespace(user=SimpleNamespace(id=uid) if uid else None)

        self.auth = SimpleNamespace(get_user=get_user)

    def table(self, name):
        return _Query(self, name)


FAKE = FakeSupabase()

import supabase as _supabase_pkg  # noqa: E402

_supabase_pkg.create_client = lambda *_a, **_k: FAKE

import tiktoken  # noqa: E402

# Avoid downloading the BPE file at import time.
tiktoken.get_encoding = lambda _name: SimpleNamespace(
    encode=lambda text: text.split()
)

import main  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_state():
    FAKE.tables.clear()
    FAKE.files.clear()
    main.rate_limiter = main.RateLimiter()
    main._auth_cache = main.TTLCache(ttl_seconds=60)
    yield


@pytest.fixture
def db():
    return FAKE


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    return TestClient(main.app)


@pytest.fixture
def alice():
    return {"Authorization": "Bearer token-alice"}


@pytest.fixture
def bob():
    return {"Authorization": "Bearer token-bob"}


@pytest.fixture
def make_session(db):
    def _make(token="token-alice", with_file=True):
        uid = USERS[token]
        sess = db.table("session").insert({"user_id": uid}).execute().data[0]
        out = {"session_id": sess["id"], "file_id": None}
        if with_file:
            folder = (
                db.table("folder").insert({"session_id": sess["id"]}).execute().data[0]
            )
            doc = (
                db.table("documents")
                .insert(
                    {
                        "folder_id": folder["id"],
                        "doc_name": "a.pdf",
                        "file_path": f"{uid}/{sess['id']}/a.pdf",
                    }
                )
                .execute()
                .data[0]
            )
            out["file_id"] = doc["id"]
        return out

    return _make

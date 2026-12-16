"""Test setup: fake Supabase + env, so importing main.py needs no network."""

import copy
import json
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
    DEFAULTS = {"documents": {"status": "uploaded"}}

    def __init__(self, db, name):
        self.name = name
        self.rows = db.tables.setdefault(name, [])
        self.op = "select"
        self.filters = []
        self.order_by = None
        self.max_rows = None
        self.payload = None

    def select(self, *_):
        self.op = "select"
        return self

    def insert(self, row):
        self.op, self.payload = "insert", row
        return self

    def update(self, values):
        self.op, self.payload = "update", values
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        self.filters.append(lambda r: r.get(col) in vals)
        return self

    def gt(self, col, val):
        self.filters.append(lambda r: r.get(col) is not None and r[col] > val)
        return self

    def lt(self, col, val):
        self.filters.append(lambda r: r.get(col) is not None and r[col] < val)
        return self

    def order(self, col, desc=False):
        self.order_by = (col, desc)
        return self

    def limit(self, n):
        self.max_rows = n
        return self

    def _matching(self):
        return [r for r in self.rows if all(f(r) for f in self.filters)]

    def execute(self):
        if self.op == "insert":
            batch = self.payload if isinstance(self.payload, list) else [self.payload]
            created = []
            for item in batch:
                row = {
                    "id": str(uuid.uuid4()),
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    **self.DEFAULTS.get(self.name, {}),
                    **item,
                }
                self.rows.append(row)
                created.append(copy.deepcopy(row))
            return _Result(created)
        if self.op == "update":
            hit = self._matching()
            for row in hit:
                row.update(self.payload)
            return _Result(copy.deepcopy(hit))
        if self.op == "delete":
            hit = self._matching()
            self.rows[:] = [r for r in self.rows if r not in hit]
            return _Result(copy.deepcopy(hit))
        out = self._matching()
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

    def remove(self, paths):
        for p in paths:
            self.db.files.pop(p, None)

    def create_signed_url(self, path, expires_in):
        if path not in self.db.files:
            raise KeyError(path)
        return {"signedURL": f"https://signed.example/{path}?exp={expires_in}"}


class FakeSupabase:
    def __init__(self):
        self.tables = {}
        self.files = {}
        self.rpc_data = []
        self.rpc_calls = []
        self.storage = SimpleNamespace(from_=lambda _bucket: _Bucket(self))

        def get_user(token):
            uid = USERS.get(token)
            return SimpleNamespace(user=SimpleNamespace(id=uid) if uid else None)

        self.auth = SimpleNamespace(get_user=get_user)

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        return SimpleNamespace(execute=lambda: _Result(copy.deepcopy(self.rpc_data)))


FAKE = FakeSupabase()


class FakeOpenAI:
    """Scripted stand-in for the OpenAI client."""

    def __init__(self):
        self.reset()
        self.embeddings = SimpleNamespace(create=self._embed)
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._chat))

    def reset(self):
        self.script = []
        self.chat_calls = []
        self.embedding_calls = []

    def _embed(self, model, input):
        texts = [input] if isinstance(input, str) else list(input)
        self.embedding_calls.append(texts)
        return SimpleNamespace(
            data=[
                SimpleNamespace(index=i, embedding=[float(i), 0.0, 1.0])
                for i in range(len(texts))
            ]
        )

    def _chat(self, **kwargs):
        self.chat_calls.append(copy.deepcopy({k: v for k, v in kwargs.items()}))
        if not self.script:
            raise AssertionError("FakeOpenAI: unexpected chat call")
        return self.script.pop(0)


def ai_message(content=None, tool_calls=None):
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content, tool_calls=tool_calls))]
    )


def tool_call(call_id, query=None, name="search_documents", arguments=None):
    args = arguments if arguments is not None else json.dumps({"search_query": query})
    return SimpleNamespace(id=call_id, function=SimpleNamespace(name=name, arguments=args))


def stream_of(pieces, refusal=None):
    def chunk(content=None, refusal_text=None):
        return SimpleNamespace(
            choices=[SimpleNamespace(delta=SimpleNamespace(content=content, refusal=refusal_text))]
        )

    items = [chunk(p) for p in pieces]
    if refusal:
        items.append(chunk(None, refusal))
    return iter(items)


def answer_stream(direct_answer, citations=(), size=5):
    """A streamed structured answer, split into small pieces like the real API."""
    raw = json.dumps(
        {
            "direct_answer": direct_answer,
            "citations": [{"chunk_id": c, "quote": q} for c, q in citations],
        }
    )
    return stream_of([raw[i : i + size] for i in range(0, len(raw), size)])


class SyncPool:
    """Runs submitted jobs immediately, for deterministic tests."""

    def submit(self, fn, *args, **kwargs):
        fn(*args, **kwargs)


FAKE_AI = FakeOpenAI()

import supabase as _supabase_pkg  # noqa: E402

_supabase_pkg.create_client = lambda *_a, **_k: FAKE

import tiktoken  # noqa: E402

# Avoid downloading the BPE file at import time.
tiktoken.get_encoding = lambda _name: SimpleNamespace(
    encode=lambda text, *a, **k: text.split()
)

import main  # noqa: E402

main.client = FAKE_AI


@pytest.fixture(autouse=True)
def fresh_state():
    FAKE.tables.clear()
    FAKE.files.clear()
    FAKE.rpc_data = []
    FAKE.rpc_calls = []
    FAKE_AI.reset()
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
                        "status": "ready",
                    }
                )
                .execute()
                .data[0]
            )
            out["file_id"] = doc["id"]
        return out

    return _make


@pytest.fixture
def ai():
    return FAKE_AI

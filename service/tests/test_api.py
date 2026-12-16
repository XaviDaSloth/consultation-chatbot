import json
from io import BytesIO

import pytest
from pypdf import PdfWriter

import main
from conftest import USERS


def pdf_bytes(pages=1):
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(72, 72)
    buf = BytesIO()
    w.write(buf)
    return buf.getvalue()


@pytest.fixture(autouse=True)
def stub_ai(monkeypatch):
    def fake_agent(*_args, **_kwargs):
        yield {"type": "status", "value": "Searching your documents…"}
        yield {"type": "token", "value": "hel"}
        yield {"type": "token", "value": "lo"}
        yield {
            "type": "final",
            "response": main.AIResponse(direct_answer="hello", supporting_and_evidence=[]),
        }

    monkeypatch.setattr(main, "run_agent", fake_agent)


# ── authentication ─────────────────────────────────────────────────────────

PROTECTED = [
    ("get", "/sessions"),
    ("get", "/sessions/11111111-1111-4111-8111-111111111111/messages"),
    ("get", "/sessions/11111111-1111-4111-8111-111111111111/files"),
    ("post", "/conversation/init"),
    ("post", "/process_file?file_id=11111111-1111-4111-8111-111111111111"),
    ("post", "/uploadfile?session_id=11111111-1111-4111-8111-111111111111"),
    ("post", "/conversation"),
    ("post", "/conversation/stream"),
]


@pytest.mark.parametrize("method,path", PROTECTED)
def test_requires_token(client, method, path):
    assert getattr(client, method)(path).status_code == 401


@pytest.mark.parametrize("method,path", PROTECTED)
def test_rejects_invalid_token(client, method, path):
    r = getattr(client, method)(path, headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401


def test_debug_endpoints_removed(client, alice):
    assert client.get("/getFile?file_path=x", headers=alice).status_code == 404
    assert client.post("/testfile", headers=alice).status_code == 404


# ── ownership ──────────────────────────────────────────────────────────────


def test_sessions_list_only_returns_own(client, alice, bob, make_session):
    mine = make_session("token-alice", with_file=False)
    make_session("token-bob", with_file=False)
    ids = [s["id"] for s in client.get("/sessions", headers=alice).json()]
    assert ids == [mine["session_id"]]


def test_sessions_list_includes_preview_and_paginates(client, alice, db, make_session):
    made = [make_session("token-alice", with_file=False) for _ in range(3)]
    for i, m in enumerate(made):
        db.table("messages").insert(
            {"session_id": m["session_id"], "message_source": "user", "content": f"q{i}-first"}
        ).execute()
        db.table("messages").insert(
            {"session_id": m["session_id"], "message_source": "user", "content": f"q{i}-second"}
        ).execute()
    rows = client.get("/sessions", headers=alice).json()
    assert {r["id"]: r["preview"] for r in rows} == {
        m["session_id"]: f"q{i}-first" for i, m in enumerate(made)
    }
    page = client.get("/sessions?limit=2&offset=2", headers=alice).json()
    assert len(page) == 1
    assert client.get("/sessions?limit=0", headers=alice).status_code == 422


def test_cannot_read_other_users_session(client, bob, make_session):
    s = make_session("token-alice")
    sid = s["session_id"]
    assert client.get(f"/sessions/{sid}/messages", headers=bob).status_code == 404
    assert client.get(f"/sessions/{sid}/files", headers=bob).status_code == 404


def test_owner_can_read_own_session(client, alice, make_session):
    s = make_session("token-alice")
    sid = s["session_id"]
    assert client.get(f"/sessions/{sid}/messages", headers=alice).status_code == 200
    files = client.get(f"/sessions/{sid}/files", headers=alice).json()
    assert [f["id"] for f in files] == [s["file_id"]]


def test_malformed_ids_are_404_not_500(client, alice):
    assert client.get("/sessions/not-a-uuid/messages", headers=alice).status_code == 404
    assert client.post("/process_file?file_id=zzz", headers=alice).status_code == 404


def test_cannot_chat_in_other_users_session(client, bob, make_session):
    s = make_session("token-alice")
    r = client.post(
        "/conversation/stream",
        headers=bob,
        json={"file_ids": [], "user_query": "hi", "session_id": s["session_id"]},
    )
    assert r.status_code == 404


def test_cannot_query_other_users_documents(client, bob, make_session):
    alice_s = make_session("token-alice")
    bob_s = make_session("token-bob", with_file=False)
    for path in ("/conversation/stream", "/conversation"):
        r = client.post(
            path,
            headers=bob,
            json={
                "file_ids": [alice_s["file_id"]],
                "user_query": "show me their data",
                "session_id": bob_s["session_id"],
            },
        )
        assert r.status_code == 404, path


def test_document_from_own_other_session_is_rejected(client, alice, make_session):
    first = make_session("token-alice")
    second = make_session("token-alice", with_file=False)
    r = client.post(
        "/conversation/stream",
        headers=alice,
        json={
            "file_ids": [first["file_id"]],
            "user_query": "hi",
            "session_id": second["session_id"],
        },
    )
    assert r.status_code == 404


def test_owner_can_stream_and_messages_persist(client, alice, db, make_session):
    s = make_session("token-alice")
    r = client.post(
        "/conversation/stream",
        headers=alice,
        json={
            "file_ids": [s["file_id"]],
            "user_query": "hi",
            "session_id": s["session_id"],
        },
    )
    assert r.status_code == 200
    events = [
        json.loads(line[6:]) for line in r.text.splitlines() if line.startswith("data: ")
    ]
    assert events[0] == {"type": "session", "session_id": s["session_id"]}
    assert [e["type"] for e in events] == ["session", "status", "token", "token", "structured", "done"]
    assert events[4]["data"]["direct_answer"] == "hello"
    assert [m["message_source"] for m in db.tables["messages"]] == ["user", "ai"]


def test_new_session_is_owned_by_creator(client, alice, db):
    r = client.post("/conversation/init", headers=alice)
    assert r.status_code == 200
    assert db.tables["session"][0]["user_id"] == USERS["token-alice"]


def test_cannot_process_other_users_file(client, bob, make_session):
    s = make_session("token-alice")
    r = client.post(f"/process_file?file_id={s['file_id']}", headers=bob)
    assert r.status_code == 404


def test_process_file_on_ready_document_does_nothing(client, alice, make_session, monkeypatch):
    s = make_session("token-alice")
    monkeypatch.setattr(main, "ingest_pool", None)  # would crash if a job were submitted
    r = client.post(f"/process_file?file_id={s['file_id']}", headers=alice)
    assert r.status_code == 200 and r.json()["status"] == "ready"


def test_chat_rejects_documents_that_are_not_ready(client, alice, db, make_session):
    s = make_session("token-alice")
    db.tables["documents"][0]["status"] = "processing"
    r = client.post(
        "/conversation/stream",
        headers=alice,
        json={"file_ids": [s["file_id"]], "user_query": "hi", "session_id": s["session_id"]},
    )
    assert r.status_code == 409


def test_document_status_endpoint_is_owner_only(client, alice, bob, make_session):
    s = make_session("token-alice")
    assert client.get(f"/documents/{s['file_id']}", headers=bob).status_code == 404
    body = client.get(f"/documents/{s['file_id']}", headers=alice).json()
    assert body["status"] == "ready" and body["id"] == s["file_id"]


def test_chat_job_saves_answer_even_if_nobody_is_listening(db, make_session):
    s = make_session("token-alice")
    ctx = {
        "session_id": s["session_id"],
        "query": "hi",
        "file_ids": [],
        "history": [],
        "summary": None,
        "overviews": [],
    }
    events = []
    main.run_chat_job(ctx, events.append)  # a disconnected client simply never reads these
    assert [m["message_source"] for m in db.tables["messages"]] == ["ai"]
    assert events[-2:] == [{"type": "done"}, None]


def test_chat_job_reports_errors(monkeypatch, db, make_session):
    s = make_session("token-alice")

    def boom(*_a, **_k):
        raise RuntimeError("openai down")
        yield  # pragma: no cover

    monkeypatch.setattr(main, "run_agent", boom)
    ctx = {"session_id": s["session_id"], "query": "hi", "file_ids": [], "history": [], "summary": None, "overviews": []}
    events = []
    main.run_chat_job(ctx, events.append)
    assert events[0]["type"] == "error" and "openai down" not in events[0]["message"]
    assert events[-1] is None
    assert "messages" not in db.tables or not db.tables["messages"]


# ── uploads ────────────────────────────────────────────────────────────────


def upload(client, headers, session_id, content, name="doc.pdf", ctype="application/pdf"):
    return client.post(
        f"/uploadfile?session_id={session_id}",
        headers=headers,
        files={"file": (name, content, ctype)},
    )


def test_upload_stores_safely_named_pdf(client, alice, db, make_session):
    s = make_session("token-alice", with_file=False)
    r = upload(client, alice, s["session_id"], pdf_bytes(), name="../../etc/pass wd.pdf")
    assert r.status_code == 200, r.text
    (path,) = db.files.keys()
    assert path.startswith(f"{USERS['token-alice']}/{s['session_id']}/")
    assert ".." not in path and " " not in path and path.endswith("pass_wd.pdf")
    assert db.files[path][1]["content-type"] == "application/pdf"
    assert db.tables["documents"][0]["doc_name"] == "pass wd.pdf"


def test_upload_ignores_client_declared_type(client, alice, db, make_session):
    s = make_session("token-alice", with_file=False)
    r = upload(client, alice, s["session_id"], b"MZ\x90 not a pdf", ctype="application/pdf")
    assert r.status_code == 422
    assert not db.files


def test_upload_too_large(client, alice, monkeypatch, make_session):
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 500)
    s = make_session("token-alice", with_file=False)
    r = upload(client, alice, s["session_id"], pdf_bytes(1) + b"0" * 2000)
    assert r.status_code == 413


def test_upload_too_many_pages(client, alice, monkeypatch, make_session):
    monkeypatch.setattr(main, "MAX_PDF_PAGES", 2)
    s = make_session("token-alice", with_file=False)
    r = upload(client, alice, s["session_id"], pdf_bytes(3))
    assert r.status_code == 422 and "pages" in r.json()["detail"]


def test_cannot_upload_into_other_users_session(client, bob, db, make_session):
    s = make_session("token-alice", with_file=False)
    r = upload(client, bob, s["session_id"], pdf_bytes())
    assert r.status_code == 404
    assert not db.files


def test_upload_requires_session_id(client, alice):
    r = client.post("/uploadfile", headers=alice, files={"file": ("a.pdf", pdf_bytes())})
    assert r.status_code == 422


# ── input limits, rate limits, CORS ────────────────────────────────────────


def test_query_length_and_file_count_limits(client, alice, make_session):
    s = make_session("token-alice")
    base = {"file_ids": [], "session_id": s["session_id"]}
    too_long = {**base, "user_query": "x" * (main.MAX_QUERY_CHARS + 1)}
    empty = {**base, "user_query": ""}
    many = {**base, "user_query": "hi", "file_ids": ["a"] * (main.MAX_FILES_PER_QUERY + 1)}
    for body in (too_long, empty, many):
        assert client.post("/conversation/stream", headers=alice, json=body).status_code == 422


def test_rate_limit_per_user(client, alice, bob, monkeypatch):
    monkeypatch.setitem(main.RATE_LIMITS, "init", (2, 3600))
    assert client.post("/conversation/init", headers=alice).status_code == 200
    assert client.post("/conversation/init", headers=alice).status_code == 200
    r = client.post("/conversation/init", headers=alice)
    assert r.status_code == 429 and int(r.headers["Retry-After"]) > 0
    assert client.post("/conversation/init", headers=bob).status_code == 200


def test_rate_limit_per_ip_across_accounts(client, alice, bob, monkeypatch):
    monkeypatch.setitem(main.RATE_LIMITS, "init", (1, 3600))
    monkeypatch.setattr(main, "IP_LIMIT_MULTIPLIER", 2)
    assert client.post("/conversation/init", headers=alice).status_code == 200
    assert client.post("/conversation/init", headers=bob).status_code == 200
    # same IP has now used its budget of 2, regardless of account
    assert client.post("/conversation/init", headers=bob).status_code == 429


def test_cors_only_allows_listed_origins(client):
    def preflight(origin):
        return client.options(
            "/sessions",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
            },
        )

    assert preflight("http://localhost:3000").headers.get("access-control-allow-origin") == "http://localhost:3000"
    for evil in ("https://evil.vercel.app", "http://192.168.1.50:3000", "https://example.com"):
        assert "access-control-allow-origin" not in preflight(evil).headers
    assert "access-control-allow-credentials" not in preflight("http://localhost:3000").headers


# ── ops / session management ───────────────────────────────────────────────


def test_health_and_request_id(client):
    res = client.get("/health")
    assert res.status_code == 200 and res.json() == {"status": "ok"}
    assert res.headers["x-request-id"]


def test_rename_session_owner_only(client, alice, bob, make_session):
    sid = make_session("token-alice", with_file=False)["session_id"]
    assert client.patch(f"/sessions/{sid}", json={"title": "  Q3 notes "}, headers=bob).status_code == 404
    res = client.patch(f"/sessions/{sid}", json={"title": "  Q3 notes "}, headers=alice)
    assert res.json()["title"] == "Q3 notes"
    listed = client.get("/sessions", headers=alice).json()
    assert listed[0]["preview"] == "Q3 notes"
    assert client.patch(f"/sessions/{sid}", json={"title": "   "}, headers=alice).status_code == 422


def test_delete_session_owner_only_and_removes_files(client, alice, bob, db, make_session):
    made = make_session("token-alice")
    sid = made["session_id"]
    path = db.table("documents").select("file_path").eq("id", made["file_id"]).execute().data[0]["file_path"]
    db.files[path] = (b"%PDF-", None)

    assert client.delete(f"/sessions/{sid}", headers=bob).status_code == 404
    assert path in db.files

    assert client.delete(f"/sessions/{sid}", headers=alice).status_code == 200
    assert path not in db.files
    assert client.get("/sessions", headers=alice).json() == []


def test_document_signed_url_owner_only(client, alice, bob, db, make_session):
    made = make_session("token-alice")
    path = db.table("documents").select("file_path").eq("id", made["file_id"]).execute().data[0]["file_path"]
    db.files[path] = (b"%PDF-", None)

    assert client.get(f"/documents/{made['file_id']}/url", headers=bob).status_code == 404
    res = client.get(f"/documents/{made['file_id']}/url", headers=alice)
    assert res.status_code == 200 and "signed.example" in res.json()["url"]


def test_daily_chat_cap_message(client, alice, monkeypatch, make_session):
    import main

    monkeypatch.setitem(main.RATE_LIMITS, "chat_day", (1, 86400))
    s = make_session("token-alice")
    body = {"file_ids": [s["file_id"]], "user_query": "hi", "session_id": s["session_id"]}
    client.post("/conversation", json=body, headers=alice)
    r = client.post("/conversation", json=body, headers=alice)
    assert r.status_code == 429
    assert "Demo limit reached" in r.json()["detail"]

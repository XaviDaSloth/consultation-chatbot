from datetime import datetime, timedelta, timezone
from io import BytesIO

import pytest
from pypdf import PdfWriter

import config
import ingestion
import main
from conftest import SyncPool, USERS, ai_message

PAGES = [
    {"page_no": 1, "chunk_content": "Alpha " * 40},
    {"page_no": 2, "chunk_content": "Beta " * 40},
]


def blank_pdf(pages=1):
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(72, 72)
    buf = BytesIO()
    w.write(buf)
    return buf.getvalue()


def make_doc(db, status="uploaded", with_file=True, **extra):
    sess = db.table("session").insert({"user_id": USERS["token-alice"]}).execute().data[0]
    folder = db.table("folder").insert({"session_id": sess["id"]}).execute().data[0]
    path = f"u/{sess['id']}/doc.pdf"
    if with_file:
        db.files[path] = (blank_pdf(), {})
    doc = (
        db.table("documents")
        .insert({"folder_id": folder["id"], "doc_name": "doc.pdf", "file_path": path if with_file else None, "status": status, **extra})
        .execute()
        .data[0]
    )
    return sess, doc


def doc_row(db, doc_id):
    return next(d for d in db.tables["documents"] if d["id"] == doc_id)


@pytest.fixture
def small_chunks(monkeypatch):
    monkeypatch.setattr(config, "CHUNK_SIZE_TOKENS", 12)
    monkeypatch.setattr(config, "CHUNK_OVERLAP_TOKENS", 3)


# ── chunking and embedding ─────────────────────────────────────────────────


def test_chunks_stay_on_their_page_and_are_numbered(small_chunks):
    chunks = ingestion.chunk_pages(PAGES)
    assert len(chunks) > 2
    assert [c["chunk_index"] for c in chunks] == list(range(len(chunks)))
    assert {c["page_no"] for c in chunks} == {1, 2}
    assert all(("Alpha" in c["content"]) == (c["page_no"] == 1) for c in chunks)


def test_embeddings_are_batched_and_ordered(ai):
    texts = [f"t{i}" for i in range(250)]
    vectors = ingestion.embed_texts(ai, texts)
    assert [len(call) for call in ai.embedding_calls] == [100, 100, 50]
    assert len(vectors) == 250 and vectors[0][0] == 0.0 and vectors[99][0] == 99.0


# ── processing ─────────────────────────────────────────────────────────────


def test_process_document_success(db, ai, monkeypatch, small_chunks):
    monkeypatch.setattr(ingestion, "read_pdf", lambda _b: PAGES)
    _, doc = make_doc(db, status="processing")
    ai.script = [ai_message("A short overview.")]

    ingestion.process_document(db, ai, doc["id"])

    chunks = db.tables["chunks_and_embeddings"]
    assert len(chunks) == len(ingestion.chunk_pages(PAGES))
    assert [c["chunk_index"] for c in chunks] == list(range(len(chunks)))
    assert all(c["document_id"] == doc["id"] and len(c["embedding"]) == 3 for c in chunks)
    assert len(ai.embedding_calls) == 1  # one batched request, not one per chunk
    row = doc_row(db, doc["id"])
    assert (row["status"], row["summary"], row["status_detail"]) == ("ready", "A short overview.", None)


def test_summary_failure_does_not_fail_the_document(db, ai, monkeypatch):
    monkeypatch.setattr(ingestion, "read_pdf", lambda _b: PAGES)
    _, doc = make_doc(db, status="processing")
    ai.script = []  # the summary call blows up
    ingestion.process_document(db, ai, doc["id"])
    row = doc_row(db, doc["id"])
    assert row["status"] == "ready" and row["summary"] is None


def test_rerun_replaces_leftovers_instead_of_duplicating(db, ai, monkeypatch, small_chunks):
    monkeypatch.setattr(ingestion, "read_pdf", lambda _b: PAGES)
    _, doc = make_doc(db, status="processing")
    db.table("chunks_and_embeddings").insert({"document_id": doc["id"], "chunk_content": "stale", "chunk_index": 0}).execute()
    ai.script = [ai_message("s")]
    ingestion.process_document(db, ai, doc["id"])
    contents = [c["chunk_content"] for c in db.tables["chunks_and_embeddings"]]
    assert "stale" not in contents and len(contents) == len(ingestion.chunk_pages(PAGES))


def test_scanned_pdf_fails_with_a_clear_message_and_frees_the_file(db, ai):
    _, doc = make_doc(db, status="processing")  # blank page = no extractable text
    ingestion.process_document(db, ai, doc["id"])
    row = doc_row(db, doc["id"])
    assert row["status"] == "failed" and "No text could be extracted" in row["status_detail"]
    assert row["file_path"] is None and not db.files  # stored file removed
    assert not db.tables.get("chunks_and_embeddings")


def test_transient_failure_cleans_up_chunks_but_keeps_the_file(db, ai, monkeypatch):
    monkeypatch.setattr(ingestion, "read_pdf", lambda _b: PAGES)
    monkeypatch.setattr(ai.embeddings, "create", lambda **_k: (_ for _ in ()).throw(RuntimeError("secret internal error")))
    _, doc = make_doc(db, status="processing")
    db.table("chunks_and_embeddings").insert({"document_id": doc["id"], "chunk_content": "partial"}).execute()

    ingestion.process_document(db, ai, doc["id"])

    row = doc_row(db, doc["id"])
    assert row["status"] == "failed" and row["status_detail"] == ingestion.GENERIC_FAILURE
    assert "secret" not in row["status_detail"]
    assert row["file_path"] and db.files  # can be retried
    assert not db.tables["chunks_and_embeddings"]


# ── claiming (idempotency) ─────────────────────────────────────────────────


def test_only_one_caller_can_claim_a_document(db):
    _, doc = make_doc(db, status="uploaded")
    assert main.claim_document(doc["id"]) is True
    assert doc_row(db, doc["id"])["status"] == "processing"
    assert main.claim_document(doc["id"]) is False


def test_claim_rules_by_status(db):
    _, ready = make_doc(db, status="ready")
    _, failed = make_doc(db, status="failed")
    assert main.claim_document(ready["id"]) is False
    assert main.claim_document(failed["id"]) is True


def test_stuck_processing_documents_can_be_reclaimed(db):
    old = (datetime.now(timezone.utc) - timedelta(minutes=config.PROCESSING_STALE_MINUTES + 1)).isoformat()
    recent = datetime.now(timezone.utc).isoformat()
    _, stuck = make_doc(db, status="processing", processing_started_at=old)
    _, busy = make_doc(db, status="processing", processing_started_at=recent)
    assert main.claim_document(stuck["id"]) is True
    assert main.claim_document(busy["id"]) is False


# ── API flow ───────────────────────────────────────────────────────────────


def test_upload_process_poll_flow(client, alice, db, ai, monkeypatch):
    monkeypatch.setattr(main, "ingest_pool", SyncPool())
    monkeypatch.setattr(ingestion, "read_pdf", lambda _b: PAGES)
    ai.script = [ai_message("Overview")]

    session_id = client.post("/conversation/init", headers=alice).json()["session_id"]
    up = client.post(f"/uploadfile?session_id={session_id}", headers=alice, files={"file": ("a.pdf", blank_pdf(), "application/pdf")})
    file_id = up.json()["file_id"]
    assert client.get(f"/documents/{file_id}", headers=alice).json()["status"] == "uploaded"

    first = client.post(f"/process_file?file_id={file_id}", headers=alice)
    assert first.status_code == 202
    assert client.get(f"/documents/{file_id}", headers=alice).json()["status"] == "ready"

    embeds_before = len(ai.embedding_calls)
    again = client.post(f"/process_file?file_id={file_id}", headers=alice)
    assert again.status_code == 200 and again.json()["status"] == "ready"
    assert len(ai.embedding_calls) == embeds_before  # no second round of embedding

    files = client.get(f"/sessions/{session_id}/files", headers=alice).json()
    assert [(f["id"], f["doc_name"], f["status"]) for f in files] == [(file_id, "a.pdf", "ready")]


def test_terminally_failed_file_returns_its_reason(client, alice, db):
    _, doc = make_doc(db, status="failed", with_file=False, status_detail="No text could be extracted.")
    # make_doc created its own session; re-own the folder chain for alice (already alice's).
    r = client.post(f"/process_file?file_id={doc['id']}", headers=alice)
    assert r.status_code == 409 and "No text" in r.json()["detail"]


def test_failed_upload_does_not_leave_an_orphaned_file(client, alice, db, monkeypatch):
    session_id = client.post("/conversation/init", headers=alice).json()["session_id"]

    def boom(*_a, **_k):
        raise RuntimeError("db write failed")

    monkeypatch.setattr(main, "store_file", boom)
    r = client.post(f"/uploadfile?session_id={session_id}", headers=alice, files={"file": ("a.pdf", blank_pdf(), "application/pdf")})
    assert r.status_code == 500 and "db write failed" not in r.text
    assert not db.files  # bucket object was removed

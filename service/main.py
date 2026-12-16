from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import List, Optional
import asyncio
import hashlib
import json
import logging
import os
import time
import uuid

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from openai import OpenAI
from pydantic import BaseModel, Field
from supabase import create_client, Client

import config
from agent import run_agent
from config import env_int as _env_int
from history import prepare_history
from ingestion import BUCKET, process_document
from models import AIResponse, CitationEvidence
from retrieval import search_chunks
from security import (
    RateLimiter,
    TTLCache,
    UploadRejected,
    display_name,
    safe_storage_filename,
    validate_pdf,
)

load_dotenv()
app = FastAPI()


# CORS: exact origins only. FRONTEND_ORIGIN may hold several, comma-separated
# (e.g. your production domain and a specific preview URL). Auth is a bearer
# token, not cookies, so credentials are not allowed cross-origin.
allowed_origins = ["http://localhost:3000", "http://127.0.0.1:3000"]
allowed_origins += [
    o.strip().rstrip("/")
    for o in os.environ.get("FRONTEND_ORIGIN", "").split(",")
    if o.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


logger = logging.getLogger(__name__)


@app.middleware("http")
async def request_log(request: Request, call_next):
    """Tag each request with an id (also returned as X-Request-ID) and log it."""
    request_id = uuid.uuid4().hex[:12]
    started = time.monotonic()
    try:
        response = await call_next(request)
    except Exception:
        logger.exception("request_id=%s %s %s crashed", request_id, request.method, request.url.path)
        raise
    response.headers["X-Request-ID"] = request_id
    logger.info(
        "request_id=%s %s %s -> %s %dms",
        request_id,
        request.method,
        request.url.path,
        response.status_code,
        (time.monotonic() - started) * 1000,
    )
    return response
logging.basicConfig(level=logging.INFO)

url: str = os.environ.get("SUPABASE_URL")
key: str = os.environ.get("SUPABASE_SERVICE_KEY")
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY")
_missing_env = [
    name
    for name, value in {
        "SUPABASE_URL": url,
        "SUPABASE_SERVICE_KEY": key,
        "OPENAI_API_KEY": OPENAI_API_KEY,
    }.items()
    if not value
]
if _missing_env:
    raise RuntimeError(
        f"Missing required environment variables: {', '.join(_missing_env)}"
    )
supabase: Client = create_client(url, key)
client = OpenAI(api_key=OPENAI_API_KEY)

# Abuse limits (override via env)
MAX_UPLOAD_BYTES = _env_int("MAX_UPLOAD_MB", 10) * 1024 * 1024
MAX_PDF_PAGES = _env_int("MAX_PDF_PAGES", 100)
MAX_QUERY_CHARS = 2000
MAX_FILES_PER_QUERY = 10
TRUST_PROXY_HEADERS = os.environ.get("TRUST_PROXY_HEADERS", "").lower() == "true"

# action -> (max requests, window seconds), per user. Each client IP gets
# IP_LIMIT_MULTIPLIER times the budget, because anonymous accounts are cheap
# to create and a per-user limit alone could be dodged.
# Demo cap on questions per user per day (set DAILY_CHAT_LIMIT to change it).
DAILY_CHAT_LIMIT = _env_int("DAILY_CHAT_LIMIT", 15)
RATE_LIMITS = {
    "init": (30, 3600),
    "upload": (20, 3600),
    "process": (20, 3600),
    "chat": (30, 600),
    "chat_day": (DAILY_CHAT_LIMIT, 86400),
}
IP_LIMIT_MULTIPLIER = 3
rate_limiter = RateLimiter()

# Background work: PDF ingestion and chat answers run off the request thread so
# slow OpenAI/Supabase calls never block the event loop, and an answer is saved
# even if the browser disconnects mid-stream.
ingest_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ingest")
chat_pool = ThreadPoolExecutor(max_workers=16, thread_name_prefix="chat")
_auth_cache = TTLCache(ttl_seconds=60)


# ─────────────────────────────────────────────
# Request models
# ─────────────────────────────────────────────


class UserQuery(BaseModel):
    file_ids: List[str] = Field(max_length=MAX_FILES_PER_QUERY)
    user_query: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    session_id: Optional[str] = None


# ─────────────────────────────────────────────
# Storage helpers
# ─────────────────────────────────────────────


def store_to_bucket(path, file, content_type):
    return supabase.storage.from_(BUCKET).upload(
        path=path, file=file, file_options={"content-type": content_type}
    )


def remove_from_bucket(path: str) -> None:
    try:
        supabase.storage.from_(BUCKET).remove([path])
    except Exception:
        logger.warning("Could not remove stored file %s", path, exc_info=True)


def store_file(filename, filepath, folder_id, mime_type) -> str:
    response = (
        supabase.table("documents")
        .insert(
            {
                "folder_id": folder_id,
                "doc_name": filename,
                "file_path": filepath,
                "mime_type": mime_type,
            }
        )
        .execute()
    )
    return response.data[0]["id"]


def create_folder(name: Optional[str] = None, session_id: Optional[str] = None) -> str:
    """Return the session's folder id, creating the folder if needed."""
    if session_id:
        existing = (
            supabase.table("folder")
            .select("id")
            .eq("session_id", session_id)
            .limit(1)
            .execute()
        )
        if existing.data:
            return existing.data[0]["id"]

    created = (
        supabase.table("folder")
        .insert({"folder_name": name or "New Session", "session_id": session_id})
        .execute()
    )
    return created.data[0]["id"]


# ─────────────────────────────────────────────
# Auth, rate limiting, ownership
# ─────────────────────────────────────────────


def get_current_user(authorization: Optional[str] = Header(default=None)) -> str:
    """Verify the Supabase Auth bearer token and return the user's id."""
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=401,
            detail="Missing authorization token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    token = authorization[7:].strip()
    cache_key = hashlib.sha256(token.encode()).hexdigest()

    cached = _auth_cache.get(cache_key)
    if cached:
        return cached

    try:
        result = supabase.auth.get_user(token)
        user = result.user if result else None
    except Exception:
        user = None
    if not user:
        raise HTTPException(
            status_code=401,
            detail="Invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    _auth_cache.set(cache_key, user.id)
    return user.id


def client_ip(request: Request) -> str:
    if TRUST_PROXY_HEADERS:
        # Only trust this behind a proxy that sets the header; the last entry
        # is the one that proxy added.
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            return forwarded.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


def enforce_rate_limit(request: Request, user_id: str, action: str) -> None:
    limit, window = RATE_LIMITS[action]
    checks = (
        (f"{action}:user:{user_id}", limit),
        (f"{action}:ip:{client_ip(request)}", limit * IP_LIMIT_MULTIPLIER),
    )
    for bucket, max_hits in checks:
        retry_after = rate_limiter.hit(bucket, max_hits, window)
        if retry_after:
            detail = (
                f"Demo limit reached: {limit} questions per day. Please come back tomorrow."
                if action == "chat_day"
                else "Too many requests. Please slow down and try again shortly."
            )
            raise HTTPException(
                status_code=429,
                detail=detail,
                headers={"Retry-After": str(retry_after)},
            )


def _as_uuid(value: str, what: str) -> str:
    try:
        return str(uuid.UUID(str(value)))
    except ValueError:
        raise HTTPException(status_code=404, detail=f"{what} not found")


def require_owned_session(session_id: str, user_id: str) -> dict:
    session_id = _as_uuid(session_id, "Session")
    result = (
        supabase.table("session")
        .select("*")
        .eq("id", session_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    if not result.data:
        raise HTTPException(status_code=404, detail="Session not found")
    return result.data[0]


def require_owned_documents(session_id: str, file_ids: List[str], user_id: str) -> List[str]:
    """Check every file id belongs to a folder of this user's session."""
    require_owned_session(session_id, user_id)
    ids = list(dict.fromkeys(_as_uuid(f, "File") for f in file_ids))
    if not ids:
        return ids

    folders = supabase.table("folder").select("id").eq("session_id", session_id).execute()
    folder_ids = [f["id"] for f in folders.data]
    found = []
    if folder_ids:
        docs = (
            supabase.table("documents")
            .select("id, status")
            .in_("folder_id", folder_ids)
            .in_("id", ids)
            .execute()
        )
        found = docs.data
    if len(found) != len(ids):
        raise HTTPException(
            status_code=404, detail="One or more files were not found in this session"
        )
    if any(d.get("status") != "ready" for d in found):
        raise HTTPException(
            status_code=409,
            detail="One or more files are still being processed or failed to process.",
        )
    return ids


def require_owned_document(file_id: str, user_id: str) -> dict:
    """Load a document row only if its session belongs to the caller."""
    file_id = _as_uuid(file_id, "File")
    doc = supabase.table("documents").select("*").eq("id", file_id).execute()
    if not doc.data or not doc.data[0].get("folder_id"):
        raise HTTPException(status_code=404, detail="File not found")

    folder = (
        supabase.table("folder")
        .select("session_id")
        .eq("id", doc.data[0]["folder_id"])
        .execute()
    )
    session_id = folder.data[0].get("session_id") if folder.data else None
    if not session_id:
        raise HTTPException(status_code=404, detail="File not found")

    owned = (
        supabase.table("session")
        .select("id")
        .eq("id", session_id)
        .eq("user_id", user_id)
        .execute()
    )
    if not owned.data:
        raise HTTPException(status_code=404, detail="File not found")
    return doc.data[0]


# ─────────────────────────────────────────────
# Chat helpers
# ─────────────────────────────────────────────


def load_session_context(session_id: Optional[str], user_id: str):
    """Return (session row, chronological messages not yet folded into the summary).

    Creates a new session when session_id is None.
    """
    if session_id is None:
        created = supabase.table("session").insert({"user_id": user_id}).execute()
        return created.data[0], []

    session = require_owned_session(session_id, user_id)
    query = supabase.table("messages").select("*").eq("session_id", session["id"])
    if session.get("summarized_through"):
        query = query.gt("created_at", session["summarized_through"])
    return session, query.order("created_at").execute().data


def prepare_chat(request: UserQuery, user_id: str) -> dict:
    """Authorise, load context and store the user's message (blocking; run in a thread)."""
    session, messages = load_session_context(request.session_id, user_id)
    session_id = session["id"]
    file_ids = require_owned_documents(session_id, request.file_ids, user_id)
    history, summary = prepare_history(supabase, client, session, messages)

    overviews = []
    if file_ids:
        docs = (
            supabase.table("documents")
            .select("id, doc_name, summary")
            .in_("id", file_ids)
            .execute()
        )
        overviews = docs.data

    supabase.table("messages").insert(
        {"session_id": session_id, "message_source": "user", "content": request.user_query}
    ).execute()

    return {
        "session_id": session_id,
        "query": request.user_query,
        "file_ids": file_ids,
        "history": history,
        "summary": summary,
        "overviews": overviews,
    }


def agent_events(ctx: dict):
    return run_agent(
        client,
        lambda query: search_chunks(client, supabase, query, ctx["file_ids"]),
        ctx["query"],
        ctx["history"],
        ctx["summary"],
        ctx["overviews"],
    )


def persist_ai_message(session_id: str, response: AIResponse) -> None:
    supabase.table("messages").insert(
        {
            "session_id": session_id,
            "message_source": "ai",
            "content": json.dumps(response.model_dump()),
        }
    ).execute()


def run_chat_job(ctx: dict, emit) -> None:
    """Run the agent and save the answer. Independent of the HTTP connection:
    if the client disconnects, nobody reads `emit`, but the answer is still stored."""
    try:
        for event in agent_events(ctx):
            if event["type"] == "final":
                response = event["response"]
                persist_ai_message(ctx["session_id"], response)
                emit({"type": "structured", "data": response.model_dump()})
            else:
                emit(event)
        emit({"type": "done"})
    except Exception:
        logger.exception("Chat failed")
        emit(
            {
                "type": "error",
                "message": "Something went wrong while answering. Please try again.",
            }
        )
    finally:
        emit(None)


def claim_document(document_id: str) -> bool:
    """Atomically move a document to 'processing'. False if someone else has it."""
    now = datetime.now(timezone.utc)
    started = {
        "status": "processing",
        "status_detail": None,
        "processing_started_at": now.isoformat(),
    }
    claimed = (
        supabase.table("documents")
        .update(started)
        .eq("id", document_id)
        .in_("status", ["uploaded", "failed"])
        .execute()
    )
    if claimed.data:
        return True
    # A job that died (server restart) leaves the document stuck in 'processing'.
    stale = (now - timedelta(minutes=config.PROCESSING_STALE_MINUTES)).isoformat()
    reclaimed = (
        supabase.table("documents")
        .update(started)
        .eq("id", document_id)
        .eq("status", "processing")
        .lt("processing_started_at", stale)
        .execute()
    )
    return bool(reclaimed.data)


def sse(event: dict) -> str:
    return f"data: {json.dumps(event)}\n\n"


# ─────────────────────────────────────────────
# Routes
# ─────────────────────────────────────────────


@app.get("/health")
@app.get("/")
def health():
    return {"status": "ok"}


def _store_upload(user_id: str, session_id: str, filename: Optional[str], contents: bytes):
    """Validate and store an upload (blocking; run in a thread)."""
    try:
        validate_pdf(contents, MAX_UPLOAD_BYTES, MAX_PDF_PAGES)
    except UploadRejected as rejected:
        raise HTTPException(status_code=rejected.status_code, detail=rejected.detail)

    path = None
    try:
        folder_id = create_folder(session_id=session_id)
        # Never trust the client's filename or content type for the storage path.
        path = f"{user_id}/{session_id}/{uuid.uuid4()}_{safe_storage_filename(filename)}"
        stored = store_to_bucket(path, contents, "application/pdf")
        file_id = store_file(display_name(filename), stored.path, folder_id, "application/pdf")
        return {"file_id": file_id, "folder_id": folder_id}
    except Exception:
        logger.exception("Upload failed")
        if path:
            remove_from_bucket(path)  # don't leave an orphaned file behind
        raise HTTPException(status_code=500, detail="Upload failed. Please try again.")


@app.post("/uploadfile")
async def read_file(
    request: Request,
    file: UploadFile = File(...),
    session_id: str = Query(...),
    user_id: str = Depends(get_current_user),
):
    enforce_rate_limit(request, user_id, "upload")
    await run_in_threadpool(require_owned_session, session_id, user_id)

    # Cheap early rejection; the capped read below is what actually bounds memory.
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_UPLOAD_BYTES + 64 * 1024:
        raise HTTPException(
            status_code=413,
            detail=f"File is too large. The maximum size is {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.",
        )

    contents = await file.read(MAX_UPLOAD_BYTES + 1)
    return await run_in_threadpool(_store_upload, user_id, session_id, file.filename, contents)


@app.post("/process_file")
def process_file(
    request: Request,
    file_id: str,
    user_id: str = Depends(get_current_user),
):
    """Start indexing in the background. Poll GET /documents/{id} for the result."""
    enforce_rate_limit(request, user_id, "process")
    doc = require_owned_document(file_id, user_id)

    if doc.get("status") == "ready":
        return {"file_id": file_id, "status": "ready"}
    if doc.get("status") == "failed" and not doc.get("file_path"):
        raise HTTPException(
            status_code=409,
            detail=doc.get("status_detail") or "This file can't be processed. Please upload it again.",
        )

    if claim_document(file_id):
        ingest_pool.submit(process_document, supabase, client, file_id)
    return JSONResponse(status_code=202, content={"file_id": file_id, "status": "processing"})


@app.get("/documents/{file_id}")
def get_document_status(file_id: str, user_id: str = Depends(get_current_user)):
    doc = require_owned_document(file_id, user_id)
    return {
        "id": doc["id"],
        "doc_name": doc.get("doc_name"),
        "status": doc.get("status"),
        "status_detail": doc.get("status_detail"),
    }


@app.get("/sessions")
def get_sessions(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user_id: str = Depends(get_current_user),
):
    rows = (
        supabase.table("session")
        .select("*")
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(offset + limit)
        .execute()
        .data
    )[offset:]
    if not rows:
        return []

    # One query for every preview instead of one request per session.
    first_user_msgs = (
        supabase.table("messages")
        .select("session_id, content, created_at")
        .in_("session_id", [r["id"] for r in rows])
        .eq("message_source", "user")
        .order("created_at")
        .execute()
        .data
    )
    previews: dict[str, str] = {}
    for m in first_user_msgs:
        previews.setdefault(m["session_id"], (m.get("content") or "")[:60])
    return [{**r, "preview": r.get("title") or previews.get(r["id"], "")} for r in rows]


class SessionUpdate(BaseModel):
    title: str = Field(min_length=1, max_length=80)


@app.patch("/sessions/{session_id}")
def rename_session(
    session_id: str,
    body: SessionUpdate,
    user_id: str = Depends(get_current_user),
):
    require_owned_session(session_id, user_id)
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Title cannot be empty.")
    supabase.table("session").update({"title": title}).eq("id", session_id).execute()
    return {"id": session_id, "title": title}


@app.delete("/sessions/{session_id}")
def delete_session(session_id: str, user_id: str = Depends(get_current_user)):
    require_owned_session(session_id, user_id)
    folders = supabase.table("folder").select("id").eq("session_id", session_id).execute().data
    if folders:
        docs = (
            supabase.table("documents")
            .select("file_path")
            .in_("folder_id", [f["id"] for f in folders])
            .execute()
            .data
        )
        for doc in docs:
            if doc.get("file_path"):
                remove_from_bucket(doc["file_path"])
    # folder, documents, chunks and messages go with the session (ON DELETE CASCADE).
    supabase.table("session").delete().eq("id", session_id).execute()
    return {"status": "deleted"}


@app.get("/documents/{file_id}/url")
def get_document_url(file_id: str, user_id: str = Depends(get_current_user)):
    doc = require_owned_document(file_id, user_id)
    if not doc.get("file_path"):
        raise HTTPException(status_code=404, detail="File not found.")
    try:
        signed = supabase.storage.from_(BUCKET).create_signed_url(doc["file_path"], 300)
    except Exception:
        logger.warning("Could not sign URL for %s", file_id, exc_info=True)
        raise HTTPException(status_code=502, detail="Could not open the file right now.")
    return {"url": signed.get("signedURL") or signed.get("signedUrl")}


@app.get("/sessions/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user)):
    require_owned_session(session_id, user_id)
    messages = (
        supabase.table("messages")
        .select("*")
        .eq("session_id", session_id)
        .order("created_at", desc=True)
        .execute()
    )
    return messages.data


@app.post("/conversation")
def conversation(
    request: UserQuery,
    http_request: Request,
    user_id: str = Depends(get_current_user),
):
    enforce_rate_limit(http_request, user_id, "chat")
    enforce_rate_limit(http_request, user_id, "chat_day")
    ctx = prepare_chat(request, user_id)

    response = None
    try:
        for event in agent_events(ctx):
            if event["type"] == "final":
                response = event["response"]
    except Exception:
        logger.exception("Chat failed")
    if response is None:
        raise HTTPException(
            status_code=502, detail="The assistant is unavailable right now. Please try again."
        )

    persist_ai_message(ctx["session_id"], response)
    return {**response.model_dump(), "session_id": ctx["session_id"]}


@app.post("/conversation/stream")
def conversation_stream(
    request: UserQuery,
    http_request: Request,
    user_id: str = Depends(get_current_user),
):
    enforce_rate_limit(http_request, user_id, "chat")
    enforce_rate_limit(http_request, user_id, "chat_day")
    ctx = prepare_chat(request, user_id)

    async def generate():
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def emit(event):
            loop.call_soon_threadsafe(queue.put_nowait, event)

        chat_pool.submit(run_chat_job, ctx, emit)
        yield sse({"type": "session", "session_id": ctx["session_id"]})
        while True:
            event = await queue.get()
            if event is None:
                break
            yield sse(event)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/sessions/{session_id}/files")
def get_session_files(session_id: str, user_id: str = Depends(get_current_user)):
    require_owned_session(session_id, user_id)
    folder = supabase.table("folder").select("id").eq("session_id", session_id).execute()
    if not folder.data:
        return []

    folder_ids = [f["id"] for f in folder.data]
    docs = (
        supabase.table("documents")
        .select("id, doc_name, status")
        .in_("folder_id", folder_ids)
        .execute()
    )
    return docs.data


@app.post("/conversation/init")
def init_conversation(request: Request, user_id: str = Depends(get_current_user)):
    enforce_rate_limit(request, user_id, "init")
    new_session = supabase.table("session").insert({"user_id": user_id}).execute()
    return {"session_id": new_session.data[0]["id"]}

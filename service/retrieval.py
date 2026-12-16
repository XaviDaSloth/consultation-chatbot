"""Hybrid (keyword + vector) search over a user's indexed documents."""

from __future__ import annotations

from typing import List, Optional

import config


def search_chunks(
    client,
    supabase,
    query: str,
    document_ids: List[str],
    match_count: Optional[int] = None,
) -> List[dict]:
    embedding = client.embeddings.create(model=config.EMBEDDING_MODEL, input=query)
    response = supabase.rpc(
        "hybrid_search",
        {
            "document_ids": document_ids,
            "query_text": query,
            "query_embedding": embedding.data[0].embedding,
            "match_count": match_count or config.SEARCH_MATCH_COUNT,
        },
    ).execute()
    rows = response.data or []

    doc_ids = list({row["document_id"] for row in rows if row.get("document_id")})
    names: dict[str, str] = {}
    if doc_ids:
        docs = (
            supabase.table("documents")
            .select("id, doc_name")
            .in_("id", doc_ids)
            .execute()
        )
        names = {d["id"]: d["doc_name"] for d in docs.data}

    return [
        {
            "id": row["id"],
            "chunk_content": row["chunk_content"],
            "page_no": row["page_no"],
            "document_id": row.get("document_id"),
            "doc_name": names.get(row.get("document_id"), "Unknown file"),
        }
        for row in rows
    ]

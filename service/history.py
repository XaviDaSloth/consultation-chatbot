"""Conversation memory.

Recent messages are sent verbatim. When they outgrow HISTORY_TOKEN_LIMIT the
older ones are folded, together with the previous summary, into a new summary,
and `session.summarized_through` records how far folding has reached. Later
turns only load messages after that marker, so nothing is re-summarised.
"""

from __future__ import annotations

import json
from typing import List, Optional, Tuple

import config
from tokens import count_tokens

PER_MESSAGE_OVERHEAD = 4


def message_text(message: dict) -> str:
    """Readable text of a stored message (AI messages are stored as JSON)."""
    content = message.get("content") or ""
    if message.get("message_source") == "ai":
        try:
            parsed = json.loads(content)
            if isinstance(parsed, dict) and isinstance(parsed.get("direct_answer"), str):
                return parsed["direct_answer"]
        except ValueError:
            pass
    return content


def message_role(message: dict) -> str:
    return "user" if message.get("message_source") == "user" else "assistant"


def _tokens(message: dict) -> int:
    return count_tokens(message_text(message)) + PER_MESSAGE_OVERHEAD


def split_for_folding(messages: List[dict], keep_tokens: int) -> Tuple[List[dict], List[dict]]:
    """Return (to_fold, to_keep): keep the newest messages within keep_tokens."""
    kept: List[dict] = []
    used = 0
    for message in reversed(messages):
        cost = _tokens(message)
        if kept and used + cost > keep_tokens:
            break
        kept.append(message)
        used += cost
    kept.reverse()
    return messages[: len(messages) - len(kept)], kept


def fold_summary(client, previous: Optional[str], messages: List[dict]) -> str:
    transcript = "\n".join(
        f"{message_role(m).capitalize()}: {message_text(m)}" for m in messages
    )
    prompt = ""
    if previous:
        prompt += f"Existing summary:\n{previous}\n\n"
    prompt += f"New messages to fold in:\n{transcript}"
    response = client.chat.completions.create(
        model=config.CHAT_MODEL,
        messages=[
            {
                "role": "system",
                "content": (
                    "You maintain a running summary of a conversation between a user and "
                    "an assistant that answers questions about uploaded documents. Merge the "
                    "new messages into the existing summary and return the updated summary "
                    "(under 250 words). Keep user goals, questions asked, specific facts, "
                    "names, numbers and which documents were discussed. Do not drop earlier "
                    "facts unless they were corrected."
                ),
            },
            {"role": "user", "content": prompt},
        ],
        max_tokens=500,
    )
    return (response.choices[0].message.content or "").strip() or (previous or "")


def prepare_history(
    supabase, client, session: dict, messages: List[dict]
) -> Tuple[List[dict], Optional[str]]:
    """messages: chronological, all newer than session['summarized_through'].

    Returns (messages to send verbatim, summary of everything before them).
    """
    summary = session.get("context_summary")
    total = sum(_tokens(m) for m in messages)
    if total <= config.HISTORY_TOKEN_LIMIT:
        return messages, summary

    to_fold, to_keep = split_for_folding(messages, config.HISTORY_KEEP_TOKENS)
    if not to_fold:
        return messages, summary

    new_summary = fold_summary(client, summary, to_fold)
    supabase.table("session").update(
        {
            "context_summary": new_summary,
            "summarized_through": to_fold[-1]["created_at"],
        }
    ).eq("id", session["id"]).execute()
    return to_keep, new_summary

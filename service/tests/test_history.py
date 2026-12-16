import json

import config
import history
from conftest import USERS, ai_message
import main


def add_messages(db, session_id, count, words=30):
    rows = []
    for i in range(count):
        source = "user" if i % 2 == 0 else "ai"
        text = f"message {i} " + "word " * words
        content = text if source == "user" else json.dumps({"direct_answer": text, "supporting_and_evidence": []})
        rows.append(
            db.table("messages")
            .insert(
                {
                    "session_id": session_id,
                    "message_source": source,
                    "content": content,
                    "created_at": f"2026-12-16T00:00:{i:02d}+00:00",
                }
            )
            .execute()
            .data[0]
        )
    return rows


def new_session(db):
    return db.table("session").insert({"user_id": USERS["token-alice"]}).execute().data[0]


def test_message_text_prefers_direct_answer_for_ai_messages():
    ai_msg = {"message_source": "ai", "content": json.dumps({"direct_answer": "Hi", "supporting_and_evidence": [{"x": 1}]})}
    assert history.message_text(ai_msg) == "Hi"
    assert history.message_text({"message_source": "ai", "content": "plain text"}) == "plain text"
    assert history.message_text({"message_source": "user", "content": '{"direct_answer": "not mine"}'}) == '{"direct_answer": "not mine"}'


def test_short_history_is_sent_as_is_with_no_llm_call(db, ai):
    session = new_session(db)
    msgs = add_messages(db, session["id"], 4)
    kept, summary = history.prepare_history(db, ai, session, msgs)
    assert kept == msgs and summary is None and not ai.chat_calls


def test_long_history_is_folded_once_and_not_resummarised(db, ai, monkeypatch):
    monkeypatch.setattr(config, "HISTORY_TOKEN_LIMIT", 300)
    monkeypatch.setattr(config, "HISTORY_KEEP_TOKENS", 100)
    session = new_session(db)
    session["context_summary"] = "User is reviewing a lease."
    msgs = add_messages(db, session["id"], 10)

    ai.script = [ai_message("Updated summary: lease, rent, deposit.")]
    kept, summary = history.prepare_history(db, ai, session, msgs)

    assert summary == "Updated summary: lease, rent, deposit."
    assert 0 < len(kept) < len(msgs) and kept == msgs[-len(kept):]  # newest kept verbatim
    prompt = ai.chat_calls[0]["messages"][1]["content"]
    assert "User is reviewing a lease." in prompt  # previous summary is folded in, not overwritten
    assert "message 0" in prompt and kept[0]["content"] not in prompt

    stored = db.tables["session"][0]
    folded = msgs[: len(msgs) - len(kept)]
    assert stored["context_summary"] == summary
    assert stored["summarized_through"] == folded[-1]["created_at"]

    # Next turn: only messages after the marker are loaded, and they fit, so no LLM call.
    session_row, loaded = main.load_session_context(session["id"], USERS["token-alice"])
    assert [m["id"] for m in loaded] == [m["id"] for m in kept]
    again, same_summary = history.prepare_history(db, ai, session_row, loaded)
    assert again == loaded and same_summary == summary
    assert len(ai.chat_calls) == 1  # still only the one summarisation


def test_split_for_folding_always_keeps_the_latest_message():
    msgs = [{"message_source": "user", "content": "word " * 500}]
    to_fold, to_keep = history.split_for_folding(msgs, keep_tokens=10)
    assert to_fold == [] and to_keep == msgs

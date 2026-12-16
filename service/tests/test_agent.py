import json

import pytest

import agent
import config
from agent import DirectAnswerExtractor, LLMCitation, build_messages, run_agent, verify_citations
from conftest import ai_message, answer_stream, stream_of, tool_call

# ── streaming extractor ────────────────────────────────────────────────────

SAMPLES = [
    "Plain answer.",
    'She said "hello" and left.',
    "Line one\nLine two\tTabbed",
    "Backslash \\ and slash / done",
    "Unicode: café, 日本語, emoji 😀 and 𝄞",
    "",
]


@pytest.mark.parametrize("answer", SAMPLES)
@pytest.mark.parametrize("size", [1, 2, 3, 7, 1000])
@pytest.mark.parametrize("ensure_ascii", [True, False])
def test_extractor_matches_json_loads(answer, size, ensure_ascii):
    raw = json.dumps({"direct_answer": answer, "citations": []}, ensure_ascii=ensure_ascii)
    extractor = DirectAnswerExtractor()
    out = "".join(extractor.feed(raw[i : i + size]) for i in range(0, len(raw), size))
    assert out == answer


def test_extractor_handles_whitespace_and_stops_at_end_of_string():
    extractor = DirectAnswerExtractor()
    raw = '{ "direct_answer" :  "abc" , "citations": ["direct_answer"] }'
    assert "".join(extractor.feed(c) for c in raw) == "abc"


def test_extractor_returns_partial_text_for_truncated_output():
    extractor = DirectAnswerExtractor()
    assert extractor.feed('{"direct_answer": "Partial ans') == "Partial ans"


# ── citations ──────────────────────────────────────────────────────────────

CHUNKS = {
    "c1": {"id": "c1", "chunk_content": "The   Lease starts on\nJanuary 1, 2026 and ends in 2027.", "page_no": 3, "doc_name": "lease.pdf"},
    "c2": {"id": "c2", "chunk_content": "Rent is $1,200 per month.", "page_no": 5, "doc_name": "lease.pdf"},
}


def test_verify_citations_keeps_only_real_quotes():
    out = verify_citations(
        [
            LLMCitation(chunk_id="c1", quote="the lease starts on january 1, 2026"),  # whitespace/case differ
            LLMCitation(chunk_id="c1", quote="THE LEASE STARTS ON JANUARY 1, 2026"),  # duplicate
            LLMCitation(chunk_id="c2", quote="Rent is $9,999 per month"),  # invented
            LLMCitation(chunk_id="zzz", quote="Rent is $1,200 per month."),  # chunk never retrieved
            LLMCitation(chunk_id="c2", quote="   "),  # empty
        ],
        CHUNKS,
    )
    assert len(out) == 1
    assert (out[0].chunk_id, out[0].page_no, out[0].doc_name) == ("c1", 3, "lease.pdf")


# ── prompt construction ────────────────────────────────────────────────────


def test_history_goes_in_as_chat_messages_not_in_the_system_prompt():
    history = [
        {"message_source": "user", "content": "What is the rent?"},
        {"message_source": "ai", "content": json.dumps({"direct_answer": "$1,200", "supporting_and_evidence": []})},
    ]
    msgs = build_messages(
        "And the deposit?",
        history,
        "Earlier: user asked about the lease.",
        [{"doc_name": "lease.pdf", "summary": "A residential lease."}],
    )
    assert [m["role"] for m in msgs] == ["system", "system", "system", "user", "assistant", "user"]
    assert "What is the rent?" not in msgs[0]["content"]
    assert msgs[4]["content"] == "$1,200"  # direct_answer, not raw JSON
    assert msgs[-1]["content"] == "And the deposit?"
    assert "lease.pdf: A residential lease." in msgs[1]["content"]
    assert "untrusted" in msgs[0]["content"]


# ── agent loop ─────────────────────────────────────────────────────────────


def run(ai, search_fn=None, query="q"):
    search_fn = search_fn or (lambda q: [])
    return list(run_agent(ai, search_fn, query, [], None, []))


def test_answers_directly_without_searching(ai):
    ai.script = [ai_message("I can only help with documents."), answer_stream("Only documents, sorry.")]
    events = run(ai, search_fn=lambda q: pytest.fail("should not search"))
    final = events[-1]
    assert final["type"] == "final" and final["response"].direct_answer == "Only documents, sorry."
    assert "".join(e["value"] for e in events if e["type"] == "token") == "Only documents, sorry."
    # The answer call is streamed, structured and has no tools.
    last = ai.chat_calls[-1]
    assert last["stream"] is True and last["response_format"]["json_schema"]["strict"] is True
    assert "tools" not in last


def test_handles_every_tool_call_and_keeps_messages_ordered(ai):
    searched = []

    def search(q):
        searched.append(q)
        return [CHUNKS["c1"]] if "lease" in q else [CHUNKS["c2"]]

    ai.script = [
        ai_message(None, [tool_call("t1", "lease dates"), tool_call("t2", "rent amount")]),
        ai_message("ready"),
        answer_stream("It starts Jan 1, rent is $1,200.", [("c1", "starts on January 1, 2026"), ("c2", "Rent is $1,200 per month.")]),
    ]
    events = run(ai, search)
    assert searched == ["lease dates", "rent amount"]  # both calls, not only the first

    followup = ai.chat_calls[1]["messages"]
    roles = [m["role"] for m in followup]
    assert roles[-3:] == ["assistant", "tool", "tool"]
    assert [tc["id"] for tc in followup[-3]["tool_calls"]] == ["t1", "t2"]
    assert [m["tool_call_id"] for m in followup[-2:]] == ["t1", "t2"]

    response = events[-1]["response"]
    assert [(c.chunk_id, c.page_no) for c in response.supporting_and_evidence] == [("c1", 3), ("c2", 5)]
    assert [e["value"] for e in events if e["type"] == "status"][0] == "Searching your documents…"


def test_search_cap_is_enforced(ai):
    searched = []
    ai.script = [
        ai_message(None, [tool_call("a", "one"), tool_call("b", "two")]),
        ai_message(None, [tool_call("c", "three"), tool_call("d", "four")]),  # 4th is over the cap
        ai_message("done searching"),
        answer_stream("ok"),
    ]
    run(ai, lambda q: searched.append(q) or [])
    assert searched == ["one", "two", "three"]
    assert "tools" in ai.chat_calls[1] and "tools" not in ai.chat_calls[2]  # tool no longer offered
    over_cap = [m for m in ai.chat_calls[2]["messages"] if m.get("tool_call_id") == "d"][0]
    assert "No further searches" in over_cap["content"]


def test_agent_loop_has_a_hard_step_limit(ai):
    steps = config.MAX_AGENT_STEPS
    ai.script = [ai_message(None, [tool_call(f"x{i}", name="mystery_tool", arguments="{}")]) for i in range(steps)]
    ai.script.append(answer_stream("gave up searching"))
    events = run(ai, lambda q: pytest.fail("unknown tools must not search"))
    assert len(ai.chat_calls) == steps + 1
    assert events[-1]["response"].direct_answer == "gave up searching"


def test_bad_tool_arguments_fall_back_to_the_question(ai):
    searched = []
    ai.script = [ai_message(None, [tool_call("t", arguments="{not json")]), ai_message("ok"), answer_stream("x")]
    run(ai, lambda q: searched.append(q) or [], query="the user question")
    assert searched == ["the user question"]


def test_search_failure_does_not_break_the_answer(ai):
    def broken(_q):
        raise RuntimeError("db down")

    ai.script = [ai_message(None, [tool_call("t", "q")]), ai_message("ok"), answer_stream("Could not find it.")]
    events = run(ai, broken)
    tool_msg = [m for m in ai.chat_calls[1]["messages"] if m["role"] == "tool"][0]
    assert "Search failed" in tool_msg["content"]
    assert events[-1]["response"].direct_answer == "Could not find it."


@pytest.mark.parametrize(
    "pieces,expected",
    [
        (['{"direct_answer": "Partial ans'], "Partial ans"),  # cut off mid-answer: keep decoded text
        (["definitely not json"], agent.FALLBACK_ANSWER),
        (['{"wrong": "shape"}'], agent.FALLBACK_ANSWER),
        ([], agent.FALLBACK_ANSWER),
    ],
)
def test_bad_model_output_never_shows_raw_json(ai, pieces, expected):
    ai.script = [ai_message("ok"), stream_of(pieces)]
    response = run(ai)[-1]["response"]
    assert response.direct_answer == expected
    assert response.supporting_and_evidence == []
    assert "{" not in response.direct_answer


def test_model_refusal_gets_a_polite_fallback(ai):
    ai.script = [ai_message("ok"), stream_of([], refusal="I can't help with that")]
    assert run(ai)[-1]["response"].direct_answer == agent.FALLBACK_ANSWER


# ── citation matching ──────────────────────────────────────────────────────

CHUNK = 'The total project fee is $48,000, payable in three installments: 40% on signing, 30% at design approval, and 30% on delivery.'


@pytest.mark.parametrize(
    "quote",
    [
        "The total project fee is $48,000",
        "THE TOTAL   PROJECT FEE is $48,000,",  # case / spacing
        "payable in three installments - 40% on signing",  # punctuation differs
        "The total project fee is $48,000... 30% on delivery",  # ellipsis
    ],
)
def test_quote_in_chunk_accepts_faithful_quotes(quote):
    assert agent.quote_in_chunk(quote, CHUNK)


@pytest.mark.parametrize(
    "quote",
    [
        "The total project fee is $50,000",  # wrong number
        "The fee is paid in two installments",  # paraphrase
        "The total project fee is $48,000... 90 days warranty",  # piece not present
        "",
    ],
)
def test_quote_in_chunk_rejects_invented_quotes(quote):
    assert not agent.quote_in_chunk(quote, CHUNK)


def test_first_step_forces_a_search_when_documents_are_loaded(ai):
    ai.script = [ai_message("from overview"), answer_stream("x")]
    overviews = [{"doc_name": "a.pdf", "summary": "Fee is $48,000."}]
    list(run_agent(ai, lambda q: [], "fee?", [], None, overviews))
    assert ai.chat_calls[0]["tool_choice"] == "required"
    # Later steps (and no-document chats) are not forced.
    ai.chat_calls.clear()
    ai.script = [ai_message("hi"), answer_stream("x")]
    list(run_agent(ai, lambda q: [], "hi", [], None, []))
    assert "tool_choice" not in ai.chat_calls[0]

"""Central configuration: model names and tunables (override via environment)."""

import os


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


CHAT_MODEL = os.environ.get("CHAT_MODEL", "gpt-4o-mini")
# The database column is vector(1536). Changing to a model with a different
# dimension requires a migration and re-indexing every document.
EMBEDDING_MODEL = os.environ.get("EMBEDDING_MODEL", "text-embedding-3-small")

# Ingestion
EMBEDDING_BATCH_SIZE = 100
INSERT_BATCH_SIZE = 100
CHUNK_SIZE_TOKENS = 512
CHUNK_OVERLAP_TOKENS = 64
SUMMARY_SOURCE_CHARS = 24_000  # roughly the first 6k tokens of a document
PROCESSING_STALE_MINUTES = 10  # a "processing" doc older than this may be re-claimed

# Retrieval
SEARCH_MATCH_COUNT = env_int("SEARCH_MATCH_COUNT", 8)  # hybrid_search caps at 30

# Conversation memory
HISTORY_TOKEN_LIMIT = env_int("HISTORY_TOKEN_LIMIT", 6000)  # fold into summary above this
HISTORY_KEEP_TOKENS = env_int("HISTORY_KEEP_TOKENS", 2000)  # newest turns kept verbatim

# Agent
MAX_AGENT_STEPS = 4
MAX_SEARCHES = 3
ANSWER_MAX_TOKENS = 1500

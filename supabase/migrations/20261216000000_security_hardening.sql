-- Security hardening + fixes for drift between the initial schema and the code.
-- Safe to run on a fresh project (after the initial schema) and on the live one.

-- =====================
-- OWNERSHIP
-- =====================
-- Every session belongs to a Supabase Auth user (anonymous sign-ins count).
-- Folders, documents, chunks and messages inherit ownership through session.
ALTER TABLE public.session
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users (id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS session_user_id_idx ON public.session (user_id);

-- Used by the backend for conversation summarisation; missing from the initial schema.
ALTER TABLE public.session
  ADD COLUMN IF NOT EXISTS context_summary text;

CREATE INDEX IF NOT EXISTS folder_session_id_idx ON public.folder (session_id);
CREATE INDEX IF NOT EXISTS documents_folder_id_idx ON public.documents (folder_id);
CREATE INDEX IF NOT EXISTS messages_session_id_idx ON public.messages (session_id);

-- Sessions created before this migration have no owner and become unreachable
-- through the API. To hand them to one user, run manually:
--   UPDATE public.session SET user_id = '<auth user uuid>' WHERE user_id IS NULL;

-- =====================
-- EMBEDDING DIMENSIONS
-- =====================
-- The code uses text-embedding-3-small (1536 dims). Give the column a fixed size
-- so the index is valid. Fails if any stored vector has a different dimension.
DROP INDEX IF EXISTS public.chunks_and_embeddings_embedding_idx;

ALTER TABLE public.chunks_and_embeddings
  ALTER COLUMN embedding TYPE extensions.vector(1536);

CREATE INDEX IF NOT EXISTS chunks_and_embeddings_embedding_idx
  ON public.chunks_and_embeddings
  USING hnsw (embedding extensions.vector_ip_ops);

-- =====================
-- ROW LEVEL SECURITY
-- =====================
-- The frontend now ships the public anon key, so every table must be locked.
-- RLS on with no policies = anon/authenticated roles can read and write nothing.
-- The FastAPI backend uses the service role key, which bypasses RLS, and enforces
-- ownership itself.
ALTER TABLE public.session ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.folder ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chunks_and_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

-- hybrid_search is callable through the REST API by default; only the backend needs it.
DO $$
DECLARE
  fn record;
BEGIN
  FOR fn IN
    SELECT oid::regprocedure AS sig
    FROM pg_proc
    WHERE proname = 'hybrid_search' AND pronamespace = 'public'::regnamespace
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.sig);
  END LOOP;
END $$;

-- The uploads bucket must be private (backend reads it with the service key).
UPDATE storage.buckets SET public = false WHERE id = 'research_pdf_files';

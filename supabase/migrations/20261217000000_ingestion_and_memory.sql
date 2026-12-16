-- Phase 2: document processing status, per-document overview, incremental
-- conversation summaries, and indexes for the chunk table.

-- =====================
-- DOCUMENT STATUS
-- =====================
ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'uploaded',
  ADD COLUMN IF NOT EXISTS status_detail text,
  ADD COLUMN IF NOT EXISTS processing_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS summary text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_status_check'
  ) THEN
    ALTER TABLE public.documents
      ADD CONSTRAINT documents_status_check
      CHECK (status IN ('uploaded', 'processing', 'ready', 'failed'));
  END IF;
END $$;

-- Documents indexed before this migration are already usable.
UPDATE public.documents d
SET status = 'ready'
WHERE d.status = 'uploaded'
  AND EXISTS (
    SELECT 1 FROM public.chunks_and_embeddings c WHERE c.document_id = d.id
  );

-- =====================
-- CHUNKS
-- =====================
CREATE INDEX IF NOT EXISTS chunks_and_embeddings_document_id_idx
  ON public.chunks_and_embeddings (document_id);

-- Second line of defence against double-indexing (older rows have no chunk_index).
CREATE UNIQUE INDEX IF NOT EXISTS chunks_and_embeddings_doc_chunk_uniq
  ON public.chunks_and_embeddings (document_id, chunk_index)
  WHERE chunk_index IS NOT NULL;

-- =====================
-- CONVERSATION MEMORY
-- =====================
-- Messages created at or before this time are already folded into context_summary.
ALTER TABLE public.session
  ADD COLUMN IF NOT EXISTS summarized_through timestamptz;

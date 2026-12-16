"use client";

import { useState } from "react";
import PdfViewer from "./PdfViewer";
import { CitationEvidence } from "@/types";

export default function CitationCard({
  evidence,
}: {
  evidence: CitationEvidence[];
}) {
  const [viewing, setViewing] = useState<CitationEvidence | null>(null);
  if (!evidence.length) return null;

  return (
    <details className="group mt-5 border-t border-line pt-3 font-sans">
      <summary className="flex cursor-pointer select-none items-center gap-1.5 text-sm font-medium text-muted hover:text-ink">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 transition-transform group-open:rotate-90" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 3.5l4.5 4.5L6 12.5" />
        </svg>
        {evidence.length} {evidence.length === 1 ? "source" : "sources"}
      </summary>
      <ol className="mt-3 space-y-3">
        {evidence.map((item, i) => (
          <li key={i} className="border-l-2 border-mark pl-3">
            <p className="font-serif text-[15px] leading-6 text-ink">
              <mark className="box-decoration-clone bg-mark/60 px-0.5 text-ink">
                {item.extracted_specific_citation}
              </mark>
            </p>
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-xs text-muted">
              <span className="font-medium text-ink">[{i + 1}]</span>
              {item.doc_name && <span className="max-w-full truncate">{item.doc_name}</span>}
              {item.document_id ? (
                <button
                  type="button"
                  onClick={() => setViewing(item)}
                  className="font-medium text-brand underline underline-offset-2 hover:text-brand-hover"
                >
                  View page {item.page_no}
                </button>
              ) : (
                <span>page {item.page_no}</span>
              )}
            </p>
          </li>
        ))}
      </ol>
      {viewing && viewing.document_id && (
        <PdfViewer
          documentId={viewing.document_id}
          docName={viewing.doc_name}
          page={viewing.page_no}
          quote={viewing.extracted_specific_citation}
          onClose={() => setViewing(null)}
        />
      )}
    </details>
  );
}

"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { CitationEvidence } from "@/types";

/** Opens the cited PDF page in a new tab via a short-lived signed URL. */
async function openSource(item: CitationEvidence): Promise<boolean> {
  // Open the tab synchronously so the browser doesn't treat it as a popup.
  const tab = window.open("", "_blank");
  try {
    const res = await apiFetch(`/documents/${encodeURIComponent(item.document_id!)}/url`);
    if (!res.ok) throw new Error("failed");
    const { url } = (await res.json()) as { url: string };
    if (tab) tab.location.href = `${url}#page=${item.page_no}`;
    return true;
  } catch {
    tab?.close();
    return false;
  }
}

export default function CitationCard({
  evidence,
}: {
  evidence: CitationEvidence[];
}) {
  const [failed, setFailed] = useState(false);
  if (!evidence.length) return null;

  return (
    <details className="group border-t border-gray-800 pt-3">
      <summary className="cursor-pointer select-none text-xs font-semibold uppercase tracking-wide text-gray-400 hover:text-gray-200 focus-visible:outline-2 focus-visible:outline-teal-400">
        Sources ({evidence.length})
      </summary>
      <ol className="mt-2 space-y-2">
        {evidence.map((item, i) => (
          <li
            key={i}
            className="rounded-md border border-gray-800 bg-gray-950/60 px-3 py-2 text-xs text-gray-300"
          >
            <p className="leading-5 text-gray-200">
              <span className="mr-1.5 text-gray-400">[{i + 1}]</span>
              &quot;{item.extracted_specific_citation}&quot;
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
              {item.doc_name && (
                <span className="max-w-full truncate rounded bg-gray-800 px-2 py-0.5 text-gray-300">
                  {item.doc_name}
                </span>
              )}
              {item.document_id ? (
                <button
                  type="button"
                  onClick={async () => setFailed(!(await openSource(item)))}
                  className="text-teal-300 underline hover:text-teal-200 focus-visible:outline-2 focus-visible:outline-teal-400"
                >
                  Open page {item.page_no}
                </button>
              ) : (
                <span>Page {item.page_no}</span>
              )}
            </div>
          </li>
        ))}
      </ol>
      {failed && (
        <p className="mt-2 text-xs text-red-300">Couldn&apos;t open that file. Please try again.</p>
      )}
    </details>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import { apiFetch } from "@/lib/api";
import { findQuoteItems } from "@/lib/highlight";

interface Props {
  documentId: string;
  docName?: string;
  page: number;
  quote: string;
  onClose: () => void;
}

export default function PdfViewer({ documentId, docName, page: citedPage, quote, onClose }: Props) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(citedPage);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Track available width so the page fills the panel.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const update = () => setWidth(Math.max(240, Math.min(el.clientWidth - 32, 900)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Load the file once.
  useEffect(() => {
    let cancelled = false;
    let loading: PDFDocumentLoadingTask | null = null;
    (async () => {
      try {
        const res = await apiFetch(`/documents/${encodeURIComponent(documentId)}/url`);
        if (!res.ok) throw new Error("url");
        const { url } = (await res.json()) as { url: string };
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url
        ).toString();
        loading = pdfjs.getDocument({ url });
        const loaded = await loading.promise;
        if (cancelled) return;
        setDoc(loaded);
      } catch {
        if (!cancelled) setError("Couldn't load this file. Close and try again.");
      }
    })();
    return () => {
      cancelled = true;
      void loading?.destroy();
    };
  }, [documentId]);

  // Draw the current page, then highlight the quote and scroll to it.
  useEffect(() => {
    if (!doc || !width) return;
    let cancelled = false;
    let task: { cancel: () => void } | null = null;
    (async () => {
      try {
        const pdfPage = await doc.getPage(Math.min(Math.max(page, 1), doc.numPages));
        if (cancelled) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const scale = width / base.width;
        const viewport = pdfPage.getViewport({ scale });
        const canvas = canvasRef.current!;
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const render = pdfPage.render({
          canvas,
          viewport,
          transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
        });
        task = render;
        await render.promise;
        if (cancelled) return;

        const pdfjs = await import("pdfjs-dist");
        const layer = textRef.current!;
        layer.replaceChildren();
        layer.style.setProperty("--total-scale-factor", String(scale));
        const textLayer = new pdfjs.TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container: layer,
          viewport,
        });
        task = textLayer;
        await textLayer.render();
        if (cancelled || page !== citedPage) return;

        const hits = findQuoteItems(textLayer.textContentItemsStr, quote);
        hits.forEach((i) => textLayer.textDivs[i]?.classList.add("pdf-hit"));
        textLayer.textDivs[hits[0]]?.scrollIntoView({ block: "center", behavior: "smooth" });
      } catch {
        // A cancelled render (page changed or panel closed) is expected.
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, width, citedPage, quote]);

  const pages = doc?.numPages ?? 0;
  const btn =
    "rounded-md border border-line bg-surface px-2.5 py-1 text-sm text-ink hover:bg-brand-soft disabled:opacity-40 disabled:hover:bg-surface";

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Source document">
      <button type="button" aria-label="Close" onClick={onClose} className="absolute inset-0 bg-ink/30" />
      <div className="relative flex h-full w-full max-w-[820px] flex-col bg-paper font-sans shadow-2xl">
        <header className="flex items-center gap-3 border-b border-line bg-surface px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-ink">{docName ?? "Source document"}</p>
            <p className="text-xs text-muted">
              Page {page}
              {pages ? ` of ${pages}` : ""}
            </p>
          </div>
          <button type="button" className={btn} disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page">
            Prev
          </button>
          <button type="button" className={btn} disabled={!pages || page >= pages} onClick={() => setPage((p) => p + 1)} aria-label="Next page">
            Next
          </button>
          <button type="button" className={btn} onClick={onClose} aria-label="Close viewer">
            Close
          </button>
        </header>
        <div ref={bodyRef} className="flex-1 overflow-auto p-4">
          {error ? (
            <p className="text-sm text-danger" role="alert">{error}</p>
          ) : (
            <>
              {!doc && <p className="text-sm text-muted">Loading document…</p>}
              <div className={`relative mx-auto w-fit bg-white shadow ${doc ? "" : "hidden"}`}>
                <canvas ref={canvasRef} className="block" />
                <div ref={textRef} className="pdf-text" />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

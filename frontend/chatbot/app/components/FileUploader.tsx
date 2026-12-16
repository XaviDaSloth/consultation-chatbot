"use client";

import { useRef, useState } from "react";
import { apiFetch, errorMessage } from "@/lib/api";
import { UploadedFile } from "@/types";

interface Props {
  /** "hero" is the large first-run drop zone; "compact" is a small add button. */
  variant?: "hero" | "compact";
  onFileReady: (file: UploadedFile) => void;
  onBeforeUpload: () => Promise<string>;
}

const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;

/** Indexing runs in the background; wait for it to finish (or fail). */
async function waitUntilReady(fileId: string) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const res = await apiFetch(`/documents/${encodeURIComponent(fileId)}`);
    if (!res.ok) {
      throw new Error(
        await errorMessage(res, "Could not check the document status."),
      );
    }

    const doc = (await res.json()) as { status: string; status_detail?: string };
    if (doc.status === "ready") return;
    if (doc.status === "failed") {
      throw new Error(doc.status_detail || "Processing failed. Please try again.");
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  throw new Error("Processing is taking longer than expected. Please try again.");
}

const MAX_UPLOAD_MB = Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_MB) || 10;

type QueueItem = {
  id: number;
  name: string;
  state: "queued" | "uploading" | "indexing" | "error";
  error?: string;
};

const STATE_LABEL: Record<QueueItem["state"], string> = {
  queued: "Waiting",
  uploading: "Uploading…",
  indexing: "Indexing…",
  error: "Failed",
};

export default function FileUploader({
  onFileReady,
  onBeforeUpload,
  variant = "hero",
}: Props) {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const runningRef = useRef(false);
  const nextId = useRef(0);
  const pending = useRef<{ file: File; id: number }[]>([]);

  function patch(id: number, change: Partial<QueueItem>) {
    setQueue((q) => q.map((it) => (it.id === id ? { ...it, ...change } : it)));
  }

  async function uploadOne(file: File, id: number, sessionId: string) {
    patch(id, { state: "uploading" });
    const formData = new FormData();
    formData.append("file", file);

    const uploadRes = await apiFetch(
      `/uploadfile?session_id=${encodeURIComponent(sessionId)}`,
      { method: "POST", body: formData },
    );
    if (!uploadRes.ok) {
      throw new Error(
        await errorMessage(uploadRes, "Upload failed. Please try again."),
      );
    }
    const { file_id } = await uploadRes.json();
    if (!file_id) throw new Error("Upload failed. Please try again.");

    patch(id, { state: "indexing" });
    const processRes = await apiFetch(
      `/process_file?file_id=${encodeURIComponent(file_id)}`,
      { method: "POST" },
    );
    if (!processRes.ok) {
      throw new Error(
        await errorMessage(processRes, "Could not process this PDF."),
      );
    }
    await waitUntilReady(file_id);
    onFileReady({ file_id, file_name: file.name });
  }

  async function addFiles(list: FileList | File[]) {
    const files = Array.from(list);
    const accepted: File[] = [];
    const problems: string[] = [];
    for (const f of files) {
      if (f.type !== "application/pdf" && !f.name.toLowerCase().endsWith(".pdf")) {
        problems.push(`${f.name}: not a PDF`);
      } else if (f.size > MAX_UPLOAD_MB * 1024 * 1024) {
        problems.push(`${f.name}: larger than ${MAX_UPLOAD_MB} MB`);
      } else {
        accepted.push(f);
      }
    }
    setNotice(problems.length ? problems.join(" · ") : null);
    if (!accepted.length) return;

    const items = accepted.map((f) => ({
      id: nextId.current++,
      name: f.name,
      state: "queued" as const,
    }));
    setQueue((q) => [...q, ...items]);

    // A previous batch may still be running; it would pick these up too.
    pending.current.push(...accepted.map((f, i) => ({ file: f, id: items[i].id })));
    if (runningRef.current) return;
    runningRef.current = true;

    try {
      const sessionId = await onBeforeUpload();
      while (pending.current.length) {
        const { file, id } = pending.current.shift()!;
        try {
          await uploadOne(file, id, sessionId);
          setQueue((q) => q.filter((it) => it.id !== id));
        } catch (err) {
          patch(id, {
            state: "error",
            error: err instanceof Error ? err.message : "Upload failed.",
          });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed.";
      const failed = new Set(pending.current.map((p) => p.id));
      pending.current = [];
      setQueue((q) =>
        q.map((it) => (failed.has(it.id) ? { ...it, state: "error", error: message } : it)),
      );
    } finally {
      runningRef.current = false;
    }
  }


  const hero = variant === "hero";

  return (
    <div className={hero ? "w-full space-y-2" : "space-y-2"}>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(e.dataTransfer.files);
        }}
        className={
          hero
            ? `flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
                dragging ? "border-brand bg-brand-soft" : "border-line bg-surface"
              }`
            : `inline-flex rounded-lg ${dragging ? "ring-2 ring-brand" : ""}`
        }
      >
        <input
          ref={inputRef}
          type="file"
          accept=".pdf,application/pdf"
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            if (e.target.files?.length) addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {hero && (
          <div>
            <p className="font-medium text-ink">Drop PDFs here</p>
            <p className="mt-1 text-sm text-muted">
              Up to {MAX_UPLOAD_MB} MB each. You can add several at once.
            </p>
          </div>
        )}

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className={
            hero
              ? "rounded-lg bg-brand px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-brand-hover"
              : "flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink shadow-sm transition-colors hover:border-brand hover:text-brand"
          }
        >
          {hero ? "Choose PDFs" : <><span aria-hidden="true">+</span> Add PDF</>}
        </button>
      </div>

      {queue.length > 0 && (
        <ul className={`space-y-1 ${hero ? "text-left" : "min-w-60"}`} aria-live="polite">
          {queue.map((it) => (
            <li
              key={it.id}
              className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-3 py-1.5 text-xs"
            >
              <span className="truncate text-ink">{it.name}</span>
              <span
                className={`flex shrink-0 items-center gap-2 ${
                  it.state === "error" ? "text-danger" : "text-muted"
                }`}
              >
                {it.state === "error" ? it.error : STATE_LABEL[it.state]}
                {(it.state === "uploading" || it.state === "indexing") && (
                  <span className="block h-3 w-3 animate-spin rounded-full border-2 border-brand border-t-transparent" />
                )}
                {it.state === "error" && (
                  <button
                    type="button"
                    onClick={() => setQueue((q) => q.filter((x) => x.id !== it.id))}
                    className="underline"
                  >
                    Dismiss
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {notice && <p className="text-sm text-danger">{notice}</p>}
    </div>
  );
}

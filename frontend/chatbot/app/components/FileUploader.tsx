"use client";

import { useRef, useState } from "react";
import { apiFetch, errorMessage } from "@/lib/api";
import { UploadedFile } from "@/types";

interface Props {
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

export default function FileUploader({ onFileReady, onBeforeUpload }: Props) {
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


  return (
    <div className="space-y-2">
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
        className={`flex min-h-16 flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 transition-colors ${
          dragging
            ? "border-teal-400 bg-teal-400/10"
            : "border-gray-800 bg-gray-900/70"
        }`}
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

        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-100">Drop PDF files here</p>
          <p className="mt-0.5 text-xs text-gray-400">
            Up to {MAX_UPLOAD_MB} MB each. You can add several at once.
          </p>
        </div>

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="shrink-0 rounded-md border border-gray-700 px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-teal-500 hover:text-teal-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-400"
        >
          Browse files
        </button>
      </div>

      {queue.length > 0 && (
        <ul className="space-y-1" aria-live="polite">
          {queue.map((it) => (
            <li
              key={it.id}
              className="flex items-center justify-between gap-3 rounded-md bg-gray-900 px-3 py-1.5 text-xs"
            >
              <span className="truncate text-gray-200">{it.name}</span>
              <span
                className={`flex shrink-0 items-center gap-2 ${
                  it.state === "error" ? "text-red-300" : "text-gray-400"
                }`}
              >
                {it.state === "error" ? it.error : STATE_LABEL[it.state]}
                {(it.state === "uploading" || it.state === "indexing") && (
                  <span className="block h-3 w-3 rounded-full border-2 border-teal-400 border-t-transparent animate-spin" />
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

      {notice && <p className="text-sm text-red-300">{notice}</p>}
    </div>
  );
}

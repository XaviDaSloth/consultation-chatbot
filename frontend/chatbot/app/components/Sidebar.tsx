"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { Session } from "@/types";

const PAGE_SIZE = 30;

interface Props {
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  /** Changes when a reply finishes, so the list picks up new previews. */
  refreshToken?: unknown;
  open?: boolean;
  onClose?: () => void;
}

export default function Sidebar({
  activeSessionId,
  onSelectSession,
  onNewChat,
  refreshToken,
  open = false,
  onClose,
}: Props) {
  const [sessions, setSessions] = useState<Session[]>([]);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  async function load(offset: number) {
    try {
      const res = await apiFetch(`/sessions?limit=${PAGE_SIZE}&offset=${offset}`);
      if (!res.ok) throw new Error("failed");
      const data = (await res.json()) as Session[];
      setSessions((prev) => (offset === 0 ? data : [...prev, ...data]));
      setHasMore(data.length === PAGE_SIZE);
      setStatus("ready");
      setLoadError(null);
    } catch (err) {
      if (offset === 0) {
        setLoadError(err instanceof Error && err.message !== "failed" ? err.message : null);
        setStatus("error");
      }
    }
  }

  async function renameSession(session: Session) {
    const current = session.title || session.preview || "";
    const title = window.prompt("Rename chat", current)?.trim();
    if (!title || title === current) return;
    setActionError(null);
    const res = await apiFetch(`/sessions/${session.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    });
    if (res.ok) {
      setSessions((prev) =>
        prev.map((s) => (s.id === session.id ? { ...s, title, preview: title } : s)),
      );
    } else {
      setActionError("Couldn't rename that chat.");
    }
  }

  async function deleteSession(session: Session) {
    if (!window.confirm("Delete this chat and its uploaded files? This can't be undone.")) return;
    setActionError(null);
    const res = await apiFetch(`/sessions/${session.id}`, { method: "DELETE" });
    if (!res.ok) {
      setActionError("Couldn't delete that chat.");
      return;
    }
    setSessions((prev) => prev.filter((s) => s.id !== session.id));
    if (session.id === activeSessionId) onNewChat();
  }

  useEffect(() => {
    load(0);
  }, [activeSessionId, refreshToken]);

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-30 flex w-72 max-w-[85vw] flex-col border-r border-line bg-sidebar transition-transform md:static md:max-w-none md:shrink-0 md:translate-x-0 ${
        open ? "translate-x-0" : "-translate-x-full"
      }`}
    >
      <div className="flex items-center gap-2.5 px-4 pb-2 pt-5">
        <span className="flex h-7 w-7 items-center justify-center rounded-md bg-brand text-white">
          <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round">
            <path d="M4 1.75h5.5L12.5 4.75v9.5h-8.5z" />
            <path d="M6 8.5h4M6 11h3" />
          </svg>
        </span>
        <h1 className="font-serif text-lg font-semibold text-ink">PDF Chat</h1>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={() => {
            onNewChat();
            onClose?.();
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-ink shadow-sm transition-colors hover:border-brand hover:text-brand"
        >
          <span aria-hidden="true">+</span> New chat
        </button>
      </div>

      <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
        {status === "loading" && sessions.length === 0 && (
          <p className="px-3 py-2 text-xs text-muted">Loading chats…</p>
        )}
        {status === "error" && sessions.length === 0 && (
          <div className="px-3 py-2 text-xs text-muted">
            <p>Couldn&apos;t load your chats.</p>
            {loadError && <p className="mt-1">{loadError}</p>}
            <button
              type="button"
              onClick={() => {
                setStatus("loading");
                load(0);
              }}
              className="mt-2 rounded-md border border-line bg-surface px-2.5 py-1 text-brand hover:border-brand"
            >
              Try again
            </button>
          </div>
        )}
        {status === "ready" && sessions.length === 0 && (
          <p className="px-3 py-2 text-xs text-muted">
            No chats yet. Upload a PDF to start one.
          </p>
        )}
        {sessions.map((session) => {
          const isActive = activeSessionId === session.id;

          return (
            <div
              key={session.id}
              className={`group flex items-center rounded-md transition-colors ${
                isActive
                  ? "bg-surface text-ink shadow-sm ring-1 ring-line"
                  : "text-muted hover:bg-black/5 hover:text-ink"
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  onSelectSession(session.id);
                  onClose?.();
                }}
                className="min-w-0 flex-1 rounded-lg px-3 py-2 text-left"
              >
                <p className="truncate text-sm">{session.preview || "New chat"}</p>
                <p className="mt-1 text-xs text-muted">
                  {new Date(session.created_at).toLocaleDateString()}
                </p>
              </button>
              <div className="flex shrink-0 pr-1 opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
                <button
                  type="button"
                  onClick={() => renameSession(session)}
                  aria-label="Rename chat"
                  title="Rename"
                  className="rounded p-1.5 text-muted hover:bg-black/5 hover:text-ink"
                >
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 2.5l2.5 2.5L5.5 13H3v-2.5z" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => deleteSession(session)}
                  aria-label="Delete chat"
                  title="Delete"
                  className="rounded p-1.5 text-muted hover:bg-red-500/10 hover:text-danger"
                >
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />
                  </svg>
                </button>
              </div>
            </div>
          );
        })}
        {actionError && (
          <p className="px-3 py-2 text-xs text-danger" role="alert">
            {actionError}
          </p>
        )}
        {hasMore && (
          <button
            type="button"
            disabled={loadingMore}
            onClick={async () => {
              setLoadingMore(true);
              try {
                await load(sessions.length);
              } finally {
                setLoadingMore(false);
              }
            }}
            className="w-full rounded-md px-3 py-2 text-xs text-muted hover:bg-black/5 hover:text-ink"
          >
            {loadingMore ? "Loading..." : "Load more"}
          </button>
        )}
      </div>
    </aside>
  );
}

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
    } catch {
      if (offset === 0) setStatus("error");
    }
  }

  useEffect(() => {
    load(0);
  }, [activeSessionId, refreshToken]);

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-30 flex w-72 max-w-[85vw] flex-col border-r border-gray-800 bg-gray-950 transition-transform md:static md:max-w-none md:shrink-0 md:translate-x-0 ${
        open ? "translate-x-0" : "-translate-x-full"
      }`}
    >
      <div className="border-b border-gray-800 px-4 py-4">
        <h1 className="text-base font-semibold text-gray-100">PDF Chat</h1>
        <p className="mt-1 text-xs text-gray-400">Research workspace</p>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={() => {
            onNewChat();
            onClose?.();
          }}
          className="w-full rounded-md bg-teal-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300"
        >
          New Chat
        </button>
      </div>

      <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
        {status === "loading" && sessions.length === 0 && (
          <p className="px-3 py-2 text-xs text-gray-400">Loading chats…</p>
        )}
        {status === "error" && sessions.length === 0 && (
          <div className="px-3 py-2 text-xs text-gray-400">
            <p>Couldn&apos;t load your chats.</p>
            <button
              type="button"
              onClick={() => load(0)}
              className="mt-1 text-teal-300 underline"
            >
              Try again
            </button>
          </div>
        )}
        {status === "ready" && sessions.length === 0 && (
          <p className="px-3 py-2 text-xs text-gray-400">
            No chats yet. Upload a PDF to start one.
          </p>
        )}
        {sessions.map((session) => {
          const isActive = activeSessionId === session.id;

          return (
            <button
              key={session.id}
              type="button"
              onClick={() => {
                onSelectSession(session.id);
                onClose?.();
              }}
              className={`w-full rounded-md px-3 py-2 text-left transition-colors ${
                isActive
                  ? "bg-gray-800 text-gray-100"
                  : "text-gray-400 hover:bg-gray-900 hover:text-gray-200"
              }`}
            >
              <p className="truncate text-sm">{session.preview || "New chat"}</p>
              <p className="mt-1 text-xs text-gray-400">
                {new Date(session.created_at).toLocaleDateString()}
              </p>
            </button>
          );
        })}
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
            className="w-full rounded-md px-3 py-2 text-xs text-gray-400 hover:bg-gray-900 hover:text-gray-300"
          >
            {loadingMore ? "Loading..." : "Load more"}
          </button>
        )}
      </div>
    </aside>
  );
}

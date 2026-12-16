"use client";

import { useEffect, useRef, useState } from "react";
import ChatWindow from "./components/ChatWindow";
import FileChip from "./components/FileChip";
import FileUploader from "./components/FileUploader";
import Sidebar from "./components/Sidebar";
import { apiFetch, errorMessage } from "@/lib/api";
import { Message, UploadedFile } from "@/types";

const STARTERS = [
  "What is this document about?",
  "Summarize the key findings",
  "List the main conclusions",
];

type SessionFile = { id: string; doc_name: string; status?: string };
type SessionMessage = { message_source: "user" | "ai"; content: string };
type StreamEvent =
  | { type: "session"; session_id: string }
  | { type: "token"; value: string }
  | { type: "structured"; data: Message["content"] }
  | { type: "status"; value: string }
  | { type: "error"; message: string }
  | { type: "done" };

export default function Home() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [sessionFiles, setSessionFiles] = useState<SessionFile[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // Bumped on every session switch so late responses from the old one are ignored.
  const epochRef = useRef(0);
  const lastQueryRef = useRef<string | null>(null);

  const canChat = sessionFiles.length > 0;
  const lastMessage = messages[messages.length - 1];

  useEffect(() => {
    if (stickToBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages]);

  // Grow the textarea with its content (up to a cap).
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  function resetStream() {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
  }

  function handleNewChat() {
    epochRef.current++;
    resetStream();
    setSessionId(null);
    setMessages([]);
    setSessionFiles([]);
    setInput("");
    setSessionError(null);
  }

  async function handleSelectSession(id: string) {
    const epoch = ++epochRef.current;
    resetStream();
    setSessionId(id);
    setMessages([]);
    setSessionFiles([]);
    setSessionError(null);
    setSessionLoading(true);

    try {
      const [messagesRes, filesRes] = await Promise.all([
        apiFetch(`/sessions/${id}/messages`),
        apiFetch(`/sessions/${id}/files`),
      ]);
      if (epoch !== epochRef.current) return;
      if (!messagesRes.ok || !filesRes.ok) {
        throw new Error(
          await errorMessage(
            messagesRes.ok ? filesRes : messagesRes,
            "Could not load this chat.",
          ),
        );
      }

      const messagesData = (await messagesRes.json()) as SessionMessage[];
      const filesData = (await filesRes.json()) as SessionFile[];
      if (epoch !== epochRef.current) return;

      setSessionFiles(filesData.filter((f) => f.status === "ready"));
      setMessages(
        [...messagesData].reverse().map((msg): Message => {
          if (msg.message_source === "user") {
            return { role: "user", content: msg.content };
          }
          try {
            return { role: "ai", content: JSON.parse(msg.content) };
          } catch {
            return { role: "ai", content: msg.content };
          }
        }),
      );
    } catch (err) {
      if (epoch !== epochRef.current) return;
      setSessionError(
        err instanceof Error ? err.message : "Could not load this chat.",
      );
    } finally {
      if (epoch === epochRef.current) setSessionLoading(false);
    }
  }

  async function createSession() {
    const res = await apiFetch("/conversation/init", {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(await errorMessage(res, "Could not start a new chat."));
    }
    const data = await res.json();
    return data.session_id as string;
  }

  function handleFileReady(file: UploadedFile) {
    setSessionFiles((prev) =>
      prev.some((f) => f.id === file.file_id)
        ? prev
        : [...prev, { id: file.file_id, doc_name: file.file_name }],
    );
  }

  // Client-side only: excludes the file from this chat's questions.
  function handleRemoveFile(fileId: string) {
    setSessionFiles((prev) => prev.filter((f) => f.id !== fileId));
  }

  async function ensureSession(): Promise<string> {
    if (sessionId) return sessionId;

    const newId = await createSession();
    setSessionId(newId);
    return newId;
  }

  function stopStreaming() {
    abortRef.current?.abort();
  }

  function updateLast(fn: (last: Message) => Message) {
    setMessages((prev) =>
      prev.length === 0
        ? prev
        : [...prev.slice(0, -1), fn(prev[prev.length - 1])],
    );
  }

  function handleEvent(event: StreamEvent) {
    switch (event.type) {
      case "session":
        setSessionId((cur) => cur ?? event.session_id);
        break;
      case "status":
        updateLast((m) => ({ ...m, status: event.value }));
        break;
      case "token":
        updateLast((m) => ({
          ...m,
          content: (typeof m.content === "string" ? m.content : "") + event.value,
        }));
        break;
      case "structured":
        updateLast((m) => ({ ...m, content: event.data, isStreaming: false }));
        break;
      case "error":
        updateLast(() => ({
          role: "ai",
          content: event.message,
          isStreaming: false,
          failed: true,
        }));
        break;
      case "done":
        updateLast((m) => ({ ...m, isStreaming: false }));
        break;
    }
  }

  async function sendMessage(retryQuery?: string) {
    const userQuery = (retryQuery ?? input).trim();
    const fileIds = sessionFiles.map((f) => f.id);
    if (!userQuery || fileIds.length === 0 || loading) return;

    const epoch = epochRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    lastQueryRef.current = userQuery;

    setMessages((prev) => [
      ...(retryQuery ? prev.slice(0, -1) : prev),
      ...(retryQuery ? [] : [{ role: "user" as const, content: userQuery }]),
      { role: "ai", content: "", isStreaming: true },
    ]);
    if (!retryQuery) setInput("");
    stickToBottomRef.current = true;
    setLoading(true);

    try {
      const res = await apiFetch("/conversation/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_ids: fileIds,
          user_query: userQuery,
          session_id: sessionId,
        }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(
          await errorMessage(res, "Something went wrong. Please try again."),
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const flush = (block: string) => {
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data) return;
        try {
          handleEvent(JSON.parse(data) as StreamEvent);
        } catch {
          // Ignore a malformed event rather than killing the whole stream.
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (epoch !== epochRef.current) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        blocks.forEach(flush);
      }
      buffer += decoder.decode();
      if (buffer.trim()) flush(buffer);
    } catch (err) {
      if (epoch !== epochRef.current) return;
      const aborted = err instanceof DOMException && err.name === "AbortError";
      updateLast((m) =>
        aborted && typeof m.content === "string" && m.content
          ? { ...m, isStreaming: false, stopped: true }
          : {
              role: "ai",
              content: aborted
                ? "Stopped."
                : err instanceof Error
                  ? err.message
                  : "Something went wrong. Please try again.",
              isStreaming: false,
              failed: !aborted,
            },
      );
    } finally {
      if (epoch === epochRef.current) {
        // Whatever happened, never leave a bubble spinning or input locked.
        updateLast((m) => (m.isStreaming ? { ...m, isStreaming: false } : m));
        setLoading(false);
        abortRef.current = null;
        inputRef.current?.focus();
      }
    }
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-gray-950 text-white">
      <Sidebar
        activeSessionId={sessionId}
        onSelectSession={handleSelectSession}
        onNewChat={handleNewChat}
        refreshToken={loading}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-20 bg-black/60 md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="border-b border-gray-800 bg-gray-950/95 px-4 py-3 sm:px-5 sm:py-4">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="Open chat list"
            className="mb-3 flex items-center gap-2 rounded-md border border-gray-800 px-2.5 py-1.5 text-xs text-gray-200 focus-visible:outline-2 focus-visible:outline-teal-400 md:hidden"
          >
            <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M2 4h12M2 8h12M2 12h12" />
            </svg>
            Chats
          </button>
          <FileUploader
            onFileReady={handleFileReady}
            onBeforeUpload={ensureSession}
          />

          {sessionFiles.length > 0 && (
            <div className="mt-3 space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                Files in this chat
              </p>
              <div className="flex flex-wrap gap-2">
                {sessionFiles.map((f) => (
                  <FileChip
                    key={f.id}
                    file={{ file_id: f.id, file_name: f.doc_name }}
                    onRemove={handleRemoveFile}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto bg-gray-950"
        >
          {sessionLoading ? (
            <div className="flex h-full flex-col items-center justify-center text-gray-400">
              <div className="mb-3 h-8 w-8 rounded-full border-2 border-teal-500 border-t-transparent animate-spin" />
              <p className="text-sm">Loading session...</p>
            </div>
          ) : sessionError ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <p className="text-sm text-red-300">{sessionError}</p>
              {sessionId && (
                <button
                  type="button"
                  onClick={() => handleSelectSession(sessionId)}
                  className="mt-3 rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-900"
                >
                  Retry
                </button>
              )}
            </div>
          ) : messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              {canChat ? (
                <div className="max-w-md">
                  <p className="text-lg font-medium text-gray-200">
                    Ask about {sessionFiles.length === 1 ? "your document" : `your ${sessionFiles.length} documents`}
                  </p>
                  <p className="mt-2 text-sm leading-6 text-gray-400">
                    Answers come with cited sources. Try one of these:
                  </p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    {STARTERS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => {
                          setInput(q);
                          inputRef.current?.focus();
                        }}
                        className="rounded-full border border-gray-700 px-3 py-1.5 text-xs text-gray-200 transition-colors hover:border-teal-500 hover:text-teal-300 focus-visible:outline-2 focus-visible:outline-teal-400"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="max-w-sm">
                  <p className="text-lg font-medium text-gray-200">
                    {sessionId ? "No documents in this chat" : "Upload a PDF to start"}
                  </p>
                  <p className="mt-2 text-sm leading-6 text-gray-400">
                    {sessionId
                      ? "Add a PDF above to ask questions in this chat."
                      : "Ask questions, compare sections, and pull cited answers from your documents."}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <ChatWindow messages={messages} />
          )}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-gray-800 bg-gray-950 px-4 py-3 sm:px-5 sm:py-4">
          {!canChat && (
            <p className="mb-2 text-center text-xs text-gray-400">
              {sessionId
                ? "Add a PDF to ask questions in this chat"
                : "Upload at least one PDF to start chatting"}
            </p>
          )}
          <div className="flex items-end gap-2">
            <label htmlFor="chat-input" className="sr-only">
              Ask a question about your PDFs
            </label>
            <textarea
              id="chat-input"
              ref={inputRef}
              rows={1}
              className="max-h-40 flex-1 resize-none rounded-lg border border-gray-800 bg-gray-900 px-4 py-3 text-sm outline-none transition-colors placeholder-gray-500 focus-visible:border-teal-500 focus-visible:ring-2 focus-visible:ring-teal-500/40"
              placeholder={
                canChat
                  ? "Ask something about your PDFs… (Shift+Enter for a new line)"
                  : "Upload a file first..."
              }
              value={input}
              disabled={!canChat}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
            />
            {loading ? (
              <button
                type="button"
                onClick={stopStreaming}
                className="rounded-lg border border-gray-700 px-5 py-3 text-sm font-medium text-gray-200 transition-colors hover:bg-gray-900"
              >
                Stop
              </button>
            ) : (
              <>
                {lastMessage?.failed && lastQueryRef.current && (
                  <button
                    type="button"
                    onClick={() => sendMessage(lastQueryRef.current!)}
                    className="rounded-lg border border-gray-700 px-4 py-3 text-sm text-gray-200 transition-colors hover:bg-gray-900"
                  >
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => sendMessage()}
                  disabled={!canChat || !input.trim()}
                  className="rounded-lg bg-teal-600 px-5 py-3 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Send
                </button>
              </>
            )}
          </div>
          <p className="mt-2 text-center text-xs text-gray-400">
            AI can make mistakes. Check the cited sources.
          </p>
        </div>
      </main>
    </div>
  );
}

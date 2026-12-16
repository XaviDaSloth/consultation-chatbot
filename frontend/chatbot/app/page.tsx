"use client";

import { useEffect, useRef, useState } from "react";
import ChatWindow from "./components/ChatWindow";
import FileChip from "./components/FileChip";
import FileUploader from "./components/FileUploader";
import Sidebar from "./components/Sidebar";
import { apiFetch, errorMessage } from "@/lib/api";
import { createSSEParser } from "@/lib/sse";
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
      const parser = createSSEParser((data) => {
        try {
          handleEvent(JSON.parse(data) as StreamEvent);
        } catch {
          // Ignore a malformed event rather than killing the whole stream.
        }
      });

      while (true) {
        const { done, value } = await reader.read();
        if (epoch !== epochRef.current) return;
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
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

  // First-run state: nothing uploaded and nothing to show yet.
  const hero =
    !canChat && messages.length === 0 && !sessionLoading && !sessionError;

  return (
    <div className="flex h-dvh overflow-hidden bg-paper text-ink">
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
          className="fixed inset-0 z-20 bg-black/40 md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <p className="bg-brand-soft px-4 py-1.5 text-center text-xs text-brand">
          This is a demo. It&apos;s limited to 15 questions per day, so please don&apos;t upload sensitive files.
        </p>
        {/* Same element in both states so an upload in progress survives the layout change. */}
        <section
          className={
            hero
              ? "flex flex-1 flex-col items-center justify-center overflow-y-auto px-6"
              : "flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-surface/80 px-4 py-3 backdrop-blur sm:px-6"
          }
        >
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="Open chat list"
            className={`items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink md:hidden ${
              hero ? "absolute left-4 top-4 flex" : "flex"
            }`}
          >
            <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M2 4h12M2 8h12M2 12h12" />
            </svg>
            Chats
          </button>

          {hero ? (
            <div className="mb-6 max-w-xl text-center">
              <h2 className="font-serif text-4xl font-medium leading-tight text-ink sm:text-5xl">
                {sessionId ? "Add a PDF to this chat" : "Ask your documents"}
              </h2>
              <p className="mt-3 text-base leading-7 text-muted">
                Upload a PDF and ask questions in plain language. Every answer
                quotes the passages it came from.
              </p>
            </div>
          ) : (
            sessionFiles.length > 0 && (
              <ul className="flex min-w-0 flex-1 flex-wrap gap-2" aria-label="Files in this chat">
                {sessionFiles.map((f) => (
                  <li key={f.id} className="min-w-0">
                    <FileChip
                      file={{ file_id: f.id, file_name: f.doc_name }}
                      onRemove={handleRemoveFile}
                    />
                  </li>
                ))}
              </ul>
            )
          )}

          <div className={hero ? "w-full max-w-xl" : "ml-auto"}>
            <FileUploader
              variant={hero ? "hero" : "compact"}
              onFileReady={handleFileReady}
              onBeforeUpload={ensureSession}
            />
          </div>
        </section>

        {!hero && (
          <>
            <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto">
              {sessionLoading ? (
                <div className="flex h-full flex-col items-center justify-center text-muted">
                  <div className="mb-3 h-7 w-7 animate-spin rounded-full border-2 border-brand border-t-transparent" />
                  <p className="text-sm">Loading chat…</p>
                </div>
              ) : sessionError ? (
                <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                  <p className="text-sm text-danger">{sessionError}</p>
                  {sessionId && (
                    <button
                      type="button"
                      onClick={() => handleSelectSession(sessionId)}
                      className="mt-3 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-ink hover:border-brand"
                    >
                      Try again
                    </button>
                  )}
                </div>
              ) : messages.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                  <h2 className="font-serif text-3xl font-medium text-ink">
                    What do you want to know?
                  </h2>
                  <p className="mt-2 text-muted">
                    {sessionFiles.length === 1
                      ? "Ask about your document, or start with one of these."
                      : `Ask across your ${sessionFiles.length} documents, or start with one of these.`}
                  </p>
                  <div className="mt-5 flex max-w-xl flex-wrap justify-center gap-2">
                    {STARTERS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => {
                          setInput(q);
                          inputRef.current?.focus();
                        }}
                        className="rounded-full border border-line bg-surface px-4 py-2 text-sm text-ink transition-colors hover:border-brand hover:text-brand"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <ChatWindow messages={messages} />
              )}
              <div ref={bottomRef} />
            </div>

            <div className="px-4 pb-4 pt-2 sm:px-6">
              <div className="mx-auto w-full max-w-180">
                {!canChat && (
                  <p className="mb-2 text-center text-sm text-muted">
                    Add a PDF to ask questions in this chat.
                  </p>
                )}
                <div className="flex items-end gap-2 rounded-2xl border border-line bg-surface p-2 shadow-sm focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20">
                  <label htmlFor="chat-input" className="sr-only">
                    Ask a question about your PDFs
                  </label>
                  <textarea
                    id="chat-input"
                    ref={inputRef}
                    rows={1}
                    className="max-h-40 flex-1 resize-none bg-transparent px-3 py-2 text-[15px] leading-6 text-ink outline-none placeholder:text-muted/80"
                    placeholder={canChat ? "Ask about your PDFs" : "Add a PDF first"}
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
                  {!loading && lastMessage?.failed && lastQueryRef.current && (
                    <button
                      type="button"
                      onClick={() => sendMessage(lastQueryRef.current!)}
                      className="rounded-xl border border-line px-3 py-2 text-sm text-ink hover:border-brand hover:text-brand"
                    >
                      Retry
                    </button>
                  )}
                  {loading ? (
                    <button
                      type="button"
                      onClick={stopStreaming}
                      aria-label="Stop"
                      title="Stop"
                      className="flex h-10 w-10 items-center justify-center rounded-xl bg-ink text-white transition-colors hover:bg-black"
                    >
                      <span className="h-3 w-3 rounded-sm bg-white" aria-hidden="true" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => sendMessage()}
                      disabled={!canChat || !input.trim()}
                      aria-label="Send"
                      title="Send"
                      className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand text-white transition-colors hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
                      </svg>
                    </button>
                  )}
                </div>
                <p className="mt-2 text-center text-xs text-muted">
                  AI can make mistakes. Check the cited sources.
                </p>
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

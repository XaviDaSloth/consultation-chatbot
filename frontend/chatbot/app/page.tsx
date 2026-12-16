"use client";

import { useEffect, useRef, useState } from "react";
import ChatWindow from "./components/ChatWindow";
import FileChip from "./components/FileChip";
import FileUploader from "./components/FileUploader";
import Sidebar from "./components/Sidebar";
import { apiFetch, errorMessage } from "@/lib/api";
import { Message, UploadedFile } from "@/types";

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
  const abortRef = useRef<AbortController | null>(null);
  // Bumped on every session switch so late responses from the old one are ignored.
  const epochRef = useRef(0);
  const lastQueryRef = useRef<string | null>(null);

  const canChat = sessionFiles.length > 0;
  const lastMessage = messages[messages.length - 1];

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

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
      }
    }
  }

  return (
    <div className="flex h-screen overflow-hidden bg-gray-950 text-white">
      <Sidebar
        activeSessionId={sessionId}
        onSelectSession={handleSelectSession}
        onNewChat={handleNewChat}
        refreshToken={loading}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="border-b border-gray-800 bg-gray-950/95 px-5 py-4">
          <FileUploader
            onFileReady={handleFileReady}
            onBeforeUpload={ensureSession}
          />

          {sessionFiles.length > 0 && (
            <div className="mt-3 space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">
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

        <div className="flex-1 overflow-y-auto bg-gray-950">
          {sessionLoading ? (
            <div className="flex h-full flex-col items-center justify-center text-gray-500">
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
              <div className="max-w-sm">
                <p className="text-lg font-medium text-gray-200">
                  Upload a PDF to start
                </p>
                <p className="mt-2 text-sm leading-6 text-gray-500">
                  Ask questions, compare sections, and pull cited answers from
                  your documents.
                </p>
              </div>
            </div>
          ) : (
            <ChatWindow messages={messages} />
          )}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-gray-800 bg-gray-950 px-5 py-4">
          {!canChat && (
            <p className="mb-2 text-center text-xs text-gray-600">
              Upload at least one PDF to start chatting
            </p>
          )}
          <div className="flex gap-2">
            <input
              className="flex-1 rounded-lg border border-gray-800 bg-gray-900 px-4 py-3 text-sm outline-none transition-colors placeholder-gray-600 focus:border-teal-500"
              placeholder={
                canChat
                  ? "Ask something about your PDFs..."
                  : "Upload a file first..."
              }
              value={input}
              disabled={!canChat || loading}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && sendMessage()}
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
        </div>
      </main>
    </div>
  );
}

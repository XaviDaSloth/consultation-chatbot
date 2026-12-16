"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import { Message } from "@/types";
import CitationCard from "./CitationCard";

const MARKDOWN_CLASSES =
  "space-y-2 [&_a]:text-teal-300 [&_a]:underline [&_code]:rounded [&_code]:bg-gray-800 [&_code]:px-1 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-gray-800 [&_pre]:p-2";

export default function ChatWindow({ messages }: { messages: Message[] }) {
  const last = messages[messages.length - 1];
  const liveText =
    last?.role === "ai" && !last.isStreaming
      ? typeof last.content === "string"
        ? last.content
        : last.content.direct_answer
      : "";

  return (
    <div className="flex flex-col gap-5 px-4 py-5 sm:px-6">
      {/* Announces a finished answer once, instead of every streamed token. */}
      <p className="sr-only" role="status" aria-live="polite">
        {liveText}
      </p>
      {messages.map((msg, i) => (
        <div
          key={i}
          className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
        >
          <div
            className={`max-w-[min(760px,92%)] rounded-lg px-4 py-3 text-sm leading-6 shadow-sm sm:max-w-[min(760px,82%)] ${
              msg.role === "user"
                ? "bg-teal-600 text-white"
                : "border border-gray-800 bg-gray-900 text-gray-100"
            }`}
          >
            {msg.role === "user" ? (
              <p className="whitespace-pre-wrap">{msg.content as string}</p>
            ) : (
              <AIMessage message={msg} />
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard blocked; nothing useful to do.
        }
      }}
      className="rounded px-1.5 py-0.5 text-xs text-gray-400 transition-colors hover:bg-gray-800 hover:text-gray-200 focus-visible:outline-2 focus-visible:outline-teal-400"
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function AIMessage({ message }: { message: Message }) {
  const content = message.content;

  if (message.isStreaming) {
    return (
      <div>
        {content ? (
          <div className={MARKDOWN_CLASSES}>
            <ReactMarkdown>{content as string}</ReactMarkdown>
          </div>
        ) : (
          <span className="text-gray-400">{message.status ?? "Thinking…"}</span>
        )}
        <span className="ml-1 inline-block h-4 w-1.5 translate-y-0.5 rounded-full bg-teal-300 animate-pulse" />
      </div>
    );
  }

  if (typeof content === "string") {
    return (
      <p className={message.failed ? "text-red-300" : "whitespace-pre-wrap"}>
        {content}
      </p>
    );
  }

  if (typeof content === "object" && content !== null) {
    const answer = content.direct_answer || "No answer was returned.";
    return (
      <div className="space-y-3">
        <div className={MARKDOWN_CLASSES}>
          <ReactMarkdown>{answer}</ReactMarkdown>
        </div>
        <CitationCard evidence={content.supporting_and_evidence ?? []} />
        <div className="-mb-1 flex justify-end">
          <CopyButton text={answer} />
        </div>
      </div>
    );
  }

  return <p className="italic text-gray-400">Unable to display message.</p>;
}

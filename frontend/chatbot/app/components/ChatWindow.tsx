"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import { Message } from "@/types";
import CitationCard from "./CitationCard";

const MARKDOWN_CLASSES =
  "space-y-3 [&_a]:text-brand [&_a]:underline [&_code]:rounded [&_code]:bg-sidebar [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em] [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-6 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-sidebar [&_pre]:p-3 [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-3 [&_blockquote]:text-muted";

export default function ChatWindow({ messages }: { messages: Message[] }) {
  const last = messages[messages.length - 1];
  const liveText =
    last?.role === "ai" && !last.isStreaming
      ? typeof last.content === "string"
        ? last.content
        : last.content.direct_answer
      : "";

  return (
    <div className="mx-auto flex w-full max-w-180 flex-col gap-7 px-4 py-8 sm:px-6">
      {/* Announces a finished answer once, instead of every streamed token. */}
      <p className="sr-only" role="status" aria-live="polite">
        {liveText}
      </p>
      {messages.map((msg, i) =>
        msg.role === "user" ? (
          <div key={i} className="flex justify-end">
            <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand px-4 py-2.5 text-[15px] leading-6 text-white">
              {msg.content as string}
            </p>
          </div>
        ) : (
          <div key={i} className="font-serif text-[17px] leading-7 text-ink">
            <AIMessage message={msg} />
          </div>
        ),
      )}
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
      className="rounded px-1.5 py-0.5 font-sans text-xs text-muted transition-colors hover:bg-sidebar hover:text-ink"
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
          <span className="font-sans text-sm text-muted">{message.status ?? "Thinking…"}</span>
        )}
        <span className="ml-1 inline-block h-4 w-0.5 translate-y-0.5 bg-brand animate-pulse" />
      </div>
    );
  }

  if (typeof content === "string") {
    return (
      <p className={message.failed ? "font-sans text-[15px] text-danger" : "whitespace-pre-wrap"}>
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
        <div className="mt-1 flex justify-start">
          <CopyButton text={answer} />
        </div>
      </div>
    );
  }

  return <p className="italic text-muted">Unable to display message.</p>;
}

import { useEffect, useRef, useState } from "react";
import type { ChatMessage, PublicUser } from "../../../shared/types";
import { getToken, unreachableMessage } from "../lib/api";
import { navigate } from "../lib/router";
import { useOnlineStatus } from "../lib/offline";
import { Card, inputClass, primaryButtonClass } from "./ui";

/**
 * Fan chat (Phase 5): history over REST, live messages over the
 * shared WebSocket, every send moderated server-side. Blocked text
 * is never stored or broadcast; errors stay honest per status.
 */
export function ChatPanel({
  user,
  messages,
  onMessageApproved
}: {
  user: PublicUser | null;
  messages: ChatMessage[];
  onMessageApproved: (message: ChatMessage) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const online = useOnlineStatus();
  const listRef = useRef<HTMLUListElement | null>(null);
  // Only auto-scroll when the reader is already near the bottom, so
  // reading older messages is never interrupted by a new arrival.
  const nearBottomRef = useRef(true);

  useEffect(() => {
    const list = listRef.current;
    if (list && nearBottomRef.current) {
      list.scrollTop = list.scrollHeight;
    }
  }, [messages]);

  async function submitChat(event: React.FormEvent) {
    event.preventDefault();
    const token = getToken();
    const trimmed = text.trim();
    if (!token || !trimmed || sending || !online) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/matches/demo/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ text: trimmed })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Honest per-status message; the text stays in the box so a
        // 503/429 can simply be retried and a 422 can be edited.
        if (res.status === 422) {
          throw new Error("Your message was blocked by chat moderation.");
        }
        if (res.status === 429) {
          throw new Error("Slow down — max 5 messages every 10 seconds.");
        }
        if (res.status === 503) {
          throw new Error(
            "Chat moderation is unavailable right now, so your message was not sent. Please retry in a moment."
          );
        }
        if (res.status >= 500) {
          throw new Error("Could not reach the server. Please retry in a moment.");
        }
        throw new Error(data.error ?? "Message could not be sent");
      }
      // The WS broadcast delivers it too; merge dedupes by id.
      onMessageApproved(data.message as ChatMessage);
      setText("");
      nearBottomRef.current = true;
    } catch (caught) {
      setError(unreachableMessage(caught, "Message could not be sent"));
    } finally {
      setSending(false);
    }
  }

  return (
    <Card title="Fan chat" labelledBy="chat-heading">
      <ul
        ref={listRef}
        className="mt-4 max-h-80 space-y-2 overflow-y-auto pr-1"
        aria-live="polite"
        aria-label="Fan chat messages"
        onScroll={(event) => {
          const el = event.currentTarget;
          nearBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
      >
        {messages.map((message) => (
          <li key={message.id} className="text-ivory/90">
            <span className="font-semibold text-accentText">
              {message.authorName}
            </span>{" "}
            {/* Rendered as text only: React escapes it, so chat
                can never inject HTML or scripts. */}
            <span>{message.text}</span>
          </li>
        ))}
        {messages.length === 0 && (
          <li className="text-muted">
            No messages yet — say something about the match.
          </li>
        )}
      </ul>
      {user ? (
        <form onSubmit={submitChat} className="mt-4 grid gap-2">
          <label className="grid gap-1 text-sm" htmlFor="chat-message">
            Message
            <input
              id="chat-message"
              className={inputClass}
              value={text}
              onChange={(event) => setText(event.target.value)}
              maxLength={500}
              placeholder="Cheer for your team…"
            />
          </label>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={sending || !online || text.trim().length === 0}
              className={primaryButtonClass}
            >
              {sending ? "Checking…" : "Send"}
            </button>
            <span className="text-sm text-muted">
              {!online && "Offline — sending is disabled. "}
              {text.length}/500 · max 5 messages every 10 seconds ·
              every message is moderated
            </span>
          </div>
          {error && (
            <p className="text-wicket" role="alert">
              {error}
            </p>
          )}
        </form>
      ) : (
        <p className="mt-4 text-muted">
          <a
            href="/auth"
            className="font-semibold text-accentText underline"
            onClick={(event) => {
              event.preventDefault();
              navigate("/auth");
            }}
          >
            Log in
          </a>{" "}
          to join the chat. Reading is open to everyone.
        </p>
      )}
    </Card>
  );
}

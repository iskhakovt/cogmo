import { type AppendMessage, useExternalStoreRuntime } from "@assistant-ui/react";
import type { ReadyFrame, StreamEvent } from "@cogmo/contracts";
import { createEventSource } from "eventsource-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../orpc.js";
import {
  appendSkillResult,
  applyStreamEvent,
  convertMessage,
  type UiMessage,
  withHistory,
} from "./convert.js";

let seq = 0;
function localId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

const credentialed = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  fetch(input, { ...init, credentials: "include" });

// In dev the SPA is served by Vite on a different origin than the API, and the
// Vite proxy can't hold a long-lived SSE open — so the stream goes straight to
// the backend (VITE_SSE_BASE_URL). Empty in prod, where the SPA is same-origin.
const SSE_BASE = import.meta.env.VITE_SSE_BASE_URL ?? "";

/**
 * Chat runtime for one conversation over the web SSE + inbound routes. Maintains
 * the message list, loads history on open, streams the assistant turn from the
 * SSE connection, and posts user turns. The SSE owns the assistant message
 * lifecycle (create on the first event of a turn, finalize on `turn-end`);
 * `onNew` only appends the user turn and sends it.
 */
export function useChat(
  conversationId: string,
  tab: string,
  /** The server moved the tab to this conversation; a send to the old one would be refused. */
  onMoved: (conversationId: string) => void,
) {
  const [messages, setMessages] = useState<readonly UiMessage[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  // Id of the assistant message currently being streamed (null between turns).
  const streamingId = useRef<string | null>(null);
  // The streamed messages whose turn has ended: once stored, history lists them under its own ids.
  const ended = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    streamingId.current = null;
    ended.current = new Set();
    setIsRunning(false);
    setMessages([]);

    const endTurn = (): void => {
      if (streamingId.current !== null) ended.current.add(streamingId.current);
      streamingId.current = null;
      setIsRunning(false);
    };

    // What the first load listed: everything on screen besides it came later.
    let known: ReadonlySet<string> | null = null;
    // One load at a time, so their answers come in the order they were read.
    let loads = Promise.resolve();
    /**
     * Read history again: `all` rebuilds the chat from it, `results` only adds
     * the scheduled skills' results, so the live turns keep their tool cards.
     */
    const loadHistory = (take: "all" | "results"): void => {
      loads = loads
        .then(async () => {
          const endedBefore = new Set(ended.current);
          const history = await api.conversations.getMessages({ conversationId });
          if (cancelled) return;
          const earlier = known;
          known ??= new Set(history.map((m) => m.id));
          setMessages((prev) =>
            take === "all" || earlier === null
              ? withHistory(history, prev, { ended: endedBefore, known: earlier ?? new Set() })
              : history
                  .filter((m) => m.skillResult === true && !earlier.has(m.id))
                  .reduce(appendSkillResult, prev),
          );
        })
        // With no history the chat opens on what has arrived.
        .catch(() => undefined);
    };
    loadHistory("all");

    const onStreamEvent = (event: StreamEvent): void => {
      // A tab that opened mid-turn learns of it from the turn's next event.
      setIsRunning(true);
      const current = streamingId.current;
      if (current === null) {
        const id = localId("a");
        streamingId.current = id;
        setMessages((prev) => [
          ...prev,
          applyStreamEvent({ id, role: "assistant", text: "", tools: [] }, event),
        ]);
      } else {
        // O(n) array rebuild per delta — fine at proof scale (assistant-ui only
        // re-converts the changed message). Track the in-flight message apart
        // from the settled list if long turns make the allocation churn matter.
        setMessages((prev) => prev.map((m) => (m.id === current ? applyStreamEvent(m, event) : m)));
      }
    };

    const es = createEventSource({
      url: `${SSE_BASE}/api/chat/${conversationId}/stream?tab=${encodeURIComponent(tab)}`,
      fetch: credentialed,
      onMessage: (msg) => {
        if (cancelled) return;
        if (msg.event === "turn-end") {
          endTurn();
          return;
        }
        // Part of the reply streamed while this tab was elsewhere.
        if (msg.event === "reply-stored") {
          loadHistory("all");
          return;
        }
        if (msg.event === "skill-result") {
          loadHistory("results");
          return;
        }
        if (msg.event === "moved") {
          onMoved(msg.data);
          return;
        }
        // Every other frame carries JSON. The server only emits valid frames, so
        // a parse failure is defensive-only — skip the bad frame rather than let
        // it throw inside the reader and wedge the stream.
        let data: unknown;
        try {
          data = JSON.parse(msg.data);
        } catch {
          return;
        }
        if (msg.event === "ready") {
          // The stream opened, for the first time or again: a turn may have
          // started or ended, and history grown, while there was none.
          if ((data as ReadyFrame).running) setIsRunning(true);
          else endTurn();
          loadHistory("all");
          return;
        }
        if (msg.event === "turn-abort") {
          const { message } = data as { message: string };
          const id = streamingId.current;
          if (id) {
            setMessages((prev) =>
              prev.map((m) => (m.id === id ? { ...m, text: `${m.text}\n\n⚠️ ${message}` } : m)),
            );
          } else {
            // Aborted before any delta — no in-flight message to annotate, so
            // surface a fresh one rather than clearing the spinner silently.
            setMessages((prev) => [
              ...prev,
              { id: localId("a"), role: "assistant", text: `⚠️ ${message}`, tools: [] },
            ]);
          }
          endTurn();
          return;
        }
        onStreamEvent(data as StreamEvent);
      },
    });
    return () => {
      cancelled = true;
      es.close();
    };
  }, [conversationId, tab, onMoved]);

  const onNew = useCallback(
    async (message: AppendMessage): Promise<void> => {
      const text = message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
        .trim();
      if (text.length === 0) return;
      setMessages((prev) => [...prev, { id: localId("u"), role: "user", text, tools: [] }]);
      setIsRunning(true);
      try {
        const res = await credentialed(
          `/api/chat/${conversationId}?tab=${encodeURIComponent(tab)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text }),
          },
        );
        if (!res.ok) throw new Error(`send failed (${res.status})`);
        // On success the turn streams back over the SSE, which clears isRunning
        // at `turn-end`. On failure no events arrive, so clear it here and
        // surface the error instead of leaving the UI stuck "thinking".
      } catch {
        setIsRunning(false);
        setMessages((prev) => [
          ...prev,
          { id: localId("a"), role: "assistant", text: "⚠️ Couldn't send your message.", tools: [] },
        ]);
      }
    },
    [conversationId, tab],
  );

  return useExternalStoreRuntime({ messages, isRunning, onNew, convertMessage });
}

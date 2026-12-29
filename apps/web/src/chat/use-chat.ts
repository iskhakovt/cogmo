import { type AppendMessage, useExternalStoreRuntime } from "@assistant-ui/react";
import type { ChatHistoryMessage, SkillResultFrame, StreamEvent } from "@cogmo/contracts";
import { createEventSource } from "eventsource-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../orpc.js";
import {
  appendSkillResult,
  applyStreamEvent,
  convertMessage,
  historyToUi,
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
  // Whether any local message (a user send or a streamed turn) has landed since
  // open. Once true, a late history fetch must not replace the in-memory state.
  const touched = useRef(false);

  useEffect(() => {
    let cancelled = false;
    streamingId.current = null;
    touched.current = false;
    setIsRunning(false);
    setMessages([]);

    // What the first load listed: a later one adds only the results placed since.
    let listed: ReadonlySet<string> | null = null;
    const seed = (history: readonly ChatHistoryMessage[]): void => {
      if (cancelled) return;
      const known = listed;
      listed ??= new Set(history.map((m) => m.id));
      // Only seed history if nothing local has happened yet. A late fetch must
      // not clobber an optimistic user send or an already-streaming turn —
      // neither is in `history` yet, so a replace would drop them. Side effect
      // (Phase 2b): on a mid-stream refresh an early delta also suppresses the
      // *prior* history for this session (it returns on the next reload). Since
      // history ids (DB UUID) and live ids (localId) are disjoint, 2b can
      // prepend history instead of suppressing it.
      if (!touched.current) {
        setMessages((prev) => withHistory(history.map(historyToUi), prev));
      } else if (known !== null) {
        const placed = history.filter((m) => m.skillResult === true && !known.has(m.id));
        setMessages((prev) => placed.reduce(appendSkillResult, prev));
      }
    };
    // One load at a time, so their answers come in the order they were read.
    let loads = Promise.resolve();
    const loadHistory = (): void => {
      loads = loads
        .then(() => api.conversations.getMessages({ conversationId }))
        .then(seed)
        // With no history the chat opens on what has arrived.
        .catch(() => undefined);
    };
    loadHistory();

    const onStreamEvent = (event: StreamEvent): void => {
      touched.current = true;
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
        if (msg.event === "ready") {
          // Again, for a skill's result placed after the first load and before the stream opened.
          loadHistory();
          return;
        }
        if (msg.event === "turn-end") {
          streamingId.current = null;
          setIsRunning(false);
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
        if (msg.event === "skill-result") {
          // Outside any turn: it leaves the streaming message and `touched` alone.
          const result = data as SkillResultFrame;
          if (result.conversationId === conversationId) {
            setMessages((prev) => appendSkillResult(prev, result));
          } else {
            onMoved(result.conversationId);
          }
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
            touched.current = true;
            setMessages((prev) => [
              ...prev,
              { id: localId("a"), role: "assistant", text: `⚠️ ${message}`, tools: [] },
            ]);
          }
          streamingId.current = null;
          setIsRunning(false);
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
      touched.current = true;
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

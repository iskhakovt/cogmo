import { type AppendMessage, useExternalStoreRuntime } from "@assistant-ui/react";
import type { ChatHistoryMessage, SentMessage, StreamEvent } from "@cogmo/contracts";
import { createEventSource } from "eventsource-client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../orpc.js";
import {
  applyStreamEvent,
  convertMessage,
  type LiveReply,
  type LocalMessage,
  mergeChat,
  startReply,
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

/** The waits before a failed history load is tried again. */
const LOAD_RETRY_MS = [1_000, 5_000];

type Local = readonly (LocalMessage | LiveReply)[];

/** `local` with the reply of `turn` put through `update`, starting it if it isn't there. */
function updateReply(local: Local, turn: string, update: (reply: LiveReply) => LiveReply): Local {
  if (!local.some((entry) => "turn" in entry && entry.turn === turn)) {
    return [...local, update(startReply(turn))];
  }
  // O(n) array rebuild per delta — fine at proof scale (assistant-ui only
  // re-converts the changed message). Track the in-flight message apart
  // from the settled list if long turns make the allocation churn matter.
  return local.map((entry) => ("turn" in entry && entry.turn === turn ? update(entry) : entry));
}

function note(text: string): LocalMessage {
  return { message: { id: localId("a"), role: "assistant", text: `⚠️ ${text}`, tools: [] } };
}

/**
 * Chat runtime for one conversation over the web SSE + inbound routes: the
 * conversation's history, read each time the server says it grew, and the
 * tab's own messages, which `mergeChat` shows until history has them. The SSE
 * streams each reply under the turn its `turn-start` names; `onNew` appends
 * the user's message and sends it.
 */
export function useChat(
  conversationId: string,
  tab: string,
  /** The server moved the tab to this conversation; a send to the old one would be refused. */
  onMoved: (conversationId: string) => void,
) {
  const [history, setHistory] = useState<readonly ChatHistoryMessage[]>([]);
  const [local, setLocal] = useState<Local>([]);
  // A message is on its way to a turn.
  const [sending, setSending] = useState(false);
  // The turn the stream is in, and the last one it saw end.
  const [streaming, setStreaming] = useState<string | null>(null);
  const [ended, setEnded] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // The turn whose events the stream carries, by its stream key.
    let turn: string | null = null;
    setSending(false);
    setStreaming(null);
    setEnded(null);
    setHistory([]);
    setLocal([]);

    const endTurn = (): void => {
      setEnded(turn);
      setStreaming(null);
      setSending(false);
    };

    const readHistory = async (): Promise<void> => {
      for (let attempt = 0; !cancelled; attempt++) {
        try {
          const read = await api.conversations.getMessages({ conversationId });
          if (!cancelled) setHistory(read);
          return;
        } catch {
          const wait = LOAD_RETRY_MS[attempt];
          // The chat stays on what it has; the server's next frame reads again.
          if (wait === undefined) return;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    };
    // One load at a time, so their answers come in the order they were read.
    let loads = Promise.resolve();
    const loadHistory = (): void => {
      loads = loads.then(readHistory);
    };
    loadHistory();

    const es = createEventSource({
      url: `${SSE_BASE}/api/chat/${conversationId}/stream?tab=${encodeURIComponent(tab)}`,
      fetch: credentialed,
      onMessage: (msg) => {
        if (cancelled) return;
        if (msg.event === "turn-start") {
          turn = msg.data;
          return;
        }
        if (msg.event === "turn-end") {
          endTurn();
          return;
        }
        if (msg.event === "ready") {
          // The stream opened, for the first time or again: a turn may have
          // started or ended, and history grown, while there was none.
          setStreaming(null);
          setSending(false);
          loadHistory();
          return;
        }
        if (msg.event === "history-changed") {
          loadHistory();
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
        // The server names the turn before anything of it.
        const of = turn;
        if (of === null) return;
        if (msg.event === "turn-abort") {
          const { message } = data as { message: string };
          setLocal((prev) =>
            updateReply(prev, of, (reply) => ({
              ...reply,
              current: {
                ...reply.current,
                text: [reply.current.text, `⚠️ ${message}`]
                  .filter((part) => part !== "")
                  .join("\n\n"),
              },
            })),
          );
          endTurn();
          return;
        }
        setStreaming(of);
        setLocal((prev) =>
          updateReply(prev, of, (reply) => applyStreamEvent(reply, data as StreamEvent)),
        );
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
      const id = localId("u");
      setLocal((prev) => [...prev, { message: { id, role: "user", text, tools: [] } }]);
      setSending(true);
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
        const { inboundId }: SentMessage = await res.json();
        setLocal((prev) =>
          prev.map((m) => ("message" in m && m.message.id === id ? { ...m, inboundId } : m)),
        );
        // On success the turn streams back over the SSE, which clears the indicator
        // at `turn-end`. On failure no events arrive, so clear it here and
        // surface the error instead of leaving the UI stuck "thinking".
      } catch {
        setSending(false);
        setLocal((prev) => [...prev, note("Couldn't send your message.")]);
      }
    },
    [conversationId, tab],
  );

  // History tells of a turn this stream carries nothing of, and of the end of
  // one whose frames never came.
  const requests = history.filter((m) => m.role === "user");
  const owed = requests.findLast((m) => m.running === true)?.turn;
  const sent = local
    .filter((entry) => "message" in entry)
    .findLast(({ message }) => message.role === "user")?.inboundId;
  const taken = sent !== undefined && requests.some((m) => m.inboundIds?.includes(sent));
  const settled = requests.some((m) => m.turn === streaming && m.running !== true);
  const isRunning =
    (sending && !taken) ||
    (streaming !== null && !settled) ||
    (owed !== undefined && owed !== ended);
  const messages = useMemo(() => mergeChat(history, local), [history, local]);
  return useExternalStoreRuntime({ messages, isRunning, onNew, convertMessage });
}

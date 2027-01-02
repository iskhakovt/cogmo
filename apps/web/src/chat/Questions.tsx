import type { Question, QuestionOutcome } from "@cogmo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../orpc.js";

/** How often the open page asks what waits, told or not: a question may be answered elsewhere. */
const READ_EVERY_MS = 10_000;

/**
 * What waits for the owner in this conversation, or outside any, each question whole over its
 * buttons. A press sends the button's code to the feature that asked, and its
 * answer stands here until the next one.
 */
export function Questions({
  conversationId,
  changes,
  onAnswer,
}: {
  /** Null: what belongs to the whole installation. */
  conversationId: string | null;
  /** Counts the server's word that the conversation changed; each is read at once. */
  changes: number;
  /** An answer was sent, and what it changed can be read again. */
  onAnswer?: () => void;
}) {
  const [waiting, setWaiting] = useState<readonly Question[]>([]);
  const [said, setSaid] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  // Decided here, so a read that still lists one doesn't offer it again.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const sent = useRef(0);
  // A read counts unless a later one came back first.
  const shown = useRef(0);

  const read = useCallback(async () => {
    sent.current += 1;
    const mine = sent.current;
    try {
      const questions = await api.questions.waiting({ conversationId });
      if (mine <= shown.current) return;
      shown.current = mine;
      setWaiting(questions);
      // One no longer listed was settled; listed again, it is asked anew.
      const listed = new Set(questions.map(keyOf));
      setAnswered((before) => new Set([...before].filter((key) => listed.has(key))));
    } catch {
      // The list stays as it is; the next read tries again.
    }
  }, [conversationId]);

  useEffect(() => {
    void read();
    const timer = setInterval(() => void read(), READ_EVERY_MS);
    return () => {
      clearInterval(timer);
      shown.current = sent.current;
    };
  }, [read]);

  useEffect(() => {
    if (changes > 0) void read();
  }, [changes, read]);

  const answer = async (question: Question, code: string) => {
    setAnswering(true);
    try {
      const outcome = await api.questions.answer({ code });
      setSaid(outcomeText(outcome));
      if (outcome.question.kind !== "keep") {
        setAnswered((before) => new Set(before).add(keyOf(question)));
      }
    } catch {
      setSaid(
        "⚠️ Couldn't tell whether your answer arrived. If the question is still here, answer again.",
      );
    }
    setAnswering(false);
    onAnswer?.();
    void read();
  };

  const open = waiting.filter((question) => !answered.has(keyOf(question)));
  if (open.length === 0 && said === null) return null;
  return (
    <section
      aria-label="Waiting for your answer"
      className="flex max-h-[60%] flex-col border-t border-line"
    >
      <div className="flex flex-col gap-3 overflow-y-auto px-6 py-3 empty:hidden">
        {open.map((question) => (
          <article
            key={keyOf(question)}
            className="rounded-lg border border-line bg-surface px-3.5 py-2.5 text-ink"
          >
            <p className="whitespace-pre-wrap break-words leading-relaxed">{question.text}</p>
            <div className="mt-2.5 flex flex-wrap gap-2 empty:hidden">
              {question.buttons.map(({ label, code }) => (
                <button
                  key={code}
                  type="button"
                  disabled={answering}
                  onClick={() => void answer(question, code)}
                  className="rounded border border-line bg-bg px-3 py-1.5 text-sm font-medium disabled:opacity-50"
                >
                  {label}
                </button>
              ))}
            </div>
          </article>
        ))}
      </div>
      <p role="status" className="whitespace-pre-wrap px-6 py-2 text-sm text-muted empty:hidden">
        {said}
      </p>
    </section>
  );
}

/** A question's codes name what is asked, and no other question has them. One only the CLI answers has none. */
function keyOf({ text, buttons }: Question): string {
  return buttons.length === 0 ? text : buttons.map(({ code }) => code).join();
}

/** What the answer did, in the words a chat shows in the question's place. */
function outcomeText({ toast, question }: QuestionOutcome): string {
  if (question.kind === "keep") return toast;
  const followUp = question.kind === "replace" ? question.followUp : undefined;
  return followUp === undefined ? question.text : `${question.text}\n\n${followUp}`;
}

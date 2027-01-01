import type { Question, QuestionOutcome } from "@cogmo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../orpc.js";

/** How often the open chat asks what waits: a question comes with no turn, and may be answered elsewhere. */
const READ_EVERY_MS = 10_000;

/**
 * What waits for the owner in this conversation, each question whole over its
 * buttons. A press sends the button's code to the feature that asked, and its
 * answer stands here until the next one.
 */
export function Questions({ conversationId }: { conversationId: string }) {
  const [waiting, setWaiting] = useState<readonly Question[]>([]);
  const [said, setSaid] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  // Only the latest read counts: one sent before an answer may still list its question.
  const latest = useRef(0);

  const read = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    try {
      const questions = await api.questions.waiting({ conversationId });
      if (latest.current === mine) setWaiting(questions);
    } catch {
      // The list stays as it is; the next read tries again.
    }
  }, [conversationId]);

  useEffect(() => {
    void read();
    const timer = setInterval(() => void read(), READ_EVERY_MS);
    return () => {
      clearInterval(timer);
      latest.current += 1;
    };
  }, [read]);

  const answer = async (code: string) => {
    setAnswering(true);
    try {
      setSaid(outcomeText(await api.questions.answer({ code })));
    } catch {
      setSaid(
        "⚠️ Couldn't tell whether your answer arrived. If the question is still here, answer again.",
      );
    }
    await read();
    setAnswering(false);
  };

  if (waiting.length === 0 && said === null) return null;
  return (
    <section
      aria-label="Waiting for your answer"
      className="flex max-h-[60%] flex-col border-t border-line"
    >
      <div className="flex flex-col gap-3 overflow-y-auto px-6 py-3 empty:hidden">
        {waiting.map(({ text, buttons }) => (
          <article
            key={buttons.map(({ code }) => code).join()}
            className="rounded-lg border border-line bg-surface px-3.5 py-2.5 text-ink"
          >
            <p className="whitespace-pre-wrap break-words leading-relaxed">{text}</p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              {buttons.map(({ label, code }) => (
                <button
                  key={code}
                  type="button"
                  disabled={answering}
                  onClick={() => void answer(code)}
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

/** What the answer did, in the words a chat shows in the question's place. */
function outcomeText({ toast, question }: QuestionOutcome): string {
  if (question.kind === "keep") return toast;
  const followUp = question.kind === "replace" ? question.followUp : undefined;
  return followUp === undefined ? question.text : `${question.text}\n\n${followUp}`;
}

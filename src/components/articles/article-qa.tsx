"use client";

import { Loader2, MessageSquare, MessagesSquare, Send, Square, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StoppableRequest } from "@/lib/stoppable-request";
import { cn } from "@/lib/utils";

type Turn = { role: "user" | "assistant"; content: string };

const SUGGESTIONS = ["keyPoints", "context", "explainTerms"] as const;

/** Perguntas rápidas sobre o artigo, sem sair do leitor (a conversa não é guardada). */
export function ArticleQA({
  articleId,
  onClose,
  onOpenChat,
  chatPending,
}: {
  articleId: string;
  onClose: () => void;
  onOpenChat: () => void;
  chatPending: boolean;
}) {
  const t = useTranslations("articles.qa");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<StoppableRequest | null>(null);

  async function ask(text: string) {
    const q = text.trim();
    if (!q || busy) return;
    setError(null);
    setQuestion("");
    const history = turns;
    setTurns([...history, { role: "user", content: q }, { role: "assistant", content: "" }]);
    setBusy(true);
    const controller = new StoppableRequest();
    abort.current = controller;
    let answer = "";
    try {
      const res = await fetch("/api/ai/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ articleId, question: q, history }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? t("failed"));
      }
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        answer += decoder.decode(value, { stream: true });
        const current = answer;
        setTurns((prev) => [...prev.slice(0, -1), { role: "assistant", content: current }]);
      }
      if (!answer.trim()) throw new Error(t("failed"));
    } catch (err) {
      // Parou com parte da resposta: ela fica na conversa.
      if (controller.signal.aborted && answer.trim()) return;
      setTurns(history);
      // Não apaga o que a pessoa já digitou enquanto esperava.
      setQuestion((current) => current || q);
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : t("failed"));
    } finally {
      if (abort.current === controller) abort.current = null;
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-card border border-ai/25 bg-ai/[0.03] p-4" aria-label={t("title")}>
      <header className="flex items-center gap-2">
        <MessageSquare className="size-4 text-ai" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{t("title")}</h2>
        <Button variant="ghost" size="sm" onClick={onOpenChat} disabled={chatPending} title={t("openChat")} aria-label={t("openChat")}>
          {chatPending ? <Loader2 className="animate-spin" /> : <MessagesSquare />}
          <span className="max-sm:hidden">{t("openChat")}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("close")}
          onClick={() => {
            abort.current?.abort();
            onClose();
          }}
        >
          <X />
        </Button>
      </header>

      {turns.length === 0 && (
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTIONS.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => ask(t(`suggestions.${key}`))}
              className="cursor-pointer rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {t(`suggestions.${key}`)}
            </button>
          ))}
        </div>
      )}

      {turns.length > 0 && (
        <div className="flex flex-col gap-3" aria-live="polite">
          {turns.map((turn, i) =>
            turn.role === "user" ? (
              <p key={i} className="self-end rounded-card bg-secondary px-3 py-1.5 text-sm">
                {turn.content}
              </p>
            ) : turn.content ? (
              <div key={i} className={cn(busy && i === turns.length - 1 && "ai-streaming")}>
                <Markdown className="max-w-none text-[0.875rem]">{turn.content}</Markdown>
              </div>
            ) : (
              <Loader2 key={i} className="size-4 animate-spin text-ai" />
            ),
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
      >
        <Input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={t("placeholder")}
          aria-label={t("placeholder")}
          maxLength={2000}
          autoFocus
        />
        {busy ? (
          // key: sem ela o React reaproveita o botão de enviar, e o clique em parar enviaria o formulário.
          <Button key="stop" type="button" variant="primary" size="icon" aria-label={t("stop")} title={t("stop")} onClick={() => abort.current?.stop()}>
            <Square className="fill-current" />
          </Button>
        ) : (
          <Button key="send" type="submit" variant="primary" size="icon" aria-label={t("send")} disabled={!question.trim()}>
            <Send />
          </Button>
        )}
      </form>
    </section>
  );
}

import "server-only";
import { classifyNewArticles } from "@/lib/ai/classify";
import { applyRulesToArticles } from "@/lib/rules/apply";
import { serializeError } from "@/lib/localized-error";
import { embedArticles, embedPending } from "@/lib/ai/embeddings";

/** Pós-processamento de artigos novos: regras de texto → classificação por IA (que aplica as regras com nota). */
export async function processNewArticles(articleIds: string[]) {
  await applyTextRules(articleIds);
  await enrichNewArticles(articleIds);
}

/** Regras de texto e avisos. Só quem criou os artigos conhece estes ids: não há segunda chance. */
export async function applyTextRules(articleIds: string[]) {
  await applyRulesToArticles(articleIds, "ingest").catch((err) => console.error("[rules]", serializeError(err)));
}

/** A parte de IA. O que ficar para trás é retomado por `classifyPending` e `indexPendingEmbeddings`. */
export async function enrichNewArticles(articleIds: string[]) {
  if (articleIds.length === 0) return;
  await classifyNewArticles(articleIds).catch((err) => console.error("[classify]", serializeError(err)));
  await embedArticles(articleIds).catch((err) => console.error("[embeddings]", serializeError(err)));
}

/** Indexação gradual para a busca semântica (artigos anteriores à configuração ou que falharam). */
export async function indexPendingEmbeddings() {
  await embedPending().catch((err) => console.error("[embeddings]", serializeError(err)));
}

import { consumeStream, convertToModelMessages, isStepCount, streamText, tool, type UIMessage } from "ai";
import { randomUUID } from "node:crypto";
import { getLocale, getTranslations } from "next-intl/server";
import { z } from "zod";
import { accessibleArticles } from "@/lib/article-state";
import { articleTextMatches, db } from "@/lib/db";
import { getApiUser } from "@/lib/session";
import { getUserSettings } from "@/lib/app-settings";
import { resolveModel } from "@/lib/ai/providers";
import { articleText, errorMessage, languageInstruction } from "@/lib/ai/content";
import { parseJsonArray, truncate } from "@/lib/utils";
import { acquireLock } from "@/lib/jobs/lock";
import { semanticSearch } from "@/lib/ai/embeddings";
import { aiQuotaResponse, allowSharedAiCall } from "@/lib/ai/quota";
import { jsonBodyError, MAX_CHAT_JSON_BYTES, readJsonBody } from "@/lib/api/json-body";

export const maxDuration = 120;

const MAX_CHAT_MESSAGES = 40;
const MAX_CHAT_CHARS = 100_000;

const body = z.object({
  threadId: z.string(),
  messages: z.array(z.custom<UIMessage>((m) => typeof m === "object" && m !== null && "role" in m)),
  // Escolhas do compositor (opcionais): provedor, modelo e nível de raciocínio.
  providerId: z.string().optional(),
  model: z.string().max(200).optional(),
  reasoning: z.enum(["low", "medium", "high", "xhigh"]).optional(),
});

/**
 * Partes aceitas do cliente: as que o compositor e as respostas geram. Lista do que entra, e não do que
 * sai: anexos (soltos ou aninhados em outras partes) com URL seriam baixados pelo servidor, com acesso
 * à rede interna.
 */
const isAllowedPart = (part: unknown) => {
  const type = typeof part === "object" && part !== null && "type" in part ? String(part.type) : "";
  return ["text", "reasoning", "step-start", "dynamic-tool"].includes(type) || type.startsWith("tool-");
};

/** Busca ou leitura cortada no meio ("Parar"): sem resultado, não serve ao modelo nem à conversa guardada. */
const isUnfinishedTool = (part: UIMessage["parts"][number]) =>
  "toolCallId" in part && (part.state === "input-streaming" || part.state === "input-available");

/**
 * As mensagens mais novas que cabem no limite, começando por uma da pessoa. Cortar o começo mantém a
 * conversa viva: recusar pelo tamanho a deixaria sem resposta para sempre. null = nem a última cabe.
 */
function recentMessages(all: UIMessage[]): UIMessage[] | null {
  const valid = all
    .filter((m) => (m.role === "user" || m.role === "assistant" || m.role === "system") && Array.isArray(m.parts))
    .map((m) => ({ ...m, parts: m.parts.filter((p) => isAllowedPart(p) && !isUnfinishedTool(p)) }))
    .filter((m) => m.parts.length > 0)
    .slice(-MAX_CHAT_MESSAGES);
  let start = valid.length;
  let chars = 0;
  while (start > 0) {
    chars += JSON.stringify(valid[start - 1]).length;
    if (chars > MAX_CHAT_CHARS) break;
    start--;
  }
  if (valid.length > 0 && start === valid.length) return null;
  // Só quando houve corte: alguns provedores recusam uma conversa que começa pela resposta do assistente.
  if (start > 0 || valid.length < all.length) {
    const firstUser = valid.findIndex((m, i) => i >= start && m.role === "user");
    if (firstUser > 0) start = firstUser;
  }
  return valid.slice(start);
}

/**
 * "Tentar novamente" manda a mesma pergunta e recebe outra resposta: as que estavam logo depois dela
 * saem, senão as duas apareceriam ao reabrir a conversa.
 */
async function replacedAnswers(threadId: string, messages: UIMessage[]) {
  const question = messages.findLast((m) => m.role === "user");
  const stored = question && (await db.chatMessage.findFirst({ where: { id: question.id, threadId }, select: { createdAt: true } }));
  if (!stored) return [];
  const after = await db.chatMessage.findMany({
    where: { threadId, createdAt: { gt: stored.createdAt } },
    orderBy: { createdAt: "asc" },
    select: { id: true, role: true },
  });
  const next = after.findIndex((m) => m.role !== "assistant");
  const kept = new Set(messages.map((m) => m.id));
  return (next === -1 ? after : after.slice(0, next)).map((m) => m.id).filter((id) => !kept.has(id));
}

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const raw = await readJsonBody(request, MAX_CHAT_JSON_BYTES);
  if (!raw.ok) return jsonBodyError(raw.status);
  const parsed = body.safeParse(raw.value);
  if (!parsed.success) return new Response("Bad request", { status: 400 });
  const { threadId, providerId, model, reasoning } = parsed.data;
  const messages = recentMessages(parsed.data.messages);
  if (!messages) return new Response("Payload too large", { status: 413 });

  const thread = await db.chatThread.findFirst({ where: { id: threadId, userId: user.id } });
  if (!thread) return new Response("Not found", { status: 404 });

  const settings = await getUserSettings(user.id);
  const locale = await getLocale();
  let resolved;
  try {
    resolved = await resolveModel(user.id, { providerId, model });
  } catch (err) {
    return Response.json({ error: errorMessage(err, locale) }, { status: 400 });
  }

  if (!allowSharedAiCall(user.id, resolved.provider.userId == null)) return aiQuotaResponse();

  const subscribed = { feed: { subscriptions: { some: { userId: user.id } } } };
  // Artigos da conversa, na ordem em que foram anexados (no máximo cinco).
  const contextIds = parseJsonArray(thread.articleIds).slice(0, 5);
  const contextRows = contextIds.length
    ? await db.article.findMany({ where: { id: { in: contextIds }, ...accessibleArticles(user.id) } })
    : [];
  const contextById = new Map(contextRows.map((article) => [article.id, article]));
  const contextArticles = contextIds.flatMap((id) => {
    const article = contextById.get(id);
    return article ? [article] : [];
  });

  const tools = {
    searchArticles: tool({
      description: "Busca artigos nos feeds do usuário por palavra-chave (título e resumo). Use para perguntas sobre notícias ou temas.",
      inputSchema: z.object({
        query: z.string().describe("Palavra-chave curta"),
        days: z.number().int().min(1).max(90).optional().describe("Limitar aos últimos N dias"),
      }),
      execute: async ({ query, days }) => {
        const scope = { ...subscribed, ...(days ? { publishedAt: { gte: new Date(Date.now() - days * 86400000) } } : {}) };
        const select = { id: true, title: true, snippet: true, publishedAt: true, url: true, feed: { select: { title: true } } } as const;
        const byWord = await db.article.findMany({
          where: { ...scope, ...articleTextMatches(query) },
          select,
          orderBy: { publishedAt: "desc" },
          take: 15,
        });
        // Com a busca semântica ligada, completa com artigos parecidos por assunto.
        const similar = (await semanticSearch(query, scope, 15).catch(() => null)) ?? [];
        const missing = similar.map((m) => m.id).filter((id) => !byWord.some((r) => r.id === id));
        const extra = missing.length ? await db.article.findMany({ where: { id: { in: missing } }, select }) : [];
        const rows = [...byWord, ...missing.flatMap((id) => extra.filter((r) => r.id === id))].slice(0, 20);
        return rows.map((r) => ({
          id: r.id,
          title: r.title,
          feed: r.feed.title,
          publishedAt: r.publishedAt.toISOString(),
          snippet: truncate(r.snippet ?? "", 240),
          link: `/article/${r.id}`,
        }));
      },
    }),
    readArticle: tool({
      description: "Lê o conteúdo completo de um artigo pelo id.",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        const a = await db.article.findFirst({ where: { id, ...accessibleArticles(user.id) } });
        return a ? articleText(a, 12000) : "Artigo não encontrado.";
      },
    }),
  };

  const context = contextArticles.length
    ? `\n\nArtigos em contexto nesta conversa:\n${contextArticles.map((a) => `<article id="${a.id}">\n${articleText(a, 10000)}\n</article>`).join("\n")}`
    : "";

  const releaseThread = await acquireLock(`chat:${threadId}`, 3 * 60_000);
  if (!releaseThread) {
    const t = await getTranslations("chat.errors");
    return new Response(t("busy"), { status: 409 });
  }

  let result;
  try {
    result = streamText({
      model: resolved.model,
      instructions: `Você é o assistente de leitura do Moranduba RSS. Responda em Markdown, de forma direta.
Use as ferramentas para buscar e ler artigos dos feeds do usuário quando a pergunta exigir. Cite artigos como links [título](/article/ID). Não invente fatos que não estejam nos artigos; diga quando não encontrar.
Data atual: ${new Date().toISOString().slice(0, 10)}.
${languageInstruction(settings.language)}${context}`,
      messages: await convertToModelMessages(messages),
      tools,
      stopWhen: isStepCount(6),
      ...(reasoning ? { reasoning } : {}),
      // "Parar" ou aba fechada: o provedor para de gerar, e o que já chegou é guardado em onEnd.
      abortSignal: request.signal,
      onError: ({ error }) => console.error("[ai:chat]", errorMessage(error)),
    });
  } catch (error) {
    await releaseThread();
    throw error;
  }

  return result.toUIMessageStreamResponse({
    originalMessages: messages,
    // Sem um id do servidor, o navegador inventa outro, e a pergunta seguinte gravaria a resposta de novo.
    generateMessageId: randomUUID,
    // Lê uma cópia até o fim: sem isso, quem para de ler impede onEnd de guardar a conversa e soltar o lock.
    consumeSseStream: ({ stream }) => void consumeStream({ stream }).finally(releaseThread),
    onError: (error) => errorMessage(error, locale),
    onEnd: async ({ messages: ended }) => {
      try {
        // Falha antes de qualquer conteúdo: não grava uma resposta vazia na conversa.
        const all = ended
          .map((m) => ({ ...m, parts: m.parts.filter((p) => !isUnfinishedTool(p)) }))
          .filter((m) => m.role !== "assistant" || m.parts.some((p) => p.type !== "step-start"));
        const firstUserText = all
          .find((m) => m.role === "user")
          ?.parts.find((p): p is { type: "text"; text: string } => p.type === "text")?.text;
        const endedAt = Date.now();
        const replaced = all.at(-1)?.role === "assistant" ? await replacedAnswers(threadId, all) : [];
        await db.$transaction([
          db.chatMessage.deleteMany({ where: { threadId, id: { in: replaced } } }),
          ...all.map((m, i) => {
            const id = m.id || randomUUID();
            return db.chatMessage.upsert({
              // Incluir threadId impede que um id fornecido pelo cliente altere outra conversa.
              where: { id, threadId },
              create: { id, threadId, role: m.role, parts: JSON.stringify(m.parts), createdAt: new Date(endedAt + i) },
              update: { role: m.role, parts: JSON.stringify(m.parts) },
            });
          }),
          db.chatThread.update({
            where: { id: threadId },
            data: {
              updatedAt: new Date(),
              ...(!thread.title && firstUserText ? { title: truncate(firstUserText, 80) } : {}),
            },
          }),
        ]);
      } finally {
        await releaseThread();
      }
    },
  });
}

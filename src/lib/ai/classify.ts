import "server-only";
import { generateText, Output } from "ai";
import { z } from "zod";
import { db } from "@/lib/db";
import { stripHtml, truncate } from "@/lib/utils";
import { applyRulesToArticles } from "@/lib/rules/apply";
import { AiError } from "./errors";
import { resolveModel } from "./providers";
import { allowSharedAiCall } from "./quota";
import { errorMessage, languageName, languageInstruction } from "./content";

const BATCH = 20;

const schema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      score: z.number().int().min(0).max(100),
      reason: z.string(),
    }),
  ),
});

/**
 * Artigos sendo classificados agora ("usuário:artigo"). O botão de atualizar e o agendador pegam os
 * mesmos artigos novos, e cada um pagaria a própria chamada. Em globalThis: o Next carrega este módulo
 * mais de uma vez (agendador e rotas).
 */
const globalForClassify = globalThis as unknown as { morandubaClassifying?: Set<string> };
const classifying = (globalForClassify.morandubaClassifying ??= new Set());
const isFree = (userId: string) => (articleId: string) => !classifying.has(`${userId}:${articleId}`);

/** Pontua artigos de acordo com os interesses do usuário e grava em UserArticle. */
export async function classifyForUser(userId: string, articleIds: string[], opts: { enforceQuota?: boolean } = {}) {
  const claimed = [...new Set(articleIds)].filter(isFree(userId));
  for (const id of claimed) classifying.add(`${userId}:${id}`);
  try {
    return await classifyClaimed(userId, claimed, opts);
  } finally {
    for (const id of claimed) classifying.delete(`${userId}:${id}`);
  }
}

async function classifyClaimed(userId: string, articleIds: string[], opts: { enforceQuota?: boolean }) {
  const settings = await db.userSettings.findUnique({ where: { userId } });
  if (!settings?.classifyEnabled || !settings.interests?.trim() || articleIds.length === 0) return 0;

  const already = await db.userArticle.findMany({
    where: { userId, articleId: { in: articleIds }, classifiedAt: { not: null } },
    select: { articleId: true },
  });
  const done = new Set(already.map((a) => a.articleId));
  const articles = await db.article.findMany({
    where: { id: { in: articleIds.filter((id) => !done.has(id)) }, feed: { subscriptions: { some: { userId } } } },
    select: { id: true, title: true, snippet: true, contentHtml: true, feed: { select: { title: true } } },
    orderBy: { publishedAt: "desc" },
  });
  if (articles.length === 0) return 0;

  const { model, provider } = await resolveModel(userId);
  let count = 0;
  const scored: string[] = [];

  for (let i = 0; i < articles.length; i += BATCH) {
    // Pedido da pessoa: cada lote é uma chamada e conta na cota da chave compartilhada.
    if (opts.enforceQuota && !allowSharedAiCall(userId, provider.userId === null)) {
      if (i === 0) throw new AiError("rateLimited");
      break;
    }
    const batch = articles.slice(i, i + BATCH);
    try {
      const { output } = await generateText({
        model,
        abortSignal: AbortSignal.timeout(90_000),
        output: Output.object({ schema }),
        instructions: `Você é um filtro de relevância para um leitor de RSS. Dê uma nota de 0 a 100 para cada artigo segundo os interesses do usuário (100 = imperdível, 0 = irrelevante). "reason" deve ter no máximo 12 palavras, em ${languageName(settings.language)}. Retorne todos os ids recebidos.
${languageInstruction(settings.language)}

Interesses do usuário:
${settings.interests}`,
        prompt: batch
          .map((a) => `id: ${a.id}\nfeed: ${a.feed.title}\ntítulo: ${a.title}\ntrecho: ${truncate(a.snippet ?? stripHtml(a.contentHtml ?? ""), 400)}`)
          .join("\n---\n"),
      });

      const valid = new Set(batch.map((a) => a.id));
      const now = new Date();
      await db.$transaction(
        (output?.items ?? [])
          .filter((it) => valid.has(it.id))
          .map((it) =>
            db.userArticle.upsert({
              where: { userId_articleId: { userId, articleId: it.id } },
              create: { userId, articleId: it.id, priorityScore: it.score, priorityReason: it.reason, classifiedAt: now },
              update: { priorityScore: it.score, priorityReason: it.reason, classifiedAt: now },
            }),
          ),
      );
      count += (output?.items ?? []).filter((it) => valid.has(it.id)).length;
      scored.push(...(output?.items ?? []).filter((it) => valid.has(it.id)).map((it) => it.id));
    } catch (err) {
      // Um lote que falha não descarta os seguintes. O que ficou sem nota volta em classifyPending.
      console.error(`[ai:classify] user=${userId}`, errorMessage(err));
    }
  }
  // Regras que dependem da nota da IA só podem rodar agora.
  await applyRulesToArticles(scored, "classified", userId).catch((err) => console.error(`[rules] user=${userId}`, errorMessage(err)));
  return count;
}

const PENDING_PER_USER = 100;

/** Rodadas seguidas sem nenhuma nota (provedor fora do ar, resposta inválida), em memória. */
const stalled = new Map<string, { count: number; retryAt: number; settingsAt: number }>();
const STALL_BASE_MS = 5 * 60_000;
const STALL_MAX_MS = 60 * 60_000;

/**
 * Artigos recentes ainda sem nota (falha do provedor, ou um lote que passou do teto).
 * Cada rodada pega um pedaço; o minuto seguinte continua de onde parou. Se nada recebeu nota, a
 * próxima tentativa espera cada vez mais (até 1 h): repetir a cada minuto só gastaria a chave.
 */
export async function classifyPending(limit = PENDING_PER_USER) {
  const since = new Date(Date.now() - 7 * 86400000);
  const users = await db.userSettings.findMany({
    where: { classifyEnabled: true, interests: { not: null } },
    select: { userId: true, updatedAt: true },
  });
  for (const { userId, updatedAt } of users) {
    // Mudou as configurações (outro provedor, outros interesses): tenta já.
    const previous = stalled.get(userId)?.settingsAt === updatedAt.getTime() ? stalled.get(userId) : undefined;
    if (previous && previous.retryAt > Date.now()) continue;
    const pending = await db.article.findMany({
      where: {
        publishedAt: { gte: since },
        feed: { subscriptions: { some: { userId } } },
        NOT: { states: { some: { userId, classifiedAt: { not: null } } } },
      },
      select: { id: true },
      orderBy: { publishedAt: "desc" },
      take: limit,
    });
    const free = pending.map((a) => a.id).filter(isFree(userId));
    // Tudo já está com outra chamada: não é falha do provedor.
    if (pending.length > 0 && free.length === 0) continue;
    const scored = free.length ? await classifySafely(userId, free) : 0;
    if (pending.length === 0 || scored > 0) {
      stalled.delete(userId);
      continue;
    }
    const count = (previous?.count ?? 0) + 1;
    stalled.set(userId, { count, retryAt: Date.now() + Math.min(STALL_BASE_MS * 2 ** (count - 1), STALL_MAX_MS), settingsAt: updatedAt.getTime() });
  }
}

/** O problema de um usuário (sem provedor, sem modelo) não impede a classificação dos seguintes. */
async function classifySafely(userId: string, articleIds: string[]) {
  try {
    return await classifyForUser(userId, articleIds);
  } catch (err) {
    console.error(`[ai:classify] user=${userId}`, errorMessage(err));
    return 0;
  }
}

/** O SQLite recusa consultas com cerca de mil ids; uma instância parada há dias recebe mais que isso. */
const NEW_CHUNK = 500;

/** Após ingest: classifica artigos novos para cada assinante com classificação ativa. */
export async function classifyNewArticles(articleIds: string[]) {
  for (let i = 0; i < articleIds.length; i += NEW_CHUNK) await classifyNewChunk(articleIds.slice(i, i + NEW_CHUNK));
}

async function classifyNewChunk(articleIds: string[]) {
  const users = await db.userSettings.findMany({
    where: {
      classifyEnabled: true,
      interests: { not: null },
      user: { subscriptions: { some: { feed: { articles: { some: { id: { in: articleIds } } } } } } },
    },
    select: { userId: true },
  });
  for (const { userId } of users) await classifySafely(userId, articleIds);
}

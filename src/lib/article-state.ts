import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db, getDbProvider } from "@/lib/db";
import { isUniqueConflict } from "@/lib/db-errors";

/** Só artigos de feeds que o usuário assina, ou que ele salvou. */
export function accessibleArticles(userId: string) {
  return { OR: [{ feed: { subscriptions: { some: { userId } } } }, { states: { some: { userId, isSaved: true } } }] };
}

/**
 * Liga/desliga lido e salvo em lote (APIs externas marcam dezenas de itens por vez).
 * Ignora ids de artigos a que o usuário não tem acesso.
 */
export async function setArticleStates(
  userId: string,
  articleIds: string[],
  change: { isRead?: boolean; isSaved?: boolean },
  /** Marcado pelo sistema (artigo velho demais), não pela pessoa: fica sem `readAt` e fora dos lidos recentes. */
  opts: { automatic?: boolean } = {},
) {
  if (articleIds.length === 0 || (change.isRead === undefined && change.isSaved === undefined)) return 0;
  const allowed = await db.article.findMany({ where: { id: { in: [...new Set(articleIds)] }, ...accessibleArticles(userId) }, select: { id: true } });
  const ids = allowed.map((a) => a.id);
  const now = new Date();
  const data = {
    // Também com `isRead: false`: a data diz que a pessoa quis assim (`markStaleUnread` respeita).
    ...(change.isRead !== undefined ? { isRead: change.isRead, readAt: opts.automatic ? null : now } : {}),
    ...(change.isSaved !== undefined ? { isSaved: change.isSaved, savedAt: change.isSaved ? now : null } : {}),
  };
  for (let i = 0; i < ids.length; i += 500) {
    await writeArticleStateChunk(userId, ids.slice(i, i + 500), data);
  }
  return ids.length;
}

async function writeArticleStateChunk(
  userId: string,
  chunk: string[],
  data: { isRead?: boolean; readAt?: Date | null; isSaved?: boolean; savedAt?: Date | null },
) {
  try {
    await db.$transaction(async (tx) => {
      if (getDbProvider() === "postgresql") {
        // Duas marcas ao mesmo tempo não derrubam a transação. O SQLite não aceita skipDuplicates;
        // lá o escritor único já serializa.
        await tx.userArticle.createMany({
          data: chunk.map((articleId) => ({ userId, articleId, ...data })),
          // O client de tipos é o do SQLite, que recusa skipDuplicates; no Postgres o valor vale.
          skipDuplicates: true as never,
        });
        await tx.userArticle.updateMany({ where: { userId, articleId: { in: chunk } }, data });
        return;
      }
      await tx.userArticle.updateMany({ where: { userId, articleId: { in: chunk } }, data });
      const existing = await tx.userArticle.findMany({ where: { userId, articleId: { in: chunk } }, select: { articleId: true } });
      const known = new Set(existing.map((row) => row.articleId));
      const missing = chunk.filter((articleId) => !known.has(articleId));
      if (missing.length) await tx.userArticle.createMany({ data: missing.map((articleId) => ({ userId, articleId, ...data })) });
    });
  } catch (error) {
    // WAL: duas marcas do mesmo artigo novo podem criar a linha juntas. A segunda relê e grava.
    if (getDbProvider() !== "sqlite" || !isUniqueConflict(error)) throw error;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await db.$transaction(async (tx) => {
          await tx.userArticle.updateMany({ where: { userId, articleId: { in: chunk } }, data });
          const existing = await tx.userArticle.findMany({ where: { userId, articleId: { in: chunk } }, select: { articleId: true } });
          const known = new Set(existing.map((row) => row.articleId));
          const missing = chunk.filter((articleId) => !known.has(articleId));
          if (missing.length) await tx.userArticle.createMany({ data: missing.map((articleId) => ({ userId, articleId, ...data })) });
        });
        return;
      } catch (retryError) {
        if (!isUniqueConflict(retryError) || attempt === 2) throw retryError;
      }
    }
  }
}

/** Marca como lidos os artigos do filtro, em lotes, sem montar a lista inteira de ids. */
export async function markMatchingRead(userId: string, where: Prisma.ArticleWhereInput) {
  let count = 0;
  for (;;) {
    const rows = await db.article.findMany({
      where: { AND: [where, { NOT: { states: { some: { userId, isRead: true } } } }] },
      select: { id: true },
      take: 500,
    });
    if (rows.length === 0) return count;
    const marked = await setArticleStates(userId, rows.map((row) => row.id), { isRead: true });
    count += marked;
    if (marked === 0) return count;
  }
}

/** Ao ler um artigo agrupado, as outras fontes do mesmo fato (nos feeds do usuário) também contam como lidas. */
export async function markStorySiblingsRead(userId: string, articleId: string) {
  return markStorySiblingsReadMany(userId, [articleId]);
}

/** Versão em lote (rolagem): três consultas no total, não três por artigo. */
export async function markStorySiblingsReadMany(userId: string, articleIds: string[]) {
  if (articleIds.length === 0) return [];
  const read = await db.article.findMany({ where: { id: { in: articleIds }, storyId: { not: null } }, select: { storyId: true } });
  const storyIds = [...new Set(read.map((a) => a.storyId!))];
  if (storyIds.length === 0) return [];
  const siblings = await db.article.findMany({
    where: {
      storyId: { in: storyIds },
      id: { notIn: articleIds },
      feed: { subscriptions: { some: { userId } } },
      NOT: { states: { some: { userId, isRead: true } } },
    },
    select: { id: true },
  });
  const ids = siblings.map((s) => s.id);
  if (ids.length) await setArticleStates(userId, ids, { isRead: true });
  return ids;
}

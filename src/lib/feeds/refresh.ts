import "server-only";
import { db } from "@/lib/db";
import { setArticleStates } from "@/lib/article-state";
import { getAppSettings } from "@/lib/app-settings";
import { isUniqueConflict } from "@/lib/db-errors";
import { withLock } from "@/lib/jobs/lock";
import { LocalizedError, serializeError } from "@/lib/localized-error";
import { articleSearchText } from "@/lib/search-text";
import { FetchError, privateFeedsAllowed, safeFetch, sameSite } from "./net";
import { parseFeed, type ParsedFeed } from "./parse";
import { SAVED_LINKS_PREFIX } from "./saved-links";
import { assignStories } from "./stories";
import { INGEST_UNREAD_MAX_AGE_MS, SUBSCRIBE_UNREAD_MAX_AGE_MS } from "./unread-age";

export { INGEST_UNREAD_MAX_AGE_MS, SUBSCRIBE_UNREAD_MAX_AGE_MS } from "./unread-age";

const MAX_BACKOFF_MIN = 24 * 60;
/** Feeds que falham há muito tempo (ou responderam 410 Gone) são verificados só uma vez por semana. */
const DEAD_FEED_ERRORS = 14;
const DEAD_FEED_RETRY_MIN = 7 * 24 * 60;
/** Teto para o Cache-Control: max-age do feed alongar o intervalo de atualização. */
const MAX_CACHE_HINT_MIN = 2 * 60;

/** Próxima busca: o intervalo configurado, ou mais se o servidor pedir (Cache-Control: max-age). */
export function nextFetchDelayMinutes(intervalMinutes: number, cacheControl: string | null) {
  const maxAge = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl ?? "")?.[1]);
  const hinted = Number.isFinite(maxAge) ? Math.min(Math.ceil(maxAge / 60), MAX_CACHE_HINT_MIN) : 0;
  return Math.max(intervalMinutes, hinted);
}

/** Espera depois de uma falha: backoff exponencial, Retry-After do servidor e pausa para feeds mortos. */
export function failureDelayMinutes(intervalMinutes: number, errorCount: number, error: unknown) {
  const status = error instanceof FetchError ? error.status : undefined;
  if (status === 410 || errorCount >= DEAD_FEED_ERRORS) return DEAD_FEED_RETRY_MIN;
  const backoff = Math.min(intervalMinutes * 2 ** errorCount, MAX_BACKOFF_MIN);
  const retryAfter = error instanceof FetchError && error.retryAfterSec !== undefined ? Math.ceil(error.retryAfterSec / 60) : 0;
  return Math.max(backoff, Math.min(retryAfter, MAX_BACKOFF_MIN));
}

/** `error` vem de `serializeError`: traduza com `localizeError` antes de exibir. */
type RefreshResult = { newArticleIds: string[]; error?: string }; // com erro, os ids são os gravados antes da falha

/**
 * Insere artigos novos (dedupe por feedId+guid) e retorna os ids criados. Quem passa `created`
 * fica com os ids já gravados mesmo se um item falhar no meio.
 */
export async function ingestItems(feedId: string, items: ParsedFeed["items"], retentionFrom?: Date, created: string[] = []): Promise<string[]> {
  if (items.length === 0) return created;
  // Itens mais antigos que a retenção ficam de fora: a limpeza noturna os apagaria e, como o XML
  // ainda os traz, voltariam no refresh seguinte como "novos" (não lidos e novos para Fever/GReader).
  const cutoff = retentionFrom ?? (await retentionCutoff());
  const unique = [...new Map(items.filter((i) => i.publishedAt >= cutoff).map((i) => [i.guid, i])).values()];
  for (const item of unique) {
    const { hasPublishDate: _hasDate, ...data } = item;
    try {
      // O ref dá ao artigo um id numérico crescente, usado pelas APIs Fever e Google Reader.
      const article = await db.article.create({ data: { feedId, ...data, searchText: articleSearchText(data), ref: { create: {} } }, select: { id: true } });
      created.push(article.id);
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      // Data do XML mais antiga que a gravada (fallback "agora" ou <updated> bumpado): corrige, nunca adianta.
      await db.article.updateMany({
        where: { feedId, guid: item.guid, publishedAt: { gt: item.publishedAt } },
        data: { publishedAt: item.publishedAt },
      });
    }
  }
  // Agrupar é acessório: uma falha aqui não pode perder os artigos já gravados.
  await assignStories(created).catch((err) => console.error("[stories]", err));
  return created;
}

/** Guids deste feed já gravados, com a data de publicação gravada. */
async function storedGuids(feedId: string, guids: string[]) {
  const rows = await db.article.findMany({
    where: { feedId, guid: { in: guids } },
    select: { guid: true, publishedAt: true, contentHash: true },
  });
  return new Map(rows.map((r) => [r.guid, { publishedAt: r.publishedAt, contentHash: r.contentHash }]));
}

/**
 * Itens já gravados: só corrige a data quando o XML traz uma real mais antiga que a gravada
 * (fallback "agora" ou <updated> bumpado); nunca adianta. Evita um UPDATE por item a cada refresh.
 */
async function fixKnownDates(feedId: string, known: ParsedFeed["known"], stored: Map<string, { publishedAt: Date }>) {
  for (const item of known) {
    const current = stored.get(item.guid);
    if (!item.hasPublishDate || !current || current.publishedAt <= item.publishedAt) continue;
    await db.article.updateMany({ where: { feedId, guid: item.guid }, data: { publishedAt: item.publishedAt } });
  }
}

/** Grava a impressão atual dos itens antigos que ainda não tinham uma, sem reescrever o HTML. */
async function backfillContentHashes(feedId: string, rows: ParsedFeed["hashBackfill"]) {
  for (const row of rows) {
    await db.article.updateMany({
      where: { feedId, guid: row.guid, contentHash: null },
      data: { contentHash: row.contentHash },
    });
  }
}

/** Título, HTML, resumo e imagem de um item já gravado, quando o feed republicou o conteúdo. */
async function updateChangedItems(feedId: string, items: ParsedFeed["changed"]) {
  for (const item of items) {
    const { hasPublishDate, guid, publishedAt, imageUrl, ...rest } = item;
    // Sem imagem no feed, vale a capa já encontrada na página (null a apagaria e faria buscar de novo).
    const data = { ...rest, ...(imageUrl ? { imageUrl } : {}) };
    await db.article.updateMany({ where: { feedId, guid }, data: { ...data, searchText: articleSearchText(data) } });
    if (!hasPublishDate) continue;
    await db.article.updateMany({
      where: { feedId, guid, publishedAt: { gt: publishedAt } },
      data: { publishedAt },
    });
  }
}

/**
 * Marca como lidos, para todos os assinantes, artigos deste feed publicados há mais de 14 dias.
 * Menos os que a pessoa marcou como não lidos: neles `readAt` tem data (ver `setArticleStates`).
 */
export async function markStaleUnread(feedId: string) {
  const cutoff = new Date(Date.now() - INGEST_UNREAD_MAX_AGE_MS);
  const subs = await db.subscription.findMany({ where: { feedId }, select: { userId: true } });
  if (subs.length === 0) return;
  for (const { userId } of subs) {
    const unread = await db.article.findMany({
      where: { feedId, publishedAt: { lt: cutoff }, NOT: { states: { some: { userId, OR: [{ isRead: true }, { readAt: { not: null } }] } } } },
      select: { id: true },
      take: 500,
    });
    if (unread.length) await setArticleStates(userId, unread.map((a) => a.id), { isRead: true }, { automatic: true });
  }
}

async function markSubscribeBacklog(userId: string, feedId: string, items: ParsedFeed["items"]) {
  const cutoff = new Date(Date.now() - SUBSCRIBE_UNREAD_MAX_AGE_MS);
  const undatedGuids = items.filter((i) => !i.hasPublishDate).map((i) => i.guid);
  const rows = await db.article.findMany({
    where: {
      feedId,
      OR: [{ publishedAt: { lt: cutoff } }, ...(undatedGuids.length ? [{ guid: { in: undatedGuids } }] : [])],
    },
    select: { id: true },
  });
  if (rows.length) await setArticleStates(userId, rows.map((r) => r.id), { isRead: true }, { automatic: true });
}

async function freshCreatedIds(createdIds: string[]): Promise<string[]> {
  if (createdIds.length === 0) return createdIds;
  const cutoff = new Date(Date.now() - INGEST_UNREAD_MAX_AGE_MS);
  const rows = await db.article.findMany({
    where: { id: { in: createdIds }, publishedAt: { gte: cutoff } },
    select: { id: true },
  });
  const fresh = new Set(rows.map((r) => r.id));
  return createdIds.filter((id) => fresh.has(id));
}

async function refreshFeedUnlocked(feedId: string): Promise<RefreshResult> {
  const feed = await db.feed.findUnique({ where: { id: feedId } });
  if (!feed) return { newArticleIds: [] };
  const { refreshIntervalMinutes } = await getAppSettings();
  const createdIds: string[] = [];

  try {
    const res = await safeFetch(feed.url, {
      allowPrivateNetwork: privateFeedsAllowed(),
      headers: {
        ...(feed.etag ? { "if-none-match": feed.etag } : {}),
        ...(feed.lastModified ? { "if-modified-since": feed.lastModified } : {}),
      },
    });

    const next = new Date(Date.now() + nextFetchDelayMinutes(refreshIntervalMinutes, res.headers.get("cache-control")) * 60_000);
    // 301/308: passa a buscar no endereço novo. Se outro feed já usa essa URL (ou outro refresh a
    // tomou ao mesmo tempo), o conflito de unicidade só mantém a URL antiga: não é falha do feed.
    // Só troca o endereço gravado quando o destino permanente continua no mesmo site.
    if (res.movedPermanently && res.url !== feed.url && sameSite(feed.url, res.url)) {
      await db.feed.update({ where: { id: feedId }, data: { url: res.url } }).catch((error) => {
        if (!isUniqueConflict(error)) throw error;
      });
    }
    if (res.status === 304) {
      await db.feed.update({
        where: { id: feedId },
        data: { lastFetchedAt: new Date(), nextFetchAt: next, errorCount: 0, lastError: null },
      });
      await markStaleUnread(feedId);
      return { newArticleIds: [] };
    }

    let stored = new Map<string, { publishedAt: Date; contentHash: string | null }>();
    const cutoff = await retentionCutoff();
    const parsed = await parseFeed(res.body, res.url, {
      existing: async (guids) => (stored = await storedGuids(feedId, guids)),
      skipBefore: cutoff,
    });
    await fixKnownDates(feedId, parsed.known, stored);
    await backfillContentHashes(feedId, parsed.hashBackfill);
    await updateChangedItems(feedId, parsed.changed);
    await ingestItems(feedId, parsed.items, cutoff, createdIds);
    await markStaleUnread(feedId);
    const newArticleIds = await freshCreatedIds(createdIds);
    await db.feed.update({
      where: { id: feedId },
      data: {
        title: parsed.title || feed.title,
        siteUrl: parsed.siteUrl ?? feed.siteUrl,
        description: parsed.description ?? feed.description,
        iconUrl: feed.iconUrl ?? parsed.iconUrl,
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        lastFetchedAt: new Date(),
        nextFetchAt: next,
        errorCount: 0,
        lastError: null,
      },
    });
    return { newArticleIds };
  } catch (err) {
    const message = serializeError(err);
    const errorCount = feed.errorCount + 1;
    const backoff = failureDelayMinutes(refreshIntervalMinutes, errorCount, err);
    // updateMany: o feed pode ter sido apagado durante a busca, e isso não é erro.
    await db.feed.updateMany({
      where: { id: feedId },
      data: {
        lastFetchedAt: new Date(),
        errorCount,
        lastError: message.slice(0, 500),
        nextFetchAt: new Date(Date.now() + backoff * 60_000),
      },
    });
    return { newArticleIds: await freshCreatedIds(createdIds).catch(() => createdIds), error: message };
  }
}

export async function refreshFeed(feedId: string): Promise<RefreshResult> {
  const result = await withLock(`feed:${feedId}`, 2 * 60_000, () => refreshFeedUnlocked(feedId));
  return result ?? { newArticleIds: [], error: serializeError(new LocalizedError("feedRefreshing")) };
}

/** Atualiza uma lista de feeds com concorrência limitada. */
export async function refreshFeedsNow(feedIds: string[], concurrency = 4): Promise<string[]> {
  const queue = [...feedIds];
  const created: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        // Um feed com problema não pode descartar os artigos novos dos outros.
        try {
          const { newArticleIds } = await refreshFeed(id);
          created.push(...newArticleIds);
        } catch (error) {
          console.error(`[refresh] feed=${id}`, serializeError(error));
        }
      }
    }),
  );
  return created;
}

/** Atualiza feeds vencidos com concorrência limitada. */
export async function refreshDueFeeds(limit = 40, concurrency = 4): Promise<string[]> {
  const due = await db.feed.findMany({
    where: { nextFetchAt: { lte: new Date() }, subscriptions: { some: {} } },
    orderBy: { nextFetchAt: "asc" },
    take: limit,
    select: { id: true },
  });
  return refreshFeedsNow(due.map((f) => f.id), concurrency);
}

const isHttpUrl = (url: string) => URL.canParse(url) && /^https?:$/.test(new URL(url).protocol);

/** Assina um feed (criando-o globalmente se necessário) com os itens já baixados. */
export async function subscribe(
  userId: string,
  url: string,
  opts: { folderId?: string | null; title?: string | null; parsed?: ParsedFeed } = {},
) {
  // Os links salvos de cada pessoa ficam num feed interno (`urn:`): assiná-lo mostraria os de outra.
  if (!isHttpUrl(url)) throw new LocalizedError("invalidUrl");
  let feed = await db.feed.findUnique({ where: { url } });
  let parsed = opts.parsed;
  if (!feed && !parsed) {
    const res = await safeFetch(url, { allowPrivateNetwork: privateFeedsAllowed() });
    // Endereço antigo de um feed que mudou (301/308) no mesmo site: grava a URL final, e reaproveita
    // a linha que já estiver lá, em vez de duplicar os artigos.
    if (res.movedPermanently && sameSite(url, res.url)) {
      url = res.url;
      feed = await db.feed.findUnique({ where: { url } });
    }
    if (!feed) parsed = await parseFeed(res.body, res.url);
  }
  const { refreshIntervalMinutes } = await getAppSettings();
  const initial = feed;
  // Assinar de novo (reimportar um OPML) não mexe no que a pessoa ainda não leu.
  const alreadySubscribed = feed !== null && (await db.subscription.count({ where: { userId, feedId: feed.id } })) > 0;
  const subscription = await db.$transaction(async (tx) => {
    feed = await tx.feed.upsert({
      where: { url },
      create: {
        url,
        title: parsed?.title ?? initial?.title ?? url,
        siteUrl: parsed?.siteUrl ?? initial?.siteUrl,
        description: parsed?.description ?? initial?.description,
        iconUrl: parsed?.iconUrl ?? initial?.iconUrl,
        lastFetchedAt: new Date(),
        nextFetchAt: new Date(Date.now() + refreshIntervalMinutes * 60_000),
      },
      update: {},
    });
    const sub = await tx.subscription.upsert({
      where: { userId_feedId: { userId, feedId: feed.id } },
      create: { userId, feedId: feed.id, folderId: opts.folderId ?? null, customTitle: opts.title ?? null },
      update: { folderId: opts.folderId ?? undefined },
    });
    return tx.subscription.findUniqueOrThrow({ where: { id: sub.id }, include: { feed: true } });
  });
  if (parsed) await ingestItems(subscription.feedId, parsed.items);
  if (!alreadySubscribed) await markSubscribeBacklog(userId, subscription.feedId, parsed?.items ?? []);
  return subscription;
}

/**
 * Remove artigos antigos que não foram salvos por nenhum usuário e feeds sem assinantes.
 * Feeds com artigos salvos ficam: apagar o feed apagaria os salvos em cascata.
 */
/** Artigos publicados antes disto são removidos pela retenção (e não são mais ingeridos). */
export async function retentionCutoff() {
  const { retentionDays } = await getAppSettings();
  return new Date(Date.now() - retentionDays * 86400000);
}

export async function applyRetention() {
  const cutoff = await retentionCutoff();
  // O feed de links salvos nunca tem assinante; versões antigas deixavam assiná-lo pela URL interna.
  await db.subscription.deleteMany({ where: { feed: { url: { startsWith: SAVED_LINKS_PREFIX } } } });
  const count = await db.$executeRaw`
    DELETE FROM "article"
    WHERE "publishedAt" < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM "user_article" saved
        WHERE saved."articleId" = "article"."id" AND saved."isSaved" = true
      )
  `;
  await db.feed.deleteMany({
    where: { subscriptions: { none: {} }, articles: { none: { states: { some: { isSaved: true } } } } },
  });
  return count;
}

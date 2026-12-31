import "server-only";
import type { Rule } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { serializeError } from "@/lib/localized-error";
import { INGEST_UNREAD_MAX_AGE_MS } from "@/lib/feeds/unread-age";
import {
  compileRule,
  needsScore,
  parseActions,
  parseConditions,
  toRuleArticle,
  WEBHOOK_FORMATS,
  type RuleAction,
  type RuleTest,
  type WebhookFormat,
} from "./engine";
import { timedRegexTester } from "./timed-regex";
import { sendWebhook } from "./webhook";

/** "ingest": logo após baixar (regras de texto). "classified": após a IA dar nota (regras com nota). */
export type RulePhase = "ingest" | "classified";

/** Notificações só para artigos que acabaram de chegar, e no máximo algumas por regra a cada rodada. */
const NOTIFY_MAX_AGE_MS = 24 * 3600_000;
const NOTIFY_MAX_PER_RUN = 10;

type CompiledRule = {
  rule: Rule;
  actions: RuleAction[];
  test: RuleTest;
  scoreBased: boolean;
};

export function compile(rule: Rule): CompiledRule | null {
  const conditions = parseConditions(rule.conditions);
  const actions = parseActions(rule.actions);
  if (conditions.length === 0 || actions.length === 0) return null;
  return { rule, actions, test: compileRule({ matchAll: rule.matchAll, conditions }, timedRegexTester), scoreBased: needsScore(conditions) };
}

type Subscription = { feedId: string; folderId: string | null };

export function inScope(rule: Pick<Rule, "scope" | "scopeId">, feedId: string, subscription: Subscription | undefined) {
  if (!subscription) return false;
  if (rule.scope === "feed") return rule.scopeId === feedId;
  if (rule.scope === "folder") return rule.scopeId !== null && rule.scopeId === subscription.folderId;
  return true;
}

const WRITE_BATCH = 200;

/**
 * Grava as ações no estado do usuário. Só liga marcadores: uma regra nunca desmarca lido/salvo, nem
 * muda a data de quem já estava lido ou salvo (é ela que ordena os Salvos).
 */
export async function writeActions(userId: string, byArticle: Map<string, Set<RuleAction>>) {
  const now = new Date();
  const entries = [...byArticle];
  for (let i = 0; i < entries.length; i += WRITE_BATCH) {
    const batch = entries.slice(i, i + WRITE_BATCH);
    const states = await db.userArticle.findMany({
      where: { userId, articleId: { in: batch.map(([articleId]) => articleId) } },
      select: { articleId: true, isRead: true, isSaved: true },
    });
    const stateOf = new Map(states.map((s) => [s.articleId, s]));
    const pending = batch.flatMap(([articleId, actions]) => {
      const current = stateOf.get(articleId);
      const data = {
        ...(actions.has("markRead") && !current?.isRead ? { isRead: true, readAt: now } : {}),
        ...(actions.has("save") && !current?.isSaved ? { isSaved: true, savedAt: now } : {}),
        ...(actions.has("highlight") ? { isHighlighted: true } : {}),
      };
      return Object.keys(data).length ? [{ articleId, data }] : [];
    });
    const write = ({ articleId, data }: (typeof pending)[number]) =>
      db.userArticle.upsert({ where: { userId_articleId: { userId, articleId } }, create: { userId, articleId, ...data }, update: data });
    try {
      await db.$transaction(pending.map(write));
    } catch {
      // Um artigo apagado no meio (retenção) desfaz o lote inteiro: grava os outros um a um.
      for (const item of pending) await write(item).catch((error) => console.error(`[rules] article=${item.articleId}`, serializeError(error)));
    }
  }
}

/**
 * Aplica as regras ativas aos artigos recém-chegados.
 * Cada usuário só é afetado nos feeds que assina, e só no próprio estado (UserArticle).
 */
export async function applyRulesToArticles(articleIds: string[], phase: RulePhase, onlyUserId?: string) {
  if (articleIds.length === 0) return;
  const articles = await db.article.findMany({
    where: { id: { in: articleIds } },
    select: { id: true, feedId: true, title: true, url: true, author: true, contentHtml: true, snippet: true, createdAt: true, publishedAt: true, feed: { select: { title: true } } },
  });
  if (articles.length === 0) return;

  const feedIds = [...new Set(articles.map((a) => a.feedId))];
  const rules = await db.rule.findMany({
    where: {
      enabled: true,
      ...(onlyUserId ? { userId: onlyUserId } : {}),
      user: { subscriptions: { some: { feedId: { in: feedIds } } } },
    },
  });
  const compiled = rules.map(compile).filter((r): r is CompiledRule => r !== null && r.scoreBased === (phase === "classified"));
  if (compiled.length === 0) return;

  const userIds = [...new Set(compiled.map((r) => r.rule.userId))];
  const [subscriptions, states] = await Promise.all([
    db.subscription.findMany({ where: { userId: { in: userIds }, feedId: { in: feedIds } }, select: { userId: true, feedId: true, folderId: true } }),
    phase === "classified"
      ? db.userArticle.findMany({ where: { userId: { in: userIds }, articleId: { in: articleIds } }, select: { userId: true, articleId: true, priorityScore: true } })
      : Promise.resolve([]),
  ]);
  const subOf = new Map(subscriptions.map((s) => [`${s.userId}:${s.feedId}`, s]));
  const scoreOf = new Map(states.map((s) => [`${s.userId}:${s.articleId}`, s.priorityScore]));

  // Webhooks em paralelo no fim (cada um tem timeout próprio): em série seguravam o refresh.
  const notifications: Promise<void>[] = [];
  for (const userId of userIds) {
    const userRules = compiled.filter((r) => r.rule.userId === userId);
    const byArticle = new Map<string, Set<RuleAction>>();
    const hitsOf = new Map<string, number>();
    for (const entry of userRules) {
      let hits = 0;
      let notified = 0;
      const inRule = articles
        .filter((article) => inScope(entry.rule, article.feedId, subOf.get(`${userId}:${article.feedId}`)))
        .map((article) => ({ article, candidate: toRuleArticle({ ...article, score: scoreOf.get(`${userId}:${article.id}`) ?? null }) }));
      entry.test.prepare(inRule.map(({ candidate }) => candidate));
      for (const { article, candidate } of inRule) {
        if (!entry.test(candidate)) continue;
        hits++;
        const set = byArticle.get(article.id) ?? new Set<RuleAction>();
        entry.actions.forEach((a) => set.add(a));
        byArticle.set(article.id, set);

        const fresh =
          Date.now() - article.createdAt.getTime() < NOTIFY_MAX_AGE_MS &&
          Date.now() - article.publishedAt.getTime() < INGEST_UNREAD_MAX_AGE_MS;
        if (entry.actions.includes("notify") && fresh && notified < NOTIFY_MAX_PER_RUN) {
          notified++;
          notifications.push(notify(entry.rule, { id: article.id, title: article.title, url: article.url, feed: article.feed.title, score: candidate.score }));
        }
      }
      if (hits > 0) hitsOf.set(entry.rule.id, hits);
    }
    // O problema de um usuário não impede as regras dos seguintes.
    try {
      if (byArticle.size > 0) await writeActions(userId, byArticle);
      // updateMany: a regra pode ter sido apagada durante a rodada, e isso não é erro.
      for (const [id, hits] of hitsOf) await db.rule.updateMany({ where: { id }, data: { hitCount: { increment: hits }, lastHitAt: new Date() } });
    } catch (error) {
      console.error(`[rules] user=${userId}`, serializeError(error));
    }
  }
  await Promise.all(notifications);
}

async function notify(rule: Rule, article: { id: string; title: string; url: string | null; feed: string; score: number | null }) {
  const format = (WEBHOOK_FORMATS as readonly string[]).includes(rule.webhookFormat ?? "") ? (rule.webhookFormat as WebhookFormat) : "json";
  if (!rule.webhookEncrypted) return;
  try {
    await sendWebhook(decrypt(rule.webhookEncrypted), format, { rule: rule.name, article });
  } catch (error) {
    console.error(`[rules:notify] rule=${rule.id}`, serializeError(error));
  }
}

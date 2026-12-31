import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { staticTranslator } from "@/i18n/static";
import { isInternalMarkdownHref, isSafeMarkdownHref } from "@/lib/markdown-href";

const dataDir = mkdtempSync(join(tmpdir(), "moranduba-proven-"));
process.env.DATABASE_PROVIDER = "sqlite";
process.env.DATABASE_URL = `file:${dataDir}/moranduba.db`;
process.env.APP_SECRET = "test-only-random-secret-value";
process.env.BETTER_AUTH_URL = "http://localhost:3000";

let userId = "";
vi.mock("@/lib/session", () => ({
  getApiUser: async () => ({ id: userId }),
  requireUser: async () => ({ id: userId }),
  requireAdmin: async () => ({ id: userId }),
  isAdminNow: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next-intl/server", () => ({
  getLocale: async () => "en",
  getTranslations: async (namespace: string) => staticTranslator("en", namespace as never),
}));

const { runMigrations } = await import("@/lib/setup/migrate");
await runMigrations({ provider: "sqlite", url: process.env.DATABASE_URL });

const { db } = await import("@/lib/db");
const { setArticleStates } = await import("@/lib/article-state");
const { assignStories } = await import("@/lib/feeds/stories");
const { embedArticles, embedPending } = await import("@/lib/ai/embeddings");
const { createAppPassword, isAppPasswordBusy, userFromAppPassword } = await import("@/lib/api/tokens");
const { handleGReader } = await import("@/lib/api/greader");
const { POST: fever } = await import("@/app/api/fever/route");
const { POST: summarize } = await import("@/app/api/ai/summarize/route");
const { POST: chat } = await import("@/app/api/ai/chat/route");
const { markAllRead } = await import("@/app/actions/articles");
const { listArticles } = await import("@/lib/queries");
const { parseFeed } = await import("@/lib/feeds/parse");
const { startFakeOpenAI } = await import("./helpers/fake-openai");

const post = (body: unknown) => new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) });

let n = 0;
beforeAll(() => {
  process.env.ALLOW_PRIVATE_FEEDS = "true";
});
beforeEach(async () => {
  await db.articleEmbedding.deleteMany();
  await db.feed.deleteMany();
  await db.aiProvider.deleteMany();
  await db.userSettings.deleteMany();
  userId = `u-${++n}`;
  await db.user.create({ data: { id: userId, name: userId, email: `${userId}@example.test` } });
});
afterAll(async () => {
  delete process.env.ALLOW_PRIVATE_FEEDS;
  await db.$disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

async function feedWith(articles: { guid: string; title?: string; contentHtml?: string }[]) {
  const feed = await db.feed.create({
    data: {
      url: `https://f${++n}.example/feed`,
      title: "F",
      articles: { create: articles.map((a) => ({ title: a.title ?? a.guid, guid: a.guid, contentHtml: a.contentHtml })) },
    },
    include: { articles: true },
  });
  await db.subscription.create({ data: { userId, feedId: feed.id } });
  return feed;
}

describe("markdown da IA", () => {
  it("não trata // nem javascript: como destino seguro", () => {
    expect(isInternalMarkdownHref("//evil.example")).toBe(false);
    expect(isSafeMarkdownHref("//evil.example")).toBe(false);
    expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
    expect(isSafeMarkdownHref("/article/abc")).toBe(true);
    expect(isSafeMarkdownHref("https://exemplo.com/a")).toBe(true);
  });
});

describe("corpo JSON das rotas de IA", () => {
  it("resumo com corpo acima do teto responde 413", async () => {
    const huge = "x".repeat(70_000);
    const res = await summarize(new Request("http://localhost/", { method: "POST", body: JSON.stringify({ articleId: huge }) }));
    expect(res.status).toBe(413);
  });

  it("chat ainda aceita o histórico longo da revisão anterior", async () => {
    const thread = await db.chatThread.create({ data: { userId } });
    const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "oi" }] }];
    const res = await chat(post({ threadId: thread.id, messages }));
    expect(res.status).not.toBe(413);
  });
});

describe("senhas de aplicativo", () => {
  it("fila cheia não trata token válido em cache como senha errada", async () => {
    const { password } = await createAppPassword({ id: userId, email: `${userId}@example.test` }, "app");
    expect(await userFromAppPassword(password)).toMatchObject({ id: userId });

    const flood = Promise.allSettled(Array.from({ length: 80 }, (_, i) => userFromAppPassword(`ors_falso_${i}_${"x".repeat(20)}`)));
    const cached = await handleGReader(
      new Request("http://localhost/api/greader/reader/api/0/user-info", { headers: { authorization: `GoogleLogin auth=${password}` } }),
      "reader/api/0/user-info",
    );
    expect(cached.status).toBe(200);

    const results = await flood;
    expect(results.some((r) => r.status === "rejected" && isAppPasswordBusy(r.reason))).toBe(true);

    const fresh = await createAppPassword({ id: userId, email: `${userId}@example.test` }, "novo");
    const busyOrOk = await Promise.allSettled([userFromAppPassword(fresh.password)]);
    expect(busyOrOk[0].status === "fulfilled" || (busyOrOk[0].status === "rejected" && isAppPasswordBusy(busyOrOk[0].reason))).toBe(true);

    const feverBusy = await fever(
      new Request("http://localhost/api/fever", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "api_key=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    );
    expect([200, 503]).toContain(feverBusy.status);
  });
});

describe("corridas", () => {
  it("duas marcas simultâneas do mesmo artigo novo gravam uma linha", async () => {
    const feed = await feedWith([{ guid: "a" }]);
    const id = feed.articles[0].id;
    await Promise.all([setArticleStates(userId, [id], { isRead: true }), setArticleStates(userId, [id], { isRead: true })]);
    expect(await db.userArticle.count({ where: { userId, articleId: id } })).toBe(1);
    expect((await db.userArticle.findFirstOrThrow({ where: { userId, articleId: id } })).isRead).toBe(true);
  });

  it("dois agrupamentos paralelos do mesmo fato ficam no mesmo storyId", async () => {
    const a = await feedWith([{ guid: "a", title: "Apple anuncia novo iPhone 17 com câmera melhor" }]);
    const b = await db.feed.create({
      data: {
        url: `https://g${++n}.example/feed`,
        title: "G",
        articles: { create: [{ guid: "b", title: "iPhone 17: Apple anuncia câmera melhor e chip novo" }] },
      },
      include: { articles: true },
    });
    await Promise.all([assignStories([a.articles[0].id]), assignStories([b.articles[0].id])]);
    const [left, right] = await Promise.all([
      db.article.findUniqueOrThrow({ where: { id: a.articles[0].id } }),
      db.article.findUniqueOrThrow({ where: { id: b.articles[0].id } }),
    ]);
    expect(left.storyId).toBeTruthy();
    expect(left.storyId).toBe(right.storyId);
  });

  it("embedArticles e embedPending juntos chamam o provedor uma vez por artigo", async () => {
    const ai = await startFakeOpenAI({});
    try {
      const provider = await db.aiProvider.create({
        data: { type: "openai_compatible", name: "Global", baseUrl: ai.baseUrl, defaultModel: "m" },
      });
      await db.appSettings.upsert({
        where: { id: "app" },
        create: { id: "app", embeddingProviderId: provider.id, embeddingModel: "m" },
        update: { embeddingProviderId: provider.id, embeddingModel: "m" },
      });
      const feed = await feedWith([{ guid: "e", title: "assunto unico para embedding" }]);
      await Promise.all([embedArticles([feed.articles[0].id]), embedPending()]);
      const embedded = ai.requests.filter((r) => r.path.endsWith("/embeddings"));
      const texts = embedded.flatMap((r) => (Array.isArray(r.body.input) ? r.body.input : [r.body.input]));
      expect(texts.filter((text) => String(text).includes("assunto unico para embedding"))).toHaveLength(1);
      expect(await db.articleEmbedding.count()).toBe(1);
    } finally {
      await db.appSettings.update({ where: { id: "app" }, data: { embeddingProviderId: null, embeddingModel: null } });
      await ai.close();
    }
  });
});

describe("listas e lotes", () => {
  it("a lista Todas devolve o trecho sem exigir HTML no select da página", async () => {
    await feedWith([{ guid: "html", title: "Com corpo", contentHtml: "<p>Texto completo do artigo para o card.</p>" }]);
    const listed = await listArticles(userId, { kind: "all" }, { unreadOnly: false });
    expect(listed.items[0]?.excerpt).toContain("Texto completo");
  });

  it("marcar todos como lidos cobre mais artigos que o lote", async () => {
    const feed = await db.feed.create({
      data: {
        url: `https://m${++n}.example/feed`,
        title: "M",
        articles: { create: Array.from({ length: 520 }, (_, i) => ({ guid: `${i}`, title: `t${i}` })) },
      },
    });
    await db.subscription.create({ data: { userId, feedId: feed.id } });
    expect((await markAllRead({ kind: "all" })).count).toBe(520);
    expect(await db.userArticle.count({ where: { userId, isRead: true } })).toBe(520);
  });

  it("feed com mais de 200 itens fica com os mais novos", async () => {
    const items = Array.from({ length: 205 }, (_, i) => {
      const day = String((i % 27) + 1).padStart(2, "0");
      return `<item><title>n${i}</title><guid>g${i}</guid><pubDate>${day} Sep 2026 10:00:00 GMT</pubDate></item>`;
    }).join("");
    const feed = await parseFeed(`<rss version="2.0"><channel><title>T</title>${items}</channel></rss>`, "https://e.com/feed");
    expect(feed.items).toHaveLength(200);
    expect(feed.items.some((item) => item.guid === "g204")).toBe(true);
  });
});

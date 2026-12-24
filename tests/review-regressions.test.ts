import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { lookup } from "node:dns/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { staticTranslator } from "@/i18n/static";

const dataDir = mkdtempSync(join(tmpdir(), "moranduba-review-"));
process.env.DATABASE_PROVIDER = "sqlite";
process.env.DATABASE_URL = `file:${dataDir}/moranduba.db`;
process.env.APP_SECRET = "test-only-random-secret-value";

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
const { refreshFeed, subscribe } = await import("@/lib/feeds/refresh");
const { markAllRead } = await import("@/app/actions/articles");
const { renameFolderAction } = await import("@/app/actions/feeds");
const { applyRuleToExistingAction } = await import("@/app/actions/rules");
const { classifyRecentAction, generateDigestAction, testProviderAction } = await import("@/app/actions/ai");
const { saveTtsProviderAction } = await import("@/app/actions/tts");
const { addTagAction } = await import("@/app/actions/tags");
const { GET: offlineArticles } = await import("@/app/api/offline/articles/route");
const { POST: summarize } = await import("@/app/api/ai/summarize/route");
const { POST: translate } = await import("@/app/api/ai/translate/route");
const { POST: chat } = await import("@/app/api/ai/chat/route");
const { POST: speech } = await import("@/app/api/ai/speech/route");
const { encrypt } = await import("@/lib/crypto");
const { classifyPending } = await import("@/lib/ai/classify");
const { startFakeOpenAI } = await import("./helpers/fake-openai");

const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const post = (body: unknown) => new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) });

let n = 0;
beforeAll(() => {
  process.env.ALLOW_PRIVATE_FEEDS = "true";
});
beforeEach(async () => {
  // Um usuário novo por teste: a cota de IA fica em memória, por usuário.
  userId = `user-${++n}`;
  await db.feed.deleteMany();
  await db.aiProvider.deleteMany();
  await db.ttsProvider.deleteMany();
  await db.userSettings.deleteMany();
  await db.user.create({ data: { id: userId, name: userId, email: `${userId}@example.test` } });
});
afterAll(async () => {
  delete process.env.ALLOW_PRIVATE_FEEDS;
  await db.$disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

async function feedWith(articles: { guid: string; publishedAt?: Date; contentHtml?: string }[], folderId?: string) {
  const feed = await db.feed.create({
    data: { url: `https://f${++n}.example/feed`, title: "F", articles: { create: articles.map((a) => ({ title: a.guid, ...a })) } },
    include: { articles: true },
  });
  await db.subscription.create({ data: { userId, feedId: feed.id, folderId } });
  return feed;
}

async function sharedProvider(baseUrl: string) {
  return db.aiProvider.create({ data: { type: "openai_compatible", name: "Global", baseUrl, defaultModel: "m" } });
}

describe("lido e não lido", () => {
  it("marcar tudo como lido inclui artigos com data adiantada", async () => {
    await feedWith([{ guid: "futuro", publishedAt: new Date(Date.now() + 5 * HOUR) }, { guid: "agora" }]);
    expect((await markAllRead({ kind: "all" })).count).toBe(2);
  });

  it("assinar de novo um feed já assinado (reimportar OPML) preserva os não lidos", async () => {
    const feed = await feedWith([{ guid: "3 dias", publishedAt: ago(72 * HOUR) }]);
    await subscribe(userId, feed.url);
    expect(await db.userArticle.count({ where: { userId, isRead: true } })).toBe(0);
  });

  it("itens marcados automaticamente ao assinar não viram 'lidos recentemente' no offline", async () => {
    const feed = await db.feed.create({ data: { url: "https://velho.example/feed", title: "V", articles: { create: [{ guid: "a", title: "a", publishedAt: ago(72 * HOUR) }] } } });
    await subscribe(userId, feed.url);
    expect(await db.userArticle.count({ where: { userId, isRead: true } })).toBe(1);
    expect((await (await offlineArticles(new Request("http://localhost/"))).json()).articles).toEqual([]);
  });
});

describe("artigo republicado", () => {
  it("mantém a capa já encontrada quando o feed não traz imagem", async () => {
    let body = "um";
    const server = createServer((_req, res) => {
      res.end(`<rss version="2.0"><channel><title>T</title><item><guid isPermaLink="false">1</guid><title>x</title><description>${body}</description></item></channel></rss>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const feed = await db.feed.create({ data: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, title: "F" } });
      await refreshFeed(feed.id);
      await db.article.updateMany({ where: { feedId: feed.id }, data: { imageUrl: "https://cdn.example/capa.jpg" } });
      body = "dois";
      await refreshFeed(feed.id);
      const article = await db.article.findFirstOrThrow({ where: { feedId: feed.id } });
      expect(article.snippet).toBe("dois");
      expect(article.imageUrl).toBe("https://cdn.example/capa.jpg");
    } finally {
      server.close();
    }
  });
});

describe("pastas, regras e tags", () => {
  it("renomear para um nome já usado devolve a mensagem traduzida", async () => {
    await db.folder.create({ data: { userId, name: "A" } });
    const b = await db.folder.create({ data: { userId, name: "B" } });
    expect(await renameFolderAction(b.id, "A")).toEqual({ ok: false, error: "A folder with that name already exists." });
  });

  it("regra de pasta alcança os artigos dela mesmo com outro feed mais movimentado", async () => {
    const folder = await db.folder.create({ data: { userId, name: "Pasta" } });
    await feedWith([{ guid: "alvo", publishedAt: ago(48 * HOUR) }], folder.id);
    const noisy = await feedWith([]);
    await db.article.createMany({ data: Array.from({ length: 5000 }, (_, i) => ({ feedId: noisy.id, guid: `${i}`, title: "ruído" })) });
    const rule = await db.rule.create({
      data: {
        userId, name: "r", scope: "folder", scopeId: folder.id,
        conditions: JSON.stringify([{ field: "title", op: "contains", value: "alvo" }]), actions: JSON.stringify(["save"]),
      },
    });
    expect(await applyRuleToExistingAction(rule.id)).toEqual({ ok: true, count: 1 });
  }, 30_000);

  it("adicionar outra tag não muda a data em que o artigo foi salvo", async () => {
    const feed = await feedWith([{ guid: "a" }]);
    const savedAt = ago(100 * HOUR);
    await db.userArticle.create({ data: { userId, articleId: feed.articles[0].id, isSaved: true, savedAt } });
    await addTagAction(feed.articles[0].id, "x");
    expect((await db.userArticle.findFirstOrThrow({ where: { userId } })).savedAt).toEqual(savedAt);
  });
});

describe("IA", () => {
  it("texto cortado no limite de tokens não vai para o cache", async () => {
    const ai = await startFakeOpenAI({ answer: () => "<p>metade", finishReason: "length" });
    try {
      await sharedProvider(ai.baseUrl);
      const feed = await feedWith([{ guid: "a", contentHtml: "<p>texto</p>" }]);
      await (await translate(post({ articleId: feed.articles[0].id }))).text();
      await (await summarize(post({ articleId: feed.articles[0].id }))).text();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await db.articleSummary.count()).toBe(0);
    } finally {
      await ai.close();
    }
  });

  it("resumo em cache não gasta a cota da chave compartilhada", async () => {
    const provider = await sharedProvider("http://127.0.0.1:9/v1");
    const feed = await feedWith([{ guid: "a", contentHtml: "<p>texto</p>" }]);
    await db.articleSummary.create({ data: { articleId: feed.articles[0].id, providerId: provider.id, model: "m", language: "pt-BR", kind: "summary-v2", content: "pronto" } });
    const statuses = [];
    for (let i = 0; i < 35; i++) statuses.push((await summarize(post({ articleId: feed.articles[0].id }))).status);
    expect(new Set(statuses)).toEqual(new Set([200]));
  });

  it.each([["vazio", "", "length"], ["filtrado", "## Tema", "content_filter"]])("digest %s não é gravado como o do dia", async (_name, text, finishReason) => {
    const ai = await startFakeOpenAI({ answer: () => text, finishReason });
    try {
      await sharedProvider(ai.baseUrl);
      await feedWith([{ guid: "a" }]);
      const result = await generateDigestAction();
      expect(await db.digest.count({ where: { userId } })).toBe(0);
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
    } finally {
      await ai.close();
    }
  });

  it("gerar digest respeita a cota da chave compartilhada", async () => {
    const ai = await startFakeOpenAI({ answer: () => "ok" });
    try {
      await sharedProvider(ai.baseUrl);
      await feedWith([{ guid: "a" }]);
      for (let i = 0; i < 35; i++) await generateDigestAction();
      expect(ai.requests.length).toBeLessThanOrEqual(30);
    } finally {
      await ai.close();
    }
  });

  it("chat não busca no servidor a URL de um anexo enviado pelo cliente", async () => {
    let hits = 0;
    const internal = createServer((_req, res) => {
      hits++;
      res.end("segredo");
    });
    // Um nome que resolve para endereço interno: o SDK só barra IPs literais e "localhost".
    const { address } = await lookup(hostname(), 4);
    await new Promise<void>((resolve) => internal.listen(0, address, resolve));
    const ai = await startFakeOpenAI({ answer: () => "ok" });
    try {
      await sharedProvider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const url = `http://${hostname()}:${(internal.address() as AddressInfo).port}/`;
      const file = { type: "file", mediaType: "text/plain", url };
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "oi" }, file] },
        { id: "m2", role: "assistant", parts: [{ type: "text", text: "a" }, { type: "steering-message", id: "s", parts: [file] }] },
        { id: "m3", role: "user", parts: [{ type: "text", text: "e agora?" }] },
      ];
      await (await chat(post({ threadId: thread.id, messages }))).text();
      expect(ai.requests.length).toBeGreaterThan(0);
      expect(hits).toBe(0);
      expect(JSON.stringify(ai.requests)).not.toContain("segredo");
    } finally {
      internal.close();
      await ai.close();
    }
  });

  it("conversa longa continua respondendo: descarta as mensagens mais antigas", async () => {
    const ai = await startFakeOpenAI({ answer: () => "ok" });
    try {
      await sharedProvider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const messages = Array.from({ length: 601 }, (_, i) => ({ id: `long-${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: `${i}:${"x".repeat(8000)}` }] }));
      const res = await chat(post({ threadId: thread.id, messages }));
      expect(res.status).toBe(200);
      await res.text();
      const sent = ai.requests.at(-1)!.body.messages as { role: string }[];
      expect(sent.filter((m) => m.role !== "system")[0].role).toBe("user");
      expect(JSON.stringify(sent.at(-1))).toContain("600:");
    } finally {
      await ai.close();
    }
  });

  it("classificação que falha não é repetida a cada minuto", async () => {
    const ai = await startFakeOpenAI({ answer: () => "isto não é JSON" });
    try {
      const provider = await sharedProvider(ai.baseUrl);
      await db.userSettings.create({ data: { userId, classifyEnabled: true, interests: "x", aiProviderId: provider.id } });
      await feedWith([{ guid: "a" }]);
      await classifyPending();
      const first = ai.requests.length;
      expect(first).toBeGreaterThan(0);
      for (let i = 0; i < 4; i++) await classifyPending();
      expect(ai.requests.length).toBe(first);
    } finally {
      await ai.close();
    }
  });

  it("um usuário sem provedor não impede a classificação dos outros", async () => {
    const ai = await startFakeOpenAI({
      answer: (body) => JSON.stringify({ items: [{ id: /id: (\S+)/.exec(JSON.stringify(body.messages).replaceAll("\\n", "\n"))![1], score: 80, reason: "r" }] }),
    });
    try {
      const feed = await feedWith([{ guid: "a" }]);
      await db.userSettings.create({ data: { userId, classifyEnabled: true, interests: "x" } });
      const other = `${userId}-b`;
      await db.user.create({ data: { id: other, name: other, email: `${other}@example.test` } });
      await db.subscription.create({ data: { userId: other, feedId: feed.id } });
      await db.aiProvider.create({ data: { userId: null, type: "openai_compatible", name: "Outro", baseUrl: ai.baseUrl, defaultModel: "m", enabled: true, id: `p-${other}` } });
      // O provedor existe, mas o primeiro usuário aponta para um sem modelo.
      const broken = await db.aiProvider.create({ data: { userId, type: "openai_compatible", name: "Sem modelo", baseUrl: ai.baseUrl } });
      await db.userSettings.update({ where: { userId }, data: { aiProviderId: broken.id } });
      await db.userSettings.create({ data: { userId: other, classifyEnabled: true, interests: "x" } });
      await classifyPending().catch(() => {});
      expect(await db.userArticle.count({ where: { userId: other, priorityScore: 80 } })).toBe(1);
    } finally {
      await ai.close();
    }
  });

  it("classificar os recentes respeita a cota", async () => {
    const ai = await startFakeOpenAI({ answer: () => "isto não é JSON" });
    try {
      await sharedProvider(ai.baseUrl);
      await db.userSettings.create({ data: { userId, classifyEnabled: true, interests: "x" } });
      await feedWith([{ guid: "a" }]);
      for (let i = 0; i < 35; i++) await classifyRecentAction();
      expect(ai.requests.length).toBeLessThanOrEqual(30);
    } finally {
      await ai.close();
    }
  });

  it("testar um provedor global respeita a cota", async () => {
    const ai = await startFakeOpenAI({ answer: () => "ok" });
    try {
      const provider = await sharedProvider(ai.baseUrl);
      for (let i = 0; i < 35; i++) await testProviderAction(provider.id);
      expect(ai.requests.length).toBeLessThanOrEqual(30);
    } finally {
      await ai.close();
    }
  });

  it("copiar a chave global para um TTS pessoal não tira a cota", async () => {
    const source = await db.aiProvider.create({ data: { type: "openai_compatible", name: "Global", baseUrl: "http://127.0.0.1:9/v1", apiKeyEncrypted: encrypt("chave-da-instancia"), defaultModel: "m" } });
    const saved = await saveTtsProviderAction({ sourceAiProviderId: source.id, scope: "user", name: "Meu", baseUrl: "https://api.openai.com/v1", model: "tts-1", voice: "alloy", responseFormat: "mp3", enabled: true });
    expect(saved.ok).toBe(true);
    const feed = await feedWith([{ guid: "a", contentHtml: "<p>texto</p>" }]);
    const statuses = [];
    for (let i = 0; i < 35; i++) statuses.push((await speech(post({ articleId: feed.articles[0].id }))).status);
    expect(statuses.at(-1)).toBe(429);
  });
});

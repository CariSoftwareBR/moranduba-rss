import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { staticTranslator } from "@/i18n/static";

// Banco SQLite real (migrations aplicadas) para cobrir regras que dependem do schema, como cascatas.
const dataDir = mkdtempSync(join(tmpdir(), "moranduba-test-"));
process.env.DATABASE_PROVIDER = "sqlite";
process.env.DATABASE_URL = `file:${dataDir}/moranduba.db`;
process.env.APP_SECRET = "test-only-random-secret-value";

let currentUser = { id: "", role: "user" };

vi.mock("@/lib/session", () => ({
  getApiUser: async () => (currentUser.id ? currentUser : null),
  requireUser: async () => currentUser,
  requireAdmin: async () => {
    if (currentUser.role !== "admin") throw new Error("not admin");
    return currentUser;
  },
  isAdminNow: async () => currentUser.role === "admin",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next-intl/server", () => ({
  getLocale: async () => "en",
  getTranslations: async (namespace: string) => staticTranslator("en", namespace as never),
}));

const { runMigrations } = await import("@/lib/setup/migrate");
await runMigrations({ provider: "sqlite", url: process.env.DATABASE_URL });

const { db } = await import("@/lib/db");
const { applyRetention, ingestItems, markStaleUnread, subscribe } = await import("@/lib/feeds/refresh");
const { encrypt } = await import("@/lib/crypto");
const { markAllRead } = await import("@/app/actions/articles");
const { saveProviderAction, setSystemDefaultAction } = await import("@/app/actions/ai");
const { saveTtsProviderAction } = await import("@/app/actions/tts");
const { unsubscribeAction, updateSubscriptionAction } = await import("@/app/actions/feeds");
const { applyRuleToExistingAction, deleteRuleAction, previewRuleAction, saveRuleAction } = await import("@/app/actions/rules");
const { applyRulesToArticles } = await import("@/lib/rules/apply");
const { GET: offlineArticles } = await import("@/app/api/offline/articles/route");
const { assignStories } = await import("@/lib/feeds/stories");
const { setRead } = await import("@/app/actions/articles");
const { getArticle, listArticles } = await import("@/lib/queries");
const { saveLinkAction } = await import("@/app/actions/links");
const { refreshDueFeeds } = await import("@/lib/feeds/refresh");
const { getFeedHealth } = await import("@/lib/feeds/health");
const { POST: askArticle } = await import("@/app/api/ai/ask/route");
const { POST: summarizeArticle } = await import("@/app/api/ai/summarize/route");
const { POST: translateArticle } = await import("@/app/api/ai/translate/route");
const { startFakeOpenAI } = await import("./helpers/fake-openai");
const { addTagAction, deleteTagAction, removeTagAction, renameTagAction } = await import("@/app/actions/tags");
const { listTags } = await import("@/lib/tags");
const { setEmbeddingConfigAction, testEmbeddingAction } = await import("@/app/actions/embeddings");
const { embedPending } = await import("@/lib/ai/embeddings");

const OLD = new Date(Date.now() - 400 * 86400000);

async function createUser(id: string, role = "user") {
  return db.user.create({ data: { id, name: id, email: `${id}@example.test`, role } });
}

async function createFeed(url: string, articles: { guid: string; publishedAt?: Date }[]) {
  return db.feed.create({
    data: {
      url,
      title: url,
      articles: { create: articles.map((a) => ({ guid: a.guid, title: a.guid, publishedAt: a.publishedAt ?? new Date() })) },
    },
    include: { articles: true },
  });
}

beforeAll(async () => {
  await createUser("alice", "admin");
  await createUser("bob");
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.feed.deleteMany();
  await db.aiProvider.deleteMany();
  await db.ttsProvider.deleteMany();
  await db.appSettings.deleteMany();
  await db.rule.deleteMany();
  currentUser = { id: "alice", role: "admin" };
});

describe("applyRetention", () => {
  it("keeps saved articles (and their feed) after the last subscriber leaves", async () => {
    const feed = await createFeed("https://saved.example/feed", [
      { guid: "kept", publishedAt: OLD },
      { guid: "dropped", publishedAt: OLD },
    ]);
    const kept = feed.articles.find((a) => a.guid === "kept")!;
    await db.userArticle.create({ data: { userId: "bob", articleId: kept.id, isSaved: true, savedAt: new Date() } });

    await applyRetention();

    expect(await db.feed.count({ where: { id: feed.id } })).toBe(1);
    expect((await db.article.findMany({ where: { feedId: feed.id } })).map((a) => a.guid)).toEqual(["kept"]);
  });

  it("removes feeds without subscribers or saved articles", async () => {
    const orphan = await createFeed("https://orphan.example/feed", [{ guid: "recent" }]);
    const followed = await createFeed("https://followed.example/feed", [{ guid: "recent" }]);
    await db.subscription.create({ data: { userId: "bob", feedId: followed.id } });

    await applyRetention();

    expect(await db.feed.count({ where: { id: orphan.id } })).toBe(0);
    expect(await db.feed.count({ where: { id: followed.id } })).toBe(1);
  });
});

describe("markAllRead", () => {
  it("marks new and existing unread states in the feed scope", async () => {
    const feed = await createFeed("https://read.example/feed", [{ guid: "a" }, { guid: "b" }, { guid: "c" }]);
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    const [a] = feed.articles;
    await db.userArticle.create({ data: { userId: "alice", articleId: a.id, isSaved: true } });

    const result = await markAllRead({ kind: "feed", feedId: feed.id });

    expect(result.count).toBe(3);
    const states = await db.userArticle.findMany({ where: { userId: "alice" } });
    expect(states).toHaveLength(3);
    expect(states.every((s) => s.isRead && s.readAt)).toBe(true);
    expect(states.find((s) => s.articleId === a.id)?.isSaved).toBe(true);
  });
});

describe("authorization", () => {
  it("does not let a user change or remove someone else's subscription", async () => {
    const feed = await createFeed("https://owned.example/feed", []);
    const sub = await db.subscription.create({ data: { userId: "bob", feedId: feed.id } });

    currentUser = { id: "alice", role: "admin" };
    await updateSubscriptionAction(sub.id, { customTitle: "hijacked" });
    await unsubscribeAction(sub.id);

    expect(await db.subscription.findUnique({ where: { id: sub.id } })).toMatchObject({ customTitle: null });
  });

  it("refuses to promote another user's AI provider to system default", async () => {
    const foreign = await db.aiProvider.create({
      data: { userId: "bob", type: "openai", name: "bob", apiKeyEncrypted: encrypt("sk-bob"), defaultModel: "m" },
    });
    const own = await db.aiProvider.create({ data: { userId: "alice", type: "openai", name: "alice", defaultModel: "m" } });

    expect((await setSystemDefaultAction(foreign.id, "m")).ok).toBe(false);
    expect((await db.aiProvider.findUniqueOrThrow({ where: { id: foreign.id } })).userId).toBe("bob");

    expect((await setSystemDefaultAction(own.id, "m")).ok).toBe(true);
    expect((await db.aiProvider.findUniqueOrThrow({ where: { id: own.id } })).userId).toBeNull();
  });

  it("drops the stored AI key when the destination changes", async () => {
    currentUser = { id: "bob", role: "user" };
    const provider = await db.aiProvider.create({
      data: { userId: "bob", type: "openai_compatible", name: "p", baseUrl: "https://a.example/v1", apiKeyEncrypted: encrypt("k") },
    });
    const base = { id: provider.id, scope: "user" as const, type: "openai_compatible" as const, name: "p" };

    await saveProviderAction({ ...base, baseUrl: "https://a.example/v1" });
    expect((await db.aiProvider.findUniqueOrThrow({ where: { id: provider.id } })).apiKeyEncrypted).not.toBeNull();

    await saveProviderAction({ ...base, baseUrl: "https://attacker.example/v1" });
    expect((await db.aiProvider.findUniqueOrThrow({ where: { id: provider.id } })).apiKeyEncrypted).toBeNull();
  });

  it("does not let a TTS provider copied from a global key be pointed elsewhere", async () => {
    const global = await db.aiProvider.create({
      data: { userId: null, type: "openai", name: "global", apiKeyEncrypted: encrypt("sk-admin") },
    });
    currentUser = { id: "bob", role: "user" };
    const tts = { scope: "user" as const, name: "tts", baseUrl: "https://api.openai.com/v1", model: "m", voice: "coral", responseFormat: "mp3" as const, enabled: true };
    expect((await saveTtsProviderAction({ ...tts, sourceAiProviderId: global.id })).ok).toBe(true);
    const created = await db.ttsProvider.findFirstOrThrow({ where: { userId: "bob" } });
    expect(created.apiKeyEncrypted).not.toBeNull();

    await saveTtsProviderAction({ ...tts, id: created.id, baseUrl: "https://attacker.example/v1" });
    const updated = await db.ttsProvider.findUniqueOrThrow({ where: { id: created.id } });
    expect(updated.baseUrl).toBe("https://attacker.example/v1");
    expect(updated.apiKeyEncrypted).toBeNull();
  });
});

describe("rules", () => {
  const state = (userId: string, articleId: string) =>
    db.userArticle.findUnique({ where: { userId_articleId: { userId, articleId } } });

  async function rule(userId: string, data: { conditions: unknown; actions: string[]; scope?: string; scopeId?: string | null; name?: string }) {
    return db.rule.create({
      data: {
        userId,
        name: data.name ?? "r",
        scope: data.scope ?? "all",
        scopeId: data.scopeId ?? null,
        conditions: JSON.stringify(data.conditions),
        actions: JSON.stringify(data.actions),
      },
    });
  }

  it("applies text rules only to the owner's state, in feeds they follow", async () => {
    const feed = await createFeed("https://rules.example/feed", [{ guid: "ad" }, { guid: "news" }]);
    await db.article.update({ where: { id: feed.articles[0].id }, data: { title: "Oferta patrocinada" } });
    await db.subscription.createMany({ data: [{ userId: "alice", feedId: feed.id }, { userId: "bob", feedId: feed.id }] });
    const r = await rule("alice", { conditions: [{ field: "title", op: "contains", value: "patrocinad" }], actions: ["markRead", "highlight"] });

    await applyRulesToArticles(feed.articles.map((a) => a.id), "ingest");

    expect(await state("alice", feed.articles[0].id)).toMatchObject({ isRead: true, isHighlighted: true });
    expect(await state("alice", feed.articles[1].id)).toBeNull();
    expect(await state("bob", feed.articles[0].id)).toBeNull();
    expect((await db.rule.findUniqueOrThrow({ where: { id: r.id } })).hitCount).toBe(1);
  });

  it("respects folder scope and waits for the AI score on score rules", async () => {
    const folder = await db.folder.create({ data: { userId: "alice", name: "Tech" } });
    const inFolder = await createFeed("https://tech.example/feed", [{ guid: "t1" }]);
    const outside = await createFeed("https://other.example/feed", [{ guid: "o1" }]);
    await db.subscription.createMany({
      data: [{ userId: "alice", feedId: inFolder.id, folderId: folder.id }, { userId: "alice", feedId: outside.id }],
    });
    await rule("alice", { scope: "folder", scopeId: folder.id, conditions: [{ field: "score", op: "gte", value: "90" }], actions: ["save"] });
    const ids = [inFolder.articles[0].id, outside.articles[0].id];

    await applyRulesToArticles(ids, "ingest");
    expect(await state("alice", ids[0])).toBeNull();

    await db.userArticle.createMany({ data: ids.map((articleId) => ({ userId: "alice", articleId, priorityScore: 95 })) });
    await applyRulesToArticles(ids, "classified", "alice");
    expect(await state("alice", ids[0])).toMatchObject({ isSaved: true });
    expect(await state("alice", ids[1])).toMatchObject({ isSaved: false });
  });

  it("notifies a webhook with the matching article", async () => {
    const received: unknown[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push(JSON.parse(body));
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.ALLOW_PRIVATE_WEBHOOKS = "true";
    try {
      const feed = await createFeed("https://notify.example/feed", [{ guid: "hot" }]);
      await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
      const saved = await saveRuleAction({
        name: "Tudo",
        scope: "all",
        matchAll: true,
        conditions: [{ field: "title", op: "contains", value: "hot" }],
        actions: ["notify"],
        webhookUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
        webhookFormat: "json",
      });
      expect(saved.ok).toBe(true);
      const stored = await db.rule.findFirstOrThrow({ where: { userId: "alice" } });
      expect(stored.webhookEncrypted).not.toContain("127.0.0.1");

      await applyRulesToArticles([feed.articles[0].id], "ingest");
      expect(received).toEqual([expect.objectContaining({ event: "rule.matched", rule: "Tudo", article: expect.objectContaining({ title: "hot" }) })]);
    } finally {
      delete process.env.ALLOW_PRIVATE_WEBHOOKS;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects private webhooks unless explicitly allowed", async () => {
    const res = await saveRuleAction({
      name: "x",
      scope: "all",
      matchAll: true,
      conditions: [{ field: "title", op: "contains", value: "x" }],
      actions: ["notify"],
      webhookUrl: "http://127.0.0.1:9/hook",
      webhookFormat: "json",
    });
    expect(res.ok).toBe(false);
  });

  it("previews and applies to existing articles, without touching other users' rules", async () => {
    const feed = await createFeed("https://existing.example/feed", [{ guid: "a" }, { guid: "b" }]);
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    const draft = { scope: "all" as const, matchAll: true, conditions: [{ field: "title" as const, op: "equals" as const, value: "a" }] };

    const preview = await previewRuleAction(draft);
    expect(preview).toMatchObject({ ok: true, count: 1, total: 2 });
    expect(await db.userArticle.count()).toBe(0);

    const saved = await saveRuleAction({ ...draft, name: "a", actions: ["markRead"] });
    expect(saved.ok).toBe(true);
    const id = saved.ok ? saved.id : "";
    expect(await applyRuleToExistingAction(id)).toMatchObject({ ok: true, count: 1 });
    expect(await state("alice", feed.articles[0].id)).toMatchObject({ isRead: true });

    currentUser = { id: "bob", role: "user" };
    await deleteRuleAction(id);
    expect(await db.rule.count({ where: { id } })).toBe(1);
    expect((await saveRuleAction({ ...draft, id, name: "hijack", actions: ["save"] })).ok).toBe(false);
  });
});

describe("offline articles API", () => {
  it("lists the user's saved and recently read articles once each", async () => {
    const feed = await createFeed("https://offline.example/feed", [{ guid: "saved" }, { guid: "read" }, { guid: "both" }, { guid: "other" }]);
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    const [saved, read, both, other] = feed.articles;
    const now = new Date();
    await db.userArticle.createMany({
      data: [
        { userId: "alice", articleId: saved.id, isSaved: true, savedAt: now },
        { userId: "alice", articleId: read.id, isRead: true, readAt: now },
        { userId: "alice", articleId: both.id, isSaved: true, savedAt: now, isRead: true, readAt: now },
        { userId: "bob", articleId: other.id, isSaved: true, savedAt: now },
      ],
    });

    const res = await offlineArticles(new Request("http://localhost/api/offline/articles"));
    const { articles } = (await res.json()) as { articles: { id: string; saved: boolean }[] };
    expect(articles.map((a) => a.id).sort()).toEqual([saved.id, read.id, both.id].sort());
    expect(articles.find((a) => a.id === both.id)?.saved).toBe(true);

    currentUser = { id: "", role: "user" };
    expect((await offlineArticles(new Request("http://localhost/api/offline/articles"))).status).toBe(401);
  });
});

describe("story grouping", () => {
  it("groups the same event across feeds, reads them together and collapses the list", async () => {
    const now = Date.now();
    const g1 = await createFeed("https://g1.example/feed", [{ guid: "a" }, { guid: "x" }]);
    const folha = await createFeed("https://folha.example/feed", [{ guid: "b" }]);
    const same = await createFeed("https://g1-mirror.example/feed", [{ guid: "c" }]);
    const [a, unrelated] = g1.articles;
    const b = folha.articles[0];
    await db.article.update({ where: { id: a.id }, data: { title: "Banco Central mantém Selic em 10,5% ao ano", publishedAt: new Date(now - 3600_000) } });
    await db.article.update({ where: { id: unrelated.id }, data: { title: "Chuva forte alaga ruas de São Paulo", publishedAt: new Date(now - 3600_000) } });
    await db.article.update({ where: { id: b.id }, data: { title: "Selic: Banco Central mantém taxa em 10,5%", publishedAt: new Date(now) } });
    // Mesmo título, mas publicado 5 dias depois: fora da janela.
    await db.article.update({ where: { id: same.articles[0].id }, data: { title: "Banco Central mantém Selic em 10,5% ao ano", publishedAt: new Date(now + 5 * 86400000) } });
    await db.subscription.createMany({ data: [g1, folha, same].map((f) => ({ userId: "alice", feedId: f.id })) });

    await assignStories([a.id, unrelated.id]);
    await assignStories([b.id]);
    await assignStories([same.articles[0].id]);
    const byId = new Map((await db.article.findMany({ select: { id: true, storyId: true } })).map((r) => [r.id, r.storyId]));
    const storyId = byId.get(a.id)!;
    expect(storyId).toBeTruthy();
    expect(byId.get(b.id)).toBe(storyId);
    expect(byId.get(unrelated.id)).toBeNull();
    expect(byId.get(same.articles[0].id)).toBeNull();

    const listed = await listArticles("alice", { kind: "all" }, { unreadOnly: true });
    const lead = listed.items.find((i) => i.storyId === storyId)!;
    expect(listed.items.filter((i) => i.storyId === storyId)).toHaveLength(1);
    expect(lead.related).toHaveLength(1);

    await setRead(b.id, true);
    expect(await db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: a.id } } })).toMatchObject({ isRead: true });

    await db.userSettings.update({ where: { userId: "alice" }, data: { groupStories: false } });
    const flat = await listArticles("alice", { kind: "all" }, { unreadOnly: false });
    expect(flat.items.filter((i) => i.storyId === storyId)).toHaveLength(2);
  });
});

describe("save any link", () => {
  it("extracts a page into Saved, reuses articles the user already has and keeps it out of refreshes", async () => {
    const html = `<!doctype html><html><head><title>Guia completo | Blog</title>
      <meta property="og:image" content="/capa.png"><meta name="author" content="Ana"></head>
      <body><article><h1>Guia completo</h1>${"<p>Um parágrafo longo o bastante para o modo leitura considerar este texto o conteúdo principal da página. </p>".repeat(8)}</article></body></html>`;
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.ALLOW_PRIVATE_FEEDS = "true";
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/guia#comentarios`;
      const res = await saveLinkAction(url);
      expect(res).toMatchObject({ ok: true, existed: false });
      const id = res.ok ? res.articleId : "";
      const article = await getArticle("alice", id);
      expect(article).toMatchObject({ title: expect.stringMatching(/^Guia completo/), state: { isSaved: true } });
      expect(article?.imageUrl).toMatch(/\/capa\.png$/);
      expect(article?.contentHtml).toContain("modo leitura");

      // Salvar de novo não duplica.
      expect(await saveLinkAction(url)).toMatchObject({ ok: true, existed: true, articleId: id });
      const saved = await listArticles("alice", { kind: "saved" });
      expect(saved.items.map((i) => i.id)).toContain(id);

      // O feed virtual não tem assinatura: o agendador não tenta baixá-lo.
      const virtual = await db.feed.findFirstOrThrow({ where: { url: "urn:openrss:saved-links:alice" } });
      await db.feed.update({ where: { id: virtual.id }, data: { nextFetchAt: new Date(0) } });
      await refreshDueFeeds();
      expect((await db.feed.findUniqueOrThrow({ where: { id: virtual.id } })).errorCount).toBe(0);
    } finally {
      delete process.env.ALLOW_PRIVATE_FEEDS;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("marks an article from a subscribed feed as saved instead of downloading it again", async () => {
    const feed = await createFeed("https://known.example/feed", [{ guid: "k" }]);
    await db.article.update({ where: { id: feed.articles[0].id }, data: { url: "https://known.example/post" } });
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    expect(await saveLinkAction("https://known.example/post")).toMatchObject({ ok: true, existed: true, articleId: feed.articles[0].id });
    expect((await saveLinkAction("ftp://x")).ok).toBe(false);
  });
});

describe("subscribe backlog", () => {
  const parsedItem = (guid: string, publishedAt: Date, hasPublishDate = true) => ({
    guid,
    url: null,
    title: guid,
    author: null,
    contentHtml: null,
    snippet: null,
    imageUrl: null,
    publishedAt,
    hasPublishDate,
    contentHash: null,
  });

  it("marks historical and undated items read, keeps yesterday unread", async () => {
    const sub = await subscribe("alice", "https://news.example/feed", {
      parsed: {
        title: "News",
        siteUrl: "https://news.example",
        description: null,
        iconUrl: null,
        known: [],
        changed: [],
        hashBackfill: [],
        items: [
          parsedItem("old", new Date(Date.now() - 14 * 86400000)),
          parsedItem("fresh", new Date(Date.now() - 3600_000)),
          parsedItem("undated", new Date(), false),
        ],
      },
    });
    const articles = Object.fromEntries((await db.article.findMany({ where: { feedId: sub.feedId } })).map((a) => [a.guid, a]));
    const state = async (guid: string) =>
      db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: articles[guid].id } } });

    expect((await state("old"))?.isRead).toBe(true);
    expect((await state("undated"))?.isRead).toBe(true);
    expect(await state("fresh")).toBeNull();
  });

  it("marks existing old articles read when a second user subscribes", async () => {
    const feed = await createFeed("https://shared.example/feed", [
      { guid: "old", publishedAt: new Date(Date.now() - 10 * 86400000) },
      { guid: "fresh", publishedAt: new Date() },
    ]);
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    await subscribe("bob", "https://shared.example/feed");
    const old = feed.articles.find((a) => a.guid === "old")!;
    const fresh = feed.articles.find((a) => a.guid === "fresh")!;
    expect((await db.userArticle.findUnique({ where: { userId_articleId: { userId: "bob", articleId: old.id } } }))?.isRead).toBe(true);
    expect(await db.userArticle.findUnique({ where: { userId_articleId: { userId: "bob", articleId: fresh.id } } })).toBeNull();
  });
});

describe("ingest dates", () => {
  it("corrects a fallback date when the feed later has the real one", async () => {
    const feed = await createFeed("https://fixdate.example/feed", []);
    const item = {
      guid: "same",
      url: null,
      title: "A",
      author: null,
      contentHtml: null,
      snippet: null,
      imageUrl: null,
      publishedAt: new Date(),
      hasPublishDate: false,
    };
    const real = new Date(Date.now() - 10 * 86400000);
    await ingestItems(feed.id, [item]);
    await ingestItems(feed.id, [{ ...item, publishedAt: real, hasPublishDate: true }]);
    const row = await db.article.findFirstOrThrow({ where: { feedId: feed.id, guid: "same" } });
    expect(+row.publishedAt).toBe(+real);
  });

  it("skips items older than the retention window so they do not come back as new", async () => {
    const feed = await createFeed("https://retention-ingest.example/feed", []);
    const base = { url: null, title: "A", author: null, contentHtml: null, snippet: null, imageUrl: null, hasPublishDate: true };
    const created = await ingestItems(feed.id, [
      { ...base, guid: "ancient", publishedAt: OLD },
      { ...base, guid: "recent", publishedAt: new Date() },
    ]);
    expect(created).toHaveLength(1);
    expect((await db.article.findMany({ where: { feedId: feed.id } })).map((a) => a.guid)).toEqual(["recent"]);
  });

  it("marks 14-day-old unread articles as read", async () => {
    const feed = await createFeed("https://stale-unread.example/feed", [
      { guid: "old", publishedAt: new Date(Date.now() - 20 * 86400000) },
      { guid: "fresh", publishedAt: new Date() },
    ]);
    await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
    await markStaleUnread(feed.id);
    const old = feed.articles.find((a) => a.guid === "old")!;
    const fresh = feed.articles.find((a) => a.guid === "fresh")!;
    expect((await db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: old.id } } }))?.isRead).toBe(true);
    expect(await db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: fresh.id } } })).toBeNull();
  });
});

describe("feed health", () => {
  it("flags failing, stale, rarely read and noisy feeds", async () => {
    const day = 86400000;
    const now = new Date();
    const healthy = await createFeed("https://healthy.example/feed", [{ guid: "h", publishedAt: new Date(now.getTime() - day) }]);
    const stale = await createFeed("https://stale.example/feed", [{ guid: "s", publishedAt: new Date(now.getTime() - 90 * day) }]);
    const failing = await createFeed("https://failing.example/feed", []);
    await db.feed.update({ where: { id: failing.id }, data: { errorCount: 4, lastError: "HTTP 500" } });
    const ignored = await createFeed(
      "https://ignored.example/feed",
      Array.from({ length: 12 }, (_, i) => ({ guid: `i${i}`, publishedAt: new Date(now.getTime() - (i + 1) * 3600_000) })),
    );
    await db.subscription.createMany({ data: [healthy, stale, failing, ignored].map((f) => ({ userId: "alice", feedId: f.id })) });
    await db.userArticle.create({ data: { userId: "alice", articleId: healthy.articles[0].id, isRead: true } });

    const report = new Map((await getFeedHealth("alice", now)).map((f) => [f.feedId, f]));
    expect(report.get(healthy.id)).toMatchObject({ status: ["ok"], articles30d: 1, read30d: 1, unread: 0 });
    expect(report.get(stale.id)?.status).toEqual(["stale"]);
    expect(report.get(failing.id)?.status).toEqual(["error", "stale"]);
    expect(report.get(ignored.id)).toMatchObject({ status: ["lowRead"], articles30d: 12, unread: 12 });
    // Mais graves primeiro.
    expect((await getFeedHealth("alice", now))[0].feedId).toBe(failing.id);
  });
});

describe("article Q&A", () => {
  it("answers from the article text and refuses articles the user cannot read", async () => {
    const fake = await startFakeOpenAI({
      answer: (body) => {
        const system = JSON.stringify(body.messages[0]);
        return system.includes("Texto secreto do artigo") ? "Resposta baseada no artigo." : "SEM CONTEXTO";
      },
    });
    try {
      await db.aiProvider.create({ data: { userId: null, type: "openai_compatible", name: "fake", baseUrl: fake.baseUrl, defaultModel: "m" } });
      const feed = await createFeed("https://qa.example/feed", [{ guid: "q" }]);
      const article = feed.articles[0];
      await db.article.update({ where: { id: article.id }, data: { contentHtml: "<p>Texto secreto do artigo.</p>" } });
      await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });

      const request = (articleId: string) =>
        new Request("http://localhost/api/ai/ask", {
          method: "POST",
          body: JSON.stringify({ articleId, question: "Do que trata?", history: [{ role: "user", content: "oi" }, { role: "assistant", content: "olá" }] }),
        });
      const res = await askArticle(request(article.id));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("Resposta baseada no artigo.");
      const sent = fake.requests.at(-1)!.body.messages as { role: string }[];
      expect(sent.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);

      const other = await createFeed("https://qa-other.example/feed", [{ guid: "x" }]);
      expect((await askArticle(request(other.articles[0].id))).status).toBe(404);
    } finally {
      await fake.close();
    }
  });
});

describe("stopping an AI answer", () => {
  const routes = [
    { name: "summarize", post: summarizeArticle, cached: 1 },
    { name: "translate", post: translateArticle, cached: 1 },
    { name: "ask", post: askArticle, cached: 0 },
  ];
  it.each(routes)("$name stops the provider and does not cache the partial text", async ({ name, post, cached }) => {
    const fake = await startFakeOpenAI({ answer: () => "palavra ".repeat(25), chunkDelayMs: 20 });
    try {
      await db.aiProvider.create({ data: { userId: null, type: "openai_compatible", name: "slow", baseUrl: fake.baseUrl, defaultModel: "m" } });
      const feed = await createFeed(`https://stop-${name}.example/feed`, [{ guid: "s" }]);
      await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });
      const articleId = feed.articles[0].id;
      const request = (signal?: AbortSignal) =>
        new Request(`http://localhost/api/ai/${name}`, { method: "POST", body: JSON.stringify({ articleId, question: "?" }), signal });

      const controller = new AbortController();
      const res = await post(request(controller.signal));
      // text/plain ficaria retido no Chrome até juntar cerca de 500 bytes.
      expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      const reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      controller.abort();
      await vi.waitFor(() => expect(fake.interrupted()).toBe(1), { timeout: 2000 });
      while (!(await reader.read().catch(() => ({ done: true }))).done);
      expect(await db.articleSummary.count({ where: { articleId } })).toBe(0);

      // Sem interrupção, a resposta inteira chega e é guardada.
      expect((await (await post(request())).text()).trim().split(" ")).toHaveLength(25);
      await vi.waitFor(async () => expect(await db.articleSummary.count({ where: { articleId } })).toBe(cached));
      expect(fake.interrupted()).toBe(1);
    } finally {
      await fake.close();
    }
  });
});

describe("tags", () => {
  it("tags (and saves) articles, filters Saved by tag and keeps tags per user", async () => {
    await db.tag.deleteMany();
    const feed = await createFeed("https://tags.example/feed", [{ guid: "t1" }, { guid: "t2" }]);
    await db.subscription.createMany({ data: [{ userId: "alice", feedId: feed.id }, { userId: "bob", feedId: feed.id }] });
    const [a1, a2] = feed.articles;

    const added = await addTagAction(a1.id, "  receitas ");
    expect(added).toMatchObject({ ok: true, tag: { name: "receitas" } });
    expect(await db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: a1.id } } })).toMatchObject({ isSaved: true });
    await addTagAction(a1.id, "receitas"); // repetir não duplica
    await addTagAction(a2.id, "viagem");

    const byTag = await listArticles("alice", { kind: "saved", tag: "receitas" });
    expect(byTag.items.map((i) => i.id)).toEqual([a1.id]);
    expect(byTag.items[0].tags).toEqual([{ id: expect.any(String), name: "receitas" }]);
    expect(await listTags("alice")).toEqual([
      { id: expect.any(String), name: "receitas", count: 1 },
      { id: expect.any(String), name: "viagem", count: 1 },
    ]);

    // As tags da Alice não aparecem para o Bob.
    currentUser = { id: "bob", role: "user" };
    expect((await listArticles("bob", { kind: "all" }, { unreadOnly: false })).items.every((i) => i.tags.length === 0)).toBe(true);
    const receitas = (await listTags("alice")).find((t) => t.name === "receitas")!;
    await removeTagAction(a1.id, receitas.id);
    await deleteTagAction(receitas.id);
    expect(await db.tag.count({ where: { id: receitas.id } })).toBe(1);

    currentUser = { id: "alice", role: "admin" };
    expect(await renameTagAction(receitas.id, "viagem")).toMatchObject({ ok: false });
    expect(await renameTagAction(receitas.id, "culinária")).toMatchObject({ ok: true });
    await deleteTagAction(receitas.id);
    expect(await db.userArticle.findUnique({ where: { userId_articleId: { userId: "alice", articleId: a1.id } } })).toMatchObject({ isSaved: true });
    expect((await addTagAction("inexistente", "x")).ok).toBe(false);
  });
});

describe("semantic search", () => {
  it("indexes articles and finds them by topic when the words do not match", async () => {
    // Embeddings falsos: eixo 0 = esporte, eixo 1 = economia.
    const topic = (text: string) => {
      const t = text.toLowerCase();
      return [/futebol|gol|campeonato|time/.test(t) ? 1 : 0, /juros|inflação|banco|mercado/.test(t) ? 1 : 0, 0.05];
    };
    const fake = await startFakeOpenAI({ embed: topic });
    try {
      const provider = await db.aiProvider.create({ data: { userId: null, type: "openai_compatible", name: "emb", baseUrl: fake.baseUrl } });
      const embeddingConfig = async () => {
        const row = await db.appSettings.findUnique({ where: { id: "app" } });
        return { embeddingProviderId: row?.embeddingProviderId ?? null, embeddingModel: row?.embeddingModel ?? null };
      };
      const before = await embeddingConfig();
      expect(await testEmbeddingAction({ providerId: provider.id, model: "fake-embed" })).toEqual({ ok: true, dimensions: 3 });
      expect(await embeddingConfig()).toEqual(before);
      const dead = await db.aiProvider.create({ data: { userId: null, type: "openai_compatible", name: "dead", baseUrl: "http://127.0.0.1:9/v1" } });
      expect((await testEmbeddingAction({ providerId: dead.id, model: "missing" })).ok).toBe(false);
      expect(await embeddingConfig()).toEqual(before);
      expect(await setEmbeddingConfigAction({ providerId: provider.id, model: "fake-embed" })).toEqual({ ok: true });

      const feed = await createFeed("https://semantic.example/feed", [{ guid: "sport" }, { guid: "money" }]);
      await db.article.update({ where: { id: feed.articles[0].id }, data: { title: "Time vence a final com gol no último minuto" } });
      await db.article.update({ where: { id: feed.articles[1].id }, data: { title: "Banco central sobe os juros de novo" } });
      await db.subscription.create({ data: { userId: "alice", feedId: feed.id } });

      expect(await embedPending()).toBeGreaterThanOrEqual(2);
      expect(await db.articleEmbedding.count({ where: { modelKey: `${provider.id}:fake-embed` } })).toBeGreaterThanOrEqual(2);

      // "campeonato" não aparece em nenhum título, mas é o mesmo assunto do artigo de esporte.
      const result = await listArticles("alice", { kind: "all" }, { unreadOnly: false, query: "campeonato" });
      expect(result.items.map((i) => i.id)).toEqual([feed.articles[0].id]);
      expect(result.items[0].matchedBySubject).toBe(true);

      // Busca ao digitar: não chama o provedor de embeddings.
      const calls = fake.requests.length;
      expect((await listArticles("alice", { kind: "all" }, { unreadOnly: false, query: "campeonato", semantic: false })).items).toEqual([]);
      expect(fake.requests).toHaveLength(calls);

      // Palavra exata continua vindo primeiro, sem marca de "por assunto".
      const exact = await listArticles("alice", { kind: "all" }, { unreadOnly: false, query: "juros" });
      expect(exact.items[0]).toMatchObject({ id: feed.articles[1].id, matchedBySubject: false });

      expect(await setEmbeddingConfigAction({ providerId: null, model: "" })).toEqual({ ok: true });
      const off = await listArticles("alice", { kind: "all" }, { unreadOnly: false, query: "campeonato" });
      expect(off.items).toEqual([]);
    } finally {
      await fake.close();
    }
  });
});

describe("maintenance", () => {
  it("backs up SQLite only when enabled and keeps the latest three", async () => {
    const { backupSqlite, maintainSqlite } = await import("@/lib/jobs/maintenance");
    const { existsSync, readdirSync } = await import("node:fs");
    process.env.MORANDUBA_DATA_DIR = dataDir;
    delete process.env.MORANDUBA_SQLITE_BACKUP;
    expect(await backupSqlite()).toBeNull();

    process.env.MORANDUBA_SQLITE_BACKUP = "true";
    // Cópias de antes da troca de nome entram no rodízio pela data, não pelo nome do arquivo.
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dataDir, "backups"), { recursive: true });
    for (const day of ["2026-09-24", "2026-10-12"]) writeFileSync(join(dataDir, "backups", `openrss-${day}.db`), "");
    for (const day of ["2026-10-01", "2026-10-08", "2026-10-15", "2026-10-22"]) {
      const file = await backupSqlite(new Date(`${day}T04:15:00Z`));
      expect(file && existsSync(file)).toBe(true);
    }
    expect(readdirSync(join(dataDir, "backups")).sort()).toEqual(["moranduba-2026-10-15.db", "moranduba-2026-10-22.db", "openrss-2026-10-12.db"]);
    await expect(maintainSqlite()).resolves.toBeUndefined();
    delete process.env.MORANDUBA_SQLITE_BACKUP;
    delete process.env.MORANDUBA_DATA_DIR;
  });
});

describe("cursor pagination", () => {
  it("does not skip unread articles when the first page was read meanwhile", async () => {
    const now = Date.now();
    const feed = await createFeed(
      "https://cursor.example/feed",
      Array.from({ length: 45 }, (_, i) => ({ guid: `c${i}`, publishedAt: new Date(now - i * 60_000) })),
    );
    await db.subscription.create({ data: { userId: "bob", feedId: feed.id } });
    const { setArticleStates } = await import("@/lib/article-state");
    const scope = { kind: "feed" as const, feedId: feed.id };

    const first = await listArticles("bob", scope, { unreadOnly: true });
    expect(first.items).toHaveLength(40);
    expect(first.hasMore).toBe(true);
    await setArticleStates("bob", first.items.map((i) => i.id), { isRead: true });

    const second = await listArticles("bob", scope, { unreadOnly: true, cursor: first.nextCursor });
    expect(second.items.map((i) => i.title)).toEqual(["c40", "c41", "c42", "c43", "c44"]);
    expect(second.hasMore).toBe(false);
  });
});

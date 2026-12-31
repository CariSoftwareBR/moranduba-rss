import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { staticTranslator } from "@/i18n/static";

const dataDir = mkdtempSync(join(tmpdir(), "moranduba-deep-"));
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
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void fn() }));
vi.mock("next-intl/server", () => ({
  getLocale: async () => "en",
  getTranslations: async (namespace: string) => staticTranslator("en", namespace as never),
}));
/** Tarefas do agendador, pela expressão cron: os testes as chamam na hora. */
const jobs = new Map<string, () => Promise<void>>();
vi.mock("croner", () => ({
  Cron: class {
    constructor(pattern: string, _opts: unknown, fn: () => Promise<void>) {
      jobs.set(pattern, fn);
    }
  },
}));

const { runMigrations } = await import("@/lib/setup/migrate");
await runMigrations({ provider: "sqlite", url: process.env.DATABASE_URL });

const { db } = await import("@/lib/db");
const { applyRetention, refreshFeed, refreshFeedsNow } = await import("@/lib/feeds/refresh");
const { parseFeed, parseArticleDate } = await import("@/lib/feeds/parse");
const { saveLink } = await import("@/lib/feeds/saved-links");
const { subscribeAction, importOpmlAction } = await import("@/app/actions/feeds");
const { applyRuleToExistingAction } = await import("@/app/actions/rules");
const { applyRulesToArticles, writeActions } = await import("@/lib/rules/apply");
const { compileRule } = await import("@/lib/rules/engine");
const { buildWebhookRequest } = await import("@/lib/rules/webhook");
const { classifyNewArticles, classifyPending } = await import("@/lib/ai/classify");
const { embedPending } = await import("@/lib/ai/embeddings");
const { createPinnedWebFetch } = await import("@/lib/network");
const { requestSpeech } = await import("@/lib/ai/tts");
const { listModelsFor } = await import("@/lib/ai/providers");
const { createAppPassword } = await import("@/lib/api/tokens");
const { handleGReader } = await import("@/lib/api/greader");
const { POST: fever } = await import("@/app/api/fever/route");
const { POST: ask } = await import("@/app/api/ai/ask/route");
const { POST: chat } = await import("@/app/api/ai/chat/route");
const { groupRecentStories } = await import("@/lib/feeds/stories");
const { startScheduler } = await import("@/lib/jobs/scheduler");
const { startFakeOpenAI } = await import("./helpers/fake-openai");

const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const post = (body: unknown, signal?: AbortSignal) => new Request("http://localhost/", { method: "POST", body: JSON.stringify(body), signal });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let n = 0;
async function newUser(id = `u-${++n}`) {
  await db.user.create({ data: { id, name: id, email: `${id}@example.test` } });
  return id;
}
beforeAll(() => {
  process.env.ALLOW_PRIVATE_FEEDS = "true";
});
beforeEach(async () => {
  await db.feed.deleteMany();
  await db.rule.deleteMany();
  await db.aiProvider.deleteMany();
  await db.userSettings.deleteMany();
  await db.jobLock.deleteMany();
  userId = await newUser();
});
afterAll(async () => {
  delete process.env.ALLOW_PRIVATE_FEEDS;
  await db.$disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
const rss = (items: string) => `<rss version="2.0"><channel><title>T</title>${items}</channel></rss>`;
async function feedWith(guids: string[], owner = userId) {
  const feed = await db.feed.create({ data: { url: `https://f${++n}.example/feed`, title: "F", articles: { create: guids.map((guid) => ({ guid, title: guid })) } }, include: { articles: true } });
  await db.subscription.create({ data: { userId: owner, feedId: feed.id } });
  return feed;
}
const rule = (owner: string, value: string, actions = ["save"]) =>
  db.rule.create({ data: { userId: owner, name: "r", conditions: JSON.stringify([{ field: "title", op: "contains", value }]), actions: JSON.stringify(actions) } });
const provider = (baseUrl: string) => db.aiProvider.create({ data: { type: "openai_compatible", name: "Global", baseUrl, defaultModel: "m" } });

describe("segurança", () => {
  describe("links salvos de outra pessoa", () => {
    let secretFeed = "";
    beforeEach(async () => {
      const victim = await newUser();
      secretFeed = `urn:openrss:saved-links:${victim}`;
      await db.feed.create({ data: { url: secretFeed, title: "Links", articles: { create: [{ guid: "segredo", title: "segredo" }] } } });
    });
    const leaked = () => db.article.count({ where: { title: "segredo", feed: { subscriptions: { some: { userId } } } } });

    it("não podem ser assinados pela tela", async () => {
      expect((await subscribeAction(secretFeed, null)).ok).toBe(false);
      expect(await leaked()).toBe(0);
    });
    it("nem por OPML", async () => {
      const form = new FormData();
      form.set("file", new File([`<opml><body><outline xmlUrl="${secretFeed}"/></body></opml>`], "a.opml"));
      await importOpmlAction(form);
      expect(await leaked()).toBe(0);
    });
    it("nem pela API Google Reader", async () => {
      const { password } = await createAppPassword({ id: userId, email: `${userId}@example.test` }, "x");
      await handleGReader(new Request("http://localhost/api/greader/reader/api/0/subscription/edit", { method: "POST", headers: { authorization: `GoogleLogin auth=${password}` }, body: new URLSearchParams({ ac: "subscribe", s: `feed/${secretFeed}` }) }), "reader/api/0/subscription/edit");
      expect(await leaked()).toBe(0);
    });
  });

  it("a limpeza noturna desfaz assinaturas antigas dos links salvos de outra pessoa", async () => {
    const feed = await db.feed.create({ data: { url: "urn:openrss:saved-links:vitima", title: "Links", articles: { create: [{ guid: "a", title: "a" }] } }, include: { articles: true } });
    await db.subscription.create({ data: { userId, feedId: feed.id } });
    await db.userArticle.create({ data: { userId: await newUser(), articleId: feed.articles[0].id, isSaved: true } });
    await applyRetention();
    expect(await db.subscription.count({ where: { feedId: feed.id } })).toBe(0);
    expect(await db.article.count({ where: { feedId: feed.id } })).toBe(1);
  });

  it.each(["fever", "greader"])("API %s recusa corpo gigante de quem não se autenticou", async (api) => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 40) return c.close();
        sent++;
        c.enqueue(chunk);
      },
    });
    const request = new Request("http://localhost/", { method: "POST", body, duplex: "half", headers: { "content-type": "application/x-www-form-urlencoded" } } as RequestInit);
    const res = api === "fever" ? await fever(request) : await handleGReader(request, "accounts/ClientLogin");
    expect(sent).toBeLessThan(10);
    expect(res.status).toBe(413);
  });

  it("notificação não deixa o título do artigo mencionar o canal inteiro", () => {
    const payload = { rule: "R", article: { id: "1", title: "@everyone <!channel> A & B", url: "https://e.com/1", feed: "F", score: null } };
    expect(buildWebhookRequest("https://discord.com/api/webhooks/1/x", "discord", payload).body).toMatchObject({ allowed_mentions: { parse: [] } });
    const slack = (buildWebhookRequest("https://hooks.slack.com/x", "slack", payload).body as { text: string }).text;
    expect(slack).not.toContain("<!channel>");
    expect(slack).toContain("&lt;!channel&gt; A &amp; B");
  });

  it.each(["narração", "lista de modelos", "resposta da IA"])("%s: resposta sem fim do provedor não enche a memória", async (kind) => {
    let sent = 0;
    const chunk = Buffer.alloc(1024 * 1024, 97);
    const server = await serve((_req, res) => {
      res.statusCode = kind === "narração" ? 500 : 200;
      const write = () => {
        while (sent < 160 && !res.destroyed) {
          sent++;
          if (!res.write(chunk)) return void res.once("drain", write);
        }
        res.end();
      };
      write();
    });
    try {
      if (kind === "narração") await requestSpeech({ userId: null, baseUrl: server.url, apiKeyEncrypted: null, model: "m", voice: "v", responseFormat: "mp3" } as never, "oi").catch(() => {});
      else if (kind === "resposta da IA") await createPinnedWebFetch(true)(server.url).then((r) => r.text()).catch(() => {});
      else await listModelsFor("openai_compatible", server.url, undefined, { allowPrivateNetwork: true }).catch(() => {});
      expect(sent).toBeLessThan(120);
    } finally {
      server.close();
    }
  });
});

describe("atualização de feeds", () => {
  it("feed apagado no meio da atualização não descarta os artigos novos dos outros", async () => {
    let doomed = "";
    const server = await serve(async (req, res) => {
      if (req.url === "/some") await db.feed.delete({ where: { id: doomed } });
      else await pause(150);
      res.end(rss(`<item><guid isPermaLink="false">1</guid><title>x</title></item>`));
    });
    try {
      const ok = await db.feed.create({ data: { url: `${server.url}/ok`, title: "F" } });
      doomed = (await db.feed.create({ data: { url: `${server.url}/some`, title: "F" } })).id;
      expect(await refreshFeedsNow([ok.id, doomed])).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it.each([
    ["título RSS com marcação", rss(`<item><guid>a</guid><title><b>Forte</b></title></item><item><guid>b</guid><title>ok</title></item>`)],
    ["descrição RSS com marcação", rss(`<item><guid>a</guid><title>t</title><description><p>oi</p></description></item><item><guid>b</guid><title>ok</title></item>`)],
    ["autor RSS com marcação", rss(`<item><guid>a</guid><title>t</title><author><name>Ana</name></author></item><item><guid>b</guid><title>ok</title></item>`)],
    ["título Atom xhtml", `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>a</id><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Oi</div></title></entry><entry><id>b</id><title>ok</title></entry></feed>`],
    ["título Atom vazio com atributo", `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>a</id><title type="html"/></entry><entry><id>b</id><title>ok</title></entry></feed>`],
    ["data Atom inválida", `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>a</id><title>x</title><published>ontem</published></entry><entry><id>b</id><title>ok</title></entry></feed>`],
    ["link Atom sem atributos", `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>a</id><title>x</title><link>https://e.com/a</link></entry><entry><id>b</id><title>ok</title></entry></feed>`],
  ])("%s não derruba o feed inteiro", async (_name, xml) => {
    const feed = await parseFeed(xml, "https://e.com/feed");
    expect(feed.items.map((i) => i.guid)).toEqual(["a", "b"]);
    for (const item of feed.items) {
      expect(typeof item.title).toBe("string");
      expect(item.title).not.toContain("[object");
      expect(item.author === null || typeof item.author === "string").toBe(true);
    }
  });

  it("falha no meio da gravação não descarta os artigos já gravados", async () => {
    const server = await serve((_req, res) => res.end(rss(`<item><guid isPermaLink="false">bom</guid><title>x</title></item><item><guid isPermaLink="false">ruim</guid><title>y</title></item>`)));
    await db.$executeRawUnsafe(`CREATE TRIGGER falha BEFORE INSERT ON "article" WHEN NEW.guid = 'ruim' BEGIN SELECT RAISE(ABORT, 'disco cheio'); END`);
    try {
      const feed = await db.feed.create({ data: { url: server.url, title: "F" } });
      const result = await refreshFeed(feed.id);
      expect(result.error).toBeTruthy();
      expect(result.newArticleIds).toHaveLength(1);
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER falha");
      server.close();
    }
  });

  it("item sem guid nem link com data no futuro não vira artigo novo a cada busca", async () => {
    const xml = rss(`<item><title>Evento</title><pubDate>${new Date(Date.now() + 30 * 24 * HOUR).toUTCString()}</pubDate></item>`);
    const first = (await parseFeed(xml, "https://e.com/feed")).items[0].guid;
    await pause(5);
    expect((await parseFeed(xml, "https://e.com/feed")).items[0].guid).toBe(first);
  });

  it("data americana (mês/dia) com dia acima de 12 não vira data no futuro", () => {
    expect(parseArticleDate("12/25/2025 10:00")?.toISOString().slice(0, 7)).toBe("2025-12");
    expect(parseArticleDate("25/12/2025")?.toISOString().slice(0, 10)).toBe("2025-12-25");
  });

  it("imagem embutida (data:) de carregamento tardio não vira a capa", async () => {
    const xml = rss(`<item><guid>a</guid><title>t</title><description><![CDATA[<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><img src="https://cdn.e.com/foto.jpg">]]></description></item>`);
    expect((await parseFeed(xml, "https://e.com/feed")).items[0].imageUrl).toBe("https://cdn.e.com/foto.jpg");
  });

  it("artigo antigo que a pessoa marcou como não lido continua não lido", async () => {
    const server = await serve((_req, res) => res.end(rss("")));
    try {
      const feed = await db.feed.create({ data: { url: server.url, title: "F", articles: { create: [{ guid: "a", title: "a", publishedAt: ago(20 * 24 * HOUR) }] } }, include: { articles: true } });
      await db.subscription.create({ data: { userId, feedId: feed.id } });
      await refreshFeed(feed.id);
      const { setRead } = await import("@/app/actions/articles");
      await setRead(feed.articles[0].id, false);
      await refreshFeed(feed.id);
      expect((await db.userArticle.findFirstOrThrow({ where: { userId } })).isRead).toBe(false);
    } finally {
      server.close();
    }
  });

  it("salvar o mesmo link duas vezes ao mesmo tempo funciona nas duas", async () => {
    const server = await serve(async (_req, res) => {
      await pause(50);
      res.setHeader("content-type", "text/html");
      res.end("<title>Página</title><p>oi</p>");
    });
    try {
      const results = await Promise.allSettled([saveLink(userId, `${server.url}/a`, "Links"), saveLink(userId, `${server.url}/a`, "Links")]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    } finally {
      server.close();
    }
  });
});

describe("regras", () => {
  it("trava presa do processamento não faz os artigos novos perderem as regras", async () => {
    const server = await serve((_req, res) => res.end(rss(`<item><guid isPermaLink="false">1</guid><title>alvo</title></item>`)));
    try {
      const feed = await db.feed.create({ data: { url: server.url, title: "F", nextFetchAt: ago(HOUR) } });
      await db.subscription.create({ data: { userId, feedId: feed.id } });
      await rule(userId, "alvo");
      // Reinício no meio do processamento: a trava fica no banco até vencer.
      await db.jobLock.create({ data: { name: "process-articles", lockedAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60_000) } });
      await startScheduler();
      await jobs.get("* * * * *")!();
      expect(await db.article.count({ where: { feedId: feed.id } })).toBe(1);
      expect(await db.userArticle.count({ where: { userId, isSaved: true } })).toBe(1);
    } finally {
      server.close();
    }
  });

  it("regra apagada durante a rodada não impede as regras das outras pessoas", async () => {
    const other = await newUser();
    const feed = await feedWith(["alvo"]);
    await db.subscription.create({ data: { userId: other, feedId: feed.id } });
    const [a, b] = [await rule(userId, "alvo"), await rule(other, "alvo")];
    const third = await rule(other, "alvo", ["highlight"]);
    await db.$executeRawUnsafe(`CREATE TRIGGER apaga AFTER UPDATE ON "rule" WHEN NEW.id = '${a.id}' BEGIN DELETE FROM "rule" WHERE id = '${b.id}'; END`);
    try {
      await applyRulesToArticles([feed.articles[0].id], "ingest").catch(() => {});
      expect(await db.userArticle.count({ where: { userId: other, isHighlighted: true } })).toBe(1);
      expect(third.hitCount).toBe(0);
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER apaga");
    }
  });

  it("artigo apagado durante a rodada não descarta as marcas dos outros artigos", async () => {
    const feed = await feedWith(["a"]);
    await writeActions(userId, new Map([["apagado", new Set(["save" as const])], [feed.articles[0].id, new Set(["save" as const])]])).catch(() => {});
    expect(await db.userArticle.count({ where: { userId, isSaved: true } })).toBe(1);
  });

  it("aplicar aos existentes preserva quando o artigo foi salvo e lido", async () => {
    const feed = await feedWith(["alvo"]);
    const at = ago(100 * HOUR);
    await db.userArticle.create({ data: { userId, articleId: feed.articles[0].id, isSaved: true, savedAt: at, isRead: true, readAt: at } });
    await applyRuleToExistingAction((await rule(userId, "alvo", ["save", "markRead"])).id);
    expect(await db.userArticle.findFirstOrThrow({ where: { userId } })).toMatchObject({ savedAt: at, readAt: at });
  });

  it("condição só com acento ou circunflexo não casa com todos os artigos", () => {
    const article = { title: "Notícia", url: null, author: null, content: "", feedTitle: "F", score: null };
    const test = compileRule({ matchAll: true, conditions: [{ field: "title", op: "contains", value: "^" }] });
    expect(test(article)).toBe(false);
    expect(test({ ...article, title: "2^10" })).toBe(true);
  });
});

describe("IA", () => {
  it("um texto recusado não impede a indexação dos demais", async () => {
    const server = await serve((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const input = JSON.parse(raw).input as string[];
        res.setHeader("content-type", "application/json");
        if (input.some((t) => t.includes("veneno"))) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: { message: "input too long" } }));
        }
        res.end(JSON.stringify({ object: "list", model: "m", data: input.map((_, index) => ({ object: "embedding", index, embedding: [1, 0] })), usage: { prompt_tokens: 1, total_tokens: 1 } }));
      });
    });
    try {
      const p = await provider(server.url);
      await db.appSettings.upsert({ where: { id: "app" }, create: { id: "app", embeddingProviderId: p.id, embeddingModel: "m" }, update: { embeddingProviderId: p.id, embeddingModel: "m" } });
      await feedWith(["veneno", ...Array.from({ length: 9 }, (_, i) => `bom ${i}`)]);
      await embedPending().catch(() => {});
      await embedPending().catch(() => {});
      expect(await db.articleEmbedding.count()).toBe(9);
    } finally {
      await db.appSettings.update({ where: { id: "app" }, data: { embeddingProviderId: null, embeddingModel: null } });
      server.close();
    }
  });

  it("modelo de busca errado não faz os artigos serem descartados", async () => {
    let broken = true;
    let calls = 0;
    const server = await serve((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        calls++;
        const input = JSON.parse(raw).input as string[];
        res.setHeader("content-type", "application/json");
        res.statusCode = broken ? 400 : 200;
        res.end(JSON.stringify(broken ? { error: { message: "unknown model" } } : { object: "list", model: "m", data: input.map((_, index) => ({ object: "embedding", index, embedding: [1, 0] })), usage: { prompt_tokens: 1, total_tokens: 1 } }));
      });
    });
    try {
      const p = await provider(server.url);
      await db.appSettings.upsert({ where: { id: "app" }, create: { id: "app", embeddingProviderId: p.id, embeddingModel: "m" }, update: { embeddingProviderId: p.id, embeddingModel: "m" } });
      await feedWith(Array.from({ length: 10 }, (_, i) => `artigo ${i}`));
      await expect(embedPending()).rejects.toThrow();
      expect(calls).toBe(2);
      broken = false;
      expect(await embedPending()).toBe(10);
    } finally {
      await db.appSettings.update({ where: { id: "app" }, data: { embeddingProviderId: null, embeddingModel: null } });
      server.close();
    }
  });

  it("classificar o mesmo artigo por dois caminhos ao mesmo tempo gasta uma chamada só", async () => {
    const ai = await startFakeOpenAI({ answer: (body) => JSON.stringify({ items: [{ id: /id: (\S+)/.exec(JSON.stringify(body.messages).replaceAll("\\n", "\n"))![1], score: 80, reason: "r" }] }) });
    try {
      await provider(ai.baseUrl);
      await db.userSettings.create({ data: { userId, classifyEnabled: true, interests: "x" } });
      const feed = await feedWith(["a"]);
      await Promise.all([classifyNewArticles([feed.articles[0].id]), classifyPending()]);
      expect(ai.requests).toHaveLength(1);
    } finally {
      await ai.close();
    }
  });

  it("perguntas sobre o artigo continuam funcionando depois de muitas perguntas", async () => {
    const ai = await startFakeOpenAI({ answer: () => "ok" });
    try {
      await provider(ai.baseUrl);
      const feed = await feedWith(["a"]);
      const history = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}` }));
      expect((await ask(post({ articleId: feed.articles[0].id, question: "e?", history }))).status).toBe(200);
    } finally {
      await ai.close();
    }
  });

  it("parar a resposta do chat guarda a conversa e libera a próxima mensagem", async () => {
    const ai = await startFakeOpenAI({ answer: () => "palavra ".repeat(60), chunkDelayMs: 20 });
    try {
      await provider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const messages = [{ id: `m-${thread.id}`, role: "user", parts: [{ type: "text", text: "oi" }] }];
      const controller = new AbortController();
      const reader = (await chat(post({ threadId: thread.id, messages }, controller.signal))).body!.getReader();
      for (let i = 0; i < 6; i++) await reader.read();
      controller.abort();
      await reader.cancel().catch(() => {});
      await pause(300);
      expect(await db.chatMessage.count({ where: { threadId: thread.id, role: "user" } })).toBe(1);
      expect(ai.interrupted()).toBe(1);
      expect((await chat(post({ threadId: thread.id, messages }))).status).toBe(200);
    } finally {
      await ai.close();
    }
  });

  it("a segunda pergunta não grava de novo a primeira resposta", async () => {
    const ai = await startFakeOpenAI({ answer: () => "resposta" });
    try {
      await provider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const user = (id: string) => ({ id: `${id}-${thread.id}`, role: "user", parts: [{ type: "text", text: "oi" }] });
      const stream = await (await chat(post({ threadId: thread.id, messages: [user("m1")] }))).text();
      // Como o useChat: usa o id que veio do servidor; sem ele, inventa um.
      const id = /"messageId":"([^"]+)"/.exec(stream)?.[1] ?? "id-do-navegador";
      await (await chat(post({ threadId: thread.id, messages: [user("m1"), { id, role: "assistant", parts: [{ type: "text", text: "resposta" }] }, user("m2")] }))).text();
      await pause(100);
      expect((await db.chatMessage.findMany({ where: { threadId: thread.id }, orderBy: { createdAt: "asc" } })).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    } finally {
      await ai.close();
    }
  });

  it("conversa parada no meio de uma ferramenta continua respondendo", async () => {
    const ai = await startFakeOpenAI({ answer: () => "resposta" });
    try {
      await provider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const text = (t: string) => [{ type: "text", text: t }];
      const messages = [
        { id: `t1-${thread.id}`, role: "user", parts: text("oi") },
        { id: `t2-${thread.id}`, role: "assistant", parts: [{ type: "step-start" }, { type: "tool-searchArticles", toolCallId: "c", state: "input-available", input: { query: "x" } }] },
        { id: `t3-${thread.id}`, role: "user", parts: text("e agora?") },
      ];
      const res = await chat(post({ threadId: thread.id, messages })).catch(() => null);
      expect(await res?.text()).toContain("resposta");
    } finally {
      await ai.close();
    }
  });

  it("tentar de novo no chat troca a resposta anterior, sem duplicar", async () => {
    const ai = await startFakeOpenAI({ answer: () => "resposta" });
    try {
      await provider(ai.baseUrl);
      const thread = await db.chatThread.create({ data: { userId } });
      const messages = [{ id: `m-${thread.id}`, role: "user", parts: [{ type: "text", text: "oi" }] }];
      for (let i = 0; i < 2; i++) await (await chat(post({ threadId: thread.id, messages }))).text();
      await pause(100);
      expect(await db.chatMessage.findMany({ where: { threadId: thread.id }, orderBy: { createdAt: "asc" }, select: { role: true } })).toEqual([{ role: "user" }, { role: "assistant" }]);
    } finally {
      await ai.close();
    }
  });
});

describe("volumes grandes (o SQLite recusa consultas com cerca de mil ids)", () => {
  const TOTAL = 1200;
  /** Artigos em dois feeds, com um par de títulos iguais entre eles. */
  async function manyArticles(title = (i: number) => `assunto${i} palavra${i} termo${i}`) {
    const feeds = [await feedWith([]), await feedWith([])];
    for (const [f, feed] of feeds.entries()) {
      await db.article.createMany({
        data: Array.from({ length: TOTAL / 2 }, (_, i) => ({ feedId: feed.id, guid: `${i}`, title: title(i + (i === 0 ? 0 : f * TOTAL)), publishedAt: ago(i * 1000) })),
      });
    }
    return (await db.article.findMany({ select: { id: true } })).map((a) => a.id);
  }

  it("agrupa as notícias recentes ao iniciar", async () => {
    await manyArticles();
    expect(await groupRecentStories()).toBe(1);
  });

  it("aplica as regras quando chegam muitos artigos de uma vez", async () => {
    const ids = await manyArticles();
    await rule(userId, "assunto");
    await applyRulesToArticles(ids, "ingest");
    expect(await db.userArticle.count({ where: { userId, isSaved: true } })).toBe(TOTAL);
  });

  it("classifica quando chegam muitos artigos de uma vez", async () => {
    const ai = await startFakeOpenAI({ answer: () => JSON.stringify({ items: [] }) });
    try {
      await provider(ai.baseUrl);
      await db.userSettings.create({ data: { userId, classifyEnabled: true, interests: "x" } });
      await classifyNewArticles(await manyArticles());
      expect(ai.requests.length).toBeGreaterThan(0);
    } finally {
      await ai.close();
    }
  });

  it("entrega mil itens de uma vez aos aplicativos (Google Reader)", async () => {
    await manyArticles();
    const { password } = await createAppPassword({ id: userId, email: `${userId}@example.test` }, "x");
    const call = (path: string, body?: URLSearchParams) =>
      handleGReader(new Request(`http://localhost/api/greader/${path}`, { headers: { authorization: `GoogleLogin auth=${password}` }, ...(body ? { method: "POST", body } : {}) }), path.split("?")[0]);
    const list = (await (await call("reader/api/0/stream/contents/user/-/state/com.google/reading-list?n=1000")).json()) as { items: { id: string }[] };
    expect(list.items).toHaveLength(1000);
    const body = new URLSearchParams(list.items.map((item) => ["i", item.id]));
    expect(((await (await call("reader/api/0/stream/items/contents", body)).json()) as { items: unknown[] }).items).toHaveLength(1000);
  });
});

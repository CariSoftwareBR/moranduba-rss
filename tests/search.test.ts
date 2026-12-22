import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { articleSearchText, normalizeText } from "@/lib/search-text";

const dataDir = mkdtempSync(join(tmpdir(), "moranduba-search-"));
process.env.DATABASE_PROVIDER = "sqlite";
process.env.DATABASE_URL = `file:${dataDir}/moranduba.db`;
process.env.APP_SECRET = "test-only-random-secret-value";

const { runMigrations } = await import("@/lib/setup/migrate");
await runMigrations({ provider: "sqlite", url: process.env.DATABASE_URL });
const { articleTextMatches, db } = await import("@/lib/db");
const { ingestItems } = await import("@/lib/feeds/refresh");

const titles = async (query: string) =>
  (await db.article.findMany({ where: articleTextMatches(query), select: { title: true }, orderBy: { title: "asc" } })).map((a) => a.title);

let feedId = "";
beforeAll(async () => {
  feedId = (await db.feed.create({ data: { url: "https://busca.example/feed", title: "Busca" } })).id;
  const item = { url: null, author: null, contentHtml: null, imageUrl: null, contentHash: null, publishedAt: new Date(), hasPublishDate: true };
  await ingestItems(feedId, [
    { ...item, guid: "1", title: "Polícia prende suspeito", snippet: null },
    { ...item, guid: "2", title: "Policial recebe prêmio", snippet: null },
    { ...item, guid: "3", title: "Chuva no Sul", snippet: "Alerta da POLÍCIA rodoviária" },
    { ...item, guid: "4", title: "Eleição marcada", snippet: null },
  ]);
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("article search", () => {
  it("ignores accents and case in the query and in the article", async () => {
    // A busca é por trecho: "Policial" também contém "policia".
    const expected = ["Chuva no Sul", "Policial recebe prêmio", "Polícia prende suspeito"];
    for (const query of ["polícia", "policia", "POLÍCIA", "Policia"]) expect(await titles(query)).toEqual(expected);
    expect(await titles("eleicao")).toEqual(["Eleição marcada"]);
    expect(await titles("inexistente")).toEqual([]);
  });

  it("still finds rows without searchText by the original columns", async () => {
    await db.article.create({ data: { feedId, guid: "old", title: "Žižek em debate" } });
    expect(await titles("Žižek")).toEqual(["Žižek em debate"]);
  });

  it("backfills old rows in the migration like the app does", async () => {
    const title = "ÀÉÎÕÜ Ç Ñ ação, coração e PINGÜIM";
    const snippet = "Não há órgão";
    const { id } = await db.article.create({ data: { feedId, guid: "backfill", title, snippet } });
    const sql = readFileSync("prisma/sqlite/migrations/20261221210000_article_search_text/migration.sql", "utf8");
    await db.$executeRawUnsafe(sql.slice(sql.indexOf("UPDATE")));
    const row = await db.article.findUniqueOrThrow({ where: { id } });
    expect(row.searchText).toBe(articleSearchText({ title, snippet }));
    expect(row.searchText).toBe(normalizeText(`${title} ${snippet}`));
  });
});

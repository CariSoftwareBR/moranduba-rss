import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { safeFetch } from "@/lib/feeds/net";
import { parseOpml } from "@/lib/feeds/opml";
import { parseFeed } from "@/lib/feeds/parse";
import { extractPreviewImage } from "@/lib/feeds/preview-image";
import { firstImage, sanitizeArticleHtml } from "@/lib/feeds/sanitize";
import { isPrivateAddress } from "@/lib/network";
import { stripHtml } from "@/lib/utils";

// Entrada de terceiros (feeds, páginas, OPML) não pode travar o processo nem injetar endereços.

const elapsed = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};

describe("HTML hostil não trava o processo", () => {
  it("stripHtml é linear com '<' sem fechamento", () => {
    expect(elapsed(() => stripHtml("<".repeat(100_000)))).toBeLessThan(2000);
    expect(elapsed(() => stripHtml("<script>".repeat(30_000)))).toBeLessThan(2000);
    expect(elapsed(() => stripHtml("<style ".repeat(30_000)))).toBeLessThan(2000);
  });

  it("stripHtml mantém o resultado de antes", () => {
    expect(stripHtml("<p>Olá <b>mundo</b></p><script>x('<p>')</script> &amp; fim")).toBe("Olá mundo & fim");
    expect(stripHtml("a<STYLE type='x'>p{}</STYLE>b")).toBe("a b");
    expect(stripHtml("1 < 2 e 3 > 2")).toBe("1 2");
    expect(stripHtml("texto <> fim < aberto")).toBe("texto <> fim < aberto");
    expect(stripHtml("<script>sem fim <b>x</b>")).toBe("sem fim x");
    expect(stripHtml("a <script>x</style> y</script> b")).toBe("a b");
  });

  it("extractPreviewImage é linear com metas e links sem fechamento", () => {
    expect(elapsed(() => extractPreviewImage("<meta ".repeat(50_000), "https://a.example/"))).toBeLessThan(2000);
    expect(elapsed(() => extractPreviewImage("<link ".repeat(50_000), "https://a.example/"))).toBeLessThan(2000);
    expect(elapsed(() => extractPreviewImage(`<link ${"rel=x ".repeat(20_000)}`, "https://a.example/"))).toBeLessThan(2000);
  });

  it("parseOpml é linear com outlines sem fechamento", () => {
    expect(elapsed(() => parseOpml("<outline ".repeat(20_000)))).toBeLessThan(2000);
  });
});

describe("parseOpml", () => {
  it("não perde os feeds seguintes quando um título tem '>'", () => {
    const urls = parseOpml(`<opml><body>
      <outline text="A > B" xmlUrl="https://a.example/feed"/>
      <outline text="C" xmlUrl="https://c.example/feed"/>
    </body></opml>`).map((e) => e.url);
    expect(urls).toEqual(["https://a.example/feed", "https://c.example/feed"]);
  });
});

describe("parseOpml com aspas soltas", () => {
  it("não perde os feeds seguintes", () => {
    const urls = parseOpml(`<opml><body><outline text="TV 32" LG" xmlUrl="https://a.example/"/><outline text="B" xmlUrl="https://b.example/"/></body></opml>`).map((e) => e.url);
    expect(urls).toEqual(["https://a.example/", "https://b.example/"]);
  });
});

describe("endereços vindos do feed", () => {
  const rss = (item: string, channel = "") =>
    `<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>T</title>${channel}<item><title>x</title><guid isPermaLink="false">1</guid>${item}</item></channel></rss>`;

  it("descarta link javascript: do artigo e do site", async () => {
    const feed = await parseFeed(rss("<link>javascript:alert(1)</link>", "<link>javascript:alert(2)</link>"), "https://a.example/feed");
    expect(feed.items[0].url).toBeNull();
    expect(feed.siteUrl).toBeNull();
  });

  it("torna absoluta a imagem relativa do media:content", async () => {
    const feed = await parseFeed(rss('<link>https://a.example/p/1</link><media:content url="/img/1.jpg" medium="image"/>'), "https://a.example/feed");
    expect(feed.items[0].imageUrl).toBe("https://a.example/img/1.jpg");
  });
});

describe("firstImage", () => {
  it("devolve a URL sem entidades HTML", () => {
    expect(firstImage(sanitizeArticleHtml('<img src="https://a.example/i.jpg?w=1&h=2">'))).toBe("https://a.example/i.jpg?w=1&h=2");
  });
});

describe("isPrivateAddress", () => {
  it("reconhece IPv4 privado embutido em IPv6", () => {
    for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe"]) expect(isPrivateAddress(ip), ip).toBe(true);
  });
});

describe("safeFetch não espera o corpo que não vai ler", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  async function serve(listener: RequestListener) {
    server = createServer(listener);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("página de erro grande", async () => {
    const base = await serve((_req, res) => {
      res.statusCode = 404;
      res.end("x".repeat(3_000_000));
    });
    const start = performance.now();
    await expect(safeFetch(base, { allowPrivateNetwork: true, timeoutMs: 4000 })).rejects.toMatchObject({ status: 404 });
    expect(performance.now() - start).toBeLessThan(1500);
  }, 10_000);

  it("redirect com corpo que nunca termina", async () => {
    const base = await serve((req, res) => {
      if (req.url === "/fim") return void res.end("ok");
      res.writeHead(302, { location: "/fim" });
      res.write("x");
    });
    const start = performance.now();
    expect((await safeFetch(base, { allowPrivateNetwork: true, timeoutMs: 4000 })).body).toBe("ok");
    expect(performance.now() - start).toBeLessThan(1500);
  }, 10_000);
});

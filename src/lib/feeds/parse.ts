import Parser from "rss-parser";
import { createHash } from "node:crypto";
import { stripHtml, truncate } from "@/lib/utils";
import { firstImage, sanitizeArticleHtml } from "./sanitize";

type MediaNode = { $?: { url?: string; medium?: string; type?: string } };
type OneOrMany<T> = T | T[];

type CustomItem = {
  "content:encoded"?: string;
  "media:content"?: OneOrMany<MediaNode>;
  "media:thumbnail"?: OneOrMany<MediaNode>;
  "media:group"?: OneOrMany<{ "media:thumbnail"?: OneOrMany<MediaNode>; "media:content"?: OneOrMany<MediaNode> }>;
  enclosure?: { url?: string; type?: string };
  id?: string;
  date?: string;
  published?: string;
  updated?: string;
};

/**
 * Texto de um nó do xml2js. Marcação dentro do campo (`<title><b>x</b></title>`, Atom xhtml) ou só
 * atributos (`<title type="html"/>`) chegam como objeto, e um só item assim derrubava o feed inteiro.
 */
function textOf(node: unknown): string | undefined {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map((child) => textOf(child) ?? "").join(" ").trim() || undefined;
  if (typeof node !== "object" || node === null) return undefined;
  return textOf(Object.entries(node).filter(([key]) => key !== "$").map(([, child]) => child));
}

const parser = new Parser<Record<string, unknown>, CustomItem>({
  customFields: {
    item: [
      ["content:encoded", "content:encoded"],
      ["media:content", "media:content"],
      ["media:thumbnail", "media:thumbnail"],
      ["media:group", "media:group"],
      ["id", "id"],
      ["published", "published"],
      ["updated", "updated"],
    ],
  },
});

type AtomEntry = { published?: unknown[]; updated?: unknown[]; link?: unknown[] };
const atom = parser as unknown as { parseItemAtom(entry: AtomEntry): Record<string, unknown> };
const parseItemAtom = atom.parseItemAtom.bind(parser);
/** O rss-parser lança com data inválida ou `<link>` sem atributos: relê a entrada sem esses campos. */
atom.parseItemAtom = (entry) => {
  try {
    return parseItemAtom(entry);
  } catch {
    const { published, updated, link, ...rest } = entry;
    const links = link?.filter((l) => typeof l === "object" && l !== null && "$" in l);
    const item = parseItemAtom(links?.length ? { ...rest, link: links } : rest);
    return { ...item, link: item.link ?? textOf(link?.[0]), published: textOf(published?.[0]), updated: textOf(updated?.[0]) };
  }
};

const first = <T,>(value: OneOrMany<T> | undefined): T | undefined => (Array.isArray(value) ? value[0] : value);

const DAY_MS = 86400000;
const TRACKING_PARAM = /^(utm_|fbclid|gclid|gclsrc|mc_|yclid|igshid|spm$|ref$|ref_src|ncid|cmpid|s_cid|mkt_tok|vero_id|oly_|__hs|msclkid|_hs)/i;

/** URL de imagem em media:content (se for imagem) ou media:thumbnail. */
function mediaImage(content?: OneOrMany<MediaNode>, thumbnail?: OneOrMany<MediaNode>): string | undefined {
  const contents = Array.isArray(content) ? content : content ? [content] : [];
  const image = contents.find((c) => c.$?.url && (!c.$.medium || c.$.medium === "image") && !c.$.type?.startsWith("video/"));
  return image?.$?.url ?? first(thumbnail)?.$?.url;
}

export type ParsedArticle = {
  guid: string;
  url: string | null;
  title: string;
  author: string | null;
  contentHtml: string | null;
  snippet: string | null;
  imageUrl: string | null;
  publishedAt: Date;
  /** false: o XML não tinha data; `publishedAt` é a hora da coleta. */
  hasPublishDate: boolean;
  /** Impressão do título, link e HTML crus. Ausente em itens montados fora do parse. */
  contentHash?: string | null;
};

/** Item que já está no banco: só guid e data (para corrigir uma data de fallback). */
export type KnownItem = { guid: string; publishedAt: Date; hasPublishDate: boolean };

export type ParsedFeed = {
  title: string;
  siteUrl: string | null;
  description: string | null;
  iconUrl: string | null;
  /** Itens novos, completos (HTML saneado, imagem, resumo). */
  items: ParsedArticle[];
  /** Itens já gravados cujo conteúdo mudou. */
  changed: ParsedArticle[];
  /** Itens já gravados sem impressão: gravar o hash, sem reescrever o HTML. */
  hashBackfill: { guid: string; contentHash: string }[];
  /** Itens já gravados (quando `existing` foi informado): não passam pelo saneamento. */
  known: KnownItem[];
};

/** O que já está no banco para um guid. */
export type StoredHead = { publishedAt: Date; contentHash: string | null };

type ParseOptions = {
  /**
   * Retorna, dos guids informados, os que já existem no banco, a data gravada e a impressão do
   * conteúdo. Itens conhecidos e inalterados pulam o saneamento do HTML.
   */
  existing?: (guids: string[]) => Promise<Map<string, StoredHead>>;
  /** Itens publicados antes disto (fora da retenção) são descartados sem passar pelo saneamento. */
  skipBefore?: Date;
};

const MAX_PARSED_ITEMS = 200;

export function looksLikeFeed(body: string): boolean {
  const head = body.slice(0, 4000).trimStart();
  let i = 0;

  const skipWs = () => {
    while (i < head.length && /\s/.test(head[i])) i++;
  };
  const startsWith = (token: string) => head.slice(i, i + token.length).toLowerCase() === token;

  // Declaração XML, stylesheet, comentário e DOCTYPE vêm antes do elemento raiz.
  for (;;) {
    skipWs();
    if (startsWith("<?")) {
      const end = head.indexOf("?>", i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (startsWith("<!--")) {
      const end = head.indexOf("-->", i + 4);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (startsWith("<!doctype")) {
      const end = skipDoctype(head, i);
      if (end === -1) return false;
      i = end;
      continue;
    }
    break;
  }

  return /^<(rss|feed|rdf:RDF)(\W|$)/i.test(head.slice(i));
}

/** Fim do DOCTYPE (depois do `>`), ou -1. Respeita aspas e o subconjunto interno `[...]`. */
function skipDoctype(head: string, start: number): number {
  let quote: string | null = null;
  let bracket = 0;
  for (let j = start + 9; j < head.length; j++) {
    const ch = head[j];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === ">" && bracket === 0) return j + 1;
  }
  return -1;
}

export async function parseFeed(xml: string, feedUrl: string, opts: ParseOptions = {}): Promise<ParsedFeed> {
  const feed = await parser.parseString(xml);
  const feedLink = textOf(feed.link);
  const siteUrl = feedLink ? safeUrl(feedLink, feedUrl) : null;

  // Fase 1 (barata): link, data e guid de cada item. A retenção filtra antes do teto, e o teto
  // fica com os mais novos — um feed antigo-primeiro não esconde o item 201. O hash do conteúdo
  // só entra depois do teto: item fora dos 200 mais novos não paga SHA-1 do HTML.
  const all = feed.items.map((item) => {
    const itemLink = textOf(item.link);
    const rawLink = itemLink ? safeUrl(itemLink, siteUrl ?? feedUrl) : null;
    const link = rawLink ? (canonicalizeUrl(rawLink) ?? rawLink) : null;
    const rawHtml = textOf(item["content:encoded"]) ?? textOf(item.content) ?? textOf(item.summary) ?? "";
    const { publishedAt, hasPublishDate, statedAt } = resolvePublishedAt(item, link);
    const dateKey = statedAt?.toISOString() ?? "";
    const title = textOf(item.title) ?? "";
    // Sem guid/id/link: o conteúdo entra no hash para itens sem título nem data não colidirem entre si.
    const guid = itemGuid(item.guid ?? item.id, link, `${title}|${dateKey}|${rawHtml || item.contentSnippet || ""}`);
    return { item, title, link, rawHtml, publishedAt, hasPublishDate, guid };
  });
  const inWindow = opts.skipBefore ? all.filter((h) => h.publishedAt >= opts.skipBefore!) : all;
  const heads = capNewest(inWindow, MAX_PARSED_ITEMS).map((head) => ({
    ...head,
    contentHash: createHash("sha1").update(`${head.title}\0${head.link ?? ""}\0${head.rawHtml}`).digest("hex"),
  }));

  const stored = opts.existing && heads.length ? await opts.existing([...new Set(heads.map((h) => h.guid))]) : null;
  const known: KnownItem[] = [];
  const items: ParsedArticle[] = [];
  const changed: ParsedArticle[] = [];
  const hashBackfill: { guid: string; contentHash: string }[] = [];

  // Fase 2 (cara): saneamento só dos itens novos ou cujo conteúdo mudou.
  for (const head of heads) {
    const { item, title, link, rawHtml, publishedAt, hasPublishDate, guid, contentHash } = head;
    const prev = stored?.get(guid);
    if (prev && prev.contentHash === contentHash) {
      known.push({ guid, publishedAt, hasPublishDate });
      continue;
    }
    if (prev && prev.contentHash == null) {
      hashBackfill.push({ guid, contentHash });
      known.push({ guid, publishedAt, hasPublishDate });
      continue;
    }
    const contentHtml = rawHtml ? sanitizeArticleHtml(rawHtml, link ?? siteUrl ?? feedUrl) : null;
    const text = stripHtml(rawHtml || item.contentSnippet || "");
    const group = first(item["media:group"]);
    const feedImage =
      mediaImage(item["media:content"], item["media:thumbnail"]) ??
      mediaImage(group?.["media:content"], group?.["media:thumbnail"]) ??
      (item.enclosure?.type?.startsWith("image/") ? item.enclosure.url : null);
    const imageUrl = (feedImage ? safeUrl(feedImage, link ?? siteUrl ?? feedUrl) : null) ?? firstImage(contentHtml);

    const article: ParsedArticle = {
      guid,
      url: link,
      title: (title && stripHtml(title)) || truncate(text, 80) || "(sem título)",
      author: (textOf(item.creator) ?? textOf((item as { author?: unknown }).author))?.trim() || null,
      contentHtml,
      snippet: text ? truncate(text, 280) : null,
      imageUrl: imageUrl ?? null,
      publishedAt,
      hasPublishDate,
      contentHash,
    };
    if (prev) changed.push(article);
    else items.push(article);
  }

  const feedIcon = textOf((feed.image as { url?: unknown } | undefined)?.url);
  return {
    title: textOf(feed.title)?.trim() || new URL(feedUrl).hostname,
    siteUrl,
    description: textOf(feed.description) ?? null,
    iconUrl: (feedIcon ? safeUrl(feedIcon, siteUrl ?? feedUrl) : null) ?? (siteUrl ? faviconFor(siteUrl) : null),
    items,
    changed,
    hashBackfill,
    known,
  };
}

/** Mantém a ordem do documento, mas no máximo os `limit` mais recentes. */
function capNewest<T extends { guid: string; publishedAt: Date }>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  const keep = new Set(
    [...items]
      .sort((a, b) => +b.publishedAt - +a.publishedAt || (a.guid < b.guid ? -1 : a.guid > b.guid ? 1 : 0))
      .slice(0, limit)
      .map((item) => item.guid),
  );
  return items.filter((item) => keep.has(item.guid));
}

export function faviconFor(siteUrl: string): string | null {
  try {
    return new URL("/favicon.ico", siteUrl).toString();
  } catch {
    return null;
  }
}

export function parseArticleDate(value: unknown): Date | null {
  const text = textOf(value)?.trim();
  if (!text) return null;
  // dd/MM/yyyy antes do Date.parse nativo, que lê 03/09 como 9 de março. Com "mês" acima de 12 a
  // data só pode ser americana (12/25/2026), e aí o nativo acerta.
  const br = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (br && +br[2] <= 12) {
    const date = new Date(Date.UTC(+br[3], +br[2] - 1, +br[1], +(br[4] ?? 12), +(br[5] ?? 0), +(br[6] ?? 0)));
    return Number.isNaN(+date) ? null : date;
  }
  const native = Date.parse(text);
  if (!Number.isNaN(native)) return new Date(native);
  if (/^\d{10,13}$/.test(text)) {
    const n = Number(text);
    const date = new Date(text.length <= 10 ? n * 1000 : n);
    return Number.isNaN(+date) ? null : date;
  }
  return null;
}

export function dateFromUrl(url: string | null): Date | null {
  if (!url) return null;
  const m = url.match(/\/(20\d{2})[/-](\d{1,2})[/-](\d{1,2})(?:\/|$|\?|#)/);
  if (!m) return null;
  const month = +m[2];
  const day = +m[3];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return new Date(Date.UTC(+m[1], month - 1, day, 12));
}

/** `statedAt`: a data como o feed a declara, sem trocar o futuro por "agora" (que mudaria a cada busca). */
function resolvePublishedAt(item: CustomItem & { isoDate?: string; pubDate?: string }, link: string | null) {
  const fromFeed =
    parseArticleDate(item.published) ?? parseArticleDate(item.pubDate) ?? parseArticleDate(item.date) ?? parseArticleDate(item.isoDate);
  const fromUrl = dateFromUrl(link);
  const fromUpdated = parseArticleDate(item.updated);
  let resolved = fromFeed ?? fromUrl ?? fromUpdated;
  // Site bumpou <updated>/pubDate para hoje, mas a URL ainda tem a data real da matéria.
  if (resolved && fromUrl && resolved.getTime() - fromUrl.getTime() > 2 * DAY_MS) resolved = fromUrl;
  if (!resolved) return { publishedAt: new Date(), hasPublishDate: false, statedAt: null };
  return {
    publishedAt: resolved.getTime() > Date.now() + DAY_MS ? new Date() : resolved,
    hasPublishDate: true,
    statedAt: resolved,
  };
}

function itemGuid(raw: unknown, link: string | null, fallback: string): string {
  const value = asText(raw) ?? link;
  if (!value) return createHash("sha1").update(fallback).digest("hex");
  if (/^https?:\/\//i.test(value)) return canonicalizeUrl(value) ?? value;
  return value;
}

function asText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

function canonicalizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    url.hash = "";
    if (url.protocol === "http:" || url.protocol === "https:") {
      for (const key of [...url.searchParams.keys()]) {
        if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** Esquemas que executam ou embutem conteúdo. Os demais (http, magnet, mailto...) são links legítimos. */
const UNSAFE_SCHEME = /^(javascript|vbscript|data|blob|file):$/;

function safeUrl(value: string, base: string): string | null {
  try {
    const url = new URL(value, base);
    return UNSAFE_SCHEME.test(url.protocol) ? null : url.toString();
  } catch {
    return null;
  }
}

import "server-only";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { safeFetch } from "./net";
import { extractPreviewImage } from "./preview-image";
import { sanitizeArticleHtml } from "./sanitize";

export type ExtractedPage = {
  /** URL final, depois dos redirecionamentos. */
  url: string;
  title: string | null;
  /** HTML saneado do conteúdo principal, ou null se o Readability não achou texto. */
  html: string | null;
  excerpt: string | null;
  byline: string | null;
  siteName: string | null;
  imageUrl: string | null;
};

/** Texto de legenda e blocos laterais, que não fazem parte da abertura da matéria. */
const NOT_LEAD = 'figure, figcaption, aside, nav, [class*="caption"], [class*="media"]';
/** Abaixo disso é chamada ("Adicione aos favoritos"), não parágrafo. */
const MIN_LEAD_CHARS = 60;

/**
 * Sites da Globo (g1, ge, O Globo) deixam a abertura da matéria fora do bloco `protected-content`,
 * que guarda o resto. O Readability escolhe só esse bloco e perde o começo: leva os parágrafos
 * anteriores para dentro dele. Desfazer o bloco não serve: aí entram menus e cotações.
 */
function recoverLeadParagraphs(document: Document) {
  for (const body of document.querySelectorAll("article .protected-content")) {
    const lead: Element[] = [];
    for (let block = body.previousElementSibling; block; block = block.previousElementSibling) {
      const current = block;
      // Outro bloco protegido: dali para trás o texto é dele.
      if (current.matches(".protected-content") || current.querySelector(".protected-content")) break;
      const paragraphs = current.matches("p") ? [current] : [...current.querySelectorAll("p")];
      lead.unshift(
        ...paragraphs.filter((p) => {
          const skipped = p.closest(NOT_LEAD);
          return !(skipped && current.contains(skipped)) && (p.textContent ?? "").trim().length >= MIN_LEAD_CHARS;
        }),
      );
    }
    body.prepend(...lead);
  }
}

/** Baixa a página e extrai o conteúdo principal (modo leitura) e os metadados. */
export async function extractPage(url: string, opts: { allowPrivateNetwork?: boolean } = {}): Promise<ExtractedPage> {
  const res = await safeFetch(url, { accept: "text/html,application/xhtml+xml", allowPrivateNetwork: opts.allowPrivateNetwork ?? false });
  return extractFromHtml(res.body, res.url);
}

/** Extrai o conteúdo principal de uma página já baixada; `url` é a final, base dos links relativos. */
export function extractFromHtml(body: string, url: string): ExtractedPage {
  const { document } = parseHTML(body);
  const pageTitle = document.querySelector("title")?.textContent?.trim() || null;
  const base = document.createElement("base");
  base.setAttribute("href", url);
  document.head?.appendChild(base);

  recoverLeadParagraphs(document as unknown as Document);
  const article = new Readability(document as unknown as Document, { charThreshold: 300 }).parse();
  return {
    url,
    title: article?.title?.trim() || pageTitle,
    html: article?.content ? sanitizeArticleHtml(article.content, url) : null,
    excerpt: article?.excerpt?.trim() || null,
    byline: article?.byline?.trim() || null,
    siteName: article?.siteName?.trim() || null,
    imageUrl: extractPreviewImage(body, url),
  };
}

/** Baixa a página original e extrai o conteúdo principal (modo leitura). */
export async function extractFullContent(url: string): Promise<string | null> {
  return (await extractPage(url)).html;
}

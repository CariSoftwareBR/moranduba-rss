/** Caminho interno seguro: começa com /, sem URL relativa ao protocolo nem barra invertida. */
export function isInternalMarkdownHref(href: string) {
  return href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\");
}

/** Destino que o Markdown da IA pode abrir. javascript: e data: ficam de fora. */
export function isSafeMarkdownHref(href: string) {
  if (!href || href.startsWith("//") || href.startsWith("/\\")) return false;
  if (isInternalMarkdownHref(href)) return true;
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** Sem acentos e sem caixa: "Eleição" casa com "eleicao". */
export function normalizeText(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/** Valor de `Article.searchText`: grave junto sempre que o título ou o resumo mudar. */
export function articleSearchText(article: { title: string; snippet?: string | null }): string {
  return normalizeText(`${article.title} ${article.snippet ?? ""}`).trim();
}

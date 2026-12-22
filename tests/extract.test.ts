import { describe, expect, it } from "vitest";
import { extractFromHtml } from "@/lib/feeds/extract";

const paragraph = (text: string) => `<div><div class="content-text"><p>${text}</p></div></div>`;
const LEAD = "O ministro validou o acordo entre o governo e as empresas para adiar os novos impostos da reforma tributária.";
const REST = [1, 2, 3, 4].map(
  (n) => `Parágrafo ${n} do restante da matéria, com detalhes, números, vírgulas e contexto suficientes para o Readability escolher este bloco como o conteúdo.`,
);

const page = (before: string) => `<!doctype html><html><head><title>Matéria</title></head><body>
  <nav><a href="/">Início</a></nav>
  <article>${before}<div class="wall protected-content">${REST.map(paragraph).join("")}</div></article>
</body></html>`;

describe("extractFromHtml", () => {
  it("keeps the opening paragraph that sits outside the protected block", () => {
    const { html } = extractFromHtml(page(paragraph(LEAD)), "https://g1.globo.com/materia.ghtml");
    expect(html).toContain(LEAD);
    expect(html!.indexOf(LEAD)).toBeLessThan(html!.indexOf(REST[0]));
    expect(html!.split(LEAD)).toHaveLength(2);
    for (const text of REST) expect(html).toContain(text);
  });

  it("keeps several opening paragraphs in order", () => {
    const second = "Segundo parágrafo de abertura, que também fica fora do bloco protegido e precisa aparecer depois do primeiro.";
    const { html } = extractFromHtml(page(paragraph(LEAD) + paragraph(second)), "https://g1.globo.com/materia.ghtml");
    const positions = [LEAD, second, REST[0]].map((text) => html!.indexOf(text));
    expect(positions[0]).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("does not move text between two protected blocks", () => {
    const wrap = (texts: string[]) => `<div class="protected-content">${texts.map(paragraph).join("")}</div>`;
    const html = extractFromHtml(
      `<html><body><article>${paragraph(LEAD)}${wrap(REST.slice(0, 2))}${wrap(REST.slice(2))}</article></body></html>`,
      "https://g1.globo.com/materia.ghtml",
    ).html!;
    const positions = [LEAD, ...REST].map((text) => html.indexOf(text));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("leaves out captions and short calls to action", () => {
    const caption = "Legenda comprida da foto de abertura da matéria, com o crédito do fotógrafo e da agência de notícias.";
    const before = `<div><div class="content-media"><p class="content-media__description">${caption}</p></div></div><div><p>Adicione o g1 aos Favoritos</p></div>`;
    const { html } = extractFromHtml(page(before + paragraph(LEAD)), "https://g1.globo.com/materia.ghtml");
    expect(html).toContain(LEAD);
    expect(html).not.toContain(caption);
    expect(html).not.toContain("Adicione o g1");
  });
});

import { parseHTML } from "linkedom";

export type OpmlEntry = { url: string; title: string | null; folder: string | null };

/**
 * Expande `<outline .../>` para `<outline ...></outline>`: tags auto-fechadas não existem em HTML e
 * os irmãos seguintes ficariam aninhados. Respeita aspas (um título pode ter ">") e é linear.
 */
function expandOutlines(xml: string): string {
  const opening = /<outline\b/gi;
  const unclosedQuotes = new Set<string>();
  const tagEnd = (start: number) => {
    const next = /[>"']/g;
    next.lastIndex = start;
    for (let match = next.exec(xml); match; match = next.exec(xml)) {
      const ch = match[0];
      if (ch === ">") return match.index;
      // Só abre um valor logo depois do "="; solta no texto (`text="TV 32" LG"`) é erro do arquivo.
      if (unclosedQuotes.has(ch) || !/=\s?$/.test(xml.slice(match.index - 2, match.index))) continue;
      const close = xml.indexOf(ch, next.lastIndex);
      if (close === -1) unclosedQuotes.add(ch);
      else next.lastIndex = close + 1;
    }
    return -1;
  };
  let out = "";
  let from = 0;
  for (let match = opening.exec(xml); match; match = opening.exec(xml)) {
    const end = tagEnd(opening.lastIndex);
    if (end === -1) break;
    if (xml[end - 1] === "/") {
      out += `${xml.slice(from, end - 1)}></outline>`;
      from = end + 1;
    }
    opening.lastIndex = end + 1;
  }
  return out + xml.slice(from);
}

export function parseOpml(xml: string): OpmlEntry[] {
  // linkedom não tem parser XML estrito; o parser HTML lida bem com <outline/>.
  const html = expandOutlines(xml.replace(/<\?xml[^>]*>/, ""));
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  const entries: OpmlEntry[] = [];
  const walk = (node: Element, folder: string | null) => {
    for (const child of Array.from(node.children)) {
      if (child.tagName.toLowerCase() !== "outline") {
        walk(child, folder);
        continue;
      }
      const url = child.getAttribute("xmlUrl") ?? child.getAttribute("xmlurl");
      const title = child.getAttribute("title") ?? child.getAttribute("text");
      if (url) entries.push({ url, title, folder });
      else walk(child, title ?? folder);
    }
  };
  const body = document.querySelector("body");
  if (body) walk(body as unknown as Element, null);
  return entries;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildOpml(
  title: string,
  items: { url: string; title: string; siteUrl: string | null; folder: string | null }[],
): string {
  const outline = (i: (typeof items)[number]) =>
    `<outline type="rss" text="${esc(i.title)}" title="${esc(i.title)}" xmlUrl="${esc(i.url)}"${i.siteUrl ? ` htmlUrl="${esc(i.siteUrl)}"` : ""}/>`;

  const byFolder = new Map<string | null, typeof items>();
  for (const item of items) byFolder.set(item.folder, [...(byFolder.get(item.folder) ?? []), item]);

  const lines: string[] = [];
  for (const [folder, list] of byFolder) {
    if (folder === null) lines.push(...list.map((i) => `    ${outline(i)}`));
    else lines.push(`    <outline text="${esc(folder)}" title="${esc(folder)}">`, ...list.map((i) => `      ${outline(i)}`), "    </outline>");
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>${esc(title)}</title><dateCreated>${new Date().toUTCString()}</dateCreated></head>
  <body>
${lines.join("\n")}
  </body>
</opml>
`;
}

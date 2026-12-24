import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

const HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

/** One pass. A second pass would turn `&amp;lt;` into `<`. */
function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity);
}

const NAMED_TEXT_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", hellip: "…", mdash: "—", ndash: "–",
  laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", ordm: "º", ordf: "ª", deg: "°", euro: "€",
};
const DIACRITICS: Record<string, string> = { acute: "́", grave: "̀", circ: "̂", tilde: "̃", uml: "̈", cedil: "̧", ring: "̊" };

/**
 * Entidades que sobram em texto puro vindo de feeds mal escapados (`avan&ccedil;os`, `&#8220;`).
 * Só para exibir como texto (o React escapa de novo); não use o resultado como HTML.
 */
export function decodeTextEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    const named = NAMED_TEXT_ENTITIES[body.toLowerCase()];
    if (named) return named;
    const accent = /^([a-z])(acute|grave|circ|tilde|uml|cedil|ring)$/i.exec(body);
    return accent ? `${accent[1]}${DIACRITICS[accent[2]]}`.normalize("NFC") : entity;
  });
}

/** Troca `<script>…</script>` e `<style>…</style>` por espaço, em uma passada. */
function dropScriptsAndStyles(html: string): string {
  const opening = /<(script|style)/gi;
  const closing = { script: /<\/script>/gi, style: /<\/style>/gi };
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  for (let match = opening.exec(html); match; match = opening.exec(html)) {
    const name = match[1].toLowerCase() as keyof typeof closing;
    // Sem fechamento dali em diante: não procura de novo (seria quadrático em HTML hostil).
    if (unclosed.has(name)) continue;
    closing[name].lastIndex = opening.lastIndex;
    if (!closing[name].exec(html)) {
      unclosed.add(name);
      continue;
    }
    out += `${html.slice(from, match.index)} `;
    from = opening.lastIndex = closing[name].lastIndex;
  }
  return out + html.slice(from);
}

/**
 * Troca cada tag por espaço. Equivale a `/<[^>]+>/g`, mas linear: a regex revarre o texto inteiro
 * a cada "<" sem ">", e um feed com milhares deles travava o processo.
 */
function dropTags(html: string): string {
  let out = "";
  let from = 0;
  for (let open = html.indexOf("<"); open !== -1; open = html.indexOf("<", from)) {
    const close = html.indexOf(">", open + 1);
    if (close === -1) break;
    // "<>" não é tag: `[^>]+` exige um caractere.
    if (close === open + 1) {
      out += html.slice(from, close);
      from = close;
      continue;
    }
    out += `${html.slice(from, open)} `;
    from = close + 1;
  }
  return out + html.slice(from);
}

export function stripHtml(html: string): string {
  return decodeHtmlEntities(dropTags(dropScriptsAndStyles(html)))
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function relativeTime(date: Date, locale = "pt-BR"): string {
  const diff = (date.getTime() - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000],
    ["month", 2592000],
    ["week", 604800],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, secs] of units) {
    if (Math.abs(diff) >= secs) return rtf.format(Math.round(diff / secs), unit);
  }
  return rtf.format(Math.round(diff), "second");
}

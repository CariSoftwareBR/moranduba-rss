"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";

const SEARCH_DELAY_MS = 350;

/**
 * Cada busca remonta a lista (e este campo com ela). Se o campo estava em foco, o texto e o cursor
 * passam para o novo, para a pessoa continuar digitando sem perceber a troca. Só vale para a página
 * que o próprio campo pediu (`searched`): ao sair por outro caminho, a busca não pode voltar sozinha.
 */
let handoff: { pathname: string; searched: Set<string>; text: string; start: number | null; end: number | null } | null = null;

export function SearchBox({
  inputRef,
  timerRef,
  query,
  label,
  buildUrl,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  /** Busca agendada pela digitação; quem abre um artigo a cancela, senão ela fecharia o leitor. */
  timerRef: RefObject<ReturnType<typeof setTimeout> | undefined>;
  query: string;
  label: string;
  buildUrl: (changes: Record<string, string | null>) => string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [text, setText] = useState(query);
  const [composing, setComposing] = useState(false);
  const searched = useRef(new Set<string>());

  useLayoutEffect(() => {
    const input = inputRef.current;
    const previous = handoff;
    handoff = null;
    if (input && previous?.pathname === pathname && previous.searched.has(query)) {
      input.value = previous.text;
      setText(previous.text);
      input.focus({ preventScroll: true });
      input.setSelectionRange(previous.start, previous.end);
    }
    const requests = searched.current;
    return () => {
      if (!input || document.activeElement !== input || requests.size === 0) return;
      handoff = { pathname, searched: requests, text: input.value, start: input.selectionStart, end: input.selectionEnd };
    };
  }, [inputRef, pathname, query]);

  // Busca ao parar de digitar, só por palavra (`live`); Enter busca na hora e inclui a busca por assunto.
  useEffect(() => {
    const next = text.trim();
    if (next === query || composing) return;
    timerRef.current = setTimeout(() => {
      // A pessoa já foi para outro controle (ex.: um link da barra lateral): não desvia a navegação.
      const active = document.activeElement;
      if (active !== inputRef.current && active !== document.body) return;
      searched.current.add(next);
      router.replace(buildUrl({ q: next || null, live: next ? "1" : null, a: null }));
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timerRef.current);
  }, [buildUrl, composing, inputRef, query, router, text, timerRef]);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        clearTimeout(timerRef.current);
        const next = text.trim();
        searched.current.add(next);
        router.replace(buildUrl({ q: next || null, live: null, a: null }));
      }}
      className="relative w-full max-w-2xl"
    >
      <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        // Trocar o campo no meio de uma composição (japonês, chinês…) perde a palavra. No Android todo
        // teclado compõe o tempo todo, e esperar o fim desligaria a busca ao digitar.
        onCompositionStart={() => setComposing(!/Android/i.test(navigator.userAgent))}
        onCompositionEnd={() => setComposing(false)}
        aria-label={label}
        placeholder={`${label}…`}
        className="h-9 pl-9"
      />
    </form>
  );
}

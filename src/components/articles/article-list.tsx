"use client";

import { Bookmark, ChevronDown, ExternalLink, Flag, Layers, Loader2, Sparkles } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { ArticleListItem } from "@/lib/queries";
import { cn, relativeTime } from "@/lib/utils";
import { FeedIcon } from "@/components/feed-icon";
import { Button } from "@/components/ui/button";
import { BookmarkIcon, ReadIcon } from "./state-icons";
import type { ListView } from "./view-switcher";

type Props = {
  items: ArticleListItem[];
  view: ListView;
  /** "cards": largura toda, nenhum artigo aberto. "list": coluna compacta ao lado do leitor. */
  layout: "cards" | "list";
  selectedId: string | null;
  loadingId: string | null;
  showFeed: boolean;
  timezone: string;
  onOpen: (id: string) => void;
  onToggleRead: (id: string, isRead: boolean) => void;
  onToggleSaved: (id: string, isSaved: boolean) => void;
};

type Handlers = Pick<Props, "onOpen" | "onToggleRead" | "onToggleSaved">;

/**
 * Cada item é um componente `memo`: abrir ou marcar um artigo redesenha só ele, e não a lista toda
 * (centenas de itens depois de rolar bastante). Por isso recebe `loading` e não `loadingId`,
 * e `index` para no 12 (o limite da cascata): tirar um item não muda os que vêm depois.
 */
type ItemProps = Handlers & { item: ArticleListItem; index: number; loading: boolean; showFeed: boolean };

/** Funções com identidade fixa que chamam sempre a versão atual: as do workspace mudam junto com a lista. */
function useStableHandlers({ onOpen, onToggleRead, onToggleSaved }: Handlers): Handlers {
  const latest = useRef<Handlers>({ onOpen, onToggleRead, onToggleSaved });
  useEffect(() => {
    latest.current = { onOpen, onToggleRead, onToggleSaved };
  });
  return useMemo(
    () => ({
      onOpen: (id) => latest.current.onOpen(id),
      onToggleRead: (id, isRead) => latest.current.onToggleRead(id, isRead),
      onToggleSaved: (id, isSaved) => latest.current.onToggleSaved(id, isSaved),
    }),
    [],
  );
}

export function ArticleList(ownProps: Props) {
  const props = { ...ownProps, ...useStableHandlers(ownProps) };
  if (props.layout === "cards" && props.view === "cards") return <ArticleCards {...props} />;
  if (props.layout === "cards" && props.view === "grid") return <ArticleGrid {...props} />;
  if (props.layout === "cards" && props.view === "titles") return <ArticleTextList {...props} />;
  return <ArticleRows {...props} />;
}

const subscribeNothing = () => () => {};

/** Chegada em cascata (.list-in em globals.css): cada item espera um pouco mais; a partir do 12º, todos juntos. */
function cascade(index: number) {
  return { "--i": Math.min(index, 12) } as React.CSSProperties;
}

function Time({ date }: { date: Date }) {
  const locale = useLocale();
  return (
    <time dateTime={date.toISOString()} suppressHydrationWarning className="shrink-0">
      {relativeTime(date, locale)}
    </time>
  );
}

/**
 * Marcador de "não lido" com rótulo acessível. Ao marcar como lido, encolhe e some em vez de sumir
 * de uma vez; com `collapse`, também devolve o espaço (cancela o gap-1.5 da linha).
 */
function UnreadDot({ read = false, collapse = false, className }: { read?: boolean; collapse?: boolean; className?: string }) {
  const t = useTranslations("articles");
  return (
    <span
      aria-label={read ? undefined : t("unread")}
      aria-hidden={read || undefined}
      className={cn(
        "size-1.5 shrink-0 rounded-full bg-primary transition-[scale,opacity,width,margin] duration-300 ease-[var(--motion-out)]",
        read && "scale-0 opacity-0",
        read && collapse && "-mr-1.5 w-0",
        className,
      )}
    />
  );
}

function SavedIcon({ className }: { className?: string }) {
  const t = useTranslations("articles");
  return <Bookmark className={className} aria-label={t("saved")} />;
}

/** Marcador das regras com a ação "destacar". */
function HighlightMark({ item }: { item: ArticleListItem }) {
  const t = useTranslations("articles");
  if (!item.isHighlighted) return null;
  return <Flag className="ml-1 inline size-3 shrink-0 -translate-y-px fill-current align-baseline text-warning" aria-label={t("highlighted")} />;
}

/** "+N fontes": outras versões do mesmo fato, agrupadas na lista (groupByStory). */
function RelatedSources({ item, onOpen, className }: { item: ArticleListItem; onOpen: (id: string) => void; className?: string }) {
  const t = useTranslations("articles");
  const [open, setOpen] = useState(false);
  if (item.related.length === 0) return null;
  return (
    <div className={cn("px-4 pb-4 sm:px-5", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <Layers className="size-3" />
        {t("moreSources", { count: item.related.length })}
        <ChevronDown className={cn("size-3 transition-transform duration-200", open && "rotate-180")} />
      </button>
      {open && (
        <ul className="mt-2 flex animate-[ai-fade-in_220ms_var(--motion-out)] flex-col gap-1 border-l border-border pl-3">
          {item.related.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => onOpen(r.id)} className="flex w-full min-w-0 cursor-pointer items-baseline gap-1.5 text-left text-xs hover:underline">
                <span className={cn("truncate", r.isRead ? "text-muted-foreground" : "font-medium text-foreground")}>{r.title}</span>
                <span className="shrink-0 text-muted-foreground">· {r.feedTitle}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TagChips({ item }: { item: ArticleListItem }) {
  const t = useTranslations("articles");
  if (item.tags.length === 0 && !item.matchedBySubject) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {item.matchedBySubject && <span className="rounded-full border border-ai/40 px-1.5 text-[0.625rem] text-ai">{t("bySubject")}</span>}
      {item.tags.map((tag) => (
        <span key={tag.id} className="rounded-full bg-secondary px-1.5 text-[0.625rem] text-muted-foreground">
          #{tag.name}
        </span>
      ))}
    </span>
  );
}

function PriorityBadge({ item, threshold = 70 }: { item: ArticleListItem; threshold?: number }) {
  if (item.priorityScore === null || item.priorityScore < threshold) return null;
  return (
    <span
      title={item.priorityReason ?? undefined}
      className="inline-flex max-w-full items-center gap-1 self-start truncate rounded-full border border-border px-1.5 py-px text-[0.625rem] font-medium text-ai"
    >
      <Sparkles className="size-2.5 shrink-0" />
      <span className="font-mono">{item.priorityScore}</span>
      {item.priorityReason && <span className="truncate text-muted-foreground">{item.priorityReason}</span>}
    </span>
  );
}

function PreviewImage({ item, className }: { item: ArticleListItem; className: string }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // O fade (.img-fade começa invisível) só vale depois da hidratação: no HTML do servidor a imagem
  // aparece assim que baixa, mesmo com o JavaScript atrasado ou com falha.
  const hydrated = useSyncExternalStore(subscribeNothing, () => true, () => false);
  if (!item.imageUrl || failed) {
    return (
      <span className="absolute inset-0 flex items-center justify-center" aria-hidden>
        <FeedIcon src={item.feed.iconUrl} className="size-6 opacity-50" />
      </span>
    );
  }
  return (
    // oxlint-disable-next-line nextjs/no-img-element
    <img
      src={item.imageUrl}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      onLoad={() => setLoaded(true)}
      // O load/erro pode acontecer antes da hidratação (imagem já no HTML do servidor) e os eventos não disparam.
      ref={(img) => {
        if (!img?.complete) return;
        if (img.naturalWidth === 0) setFailed(true);
        else setLoaded(true);
      }}
      data-loaded={loaded || undefined}
      className={cn(hydrated && "img-fade", className)}
    />
  );
}

/** Ações rápidas (hover/foco; sempre visíveis quando salvo). Animação em .card-actions (globals.css). */
function CardActions({
  article: a,
  onToggleRead,
  onToggleSaved,
  className,
  pinWhenSaved = true,
}: {
  article: ArticleListItem;
  onToggleRead: Props["onToggleRead"];
  onToggleSaved: Props["onToggleSaved"];
  className?: string;
  /** Mantém as ações visíveis quando o artigo está salvo. */
  pinWhenSaved?: boolean;
}) {
  const t = useTranslations("articles");
  return (
    <div
      data-visible={(pinWhenSaved && a.isSaved) || undefined}
      className={cn(
        "card-actions absolute top-3 right-3 flex items-center gap-0.5 rounded-control border border-border bg-surface/95 p-0.5 shadow-control",
        className,
      )}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-7"
        title={a.isSaved ? t("removeSaved") : t("save")}
        aria-label={a.isSaved ? t("removeSaved") : t("save")}
        onClick={() => onToggleSaved(a.id, !a.isSaved)}
      >
        <BookmarkIcon saved={a.isSaved} />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-7"
        title={a.isRead ? t("markUnread") : t("markRead")}
        aria-label={a.isRead ? t("markUnread") : t("markRead")}
        onClick={() => onToggleRead(a.id, !a.isRead)}
      >
        <ReadIcon read={a.isRead} />
      </Button>
      {a.url && (
        <Button asChild variant="ghost" size="icon-sm" className="size-7" title={t("openOriginal")} aria-label={t("openOriginal")}>
          <a href={a.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink />
          </a>
        </Button>
      )}
    </div>
  );
}

const cardSurface = cn(
  "group relative overflow-hidden rounded-card border border-border bg-surface sheen shadow-raised transition-[transform,border-color,box-shadow,opacity,scale,translate] duration-300 ease-[var(--motion-out)] has-[>button:active]:scale-[0.985] has-[>button:active]:duration-100",
  // Hover: o card sobe um pouco e ganha sombra (no Dark a borda também acende). O hover vem do
  // <li> (também .group), que não se move: com hover no próprio card, ele sairia de baixo do cursor
  // na borda de baixo e ficaria tremendo.
  "group-hover:-translate-y-1 group-hover:border-ring/40 group-hover:shadow-card dark:group-hover:border-white/25",
);

/* ── Cartões: horizontais, um por linha ───────────────────────────────── */

function ArticleCards({ items, loadingId, showFeed, onOpen, onToggleRead, onToggleSaved }: Props) {
  return (
    <ul className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 sm:p-5">
      {items.map((a, i) => (
        <CardItem key={a.id} item={a} index={Math.min(i, 12)} loading={loadingId === a.id} showFeed={showFeed} onOpen={onOpen} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} />
      ))}
    </ul>
  );
}

const CardItem = memo(function CardItem({ item: a, index: i, loading, showFeed, onOpen, onToggleRead, onToggleSaved }: ItemProps) {
  const pendingImage = !a.imageUrl && !a.imageChecked && Boolean(a.url);
  const hasMedia = Boolean(a.imageUrl) || pendingImage;
  return (
    <li data-article-id={a.id} className="group list-in" style={cascade(i)}>
      <article className={cardSurface}>
        <button
          type="button"
          onClick={() => onOpen(a.id)}
          className={cn(
            "flex w-full cursor-pointer flex-col text-left transition-opacity duration-300 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-row",
            a.isRead && "opacity-75 group-hover:opacity-100",
          )}
        >
          {hasMedia && (
            <div
              className={cn(
                "relative aspect-[16/9] w-full shrink-0 overflow-hidden bg-muted sm:aspect-auto sm:min-h-40 sm:w-60 sm:self-stretch",
                pendingImage && "animate-pulse",
              )}
            >
              {a.imageUrl && (
                <PreviewImage
                  key={a.imageUrl}
                  item={a}
                  className="absolute inset-0 size-full object-cover group-hover:scale-[1.05]"
                />
              )}
            </div>
          )}

          <div className="flex min-w-0 flex-1 flex-col gap-2 p-4 sm:p-5">
            <div className="flex min-w-0 items-center gap-1.5 pr-28 text-[0.6875rem] text-muted-foreground">
              <UnreadDot read={a.isRead} collapse />
              <FeedIcon src={a.feed.iconUrl} className="size-3.5" />
              {showFeed && <span className="truncate font-medium text-foreground/80">{a.feed.title}</span>}
              {showFeed && a.author && <span aria-hidden>·</span>}
              {a.author && <span className="truncate">{a.author}</span>}
              <span aria-hidden>·</span>
              <Time date={a.publishedAt} />
              {loading && <Loader2 className="size-3 shrink-0 animate-spin" />}
            </div>

            <h3
              className={cn(
                "line-clamp-2 text-base leading-snug tracking-tight text-balance",
                a.isRead ? "font-medium text-muted-foreground" : "font-semibold text-foreground dark:font-medium",
              )}
            >
              {a.title}
              <HighlightMark item={a} />
            </h3>

            {(a.excerpt ?? a.snippet) && (
              <p className="line-clamp-3 text-[0.8125rem] leading-relaxed text-muted-foreground">{a.excerpt ?? a.snippet}</p>
            )}

            <PriorityBadge item={a} threshold={50} />
            <TagChips item={a} />
          </div>
        </button>
        {/* Alinha com a coluna do texto quando há imagem à esquerda (sm:w-60 + padding). */}
        <RelatedSources item={a} onOpen={onOpen} className={cn(hasMedia && "sm:pl-[16.25rem]")} />

        <CardActions article={a} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} />
      </article>
    </li>
  );
});

/* ── Grade: cards menores, vários por linha ───────────────────────────── */

function ArticleGrid({ items, loadingId, showFeed, onOpen, onToggleRead, onToggleSaved }: Props) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-5 p-4 sm:p-5">
      {items.map((a, i) => (
        <GridItem key={a.id} item={a} index={Math.min(i, 12)} loading={loadingId === a.id} showFeed={showFeed} onOpen={onOpen} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} />
      ))}
    </ul>
  );
}

const GridItem = memo(function GridItem({ item: a, index: i, loading, showFeed, onOpen, onToggleRead, onToggleSaved }: ItemProps) {
  const pendingImage = !a.imageUrl && !a.imageChecked && Boolean(a.url);
  return (
    <li data-article-id={a.id} className="group list-in min-w-0" style={cascade(i)}>
      <article className={cn(cardSurface, "tilt flex h-full flex-col")}>
        <button
          type="button"
          onClick={() => onOpen(a.id)}
          className={cn(
            "flex h-full w-full cursor-pointer flex-col text-left transition-opacity duration-300 outline-none focus-visible:ring-2 focus-visible:ring-ring",
            a.isRead && "opacity-75 group-hover:opacity-100",
          )}
        >
          <div className={cn("relative aspect-[16/10] w-full shrink-0 overflow-hidden bg-muted", pendingImage && "animate-pulse")}>
            {a.imageUrl ? (
              <PreviewImage
                key={a.imageUrl}
                item={a}
                className="absolute inset-0 size-full object-cover group-hover:scale-[1.06]"
              />
            ) : (
              !pendingImage && (
                <div className="flex size-full items-center justify-center">
                  <FeedIcon src={a.feed.iconUrl} className="size-6 opacity-50" />
                </div>
              )
            )}
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-3">
            <div className="flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
              <UnreadDot read={a.isRead} collapse />
              <FeedIcon src={a.feed.iconUrl} className="size-3" />
              <span className="truncate">{showFeed ? a.feed.title : (a.author ?? a.feed.title)}</span>
              <span aria-hidden>·</span>
              <Time date={a.publishedAt} />
              {loading && <Loader2 className="size-3 shrink-0 animate-spin" />}
            </div>

            <h3
              className={cn(
                "line-clamp-3 text-sm leading-snug tracking-tight",
                a.isRead ? "font-medium text-muted-foreground" : "font-semibold text-foreground dark:font-medium",
              )}
            >
              {a.title}
              <HighlightMark item={a} />
            </h3>

            {(a.excerpt ?? a.snippet) && (
              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{a.excerpt ?? a.snippet}</p>
            )}

            <PriorityBadge item={a} threshold={50} />
            <TagChips item={a} />
          </div>
        </button>
        <RelatedSources item={a} onOpen={onOpen} className="px-4 pb-4" />

        <CardActions article={a} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} className="top-2 right-2" />
      </article>
    </li>
  );
});

/* ── Só texto: lista de leitura agrupada por dia ──────────────────────── */

function dayLabel(date: Date, timeZone: string, locale: string, labels: { today: string; yesterday: string }, now = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const day = formatter.format(date);
  const today = formatter.format(now);
  const diffDays = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
  if (diffDays === 0) return labels.today;
  if (diffDays === 1) return labels.yesterday;
  return date.toLocaleDateString(locale, {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "short",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

function ArticleTextList({ items, loadingId, showFeed, timezone, onOpen, onToggleRead, onToggleSaved }: Props) {
  const t = useTranslations("articles");
  const locale = useLocale();
  const dayLabels = { today: t("today"), yesterday: t("yesterday") };
  const order = new Map(items.map((item, i) => [item.id, i]));
  const groups: { label: string; items: ArticleListItem[] }[] = [];
  for (const item of items) {
    const label = dayLabel(item.publishedAt, timezone, locale, dayLabels);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-2 pb-6 sm:px-4">
      {groups.map((group) => (
        <section key={group.label}>
          <h2
            className="eyebrow sticky top-0 z-10 flex items-center gap-2 bg-background/85 px-3 pt-4 pb-2 backdrop-blur"
            suppressHydrationWarning
          >
            <span className="first-letter:uppercase">{group.label}</span>
            <span className="font-mono text-[0.625rem] text-muted-foreground/70">{group.items.length}</span>
          </h2>

          <ul className="flex flex-col gap-2">
            {group.items.map((a) => (
              <TextItem key={a.id} item={a} index={Math.min(order.get(a.id) ?? 0, 12)} loading={loadingId === a.id} showFeed={showFeed} onOpen={onOpen} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

const TextItem = memo(function TextItem({ item: a, index: i, loading, showFeed, onOpen, onToggleRead, onToggleSaved }: ItemProps) {
  return (
    <li data-article-id={a.id} className="list-in" style={cascade(i)}>
      <article
        className="group row-tile relative flex items-start gap-3 px-3 py-3"
      >
        <UnreadDot read={a.isRead} className="mt-2" />

        <button
          type="button"
          onClick={() => onOpen(a.id)}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-accent rounded-sm"
        >
          {showFeed && (
            <span className="hidden w-28 shrink-0 items-center gap-2 pt-0.5 text-xs text-muted-foreground md:flex">
              <FeedIcon src={a.feed.iconUrl} className="size-3.5" />
              <span className="truncate">{a.feed.title}</span>
            </span>
          )}

          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-start gap-2 [&>svg]:mt-0.5">
              {showFeed && <FeedIcon src={a.feed.iconUrl} className="size-3.5 md:hidden" />}
              <span
                className={cn(
                  "line-clamp-2 min-w-0 text-[0.9375rem] leading-snug tracking-tight text-pretty",
                  a.isRead ? "text-muted-foreground" : "font-semibold text-foreground dark:font-medium",
                )}
              >
                {a.title}
                <HighlightMark item={a} />
              </span>
              {a.priorityScore !== null && a.priorityScore >= 70 && (
                <span
                  title={a.priorityReason ?? undefined}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border px-1.5 text-[0.625rem] font-medium text-ai"
                >
                  <Sparkles className="size-2.5" />
                  <span className="font-mono">{a.priorityScore}</span>
                </span>
              )}
            </span>
            {(a.excerpt ?? a.snippet) && (
              <span className="mt-0.5 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                {!showFeed && a.author && <span className="text-foreground/70">{a.author} · </span>}
                {a.excerpt ?? a.snippet}
              </span>
            )}
          </span>
        </button>

        {/* Horário: dá lugar às ações no hover */}
        <span className="flex w-24 shrink-0 items-center justify-end gap-1.5 pt-0.5 text-xs text-muted-foreground tabular-nums transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0">
          {loading && <Loader2 className="size-3 animate-spin" />}
          {a.isSaved && <SavedIcon className="size-3 fill-current text-foreground/70" />}
          <Time date={a.publishedAt} />
        </span>
        <div className="pointer-events-none absolute top-2 right-2 flex [&>*]:pointer-events-auto">
          <CardActions article={a} onToggleRead={onToggleRead} onToggleSaved={onToggleSaved} pinWhenSaved={false} className="static" />
        </div>
      </article>
      <RelatedSources item={a} onOpen={onOpen} className="pt-2 pl-9" />
    </li>
  );
});

/* ── Lista compacta (coluna ao lado do leitor) ────────────────────────── */

function ArticleRows({ items, view, selectedId, loadingId, showFeed, onOpen }: Props) {
  const titlesOnly = view === "titles";
  return (
    <ul className="flex flex-col gap-2 p-2.5">
      {items.map((a, i) => (
        <RowItem key={a.id} item={a} index={Math.min(i, 12)} selected={a.id === selectedId} titlesOnly={titlesOnly} loading={loadingId === a.id} showFeed={showFeed} onOpen={onOpen} />
      ))}
    </ul>
  );
}

const RowItem = memo(function RowItem({
  item: a,
  index: i,
  selected,
  titlesOnly,
  loading,
  showFeed,
  onOpen,
}: Omit<ItemProps, "onToggleRead" | "onToggleSaved"> & { selected: boolean; titlesOnly: boolean }) {
  const meta = (
    <div className="flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
      {!titlesOnly && <UnreadDot read={a.isRead} collapse />}
      {showFeed && (
        <>
          <FeedIcon src={a.feed.iconUrl} className="size-3.5" />
          <span className="truncate">{a.feed.title}</span>
          <span aria-hidden>·</span>
        </>
      )}
      <Time date={a.publishedAt} />
      {a.isSaved && <SavedIcon className="size-3 shrink-0 fill-current" />}
      {loading && <Loader2 className="size-3 shrink-0 animate-spin" />}
    </div>
  );

  return (
    <li data-article-id={a.id} data-selected={selected || undefined} className="list-in row-tile" style={cascade(i)}>
      <button
        type="button"
        onClick={() => onOpen(a.id)}
        aria-current={selected ? "true" : undefined}
        className={cn(
          "group flex w-full cursor-pointer rounded-[inherit] text-left",
          titlesOnly ? "items-center gap-3 px-3 py-2" : "gap-3 px-3 py-3",
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {!titlesOnly && meta}
          <p
            className={cn(
              "text-sm leading-snug",
              titlesOnly ? "truncate" : "line-clamp-2",
              a.isRead ? "text-muted-foreground" : "font-semibold text-foreground dark:font-medium",
            )}
          >
            {a.title}
            <HighlightMark item={a} />
          </p>
          {!titlesOnly && a.snippet && <p className="line-clamp-2 text-xs text-muted-foreground">{a.snippet}</p>}
          {!titlesOnly && <PriorityBadge item={a} />}
          {!titlesOnly && <TagChips item={a} />}
        </div>
        {!titlesOnly && a.imageUrl && (
          <span className="relative hidden size-16 shrink-0 overflow-hidden rounded-md bg-muted shadow-control sm:block">
            <PreviewImage key={a.imageUrl} item={a} className="absolute inset-0 size-full object-cover" />
          </span>
        )}
        {titlesOnly && <div className="hidden w-40 shrink-0 sm:block">{meta}</div>}
      </button>
      <RelatedSources item={a} onOpen={onOpen} className="-mt-1 px-3 pt-0 pb-3 sm:px-3" />
    </li>
  );
});

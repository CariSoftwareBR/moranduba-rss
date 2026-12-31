import { createHash } from "node:crypto";
import { getLocale } from "next-intl/server";
import { z } from "zod";
import { accessibleArticles } from "@/lib/article-state";
import { db } from "@/lib/db";
import { getApiUser } from "@/lib/session";
import { articleText, errorMessage } from "@/lib/ai/content";
import { localizeError, LocalizedError } from "@/lib/localized-error";
import { mergeAudioParts, requestSpeech, resolveTtsProvider, ttsMimeType, usesSharedKey } from "@/lib/ai/tts";
import { aiQuotaResponse, allowSharedAiCall } from "@/lib/ai/quota";
import { jsonBodyError, MAX_AI_JSON_BYTES, readJsonBody } from "@/lib/api/json-body";

const body = z.object({
  articleId: z.string(),
  source: z.enum(["article", "summary"]).default("article"),
  // Texto do resumo exibido no cliente; o limite impede narrar (e guardar) textos arbitrariamente grandes.
  text: z.string().trim().min(1).max(20_000).optional(),
  force: z.boolean().optional(),
}).refine((value) => value.source !== "summary" || Boolean(value.text), { path: ["text"] });

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return new Response("Unauthorized", { status: 401 });
  const raw = await readJsonBody(request, MAX_AI_JSON_BYTES);
  if (!raw.ok) return jsonBodyError(raw.status);
  const parsed = body.safeParse(raw.value);
  if (!parsed.success) return new Response("Bad request", { status: 400 });
  const article = await db.article.findFirst({
    where: { id: parsed.data.articleId, ...accessibleArticles(user.id) },
  });
  if (!article) return new Response("Not found", { status: 404 });

  try {
    const provider = await resolveTtsProvider(user.id);
    const speechText = parsed.data.source === "summary"
      ? parsed.data.text!
          .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
          .replace(/[*_#`>]/g, "")
          .replace(/^\s*[-+]\s+/gm, "")
      : articleText(article, 28000);
    const normalizedText = speechText.trim();
    if (!normalizedText) return Response.json({ error: localizeError(new LocalizedError("noTextToNarrate"), await getLocale()) }, { status: 400 });
    const contentHash = createHash("sha256").update(normalizedText).digest("hex");
    const cacheKey = {
      articleId: article.id,
      providerId: provider.id,
      userId: provider.userId ? user.id : "",
      model: provider.model,
      voice: provider.voice,
      format: provider.responseFormat,
      kind: parsed.data.source,
      contentHash,
    };
    if (!parsed.data.force) {
      const cached = await db.articleAudio.findUnique({
        where: { articleId_providerId_userId_model_voice_format_kind_contentHash: cacheKey },
      });
      if (cached) {
        const audio = new Blob([cached.content], { type: ttsMimeType(cached.format) });
        return new Response(audio, {
          headers: {
            "content-type": ttsMimeType(cached.format),
            "content-length": String(audio.size),
            "cache-control": "private, max-age=3600",
            "x-cached": "1",
            "x-tts-model": cached.model,
          },
        });
      }
    }
    // Depois do cache: ouvir de novo um áudio pronto não gasta a chave compartilhada.
    if (!allowSharedAiCall(user.id, await usesSharedKey(provider))) return aiQuotaResponse();
    // Envia o texto inteiro em uma única requisição, com limite de dois minutos.
    const generationSignal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);
    const parts = [await requestSpeech(provider, normalizedText, generationSignal)];
    const content = mergeAudioParts(parts, provider.responseFormat);
    await db.$transaction([
      // Um único áudio por variante: um texto novo (ex.: resumo regenerado) substitui o anterior em vez de acumular.
      db.articleAudio.deleteMany({ where: { ...cacheKey, contentHash: { not: contentHash } } }),
      db.articleAudio.upsert({
        where: { articleId_providerId_userId_model_voice_format_kind_contentHash: cacheKey },
        create: { ...cacheKey, content },
        update: { content, createdAt: new Date() },
      }),
    ]);
    const audio = new Blob([content], { type: ttsMimeType(provider.responseFormat) });
    return new Response(audio, {
      headers: {
        "content-type": ttsMimeType(provider.responseFormat),
        "content-length": String(audio.size),
        "cache-control": "no-store",
        "x-tts-model": provider.model,
      },
    });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error("[ai:speech]", error instanceof Error ? error.message : String(error));
    return Response.json({ error: errorMessage(error, await getLocale()) }, { status: 502 });
  }
}

import { streamText } from "ai";
import { getLocale } from "next-intl/server";
import { z } from "zod";
import { accessibleArticles } from "@/lib/article-state";
import { db } from "@/lib/db";
import { getApiUser } from "@/lib/session";
import { getUserSettings } from "@/lib/app-settings";
import { resolveModel } from "@/lib/ai/providers";
import { sanitizeArticleHtml } from "@/lib/feeds/sanitize";
import { articleHtml, errorMessage, languageInstruction, languageName } from "@/lib/ai/content";
import { aiStreamHeaders, isCompleteAnswer } from "@/lib/ai/stream";
import { aiQuotaResponse, allowSharedAiCall } from "@/lib/ai/quota";
import { jsonBodyError, MAX_AI_JSON_BYTES, readJsonBody } from "@/lib/api/json-body";

const body = z.object({ articleId: z.string(), force: z.boolean().optional() });

export async function POST(request: Request) {
  const user = await getApiUser(request);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const raw = await readJsonBody(request, MAX_AI_JSON_BYTES);
  if (!raw.ok) return jsonBodyError(raw.status);
  const parsed = body.safeParse(raw.value);
  if (!parsed.success) return new Response("Bad request", { status: 400 });
  const { articleId, force } = parsed.data;

  const article = await db.article.findFirst({
    where: { id: articleId, ...accessibleArticles(user.id) },
  });
  if (!article) return new Response("Not found", { status: 404 });

  const settings = await getUserSettings(user.id);
  let resolved;
  try {
    resolved = await resolveModel(user.id);
  } catch (err) {
    return Response.json({ error: errorMessage(err, await getLocale()) }, { status: 400 });
  }

  const cacheKey = {
    articleId,
    providerId: resolved.provider.id,
    userId: resolved.provider.userId ? user.id : "",
    model: resolved.modelId,
    language: settings.language,
    kind: "translate",
  };
  if (!force) {
    const cached = await db.articleSummary.findUnique({ where: { articleId_providerId_userId_model_language_kind: cacheKey } });
    if (cached) {
      return new Response(cached.content, {
        headers: { "content-type": "text/plain; charset=utf-8", "x-cached": "1", "x-model": cached.model },
      });
    }
  }
  // Depois do cache: reler um texto pronto não gasta a chave compartilhada.
  if (!allowSharedAiCall(user.id, resolved.provider.userId == null)) return aiQuotaResponse();

  const result = streamText({
    model: resolved.model,
    // "Parar" no leitor fecha a requisição: interrompe também a geração no provedor.
    abortSignal: request.signal,
    instructions: `Você traduz o HTML de artigos de um leitor de RSS para ${languageName(settings.language)}.
Traduza SOMENTE o texto visível, preservando o sentido e o tom. Mantenha exatamente a mesma estrutura e todas as tags HTML, atributos (href, src, alt, title), links e imagens sem nenhuma alteração — só o texto entre as tags muda de idioma. Não resuma, não comente, não adicione nada que não esteja no HTML original, não inclua a versão original, e responda apenas com o HTML traduzido (sem markdown, sem blocos de código, sem texto antes ou depois).
${languageInstruction(settings.language)}`,
    prompt: articleHtml(article),
    maxOutputTokens: 8000,
    onFinish: async ({ text, finishReason }) => {
      // Texto interrompido pela metade (pela pessoa ou pelo limite de tokens) não vai para o cache.
      if (request.signal.aborted || !text.trim() || !isCompleteAnswer(finishReason)) return;
      // A saída do modelo pode ter sido induzida pelo artigo: o cache guarda só HTML saneado.
      const content = sanitizeArticleHtml(text, article.url);
      await db.articleSummary.upsert({
        where: { articleId_providerId_userId_model_language_kind: cacheKey },
        create: { ...cacheKey, content },
        update: { content, createdAt: new Date() },
      });
    },
    onError: ({ error }) => console.error("[ai:translate]", errorMessage(error)),
  });

  return result.toTextStreamResponse({ headers: aiStreamHeaders(resolved.modelId) });
}

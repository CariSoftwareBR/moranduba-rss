/**
 * Cabeçalhos do texto da IA enviado aos poucos. O tipo não é text/plain de propósito: o Chrome
 * segura respostas text/plain até juntar cerca de 500 bytes, e o começo do texto demorava a aparecer.
 */
export const aiStreamHeaders = (modelId: string) => ({
  "content-type": "text/markdown; charset=utf-8",
  "x-model": modelId,
  "cache-control": "no-cache, no-transform",
  "content-encoding": "identity",
  "x-accel-buffering": "no",
});

/** O modelo terminou por conta própria? Cortado no limite de tokens, filtrado ou com erro, o texto está incompleto. */
export const isCompleteAnswer = (finishReason: string) => !["length", "content-filter", "error"].includes(finishReason);

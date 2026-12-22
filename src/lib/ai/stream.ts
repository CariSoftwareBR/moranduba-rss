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

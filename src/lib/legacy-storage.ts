// Preferências guardadas no navegador antes da troca de nome do projeto (chaves "openrss:...")
// passam uma vez para o prefixo atual. Importado pelos módulos que leem essas chaves, para rodar
// antes da primeira leitura.
const LEGACY_PREFIX = "openrss:";
const PREFIX = "moranduba:";

export function migrateLegacyStorage(storage: Storage) {
  for (const key of Object.keys(storage)) {
    if (!key.startsWith(LEGACY_PREFIX)) continue;
    const current = PREFIX + key.slice(LEGACY_PREFIX.length);
    const value = storage.getItem(key);
    if (value !== null && storage.getItem(current) === null) storage.setItem(current, value);
    storage.removeItem(key);
  }
}

if (typeof window !== "undefined") {
  try {
    migrateLegacyStorage(window.localStorage);
  } catch {
    // Armazenamento indisponível: não há o que migrar.
  }
}

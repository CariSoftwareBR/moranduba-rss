import "server-only";
import { PrismaClient } from "@/generated/prisma/client";
import { readDatabaseProvider, readDatabaseUrl, type DatabaseProvider } from "@/lib/env";
import { lazyObject } from "@/lib/lazy";
import { normalizeText } from "@/lib/search-text";

let provider: DatabaseProvider | undefined;

/** Provider em uso. Lança SetupRequiredError enquanto o assistente não concluir. */
export function getDbProvider() {
  return (provider ??= readDatabaseProvider());
}

function createClient() {
  const dbProvider = getDbProvider();
  const url = readDatabaseUrl(dbProvider);

  if (dbProvider === "postgresql") {
    // Client gerado a partir de prisma/postgres/schema.prisma (modelos idênticos, tipos compatíveis).
    /* oxlint-disable typescript/no-require-imports */
    const { PrismaPg } = require("@prisma/adapter-pg") as typeof import("@prisma/adapter-pg");
    const { PrismaClient: PgClient } = require("@/generated/prisma-postgres/client") as { PrismaClient: typeof PrismaClient };
    /* oxlint-enable typescript/no-require-imports */
    return new PgClient({ adapter: new PrismaPg({ connectionString: url }) });
  }

  // oxlint-disable-next-line typescript/no-require-imports
  const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3") as typeof import("@prisma/adapter-better-sqlite3");
  return new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: url.replace(/^file:/, ""), timeout: 5000 }),
  });
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

// Instanciado na primeira consulta: em modo setup os módulos carregam sem tocar no banco.
export const db = lazyObject<PrismaClient>(() => {
  const client = globalForPrisma.prisma ?? createClient();
  if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = client;
  return client;
});

/** Filtro `contains` case-insensitive portável (SQLite já é insensível para ASCII). */
function icontains(value: string) {
  return getDbProvider() === "postgresql"
    ? { contains: value, mode: "insensitive" as const }
    : { contains: value };
}

/**
 * Artigos com a consulta no título ou no resumo, sem diferenciar acentos nem caixa. As colunas
 * originais cobrem artigos antigos com letras que a migration de `searchText` não converteu.
 */
export function articleTextMatches(query: string) {
  const normalized = normalizeText(query);
  return {
    OR: [...(normalized ? [{ searchText: { contains: normalized } }] : []), { title: icontains(query) }, { snippet: icontains(query) }],
  };
}

/** Ajustes de SQLite para concorrência com poucos usuários. */
export async function tuneDatabase() {
  if (getDbProvider() !== "sqlite") return;
  await db.$queryRawUnsafe("PRAGMA journal_mode = WAL;");
  await db.$queryRawUnsafe("PRAGMA synchronous = NORMAL;");
}

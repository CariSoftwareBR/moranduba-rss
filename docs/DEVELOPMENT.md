# Moranduba RSS — Guia para desenvolvedores

Documentação técnica para contribuir, operar em produção e trabalhar com o banco dual SQLite/PostgreSQL.

## Requisitos

- Node.js **22.12+**
- npm **10+**

## Setup local

```bash
git clone https://github.com/CariSoftwareBR/moranduba-rss.git
cd moranduba-rss
cp .env.example .env
npm ci
npm run dev
```

Sem `DATABASE_URL` no `.env`, o app abre o assistente de instalação em `/setup`, que pede o token de instalação exibido no terminal ao iniciar (`Moranduba RSS: token de instalação: ...`). As migrations são aplicadas pelo próprio app na inicialização.

Para pular o assistente:

```bash
# .env
DATABASE_URL=file:./data/moranduba.db
```

## Scripts npm

| Script | O que faz |
|---|---|
| `npm run dev` | Servidor de desenvolvimento em `http://localhost:3000` |
| `npm run build` | Build de produção |
| `npm run start` | Servidor de produção |
| `npm run db:generate` | Regenera `prisma/sqlite` e `prisma/postgres` a partir de `prisma/schema.base.prisma` e os dois clients Prisma |
| `npm run db:migrate -- --name <nome>` | Cria migration para o provider do `.env`/`config.json` |
| `npm run db:deploy` | Aplica migrations manualmente (o app já faz isso ao iniciar) |
| `npm run typecheck` | Gera tipos de rota do Next (`next typegen`) e roda `tsc --noEmit` |
| `npm run lint` | Oxlint |
| `npm test` | Testes Vitest |

## Checklist antes de abrir um PR

O CI executa `npm ci`, geração e verificação dos schemas, lint, typecheck, testes e build. Reproduza localmente:

```bash
npm run db:generate
npm run lint
npm run typecheck
npm test
DISABLE_SCHEDULER=true npm run build
```

## Banco dual (SQLite / PostgreSQL)

O Prisma não aceita provider dinâmico, então:

- **Edite só** `prisma/schema.base.prisma`. `npm run db:generate` gera `prisma/sqlite/schema.prisma` e `prisma/postgres/schema.prisma`.
- Cada provider tem sua pasta de migrations. Ao mudar o schema, crie a migration nos dois:

```bash
npm run db:migrate -- --name minha_mudanca
DATABASE_PROVIDER=postgresql DATABASE_URL=postgresql://user:pass@localhost:5432/moranduba npm run db:migrate -- --name minha_mudanca
```

- São gerados dois clients (`src/generated/prisma` e `src/generated/prisma-postgres`); `src/lib/db.ts` escolhe em runtime conforme `src/lib/env.ts` (ambiente > `config.json`).
- Mantenha os modelos portáveis: sem `@db.*` e sem arrays escalares.

## Migrando de SQLite para PostgreSQL

1. Exporte o OPML de cada usuário (Configurações → Feeds → Exportar).
2. Suba a instância com Postgres e recrie os usuários.
3. Importe os OPMLs. (Estado de lido/salvo e histórico não são migrados.)

## Operação em produção

- Verifique a saúde em `GET /api/health` ou com `docker compose ps`.
- Consulte logs com `docker compose logs -f moranduba`.
- O `docker-compose.yml` usa a imagem publicada e o Watchtower atualiza o Moranduba RSS sozinho (todo dia às 4h ou pelo botão "Atualizar agora"). Para atualizar à mão: `docker compose pull && docker compose up -d`. As migrations são aplicadas automaticamente pelo app ao iniciar.
- Faça backup do volume `moranduba-data` (contém `config.json` com o `APP_SECRET` e, no SQLite, o banco) e, no PostgreSQL, use as ferramentas de backup do próprio banco. Teste periodicamente a restauração.
- Para refazer o assistente de instalação, remova a chave `database` de `/data/config.json` (mantenha `appSecret`) e reinicie o container.
- Imagens publicadas no GHCR recebem uma tag imutável `sha-<commit completo>`, além da tag Git e de `latest` na branch padrão. Em produção, prefira a tag `sha-*` para rollback e implantação reproduzível.
- Para fixar uma linha ou versão no Compose, defina `MORANDUBA_IMAGE_TAG` (ex.: `0.1` ou `0.1.3`; o padrão é `latest`). Para testar um build local: `docker build -t ghcr.io/carisoftwarebr/moranduba-rss:local .` e `MORANDUBA_IMAGE_TAG=local docker compose up -d --pull never`.
- O workflow `Compose auto-update` sobe o `docker-compose.yml` com uma imagem antiga e confere a atualização agendada, o botão e que outros containers não são tocados.
- Nunca versione `.env`. Apenas `.env.example`, sem segredos reais, é mantido no repositório.

## Stack

Next.js 16 (App Router) · React 19 · TypeScript · Tailwind CSS 4 · Prisma 7 (SQLite / PostgreSQL via driver adapters) · Better Auth · AI SDK 7.

## Publicando uma versão

O aviso de nova versão compara a `version` do `package.json` com a última release do GitHub. Antes de criar a tag:

1. Atualize a versão: `npm version <x.y.z> --no-git-tag-version` (muda `package.json` e `package-lock.json`).
2. Faça o merge na `main`, crie a tag `v<x.y.z>` e publique a release com as notas: elas aparecem no "O que há de novo".
3. O workflow Docker publica `x.y.z`, `x.y` e `latest`.
4. Quando o workflow da tag terminar, atualize as lojas num PR: em `deploy/umbrel/moranduba-rss/` troque `version`, `releaseNotes` e a imagem `x.y.z@sha256:<digest>`; em `deploy/casaos/docker-compose.yml` troque a imagem, `version`, `update_at` e `release_notes`. O digest do índice multi-arquitetura sai com:

   ```bash
   TOKEN=$(curl -fsS "https://ghcr.io/token?scope=repository:carisoftwarebr/moranduba-rss:pull" | sed -E 's/.*"token":"([^"]+)".*/\1/')
   curl -fsSI -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.oci.image.index.v1+json" \
     https://ghcr.io/v2/carisoftwarebr/moranduba-rss/manifests/x.y.z | grep -i docker-content-digest
   ```

   Depois, envie os mesmos arquivos aos repositórios das lojas (Umbrel App Store e CasaOS AppStore).

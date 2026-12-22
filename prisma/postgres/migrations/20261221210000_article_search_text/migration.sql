-- AlterTable
ALTER TABLE "article" ADD COLUMN "searchText" TEXT;

-- Artigos já gravados: mesma normalização de src/lib/search-text.ts para as letras latinas comuns.
UPDATE "article" SET "searchText" = trim(translate(lower("title" || ' ' || coalesce("snippet", '')), 'àáâãäåçèéêëìíîïñòóôõöùúûüýÿÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝŸ', 'aaaaaaceeeeiiiinooooouuuuyyaaaaaaceeeeiiiinooooouuuuyy'));

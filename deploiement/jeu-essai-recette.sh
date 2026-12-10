#!/usr/bin/env bash
# Recharge le jeu d'essai sur la base de RECETTE (données fictives ; la base de recette est vidée).
# Usage, sur le VPS, dans le dossier de la recette : bash deploiement/jeu-essai-recette.sh --confirmer
set -euo pipefail
cd "$(dirname "$0")/.."
[ "${1:-}" = "--confirmer" ] || { echo "La base de RECETTE sera vidée puis rechargée : relancer avec --confirmer" >&2; exit 1; }
set -a; . ./.env.recette; set +a
compose=(docker compose -f docker-compose.recette.yml --env-file .env.recette)
reseau=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$("${compose[@]}" ps -q db)")
volume=$(docker volume ls -q | grep -E '^prospectpro_recette_stockage$')
"${compose[@]}" stop app
docker run --rm --network "$reseau" -v "$PWD":/src:ro -v "$volume":/stockage \
  -e NODE_ENV=recette -e STOCKAGE_DIR=/stockage -e CLE_MAITRESSE_LOCALE="$RECETTE_CLE_MAITRESSE" \
  -e DATABASE_URL="postgresql://prospectpro:${RECETTE_DB_PASSWORD}@db:5432/prospectpro_recette" \
  node:26-alpine sh -c 'cp -r /src/server /w && cd /w && npm ci --no-audit --no-fund --loglevel=error && npx tsx tools/jeu-essai.ts --confirmer && chown -R 1000:1000 /stockage'
"${compose[@]}" start app
echo "Jeu d'essai rechargé sur la recette."

#!/usr/bin/env bash
# Commande forcée de la clé SSH de déploiement GitHub (authorized_keys : command="…/ssh-recette.sh") :
# quelle que soit la commande demandée, cette clé ne peut que mettre à jour la RECETTE. Elle ne touche jamais à la production.
set -euo pipefail
cd /opt/prospectpro-recette
git fetch -q --prune origin
git checkout -q refonte/lot1
git pull -q --ff-only origin refonte/lot1
exec bash deploiement/deployer.sh recette

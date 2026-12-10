# Déploiement automatique

À chaque push, GitHub Actions (`.github/workflows/deploiement.yml`) se connecte au VPS par SSH, met le dépôt à jour (`git pull --ff-only`) et relance l'application avec `deploiement/deployer.sh`. Personne n'a à intervenir sur le serveur.

| Branche | Environnement | Dossier sur le VPS | Contrôles avant déploiement |
|---|---|---|---|
| `master` | Production : application actuelle (`docker-compose.yml`) | secret `VPS_DOSSIER_PRODUCTION` | aucun (l'application actuelle n'a pas de tests) |
| `refonte/lot1` | Recette : refonte (`docker-compose.recette.yml`), https://test.cgsassurances.com | secret `VPS_DOSSIER_RECETTE` | types, 79 tests, construction de l'interface et de l'image Docker |

Si une étape échoue, rien n'est déployé et GitHub envoie un courriel. Les données (volumes Docker) et les fichiers `.env` du VPS ne sont jamais modifiés.

## Mise en place (une seule fois)

Sur le VPS :

1. Ajouter la clé publique de déploiement à `~/.ssh/authorized_keys` de l'utilisateur qui lance Docker.
2. Cloner une seconde copie du dépôt pour la recette : `git clone -b refonte/lot1 https://github.com/OddoMaxi/prospectpro.git /opt/prospectpro-recette`.
3. Dans ce dossier, créer `.env.recette` à partir de `deploiement/env.recette.exemple` (`chmod 600`).
4. HTTPS : enregistrement DNS du domaine de recette vers le VPS, `RECETTE_DOMAINE` dans `.env.recette`, et route du domaine dans `/opt/edge/nginx.conf` (SNI 443 et HTTP 80 vers `prospectpro_recette_caddy`). Caddy obtient et renouvelle seul le certificat Let's Encrypt.

Dans GitHub (Settings › Secrets and variables › Actions), renseigner `VPS_HOTE`, `VPS_UTILISATEUR`, `VPS_CLE_SSH` (clé privée de déploiement), `VPS_EMPREINTE_HOTE` (sortie de `ssh-keyscan <hôte>`), `VPS_DOSSIER_PRODUCTION` et `VPS_DOSSIER_RECETTE`.

La recette est servie en HTTPS sur https://test.cgsassurances.com (aucun port publié directement), avec des données fictives seulement.

## Recette : SMS de test et jeu d'essai

- Tant qu'aucun fournisseur SMS n'est branché, les SMS (codes à usage unique compris) s'affichent sur `/sms-de-test`, protégé par le code `RECETTE_CODE_SMS` de `.env.recette`. Le serveur refuse cet écran en production.
- Recharger le jeu d'essai (comptes de tous les profils, polices, sinistres, factures…) : `bash deploiement/jeu-essai-recette.sh --confirmer` dans le dossier de la recette. La base de recette est vidée ; mot de passe de tous les comptes : `Motdepasse#2026`.

## Clé de déploiement de la recette

La clé SSH utilisée par GitHub Actions est enregistrée sur le VPS avec une commande forcée (`deploiement/ssh-recette.sh`) : elle ne peut que mettre à jour la recette (`/opt/prospectpro-recette`). Le secret `VPS_DOSSIER_PRODUCTION` n'est pas renseigné : aucun déploiement automatique de la production.

# Installer Rebecca

1. Dans Telegram, ouvre @BotFather, tape /newbot et copie le token.
2. Crée une base PostgreSQL (Prisma Postgres) et copie son adresse `postgres://...`.
3. Mets ces fichiers dans un dépôt GitHub **privé** (garde le dossier `prisma`).
4. Sur Render : New > Web Service, choisis le dépôt.
   - Build Command : `npm install && npm run build`
   - Start Command : `npm start`
5. Variables d'environnement :
   - `BOT_TOKEN` : le token
   - `DATABASE_URL` : l'adresse de la base
   - `WEBHOOK_SECRET` : un long mot secret (lettres et chiffres)
   - `OWNER_ID` : ton identifiant (laisse vide au début, envoie /start au bot, puis ajoute-le)
   - `TIMEZONE` : facultatif (Africa/Brazzaville par défaut)
6. Ajoute Rebecca comme **administrateur** de chaque canal, avec le droit de publier.
7. Configure : `/sticker hebdo`, `/sticker fini`, `/texte ...`, puis `/publier`.

## Planning (rappels seulement)
    /planning
    lundi | 18:00 | Série A VF
    mardi | 20:00 | Série B VOSTFR

Rebecca te rappelle à l'heure indiquée, chaque semaine. `/planning` seul l'affiche pour le modifier.

## Moment de publication
Après le choix des canaux : **Maintenant** ou **Choisir date et heure** (ex. 28/12 18:30).
`/attente` permet de voir et d'annuler les publications programmées.

## Réveil du serveur
Rebecca appelle sa propre adresse toutes les 5 minutes. Cela ne la réveille pas si elle est déjà arrêtée :
en secours, ajoute l'adresse du site dans UptimeRobot (intervalle 5 minutes).

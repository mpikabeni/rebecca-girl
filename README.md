# Rebecca — Bot Telegram de diffusion multicanal

Rebecca reçoit des textes formatés (gras, italique, liens et emoji personnalisés Premium), vidéos, images, audios et documents dans une conversation privée, permet de sélectionner plusieurs canaux Telegram, puis publie immédiatement ou à une date programmée. Les canaux, brouillons de diffusion persistants et historiques sont gérés avec Prisma/PostgreSQL.

## 1. Préparer Telegram
1. Crée le bot avec [@BotFather](https://t.me/BotFather) et récupère son token.
2. Ouvre une conversation privée avec Rebecca et envoie `/start` pour obtenir ton identifiant Telegram.
3. Ajoute Rebecca comme administratrice de chaque canal avec le droit **Publier des messages**. L'ajout est détecté automatiquement.

## 2. Déployer sur Render
Utilise le dépôt Git contenant ces fichiers et crée un **Web Service**.
- Build Command : `npm install && npm run build`
- Start Command : `npm start`
- Runtime : Node

Variables d'environnement Render :
- `BOT_TOKEN` : token fourni par BotFather
- `DATABASE_URL` : URL PostgreSQL utilisée par Prisma
- `WEBHOOK_SECRET` : secret alphanumérique long, au moins 32 caractères
- `OWNER_ID` : ton identifiant Telegram numérique obtenu après `/start`
- `RENDER_EXTERNAL_URL` : URL HTTPS publique du service Render, par exemple `https://rebecca-xxxx.onrender.com`
- `TIMEZONE` : `Africa/Brazzaville`

Le service doit être joignable en HTTPS. Render doit utiliser le même PostgreSQL que celui indiqué dans `DATABASE_URL`. Ne publie jamais le token ni l'URL de base de données.

## 3. Utilisation
1. Envoie `/diffuser` à Rebecca.
2. Envoie un ou plusieurs contenus : textes formatés, vidéos, images, audios ou documents. Les textes copiés conservent le formatage Telegram et les emoji Premium personnalisés (si ton compte peut les envoyer).
3. Envoie `/terminer`.
4. Sélectionne les canaux destinataires et appuie sur **Continuer**.
5. Saisis une légende commune avec formatage Telegram ou `/sanslegende`. Pour un texte séparé, envoie-le pendant la collecte des fichiers : son formatage et ses emoji Premium seront conservés par copie Telegram.
6. Choisis **Maintenant** ou **Programmer**, puis indique `JJ/MM/AAAA HH:MM` (heure de Brazzaville).

Commandes : `/start`, `/aide`, `/diffuser`, `/terminer`, `/annuler`, `/canaux`, `/programmees`, `/historique`.

## 4. Donner accès à un autre utilisateur
1. La personne ouvre Rebecca et envoie `/id`.
2. Tu envoies `/ajouter 123456789 Prénom` (avec son identifiant).
3. `/utilisateurs` liste les accès, `/retirer 123456789` en supprime un.

Un invité peut diffuser uniquement vers les canaux qu'il a lui-même ajoutés, et ne voit que ses propres diffusions. Le propriétaire a lui aussi son espace séparé. Seul le propriétaire gère les accès.

## Notes
- Rebecca copie les messages depuis ta conversation privée : les médias restent dans Telegram, ils ne sont pas téléchargés sur le disque Render.
- Les publications programmées sont enregistrées dans PostgreSQL et survivent à un redémarrage du service.
- Le service Render doit rester actif pour exécuter les publications à l'heure prévue. Un service qui s'endort ou est suspendu ne peut pas publier pendant son arrêt.
- Pour les très gros volumes, ajoute une file de travaux dédiée et un mécanisme de verrouillage distribué avant d'augmenter le nombre d'instances.

## Utilisation actuelle
Plus de commandes à part /start : envoie un contenu (texte, média, fichier, autocollant), choisis les canaux avec les boutons, puis envoie ou programme. La gestion des utilisateurs se fait par boutons. Les instructions par commandes ci-dessus sont obsolètes.

## Discussion (Gemini)
Dans Render, ajoute `GEMINI_API_KEY`. Variable facultative : `GEMINI_MODEL` (défaut `gemini-3.8-flash`).

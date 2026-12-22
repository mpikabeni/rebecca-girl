import { createServer } from 'node:http';
import { Bot, InlineKeyboard, webhookCallback } from 'grammy';
import { PrismaClient } from '@prisma/client';

const { BOT_TOKEN, OWNER_ID: ENV_OWNER_ID, WEBHOOK_SECRET, RENDER_EXTERNAL_URL,
  TIMEZONE = 'Africa/Brazzaville', PORT = 3000 } = process.env;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN est manquant.');
if (!WEBHOOK_SECRET) throw new Error('WEBHOOK_SECRET est manquant.');
if (!RENDER_EXTERNAL_URL) throw new Error('RENDER_EXTERNAL_URL est manquant.');

const db = new PrismaClient();
const bot = new Bot(BOT_TOKEN);
let ownerId = ENV_OWNER_ID || null;
const drafts = new Map();
const PAGE_SIZE = 8;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (ctx) => ownerId && String(ctx.from?.id) === String(ownerId);
// Les messages texte sont aussi acceptés : copyMessage conserve leurs entités Telegram (gras, italique, liens et emoji personnalisés Premium).
const mediaMessage = (m) => Boolean(m.text || m.video || m.document || m.photo || m.audio || m.animation || m.voice || m.video_note);
const fileLabel = (m) => m.text ? 'Texte formaté' : m.video ? 'Vidéo' : m.document ? `Document${m.document.file_name ? ` : ${m.document.file_name}` : ''}` : m.photo ? 'Image' : m.audio ? 'Audio' : m.animation ? 'Animation' : m.voice ? 'Message vocal' : m.video_note ? 'Vidéo ronde' : 'Message';

const mainMenu = () => new InlineKeyboard()
  .text('📤 Nouvelle diffusion', 'new').row()
  .text('📡 Mes canaux', 'channels').text('🕒 Programmées', 'scheduled').row()
  .text('📊 Historique', 'history').text('❓ Aide', 'help');

bot.command('start', async (ctx) => {
  if (!ownerId) {
    ownerId = String(ctx.from.id);
    await ctx.reply(`Rebecca est initialisée. Ton identifiant administrateur est ${ownerId}. Ajoute aussi OWNER_ID=${ownerId} dans les variables Render pour le conserver après redéploiement.`);
  }
  if (!owner(ctx)) return ctx.reply('Rebecca est un bot privé de diffusion.');
  await ctx.reply('Bienvenue dans Rebecca 👋\nEnvoie-moi tes vidéos et fichiers, choisis les canaux, puis publie immédiatement ou programme la diffusion.', { reply_markup: mainMenu() });
});

bot.command(['aide', 'help'], async (ctx) => {
  if (!owner(ctx)) return;
  await ctx.reply('Commandes Rebecca :\n/start — menu principal\n/diffuser — préparer une diffusion\n/terminer — terminer l’envoi des fichiers\n/annuler — annuler le brouillon\n/canaux — afficher les canaux\n/programmees — publications à venir\n/historique — dernières diffusions\n\nAjoute Rebecca comme administratrice de chaque canal avec le droit de publier. Ensuite, envoie /diffuser, transmets tes médias, puis /terminer.');
});

// Enregistrement automatique des canaux où Rebecca est ajoutée comme administratrice.
bot.on('my_chat_member', async (ctx) => {
  const { chat, new_chat_member: member } = ctx.myChatMember;
  if (chat.type !== 'channel') return;
  if (member.status === 'administrator') {
    await db.channel.upsert({ where: { id: String(chat.id) }, update: { title: chat.title || chat.username || String(chat.id), username: chat.username ? `@${chat.username}` : null }, create: { id: String(chat.id), title: chat.title || chat.username || String(chat.id), username: chat.username ? `@${chat.username}` : null } });
    if (ownerId) await bot.api.sendMessage(ownerId, `✅ Canal connecté à Rebecca : ${chat.title || chat.username || chat.id}`);
  } else if (member.status === 'left' || member.status === 'kicked' || member.status === 'member') {
    await db.channel.deleteMany({ where: { id: String(chat.id) } });
  }
});

bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return;
  if (!ownerId) return next();
  if (owner(ctx)) return next();
  if (ctx.callbackQuery) return ctx.answerCallbackQuery({ text: 'Accès réservé à l’administrateur.', show_alert: true });
  if (ctx.message) return ctx.reply('Accès réservé à l’administrateur.');
});

async function listChannels() { return db.channel.findMany({ orderBy: { title: 'asc' } }); }
function channelKeyboard(selected, page = 0) {
  return async () => {
    const all = await listChannels();
    const start = page * PAGE_SIZE;
    const shown = all.slice(start, start + PAGE_SIZE);
    const kb = new InlineKeyboard();
    for (const c of shown) kb.text(`${selected.includes(c.id) ? '☑️' : '▫️'} ${(c.title || c.id).slice(0, 35)}`, `toggle:${c.id}`).row();
    if (all.length > PAGE_SIZE) {
      if (page > 0) kb.text('⬅️', `page:${page - 1}`);
      if (start + PAGE_SIZE < all.length) kb.text('➡️', `page:${page + 1}`);
      kb.row();
    }
    kb.text('Tout sélectionner', 'selectall').text('Vider', 'clear').row();
    kb.text('Continuer ➡️', 'choose_time').row().text('Annuler', 'cancel');
    return kb;
  };
}

bot.command('diffuser', async (ctx) => {
  if (!owner(ctx)) return;
  drafts.set(String(ctx.from.id), { step: 'files', sourceChat: String(ctx.chat.id), messageIds: [], selected: [], caption: '', captionEntities: [] });
  await ctx.reply('📥 Envoie maintenant tes textes (gras, liens, emojis Premium), vidéos, images, audios ou documents. Tu peux en envoyer plusieurs. Quand tu as terminé, tape /terminer.');
});
bot.command('publier', async (ctx) => {
  if (!owner(ctx)) return;
  await ctx.reply('Pour préparer une nouvelle publication, utilise /diffuser.');
});
bot.command('terminer', async (ctx) => {
  if (!owner(ctx)) return;
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'files' || !d.messageIds.length) return ctx.reply('Aucun fichier reçu. Commence par /diffuser.');
  d.step = 'channels';
  const kb = await (await channelKeyboard(d.selected))();
  await ctx.reply(`📡 Choisis les canaux de destination.\nFichiers reçus : ${d.messageIds.length}`, { reply_markup: kb });
});
bot.command('annuler', async (ctx) => { if (!owner(ctx)) return; drafts.delete(String(ctx.from.id)); await ctx.reply('Brouillon annulé.'); });

bot.command('canaux', async (ctx) => {
  if (!owner(ctx)) return;
  const channels = await listChannels();
  await ctx.reply(channels.length ? channels.map((c, i) => `${i + 1}. ${c.title}${c.username ? ` (${c.username})` : ''}`).join('\n') : 'Aucun canal connecté. Ajoute Rebecca comme administratrice à un canal.');
});
bot.command('programmees', async (ctx) => {
  if (!owner(ctx)) return;
  const rows = await db.broadcast.findMany({ where: { status: 'SCHEDULED' }, orderBy: { scheduledAt: 'asc' }, take: 30 });
  if (!rows.length) return ctx.reply('Aucune diffusion programmée.');
  for (const r of rows) await ctx.reply(`📦 ${r.id}\n${new Date(r.scheduledAt).toLocaleString('fr-FR', { timeZone: TIMEZONE })}\nCanaux : ${r.channelIds.length}`, { reply_markup: new InlineKeyboard().text('Annuler', `deletejob:${r.id}`) });
});
bot.command('historique', async (ctx) => {
  if (!owner(ctx)) return;
  const rows = await db.broadcast.findMany({ where: { status: { in: ['PUBLISHED', 'PARTIAL', 'FAILED'] } }, orderBy: { createdAt: 'desc' }, take: 10 });
  await ctx.reply(rows.length ? rows.map((r) => `${r.status === 'PUBLISHED' ? '✅' : r.status === 'PARTIAL' ? '⚠️' : '❌'} ${r.createdAt.toLocaleString('fr-FR', { timeZone: TIMEZONE })} — ${r.results?.filter?.((x) => x.ok).length || 0}/${r.channelIds.length} canaux`).join('\n') : 'Aucune diffusion dans l’historique.');
});

bot.on('message', async (ctx, next) => {
  if (!owner(ctx) || ctx.chat.type !== 'private') return next();
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'files' || !ctx.message || ctx.message.text?.startsWith('/')) return next();
  if (!mediaMessage(ctx.message)) return ctx.reply('Type non pris en charge. Envoie un texte, une vidéo, une image, un audio ou un document.');
  d.messageIds.push(ctx.message.message_id);
  await ctx.reply(`✅ ${fileLabel(ctx.message)} reçu (${d.messageIds.length}). Envoie les autres fichiers ou tape /terminer.`);
});

bot.on('callback_query:data', async (ctx) => {
  if (!owner(ctx)) return;
  await ctx.answerCallbackQuery();
  const [action, value] = ctx.callbackQuery.data.split(':');
  const id = String(ctx.from.id);
  const d = drafts.get(id);
  if (action === 'help') return ctx.reply('Utilise /diffuser, envoie tes médias, puis /terminer. Sélectionne les canaux et choisis publication immédiate ou programmée.');
  if (action === 'new') return ctx.reply('Commence par /diffuser pour envoyer tes fichiers.');
  if (action === 'channels') return ctx.reply((await listChannels()).map((c) => `• ${c.title}`).join('\n') || 'Aucun canal connecté.');
  if (action === 'scheduled') return ctx.reply('Utilise /programmees pour voir ou annuler les diffusions à venir.');
  if (action === 'history') return ctx.reply('Utilise /historique pour consulter les dernières diffusions.');
  if (action === 'cancel') { drafts.delete(id); return ctx.editMessageText('Diffusion annulée.'); }
  if (action === 'toggle' && d?.step === 'channels') {
    d.selected = d.selected.includes(value) ? d.selected.filter((x) => x !== value) : [...d.selected, value];
    return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(d.selected))() });
  }
  if (action === 'page' && d?.step === 'channels') return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(d.selected, Number(value)))() });
  if (action === 'selectall' && d?.step === 'channels') { d.selected = (await listChannels()).map((c) => c.id); return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(d.selected))() }); }
  if (action === 'clear' && d?.step === 'channels') { d.selected = []; return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(d.selected))() }); }
  if (action === 'choose_time' && d?.step === 'channels') {
    if (!d.selected.length) return ctx.answerCallbackQuery({ text: 'Sélectionne au moins un canal.', show_alert: true });
    d.step = 'caption';
    return ctx.editMessageText('✍️ Envoie une légende commune (tu peux utiliser le gras et les emojis Premium), ou tape /sanslegende. Pour publier un texte séparé avec son formatage, envoie-le pendant la collecte des fichiers avant /terminer.');
  }
  if (action === 'now' && d?.step === 'when') {
    drafts.delete(id);
    await ctx.editMessageText('🚀 Diffusion lancée. Je t’enverrai le résultat.');
    await createAndPublish(d, null);
    return;
  }
  if (action === 'schedule' && d?.step === 'when') {
    d.step = 'date';
    return ctx.editMessageText('Envoie la date et l’heure au format JJ/MM/AAAA HH:MM (heure de Brazzaville). Exemple : 28/12/2026 18:30.');
  }
  if (action === 'deletejob') {
    const row = await db.broadcast.findUnique({ where: { id: value } });
    if (row && row.status === 'SCHEDULED') await db.broadcast.update({ where: { id: value }, data: { status: 'CANCELLED' } });
    return ctx.editMessageText('Programmation annulée si elle était encore en attente.');
  }
});

bot.command('sanslegende', async (ctx) => {
  if (!owner(ctx)) return;
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'caption') return ctx.reply('Aucune diffusion en attente de légende.');
  d.caption = '';
  d.step = 'when';
  await ctx.reply('Quand publier ?', { reply_markup: new InlineKeyboard().text('🚀 Maintenant', 'now').row().text('📅 Programmer', 'schedule').row().text('Annuler', 'cancel') });
});

bot.on('message:text', async (ctx, next) => {
  if (!owner(ctx)) return next();
  const d = drafts.get(String(ctx.from.id));
  if (!d) return next();
  if (d.step === 'caption' && !ctx.message.text.startsWith('/')) {
    d.caption = ctx.message.text.slice(0, 1024);
    d.captionEntities = (ctx.message.entities || []).filter((e) => e.offset + e.length <= d.caption.length);
    d.step = 'when';
    return ctx.reply('Quand publier ?', { reply_markup: new InlineKeyboard().text('🚀 Maintenant', 'now').row().text('📅 Programmer', 'schedule').row().text('Annuler', 'cancel') });
  }
  if (d.step === 'date') {
    const m = ctx.message.text.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return ctx.reply('Format attendu : JJ/MM/AAAA HH:MM.');
    const [, ds, ms, ys, hs, mins] = m;
    // Africa/Brazzaville est UTC+1 : conversion explicite pour ne pas dépendre du fuseau du serveur Render.
    const date = new Date(Date.UTC(Number(ys), Number(ms) - 1, Number(ds), Number(hs) - 1, Number(mins)));
    const check = new Date(Date.UTC(Number(ys), Number(ms) - 1, Number(ds)));
    if (check.getUTCFullYear() !== Number(ys) || check.getUTCMonth() !== Number(ms) - 1 || check.getUTCDate() !== Number(ds) || date.getTime() <= Date.now()) return ctx.reply('Date invalide ou déjà passée. Réessaie.');
    drafts.delete(String(ctx.from.id));
    await createAndPublish(d, date);
    return ctx.reply(`🗓️ Diffusion programmée pour ${date.toLocaleString('fr-FR', { timeZone: TIMEZONE })}.`);
  }
  return next();
});

async function createAndPublish(d, scheduledAt) {
  const row = await db.broadcast.create({ data: { ownerId: String(ownerId), sourceChat: d.sourceChat, messageIds: d.messageIds, channelIds: d.selected, caption: d.caption || null, captionEntities: d.captionEntities || [], scheduledAt, status: scheduledAt ? 'SCHEDULED' : 'PENDING' } });
  if (!scheduledAt) await publish(row.id);
}

async function publish(broadcastId) {
  const row = await db.broadcast.findUnique({ where: { id: broadcastId } });
  if (!row || !['PENDING', 'SCHEDULED'].includes(row.status)) return;
  await db.broadcast.update({ where: { id: row.id }, data: { status: 'PUBLISHING' } });
  const results = [];
  for (const channelId of row.channelIds) {
    const channel = await db.channel.findUnique({ where: { id: channelId } });
    try {
      for (let i = 0; i < row.messageIds.length; i++) {
        const opts = i === 0 && row.caption ? { caption: row.caption, caption_entities: row.captionEntities || [] } : {};
        await bot.api.copyMessage(channelId, row.sourceChat, row.messageIds[i], opts);
        await sleep(1200);
      }
      results.push({ channelId, title: channel?.title || channelId, ok: true });
    } catch (error) {
      results.push({ channelId, title: channel?.title || channelId, ok: false, error: error.description || error.message });
    }
  }
  const successes = results.filter((x) => x.ok).length;
  const status = successes === results.length ? 'PUBLISHED' : successes > 0 ? 'PARTIAL' : 'FAILED';
  await db.broadcast.update({ where: { id: row.id }, data: { status, publishedAt: new Date(), results } });
  const summary = results.map((r) => `${r.ok ? '✅' : '❌'} ${r.title}${r.error ? ` : ${r.error}` : ''}`).join('\n');
  await bot.api.sendMessage(row.ownerId, `📊 Résultat de Rebecca\n${summary || 'Aucun canal.'}`);
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = await db.broadcast.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: new Date() } }, orderBy: { scheduledAt: 'asc' }, take: 5 });
    for (const row of due) await publish(row.id);
  } finally { ticking = false; }
}

bot.catch((err) => console.error('Erreur Telegram :', err.error));
const handle = webhookCallback(bot, 'http', { secretToken: WEBHOOK_SECRET });
const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/webhook') {
    try { await handle(req, res); } catch (e) { console.error(e); if (!res.headersSent) { res.statusCode = 500; res.end('Erreur webhook'); } }
    return;
  }
  if (req.url === '/health') { res.writeHead(200); res.end('Rebecca est en ligne'); return; }
  res.writeHead(200); res.end('Rebecca — bot de diffusion Telegram');
});

server.listen(Number(PORT), async () => {
  try {
    await bot.api.setWebhook(`${RENDER_EXTERNAL_URL.replace(/\/$/, '')}/webhook`, { secret_token: WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
    console.log('Rebecca est en ligne.');
    setInterval(() => tick().catch((e) => console.error('Erreur programmation :', e)), 15000);
  } catch (e) { console.error('Initialisation webhook impossible :', e); process.exit(1); }
});

async function shutdown() { await bot.stop(); await db.$disconnect(); server.close(() => process.exit(0)); }
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

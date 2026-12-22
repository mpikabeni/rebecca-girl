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
// Design : tous les messages du bot en gras. Les contenus diffusés (avec « entities ») restent intacts.
const escapeHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
bot.api.config.use((prev, method, payload, signal) => {
  if ((method === 'sendMessage' || method === 'editMessageText') && !('entities' in payload)) {
    payload = { ...payload, text: `<b>${escapeHtml(payload.text)}</b>`, parse_mode: 'HTML' };
  }
  return prev(method, payload, signal);
});
let ownerId = ENV_OWNER_ID || null;
const drafts = new Map();
const PAGE_SIZE = 8;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CONCURRENCY = 15; // canaux servis en parallèle
const GAP_MS = 40; // environ 25 messages/seconde au total, sous la limite de Telegram
const guests = new Set(); // utilisateurs autorisés par le propriétaire
const running = new Set(); // diffusions en cours
const owner = (ctx) => Boolean(ownerId) && String(ctx.from?.id) === String(ownerId);
const allowed = (ctx) => owner(ctx) || guests.has(String(ctx.from?.id));
const scope = (ctx) => ({ ownerId: String(ctx.from.id) }); // chaque compte ne voit que ses diffusions
// Les messages sans légende possible (texte, vidéo ronde) sont ignorés pour placer la légende commune.
const captionable = (m) => Boolean(m.video || m.document || m.photo || m.audio || m.animation || m.voice);
// Les messages texte sont aussi acceptés : copyMessage conserve leurs entités Telegram (gras, italique, liens et emoji personnalisés Premium).
const mediaMessage = (m) => Boolean(m.text || m.video || m.document || m.photo || m.audio || m.animation || m.voice || m.video_note);
const fileLabel = (m) => m.text ? 'Texte formaté' : m.video ? 'Vidéo' : m.document ? `Document${m.document.file_name ? ` : ${m.document.file_name}` : ''}` : m.photo ? 'Image' : m.audio ? 'Audio' : m.animation ? 'Animation' : m.voice ? 'Message vocal' : m.video_note ? 'Vidéo ronde' : 'Message';

const mainMenu = () => new InlineKeyboard()
  .text('📤 Nouvelle diffusion', 'new').row()
  .text('📡 Mes canaux', 'channels').text('🕒 Programmées', 'scheduled').row()
  .text('📊 Historique', 'history').text('❓ Aide', 'help').row()
  .text('👤 Mon compte', 'account');

// Accessible à tous : permet à un futur utilisateur de te communiquer son identifiant.
bot.command('id', async (ctx) => { if (ctx.chat.type === 'private') await ctx.reply(`🆔 Ton identifiant Telegram : ${ctx.from.id}`); });

bot.command('start', async (ctx) => {
  if (ctx.chat.type !== 'private') return;
  if (!ownerId) {
    ownerId = String(ctx.from.id);
    await db.config.upsert({ where: { key: 'ownerId' }, update: { value: ownerId }, create: { key: 'ownerId', value: ownerId } });
    await ctx.reply(`🎉 Rebecca est initialisée. Ton identifiant administrateur est ${ownerId}. Ajoute aussi OWNER_ID=${ownerId} dans les variables Render pour le conserver après redéploiement.`);
  }
  if (!allowed(ctx)) return ctx.reply(`🔒 Rebecca est un bot privé de diffusion. Ton identifiant : ${ctx.from.id}`);
  await ctx.reply('🎉', { entities: [] }).catch(() => {});
  await ctx.reply('✨ Bienvenue dans Rebecca 👋\n\n🎬 Envoie-moi tes vidéos et fichiers, choisis les canaux, puis publie immédiatement ou programme la diffusion.', { reply_markup: mainMenu() });
});

bot.command(['aide', 'help'], async (ctx) => {
  if (!allowed(ctx)) return;
  await ctx.reply('📖 Commandes Rebecca :\n\n🏠 /start — menu principal\n📤 /diffuser — préparer une diffusion\n✅ /terminer — terminer l’envoi des fichiers\n❌ /annuler — annuler le brouillon\n📡 /canaux — afficher les canaux\n🕒 /programmees — publications à venir\n📊 /historique — dernières diffusions\n🆔 /id — ton identifiant\n' + (owner(ctx) ? '➕ /ajouter ID — donner l’accès\n➖ /retirer ID — retirer l’accès\n👥 /utilisateurs — liste des accès\n' : '') + '\nAjoute Rebecca comme administratrice de chaque canal avec le droit de publier. Ensuite, envoie /diffuser, transmets tes médias, puis /terminer.');
});

// Enregistrement automatique des canaux où Rebecca est ajoutée comme administratrice.
bot.on('my_chat_member', async (ctx) => {
  const { chat, new_chat_member: member } = ctx.myChatMember;
  if (chat.type !== 'channel') return;
  if (member.status === 'administrator') {
    // Un inconnu ne doit pas pouvoir inscrire son canal dans tes destinations.
    if (!allowed(ctx) && !(await db.channel.findUnique({ where: { id: String(chat.id) } }))) {
      if (ownerId) await bot.api.sendMessage(ownerId, `⚠️ Canal ignoré (ajouté par un utilisateur non autorisé, ID ${ctx.from.id}) : ${chat.title || chat.id}`);
      return;
    }
    await db.channel.upsert({ where: { id: String(chat.id) }, update: { title: chat.title || chat.username || String(chat.id), username: chat.username ? `@${chat.username}` : null }, create: { id: String(chat.id), title: chat.title || chat.username || String(chat.id), username: chat.username ? `@${chat.username}` : null, addedBy: String(ctx.from.id) } });
    const saved = await db.channel.findUnique({ where: { id: String(chat.id) } });
    const holder = saved?.addedBy || ownerId;
    if (holder) await bot.api.sendMessage(holder, `✅ Canal ajouté à ton compte : ${chat.title || chat.username || chat.id}`).catch(() => {});
  } else if (member.status === 'left' || member.status === 'kicked' || member.status === 'member') {
    await db.channel.deleteMany({ where: { id: String(chat.id) } });
  }
});

bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return;
  if (!ownerId) return next();
  if (allowed(ctx)) return next();
  if (ctx.callbackQuery) return ctx.answerCallbackQuery({ text: 'Accès réservé à l’administrateur.', show_alert: true });
  if (ctx.message) return ctx.reply(`🔒 Accès réservé. Transmets cet identifiant à l’administrateur : ${ctx.from.id}`);
});

bot.command('ajouter', async (ctx) => {
  if (!owner(ctx)) return ctx.reply('⛔ Seul le propriétaire peut donner un accès.');
  const [id, ...rest] = ctx.match.trim().split(/\s+/);
  if (!/^\d{5,15}$/.test(id)) return ctx.reply('Usage : /ajouter 123456789 Nom\nLa personne obtient son identifiant en envoyant /id à Rebecca.');
  if (id === String(ownerId)) return ctx.reply('Tu es déjà le propriétaire.');
  const name = rest.join(' ').slice(0, 60) || null;
  await db.access.upsert({ where: { id }, update: { name }, create: { id, name } });
  guests.add(id);
  await ctx.reply(`✅ Accès accordé à ${name || id}.`);
  await bot.api.sendMessage(id, '✅ Ton compte Rebecca est activé.\n➕ Ajoute le bot comme administrateur de tes canaux, puis envoie /start.').catch(() => ctx.reply('Cette personne doit d’abord envoyer /start à Rebecca.'));
});
bot.command('retirer', async (ctx) => {
  if (!owner(ctx)) return ctx.reply('⛔ Seul le propriétaire peut retirer un accès.');
  const id = ctx.match.trim();
  if (!guests.has(id)) return ctx.reply('Usage : /retirer 123456789 (voir /utilisateurs).');
  guests.delete(id);
  drafts.delete(id);
  await db.access.deleteMany({ where: { id } });
  const { count } = await db.broadcast.updateMany({ where: { ownerId: id, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } });
  await ctx.reply(`🚫 Accès retiré. Diffusions programmées annulées : ${count}.`);
});
bot.command('utilisateurs', async (ctx) => {
  if (!owner(ctx)) return;
  const rows = await db.access.findMany({ orderBy: { addedAt: 'asc' } });
  await ctx.reply(rows.length ? rows.map((u) => `👤 ${u.name || 'Sans nom'} — ${u.id}`).join('\n') : '👥 Aucun utilisateur ajouté.');
});

// Découpe les longues listes en plusieurs messages (limite Telegram : 4096 caractères).
async function sendLong(chatId, text) {
  let part = '';
  for (const line of text.split('\n')) {
    if (part && part.length + line.length > 3900) { await bot.api.sendMessage(chatId, part); part = ''; }
    part += (part ? '\n' : '') + line.slice(0, 3900);
  }
  if (part) await bot.api.sendMessage(chatId, part);
}
// Chaque compte ne voit que ses canaux.
async function listChannels(userId) {
  const where = String(userId) === String(ownerId) ? { OR: [{ addedBy: null }, { addedBy: String(userId) }] } : { addedBy: String(userId) };
  return db.channel.findMany({ where, orderBy: { title: 'asc' } });
}
function channelKeyboard(userId, selected, page = 0) {
  return async () => {
    const all = await listChannels(userId);
    const start = page * PAGE_SIZE;
    const shown = all.slice(start, start + PAGE_SIZE);
    const kb = new InlineKeyboard();
    for (const c of shown) kb.text(`${selected.includes(c.id) ? '☑️' : '▫️'} ${(c.title || c.id).slice(0, 35)}`, `toggle:${c.id}:${page}`).row();
    if (all.length > PAGE_SIZE) {
      if (page > 0) kb.text('⬅️', `page:${page - 1}`);
      if (start + PAGE_SIZE < all.length) kb.text('➡️', `page:${page + 1}`);
      kb.row();
    }
    kb.text('✅ Tout sélectionner', 'selectall').text('🧹 Vider', 'clear').row();
    kb.text(`Continuer ➡️ (${selected.length}/${all.length})`, 'choose_time').row().text('❌ Annuler', 'cancel');
    return kb;
  };
}

async function sendAccount(ctx) {
  const id = String(ctx.from.id);
  const channels = await listChannels(id);
  const scheduled = await db.broadcast.count({ where: { ownerId: id, status: 'SCHEDULED' } });
  await sendLong(ctx.chat.id, `👤 Mon compte\n🆔 ${id}\n${owner(ctx) ? '👑 Propriétaire' : '⭐ Utilisateur'}\n📡 Canaux : ${channels.length}\n🕒 Programmées : ${scheduled}\n\n➕ Pour ajouter un canal : ajoute ce bot comme administrateur de ton canal, avec le droit de publier.`);
}
bot.command('compte', async (ctx) => { if (allowed(ctx)) await sendAccount(ctx); });

bot.command('diffuser', async (ctx) => {
  if (!allowed(ctx)) return;
  drafts.set(String(ctx.from.id), { step: 'files', sourceChat: String(ctx.chat.id), messageIds: [], selected: [], caption: '', captionEntities: [], captionId: null });
  await ctx.reply('📥 Envoie maintenant tes textes (gras, liens, emojis Premium), vidéos, images, audios ou documents. Tu peux en envoyer plusieurs. Quand tu as terminé, tape /terminer.');
});
bot.command('publier', async (ctx) => {
  if (!allowed(ctx)) return;
  await ctx.reply('💡 Pour préparer une nouvelle publication, utilise /diffuser.');
});
bot.command('terminer', async (ctx) => {
  if (!allowed(ctx)) return;
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'files' || !d.messageIds.length) return ctx.reply('⚠️ Aucun fichier reçu. Commence par /diffuser.');
  d.step = 'channels';
  const kb = await (await channelKeyboard(ctx.from.id, d.selected))();
  await ctx.reply(`📡 Choisis les canaux de destination.\nFichiers reçus : ${d.messageIds.length}`, { reply_markup: kb });
});
bot.command('annuler', async (ctx) => { if (!allowed(ctx)) return; drafts.delete(String(ctx.from.id)); await ctx.reply('🗑️ Brouillon annulé.'); });

bot.command('canaux', async (ctx) => {
  if (!allowed(ctx)) return;
  const channels = await listChannels(ctx.from.id);
  await sendLong(ctx.chat.id, channels.length ? channels.map((c, i) => `${i + 1}. ${c.title}${c.username ? ` (${c.username})` : ''}`).join('\n') : '📭 Aucun canal connecté. Ajoute Rebecca comme administratrice à un canal.');
});
bot.command('programmees', async (ctx) => {
  if (!allowed(ctx)) return;
  const rows = await db.broadcast.findMany({ where: { status: 'SCHEDULED', ...scope(ctx) }, orderBy: { scheduledAt: 'asc' }, take: 30 });
  if (!rows.length) return ctx.reply('📭 Aucune diffusion programmée.');
  for (const r of rows) await ctx.reply(`📦 ${r.id}\n${new Date(r.scheduledAt).toLocaleString('fr-FR', { timeZone: TIMEZONE })}\n📡 Canaux : ${r.channelIds.length}`, { reply_markup: new InlineKeyboard().text('❌ Annuler', `deletejob:${r.id}`) });
});
bot.command('historique', async (ctx) => {
  if (!allowed(ctx)) return;
  const rows = await db.broadcast.findMany({ where: { status: { in: ['PUBLISHED', 'PARTIAL', 'FAILED'] }, ...scope(ctx) }, orderBy: { createdAt: 'desc' }, take: 10 });
  await ctx.reply(rows.length ? rows.map((r) => `${r.status === 'PUBLISHED' ? '✅' : r.status === 'PARTIAL' ? '⚠️' : '❌'} ${r.createdAt.toLocaleString('fr-FR', { timeZone: TIMEZONE })} — ${r.results?.filter?.((x) => x.ok).length || 0}/${r.channelIds.length} canaux`).join('\n') : '📭 Aucune diffusion dans l’historique.');
});

bot.on('message', async (ctx, next) => {
  if (!allowed(ctx) || ctx.chat.type !== 'private') return next();
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'files' || !ctx.message || ctx.message.text?.startsWith('/')) return next();
  if (!mediaMessage(ctx.message)) return ctx.reply('🚫 Type non pris en charge. Envoie un texte, une vidéo, une image, un audio ou un document.');
  d.messageIds.push(ctx.message.message_id);
  if (captionable(ctx.message)) d.captionId = Math.min(d.captionId ?? Infinity, ctx.message.message_id);
  await ctx.reply(`✅ ${fileLabel(ctx.message)} reçu (${d.messageIds.length}). Envoie les autres fichiers ou tape /terminer.`);
});

bot.on('callback_query:data', async (ctx) => {
  if (!allowed(ctx)) return;
  const [action, value, pageArg] = ctx.callbackQuery.data.split(':');
  const id = String(ctx.from.id);
  const d = drafts.get(id);
  if (action === 'choose_time' && d?.step === 'channels' && !d.selected.length) return ctx.answerCallbackQuery({ text: 'Sélectionne au moins un canal.', show_alert: true });
  await ctx.answerCallbackQuery();
  if (action === 'account') return sendAccount(ctx);
  if (action === 'help') return ctx.reply('Utilise /diffuser, envoie tes médias, puis /terminer. Sélectionne les canaux et choisis publication immédiate ou programmée.');
  if (action === 'new') return ctx.reply('Commence par /diffuser pour envoyer tes fichiers.');
  if (action === 'channels') return sendLong(ctx.chat.id, (await listChannels(ctx.from.id)).map((c) => `• ${c.title}`).join('\n') || 'Aucun canal connecté.');
  if (action === 'scheduled') return ctx.reply('Utilise /programmees pour voir ou annuler les diffusions à venir.');
  if (action === 'history') return ctx.reply('Utilise /historique pour consulter les dernières diffusions.');
  if (action === 'cancel') { drafts.delete(id); return ctx.editMessageText('🗑️ Diffusion annulée.'); }
  if (action === 'toggle' && d?.step === 'channels') {
    d.selected = d.selected.includes(value) ? d.selected.filter((x) => x !== value) : [...d.selected, value];
    return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(ctx.from.id, d.selected, Number(pageArg) || 0))() });
  }
  if (action === 'page' && d?.step === 'channels') return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(ctx.from.id, d.selected, Number(value)))() });
  if (action === 'selectall' && d?.step === 'channels') { d.selected = (await listChannels(ctx.from.id)).map((c) => c.id); return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(ctx.from.id, d.selected))() }); }
  if (action === 'clear' && d?.step === 'channels') { d.selected = []; return ctx.editMessageReplyMarkup({ reply_markup: await (await channelKeyboard(ctx.from.id, d.selected))() }); }
  if (action === 'choose_time' && d?.step === 'channels') {
    d.step = 'caption';
    return ctx.editMessageText('✍️ Envoie une légende commune (tu peux utiliser le gras et les emojis Premium), ou tape /sanslegende. Pour publier un texte séparé avec son formatage, envoie-le pendant la collecte des fichiers avant /terminer.');
  }
  if (action === 'now' && d?.step === 'when') {
    drafts.delete(id);
    await ctx.editMessageText('🚀 Diffusion lancée. Je t’enverrai le résultat.');
    await createAndPublish(d, id, null);
    return;
  }
  if (action === 'schedule' && d?.step === 'when') {
    d.step = 'date';
    return ctx.editMessageText('📅 Envoie la date et l’heure au format JJ/MM/AAAA HH:MM (heure de Brazzaville). Exemple : 28/12/2026 18:30.');
  }
  if (action === 'deletejob') {
    const row = await db.broadcast.findUnique({ where: { id: value } });
    if (row && row.status === 'SCHEDULED' && (owner(ctx) || row.ownerId === id)) await db.broadcast.update({ where: { id: value }, data: { status: 'CANCELLED' } });
    return ctx.editMessageText('🗑️ Programmation annulée si elle était encore en attente.');
  }
});

bot.command('sanslegende', async (ctx) => {
  if (!allowed(ctx)) return;
  const d = drafts.get(String(ctx.from.id));
  if (!d || d.step !== 'caption') return ctx.reply('Aucune diffusion en attente de légende.');
  d.caption = '';
  d.step = 'when';
  await ctx.reply('⏰ Quand publier ?', { reply_markup: new InlineKeyboard().text('🚀 Maintenant', 'now').row().text('📅 Programmer', 'schedule').row().text('❌ Annuler', 'cancel') });
});

bot.on('message:text', async (ctx, next) => {
  if (!allowed(ctx)) return next();
  const d = drafts.get(String(ctx.from.id));
  if (!d) return next();
  if (d.step === 'caption' && !ctx.message.text.startsWith('/')) {
    d.caption = ctx.message.text.slice(0, 1024);
    d.captionEntities = (ctx.message.entities || []).filter((e) => e.offset + e.length <= d.caption.length);
    d.step = 'when';
    return ctx.reply('⏰ Quand publier ?', { reply_markup: new InlineKeyboard().text('🚀 Maintenant', 'now').row().text('📅 Programmer', 'schedule').row().text('❌ Annuler', 'cancel') });
  }
  if (d.step === 'date') {
    const m = ctx.message.text.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return ctx.reply('⚠️ Format attendu : JJ/MM/AAAA HH:MM.');
    const [, ds, ms, ys, hs, mins] = m;
    // Africa/Brazzaville est UTC+1 : conversion explicite pour ne pas dépendre du fuseau du serveur Render.
    const date = new Date(Date.UTC(Number(ys), Number(ms) - 1, Number(ds), Number(hs) - 1, Number(mins)));
    const check = new Date(Date.UTC(Number(ys), Number(ms) - 1, Number(ds)));
    if (check.getUTCFullYear() !== Number(ys) || check.getUTCMonth() !== Number(ms) - 1 || check.getUTCDate() !== Number(ds) || date.getTime() <= Date.now()) return ctx.reply('❌ Date invalide ou déjà passée. Réessaie.');
    drafts.delete(String(ctx.from.id));
    await createAndPublish(d, String(ctx.from.id), date);
    return ctx.reply(`🗓️ Diffusion programmée pour ${date.toLocaleString('fr-FR', { timeZone: TIMEZONE })}.`);
  }
  return next();
});

async function createAndPublish(d, userId, scheduledAt) {
  const row = await db.broadcast.create({ data: { ownerId: userId, sourceChat: d.sourceChat, messageIds: d.messageIds, channelIds: d.selected, caption: d.caption || null, captionEntities: d.captionEntities || [], captionId: d.captionId, scheduledAt, status: scheduledAt ? 'SCHEDULED' : 'PENDING' } });
  // Lancée sans attendre : le webhook répond tout de suite et Rebecca reste disponible.
  if (!scheduledAt) launch(row.id);
}

function launch(broadcastId) {
  const job = publish(broadcastId).catch((e) => console.error('Erreur diffusion :', broadcastId, e)).finally(() => running.delete(job));
  running.add(job);
}

let nextSlot = 0;
async function send(weight, call) {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + weight * GAP_MS;
    if (at > now) await sleep(at - now);
    try {
      return await call();
    } catch (error) {
      // Seul le refus « trop de requêtes » est réessayé : un autre échec pourrait créer des doublons.
      if (error.error_code !== 429 || attempt >= 5) throw error;
      await sleep(((error.parameters?.retry_after || 1) + 0.5) * 1000);
    }
  }
}

async function copyToChannel(row, channelId) {
  // copyMessages exige des identifiants croissants ; il envoie jusqu'à 100 messages d'un coup et garde les albums.
  const ids = [...row.messageIds].sort((x, y) => x - y);
  const copyGroup = async (group) => {
    for (let i = 0; i < group.length; i += 100) {
      const part = group.slice(i, i + 100);
      const sent = await send(part.length, () => bot.api.copyMessages(channelId, row.sourceChat, part));
      if (sent.length < part.length) throw new Error(`${part.length - sent.length} message(s) non copié(s)`);
    }
  };
  const k = row.caption ? ids.indexOf(row.captionId) : -1;
  if (row.caption && k === -1) {
    // Aucun média pour porter la légende : elle est envoyée comme texte avant le contenu.
    await send(1, () => bot.api.sendMessage(channelId, row.caption, { entities: row.captionEntities || [] }));
  }
  if (k === -1) return copyGroup(ids);
  await copyGroup(ids.slice(0, k));
  await send(1, () => bot.api.copyMessage(channelId, row.sourceChat, ids[k], { caption: row.caption, caption_entities: row.captionEntities || [] }));
  await copyGroup(ids.slice(k + 1));
}

async function publish(broadcastId) {
  // Réservation atomique : une diffusion ne peut partir qu'une fois.
  const claim = await db.broadcast.updateMany({ where: { id: broadcastId, status: { in: ['PENDING', 'SCHEDULED'] } }, data: { status: 'PUBLISHING' } });
  if (!claim.count) return;
  const row = await db.broadcast.findUnique({ where: { id: broadcastId } });
  const permitted = await listChannels(row.ownerId);
  const titles = new Map(permitted.map((c) => [c.id, c.title]));
  row.channelIds = row.channelIds.filter((id) => titles.has(id));
  const started = Date.now();
  const results = new Array(row.channelIds.length);
  let next = 0;
  let done = 0;
  const bar = () => {
    const pct = Math.round((done / row.channelIds.length) * 100) || 0;
    const full = Math.floor(pct / 10);
    return `🚀 Diffusion en cours…\n${'🟩'.repeat(full)}${'⬜'.repeat(10 - full)} ${pct}%\n📡 ${done}/${row.channelIds.length} canaux`;
  };
  // L'affichage ne doit jamais bloquer ni faire échouer la diffusion.
  const progress = await bot.api.sendMessage(row.ownerId, bar()).catch(() => null);
  let shown = 0;
  const refresh = () => (progress ? bot.api.editMessageText(row.ownerId, progress.message_id, bar()).catch(() => {}) : null);
  const timer = setInterval(() => { if (done !== shown) { shown = done; refresh(); } }, 2000);
  const worker = async () => {
    while (next < row.channelIds.length) {
      const i = next++;
      const channelId = row.channelIds[i];
      const title = titles.get(channelId) || channelId;
      try {
        await copyToChannel(row, channelId);
        results[i] = { channelId, title, ok: true };
      } catch (error) {
        results[i] = { channelId, title, ok: false, error: error.description || error.message };
      }
      done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, row.channelIds.length) }, worker));
  clearInterval(timer);
  await refresh();
  const successes = results.filter((x) => x.ok).length;
  const status = successes === results.length ? 'PUBLISHED' : successes > 0 ? 'PARTIAL' : 'FAILED';
  await db.broadcast.update({ where: { id: row.id }, data: { status, publishedAt: new Date(), results } });
  const summary = results.map((r) => `${r.ok ? '✅' : '❌'} ${r.title}${r.error ? ` : ${r.error}` : ''}`).join('\n');
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  await sendLong(row.ownerId, `📊 Résultat de Rebecca : ${successes}/${results.length} canaux en ${seconds} s\n${summary}`);
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = await db.broadcast.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: new Date() } }, orderBy: { scheduledAt: 'asc' }, take: 5 });
    for (const row of due) launch(row.id);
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
    if (!ownerId) ownerId = (await db.config.findUnique({ where: { key: 'ownerId' } }))?.value || null;
    for (const u of await db.access.findMany()) guests.add(u.id);
    await bot.api.setWebhook(`${RENDER_EXTERNAL_URL.replace(/\/$/, '')}/webhook`, { secret_token: WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
    console.log('Rebecca est en ligne.');
    // Réveil : le backend appelle sa propre adresse publique toutes les 5 minutes.
    const healthUrl = `${RENDER_EXTERNAL_URL.replace(/\/$/, '')}/health`;
    setInterval(() => fetch(healthUrl).catch((e) => console.error('Réveil impossible :', e.message)), 5 * 60 * 1000);
    setInterval(() => tick().catch((e) => console.error('Erreur programmation :', e)), 15000);
  } catch (e) { console.error('Initialisation webhook impossible :', e); process.exit(1); }
});

async function shutdown() { await bot.stop(); await Promise.allSettled([...running]); await db.$disconnect(); server.close(() => process.exit(0)); }
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

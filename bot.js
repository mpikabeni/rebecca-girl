import { createServer } from "node:http";
import { Bot, InlineKeyboard, webhookCallback } from "grammy";
import { PrismaClient } from "@prisma/client";

const { BOT_TOKEN, OWNER_ID, WEBHOOK_SECRET, RENDER_EXTERNAL_URL,
  TIMEZONE = "Africa/Brazzaville", PORT = 3000 } = process.env;
const db = new PrismaClient();
const bot = new Bot(BOT_TOKEN);
const DAYS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const LANGS = ["VF", "VOSTFR", "VF+VOSTFR"];

const get = async (key, def = null) => (await db.config.findUnique({ where: { key } }))?.value ?? def;
const set = (key, value) => db.config.upsert({ where: { key }, update: { value }, create: { key, value } });
const getDraft = async () => JSON.parse(await get("draft", "null"));
const saveDraft = (d) => set("draft", JSON.stringify(d));

// Canal ajouté ou retiré : mémorisé automatiquement
bot.on("my_chat_member", async (ctx) => {
  const { chat, from, new_chat_member: m } = ctx.myChatMember;
  if (chat.type !== "channel") return;
  const id = String(chat.id);
  if (m.status === "administrator" && String(from.id) === OWNER_ID) {
    await db.channel.upsert({ where: { id }, update: { title: chat.title }, create: { id, title: chat.title } });
    await bot.api.sendMessage(OWNER_ID, `✅ Canal ajouté : ${chat.title}`);
  } else if (m.status !== "administrator") {
    await db.channel.deleteMany({ where: { id } });
  }
});

// Bot personnel : seul le propriétaire peut l'utiliser
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== "private") return;
  if (!OWNER_ID) return ctx.reply(`Ton identifiant : ${ctx.from.id} (à mettre dans OWNER_ID)`);
  if (String(ctx.from.id) === OWNER_ID) await next();
});

bot.command(["start", "aide"], (ctx) => ctx.reply(
`Bonjour, je suis Rebecca 👋
/publier : publier des épisodes
/semaine : écrire ou modifier tout ton planning du lundi au vendredi
/serie Nom | VF | lundi | 18:00 | 1 : ajouter ou modifier le planning
/planning : voir le planning et les fichiers en attente
/attente : voir ou annuler les publications programmées
/supprimer Nom : supprimer une série
/canaux : voir les canaux
/sticker hebdo ou /sticker fini : enregistrer l'autocollant
/texte Ton message : texte pour encourager les réactions
/modele EPISODE {numero} {langue} : texte sous les vidéos ({titre} possible)
/annuler : annuler`));

// Prochain créneau (jour + heure) dans ton fuseau
const localNow = () => new Date(new Date().toLocaleString("en-US", { timeZone: TIMEZONE }));
function nextSlot(day, hour) {
  const local = localNow(), t = new Date(local);
  const [h, m] = hour.split(":").map(Number);
  t.setHours(h, m, 0, 0);
  t.setDate(t.getDate() + ((DAYS.indexOf(day) - t.getDay() + 7) % 7));
  if (t <= local) t.setDate(t.getDate() + 7);
  return Date.now() + (t - local);
}
const queued = async (id) => JSON.parse(await get(`queue_${id}`, "null"));
const unqueue = (id) => db.config.deleteMany({ where: { key: `queue_${id}` } });
const fmt = (at) => new Date(at).toLocaleString("fr-FR", { timeZone: TIMEZONE, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

bot.command("serie", async (ctx) => {
  const [name, lang = "", day = "", hour = "", num] = ctx.match.split("|").map((s) => s.trim());
  const data = { lang: lang.toUpperCase(), day: day.toLowerCase(), hour };
  if (num) data.next = Number(num);
  if (!name || !LANGS.includes(data.lang) || !DAYS.includes(data.day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hour) || (num && !Number.isInteger(data.next)))
    return ctx.reply("Format : /serie Nom | VF, VOSTFR ou VF+VOSTFR | lundi | 18:00 | 1");
  const s = await db.series.upsert({ where: { name }, update: data, create: { name, ...data } });
  const job = await queued(s.id);
  if (job?.planning) await set(`queue_${s.id}`, JSON.stringify({ ...job, lang: s.lang, num: s.next, at: nextSlot(s.day, s.hour) }));
  await ctx.reply(`✅ ${name} : épisode ${s.next} ${s.lang}, chaque ${s.day} à ${s.hour}`);
});
async function schedule(ctx, d, at, planning = false) {
  const key = d.type === "hebdo" ? `queue_${d.seriesId}` : `queue_f${Date.now()}`;
  await set(key, JSON.stringify({ ...d, at, planning }));
  await saveDraft(null);
  await ctx.reply(`📦 Programmé : ${fmt(at)}. Ne supprime pas les fichiers de notre discussion.`);
}
const jobs = () => db.config.findMany({ where: { key: { startsWith: "queue_" } } });
bot.command("attente", async (ctx) => {
  const list = await jobs();
  if (!list.length) return ctx.reply("Rien en attente.");
  for (const row of list) {
    const j = JSON.parse(row.value);
    await ctx.reply(`${j.title} (${j.lang}), dès l'épisode ${j.num} : ${fmt(j.at)}`,
      { reply_markup: new InlineKeyboard().text("❌ Annuler", `del:${row.key}`) });
  }
});
bot.command(["planning", "series"], async (ctx) => {
  const list = await db.series.findMany();
  list.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.hour.localeCompare(b.hour));
  const lines = [];
  for (const s of list) {
    const job = await queued(s.id);
    lines.push(`• ${s.day} ${s.hour} : ${s.name}, épisode ${s.next} ${s.lang}\n  ${job ? "📦 programmé " + fmt(job.at) : "⚠️ fichiers à envoyer"}`);
  }
  await ctx.reply(lines.join("\n") || "Planning vide.");
});
bot.command("supprimer", async (ctx) => {
  const s = await db.series.findUnique({ where: { name: ctx.match.trim() } });
  if (!s) return ctx.reply("Série introuvable.");
  await unqueue(s.id);
  await db.series.delete({ where: { id: s.id } });
  await ctx.reply("Supprimée.");
});
bot.command("semaine", async (ctx) => {
  const work = DAYS.slice(1, 6);
  if (!ctx.match.trim()) {
    const list = await db.series.findMany();
    list.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.hour.localeCompare(b.hour));
    const text = list.map((s) => `${s.day} | ${s.hour} | ${s.name} | ${s.lang}`).join("\n")
      || "lundi | 18:00 | Série A | VF\nmardi | 20:00 | Série B | VOSTFR";
    return ctx.reply(`Copie, modifie et renvoie ce message :\n\n/semaine\n${text}`);
  }
  const rows = [], names = new Set();
  for (const line of ctx.match.trim().split("\n").filter((l) => l.trim())) {
    const [day = "", hour = "", name = "", lang = "", num] = line.split("|").map((v) => v.trim());
    const row = { day: day.toLowerCase(), hour, name, lang: lang.toUpperCase() };
    if (num) row.next = Number(num);
    if (!work.includes(row.day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hour) || !name || names.has(name)
      || !LANGS.includes(row.lang) || (num && !Number.isInteger(row.next)))
      return ctx.reply(`Ligne incorrecte ou nom répété, rien n'a changé :\n${line}`);
    names.add(name);
    rows.push(row);
  }
  for (const old of await db.series.findMany({ where: { name: { notIn: [...names] } } })) {
    await unqueue(old.id);
    await db.series.delete({ where: { id: old.id } });
  }
  for (const row of rows) {
    const s = await db.series.upsert({ where: { name: row.name }, update: row, create: row });
    const job = await queued(s.id);
    if (job) await set(`queue_${s.id}`, JSON.stringify({ ...job, lang: s.lang, num: s.next, at: job.planning ? nextSlot(s.day, s.hour) : job.at }));
  }
  await ctx.reply(`✅ Planning enregistré (${rows.length} séries). Vérifie avec /planning.`);
});
bot.command("canaux", async (ctx) => {
  const list = await db.channel.findMany();
  await ctx.reply(list.map((c) => `• ${c.title}`).join("\n") || "Aucun canal. Ajoute-moi comme administrateur.");
});
bot.command("sticker", async (ctx) => {
  const type = ctx.match.trim().toLowerCase();
  if (!["hebdo", "fini"].includes(type)) return ctx.reply("Écris /sticker hebdo ou /sticker fini");
  await set("await_sticker", type);
  await ctx.reply(`Envoie-moi l'autocollant « ${type} ».`);
});
bot.command("texte", async (ctx) => {
  if (!ctx.match) return ctx.reply("Écris /texte suivi de ton message.");
  await set("reaction", ctx.match);
  await ctx.reply("✅ Texte enregistré.");
});
bot.command("modele", async (ctx) => {
  if (!ctx.match) return ctx.reply("Exemple : /modele EPISODE {numero} {langue}");
  await set("template", ctx.match);
  await ctx.reply("✅ Modèle enregistré.");
});
bot.command("annuler", async (ctx) => { await saveDraft(null); await ctx.reply("Annulé."); });
bot.command("publier", async (ctx) => {
  await saveDraft(null);
  await ctx.reply("Quel type ?", { reply_markup: new InlineKeyboard()
    .text("📅 Hebdomadaire", "type:hebdo").text("✅ Déjà finie", "type:fini") });
});

async function channelKeyboard(selected) {
  const kb = new InlineKeyboard();
  for (const c of await db.channel.findMany({ orderBy: { title: "asc" } }))
    kb.text(`${selected.includes(c.id) ? "☑️" : "⬜"} ${c.title}`, `ch:${c.id}`).row();
  return kb.text("Tous", "ch:all").text("🚀 Publier", "go").row().text("❌ Annuler", "cancel");
}
const askChannels = async (ctx, d) => {
  d.step = "channels"; d.selected = [];
  await saveDraft(d);
  await ctx.reply("Dans quels canaux ?", { reply_markup: await channelKeyboard([]) });
};

bot.on("callback_query:data", async (ctx) => {
  await ctx.answerCallbackQuery();
  const [action, value] = ctx.callbackQuery.data.split(":");
  if (action === "type" && value === "hebdo") {
    const kb = new InlineKeyboard();
    for (const s of await db.series.findMany()) kb.text(`${s.name} (ép. ${s.next})`, `s:${s.id}`).row();
    return ctx.reply(kb.inline_keyboard[0].length ? "Quelle série ?" : "Crée d'abord une série avec /serie", { reply_markup: kb });
  }
  if (action === "type") return ctx.reply("Quelle langue ?", { reply_markup: new InlineKeyboard()
    .text("VF", "lang:VF").text("VOSTFR", "lang:VOSTFR") });
  if (action === "lang") {
    await saveDraft({ type: "fini", lang: value, step: "info", files: [] });
    return ctx.reply("Écris : Titre | numéro du premier épisode\nExemple : Ma série | 1");
  }
  if (action === "s") {
    const s = await db.series.findUnique({ where: { id: Number(value) } });
    if (!s) return;
    await saveDraft({ type: "hebdo", seriesId: s.id, title: s.name, lang: s.lang, num: s.next, step: "files", files: [] });
    const order = s.lang === "VF+VOSTFR" ? " (d'abord la VF, puis la VOSTFR)" : "";
    return ctx.reply(`Envoie les 2 fichiers de l'épisode ${s.next}${order}.`);
  }
  if (action === "del") {
    await db.config.deleteMany({ where: { key: value } });
    return ctx.editMessageText("Programmation annulée.");
  }
  if (action === "cancel") { await saveDraft(null); return ctx.editMessageText("Annulé."); }
  const d = await getDraft();
  if (!d) return ctx.reply("Cette publication n'est plus active. Refais /publier.");
  if (action === "done" && d.step === "files") {
    if (!d.files.length) return ctx.reply("Envoie au moins un fichier.");
    return askChannels(ctx, d);
  }
  if (d.step === "when") {
    if (action === "pick") {
      await saveDraft({ ...d, step: "date" });
      return ctx.editMessageText("Écris la date et l'heure, exemple : 28/12 18:30");
    }
    if (action === "now") {
      await saveDraft(null);
      if (d.type === "hebdo") await unqueue(d.seriesId);
      await ctx.editMessageText("⏳ Publication en cours…");
      publish(d).catch(console.error);
    }
    if (action === "later" && d.type === "hebdo") {
      const series = await db.series.findUnique({ where: { id: d.seriesId } });
      if (series) await schedule(ctx, d, nextSlot(series.day, series.hour), true);
    }
    return;
  }
  if (d.step !== "channels") return;
  if (action === "ch") {
    const all = (await db.channel.findMany()).map((c) => c.id);
    d.selected = value === "all" ? (d.selected.length === all.length ? [] : all)
      : d.selected.includes(value) ? d.selected.filter((i) => i !== value) : [...d.selected, value];
    await saveDraft(d);
    return ctx.editMessageReplyMarkup({ reply_markup: await channelKeyboard(d.selected) });
  }
  if (action === "go") {
    if (!d.selected.length) return ctx.reply("Choisis au moins un canal.");
    await saveDraft({ ...d, step: "when" });
    const kb = new InlineKeyboard().text("🚀 Maintenant", "now").row().text("📆 Choisir date et heure", "pick").row();
    if (d.type === "hebdo") kb.text("🕒 Créneau du planning", "later").row();
    return ctx.editMessageText("Quand publier ?", { reply_markup: kb.text("❌ Annuler", "cancel") });
  }
});

async function publish(d) {
  const template = await get("template", "EPISODE {numero} {langue}");
  const sticker = await get(`sticker_${d.type}`);
  const reaction = await get("reaction", "Réagissez si vous avez aimé ❤️🔥");
  const files = [...d.files].sort((a, b) => a - b);
  const report = [];
  let ok = 0;
  for (const id of d.selected) {
    const name = (await db.channel.findUnique({ where: { id } }))?.title ?? id;
    try {
      for (const [i, messageId] of files.entries()) {
        const numero = d.type === "hebdo" ? d.num : d.num + i;
        const langue = d.lang === "VF+VOSTFR" ? ["VF", "VOSTFR"][i] : d.lang;
        const caption = template.replace("{numero}", numero).replace("{langue}", langue).replace("{titre}", d.title);
        await bot.api.copyMessage(id, OWNER_ID, messageId, { caption });
        await new Promise((r) => setTimeout(r, 3100)); // limites de Telegram
      }
      if (sticker) await bot.api.sendSticker(id, sticker);
      await bot.api.sendMessage(id, reaction);
      ok++;
      report.push(`✅ ${name}`);
    } catch (e) {
      report.push(`❌ ${name} : ${e.description ?? e.message}`);
    }
  }
  if (ok && d.type === "hebdo") await db.series.updateMany({ where: { id: d.seriesId }, data: { next: d.num + 1 } });
  await bot.api.sendMessage(OWNER_ID, report.join("\n"));
}

bot.on("message:sticker", async (ctx) => {
  const type = await get("await_sticker");
  if (!type) return;
  await set(`sticker_${type}`, ctx.message.sticker.file_id);
  await set("await_sticker", "");
  await ctx.reply("✅ Autocollant enregistré.");
});

bot.on(["message:video", "message:document"], async (ctx) => {
  const d = await getDraft();
  if (d?.step !== "files") return ctx.reply("Commence par /publier.");
  d.files.push(ctx.message.message_id);
  await saveDraft(d);
  if (d.type === "hebdo") {
    if (d.files.length < 2) return ctx.reply("Reçu 1/2.");
    return askChannels(ctx, d);
  }
  await ctx.reply(`Reçu : ${d.files.length}`, { reply_markup: new InlineKeyboard().text("✔️ J'ai tout envoyé", "done") });
});

bot.on("message:text", async (ctx) => {
  const d = await getDraft();
  if (d?.step === "date") {
    const m = ctx.message.text.trim().match(/^(\d{1,2})\/(\d{1,2})\s+([01]?\d|2[0-3])[:h]([0-5]\d)$/);
    if (!m) return ctx.reply("Exemple : 28/12 18:30");
    const [day, month, h, min] = m.slice(1).map(Number);
    const local = localNow();
    const t = new Date(local.getFullYear() + (month - 1 < local.getMonth() ? 1 : 0), month - 1, day, h, min);
    if (t.getDate() !== day || t.getMonth() !== month - 1 || t <= local) return ctx.reply("Date invalide ou déjà passée.");
    return schedule(ctx, d, Date.now() + (t - local));
  }
  if (d?.step !== "info") return ctx.reply("Tape /aide");
  const [title, num] = ctx.message.text.split("|").map((s) => s.trim());
  if (!title || !Number.isInteger(Number(num))) return ctx.reply("Exemple : Ma série | 1");
  await saveDraft({ ...d, title, num: Number(num), step: "files" });
  await ctx.reply("Envoie les fichiers dans l'ordre des épisodes.");
});

bot.catch((e) => console.error(e.error));

// Vérifie le planning : publie à l'heure, rappelle le jour même s'il manque les fichiers
async function tick() {
  if (!OWNER_ID) return;
  const now = localNow(), today = now.toDateString();
  for (const row of await jobs()) {
    const job = JSON.parse(row.value);
    if (job.at <= Date.now() && (await db.config.deleteMany({ where: { key: row.key } })).count) await publish(job);
  }
  for (const s of await db.series.findMany()) {
    const job = await queued(s.id);
    if (!job && s.day === DAYS[now.getDay()] && now.getHours() >= 8 && (await get(`reminded_${s.id}`)) !== today) {
      await set(`reminded_${s.id}`, today);
      await bot.api.sendMessage(OWNER_ID, `⏰ ${s.name}, épisode ${s.next} ${s.lang} prévu à ${s.hour} : envoie les fichiers avec /publier`);
    }
  }
}

const handle = webhookCallback(bot, "http", { secretToken: WEBHOOK_SECRET });
createServer((req, res) => {
  if (req.method === "POST" && req.url === "/webhook") return handle(req, res).catch(console.error);
  res.end("Rebecca est en ligne");
}).listen(PORT, async () => {
  await bot.api.setWebhook(`${RENDER_EXTERNAL_URL}/webhook`, { secret_token: WEBHOOK_SECRET, max_connections: 1 });
  setInterval(() => fetch(RENDER_EXTERNAL_URL).catch(console.error), 5 * 60 * 1000);
  let busy = false;
  setInterval(() => { if (busy) return; busy = true; tick().catch(console.error).finally(() => (busy = false)); }, 30 * 1000);
});

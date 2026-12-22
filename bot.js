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
/planning : voir ou écrire tes rappels de la semaine
/attente : voir ou annuler les publications programmées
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
const fmt = (at) => new Date(at).toLocaleString("fr-FR", { timeZone: TIMEZONE, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

async function schedule(ctx, d, at) {
  const key = `queue_${Date.now()}`;
  await set(key, JSON.stringify({ ...d, at }));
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
const getPlan = async () => JSON.parse(await get("plan", "[]"));
bot.command("planning", async (ctx) => {
  const work = DAYS.slice(1, 6);
  if (!ctx.match.trim()) {
    const text = (await getPlan()).map((p) => `${p.day} | ${p.hour} | ${p.note}`).join("\n")
      || "lundi | 18:00 | Série A VF\nmardi | 20:00 | Série B VOSTFR";
    return ctx.reply(`Copie, modifie et renvoie ce message :\n\n/planning\n${text}`);
  }
  const rows = [];
  for (const line of ctx.match.trim().split("\n").filter((l) => l.trim())) {
    const [day = "", hour = "", ...rest] = line.split("|").map((v) => v.trim());
    const row = { day: day.toLowerCase(), hour, note: rest.join(" ") };
    if (!work.includes(row.day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hour) || !row.note)
      return ctx.reply(`Ligne incorrecte, rien n'a changé :\n${line}`);
    rows.push(row);
  }
  rows.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.hour.localeCompare(b.hour));
  await set("plan", JSON.stringify(rows));
  await ctx.reply(`✅ Planning enregistré : ${rows.length} rappel(s) chaque semaine.`);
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
  if (action === "type") { await saveDraft({ type: value, step: "lang", files: [] }); return ctx.reply("Quelle langue ?", { reply_markup: new InlineKeyboard()
    .text("VF", "lang:VF").text("VOSTFR", "lang:VOSTFR").text("VF+VOSTFR", "lang:VF+VOSTFR") }); }
  if (action === "lang") {
    const draft = await getDraft();
    if (draft?.step !== "lang") return;
    await saveDraft({ ...draft, lang: value, step: "info" });
    return ctx.reply("Numéro de l'épisode ? (titre facultatif)\nExemple : 5 ou 5 | Ma série");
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
      await ctx.editMessageText("⏳ Publication en cours…");
      publish(d).catch(console.error);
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
  const [num, title = ""] = ctx.message.text.split("|").map((s) => s.trim());
  if (!num || !Number.isInteger(Number(num))) return ctx.reply("Exemple : 5 ou 5 | Ma série");
  await saveDraft({ ...d, title, num: Number(num), step: "files" });
  await ctx.reply(d.type === "hebdo"
    ? "Envoie les 2 fichiers (avec VF+VOSTFR : d'abord la VF)."
    : "Envoie les fichiers dans l'ordre des épisodes.");
});

bot.catch((e) => console.error(e.error));

// Vérifie le planning : publie à l'heure, rappelle le jour même s'il manque les fichiers
async function tick() {
  if (!OWNER_ID) return;
  for (const row of await jobs()) {
    const job = JSON.parse(row.value);
    if (job.at <= Date.now() && (await db.config.deleteMany({ where: { key: row.key } })).count) await publish(job);
  }
  const now = localNow(), today = now.toDateString();
  const minutes = now.getHours() * 60 + now.getMinutes();
  for (const p of await getPlan()) {
    const [h, m] = p.hour.split(":").map(Number);
    const late = minutes - (h * 60 + m);
    const key = `reminded_${p.day}_${p.hour}_${p.note}`;
    if (p.day !== DAYS[now.getDay()] || late < 0 || late > 60 || (await get(key)) === today) continue;
    await set(key, today);
    await bot.api.sendMessage(OWNER_ID, `⏰ Rappel : ${p.note}\n/publier`);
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

// HR Quiz Academy — Telegram quiz botu (Cloudflare Workers + Durable Object)
import { DurableObject } from "cloudflare:workers";
import { parseFile } from "./parser.js";

const DEFAULT_TIMER = 30;           // hər suala standart saniyə
const TIMERS = [10, 15, 20, 30, 45, 60, 90, 120, 180, 300];
const MIN_PLAYERS = 2;              // qrupda yarışın başlaması üçün
const COUNTDOWN = 10;               // 2 nəfər hazır olduqdan sonra geri sayım (san.)
const PAUSE_AFTER = 3;              // ardıcıl neçə sual cavabsız qalsa, fasilə verilsin
const LET = "ABCDEFGHIJKL";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const code = (no) => "quiz_" + String(no).padStart(3, "0");
const num = (no) => "№" + String(no).padStart(3, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dur = (s) => (s < 60 || s % 60 ? `${s} saniyə` : `${s / 60} dəqiqə`);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const btn = (text, data) => ({ text, callback_data: data });
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

export default {
  async fetch(req, env) {
    const url = new URL(req.url), token = (env.BOT_TOKEN || "").trim();
    if (!token) return page("⚠️ Token əlavə edilməyib", "Cloudflare-də <b>Settings → Variables and Secrets</b> bölməsinə daxil olun, <b>BOT_TOKEN</b> adlı Secret əlavə edin, sonra bu səhifəni yeniləyin.");
    const bot = env.BOT.get(env.BOT.idFromName("main"));
    if (req.method === "POST" && url.pathname === "/webhook") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await hex("wh:" + token))) return new Response("no", { status: 403 });
      await bot.onUpdate(await req.json());
      return new Response("ok");
    }
    if (req.method === "GET" && url.pathname === "/") {
      const r = await bot.setup(url.origin);
      return page(r.title, r.html);
    }
    return new Response("Not found", { status: 404 });
  },
};

const page = (t, h) => new Response(`<!doctype html><html lang="az"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>HR Quiz Academy</title>
<body style="font:17px/1.6 system-ui;max-width:560px;margin:8vh auto;padding:0 20px;color:#14213d"><h1 style="font-size:26px">${t}</h1><p>${h}</p>`, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });

class TgError extends Error {
  constructor(method, r) { super(`${method}: ${r.description}`); this.code = r.error_code; this.retry = r.parameters?.retry_after; this.migrate = r.parameters?.migrate_to_chat_id; }
}

export class QuizBotDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.token = (env.BOT_TOKEN || "").trim();
    this.api = (env.TG_API || "https://api.telegram.org").replace(/\/$/, "");
    this.sql = ctx.storage.sql;
    this.busy = new Set();
    this.seen = new Set();
    for (const q of [
      `CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)`,
      `CREATE TABLE IF NOT EXISTS quizzes(no INTEGER PRIMARY KEY, title TEXT, descr TEXT DEFAULT '', timer INTEGER, created INTEGER, qs TEXT)`,
      `CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, quiz_no INTEGER, title TEXT, chat_id INTEGER, thread_id INTEGER, chat_title TEXT, kind TEXT, status TEXT, starter INTEGER, idx INTEGER DEFAULT -1, next_at INTEGER, timer INTEGER, qs TEXT, total INTEGER, lobby_msg INTEGER, empty INTEGER DEFAULT 0, fails INTEGER DEFAULT 0, created INTEGER, finished INTEGER)`,
      `CREATE INDEX IF NOT EXISTS s_chat ON sessions(chat_id, status)`,
      `CREATE INDEX IF NOT EXISTS s_quiz ON sessions(quiz_no, status)`,
      `CREATE TABLE IF NOT EXISTS players(sid INTEGER, uid INTEGER, name TEXT, correct INTEGER DEFAULT 0, wrong INTEGER DEFAULT 0, ms INTEGER DEFAULT 0, PRIMARY KEY(sid, uid)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS answers(sid INTEGER, idx INTEGER, uid INTEGER, ok INTEGER, PRIMARY KEY(sid, idx, uid)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS polls(id TEXT PRIMARY KEY, sid INTEGER, idx INTEGER, correct INTEGER, sent INTEGER, msg INTEGER) WITHOUT ROWID`,
    ]) this.sql.exec(q);
  }

  /* ---------- köməkçilər ---------- */
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  one(q, ...a) { return this.all(q, ...a)[0]; }
  get(k) { return this.one(`SELECT v FROM kv WHERE k=?`, k)?.v; }
  set(k, v) { v == null ? this.sql.exec(`DELETE FROM kv WHERE k=?`, k) : this.sql.exec(`INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, k, String(v)); }
  isOwner(id) { return String(id) === this.get("owner"); }

  async tg(method, body = {}) {
    const res = await fetch(`${this.api}/bot${this.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await res.json();
    if (!r.ok) throw new TgError(method, r);
    return r.result;
  }
  async try(method, body) { try { return await this.tg(method, body); } catch (e) { if (!/not modified|query is too old/.test(e.message)) console.log("ignored", e.message); return null; } }
  say(chat_id, text, kb, extra = {}) {
    return this.tg("sendMessage", { chat_id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}), ...extra });
  }
  async edit(m, text, kb) {
    const b = { chat_id: m.chat.id, message_id: m.message_id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: kb || [] } };
    try { await this.tg("editMessageText", b); }
    catch (e) { if (!/not modified/.test(e.message)) await this.say(m.chat.id, text, kb); }
  }
  async me() {
    if (!this._me || Date.now() - this._meAt > 300e3) { this._me = await this.tg("getMe"); this._meAt = Date.now(); }
    return this._me;
  }

  /* ---------- quraşdırma səhifəsi ---------- */
  async setup(origin) {
    let me;
    try { this._me = null; me = await this.me(); }
    catch (e) { return { title: "⚠️ Token düzgün deyil", html: "BOT_TOKEN dəyərini Cloudflare-də yoxlayın (əvvəlində və sonunda boşluq olmasın), sonra səhifəni yeniləyin." }; }
    const hook = origin + "/webhook", info = await this.tg("getWebhookInfo");
    if (info.url !== hook) {
      await this.tg("setWebhook", { url: hook, secret_token: await hex("wh:" + this.token), allowed_updates: ["message", "callback_query", "poll_answer", "inline_query"], drop_pending_updates: true });
      await this.try("setMyCommands", { commands: [{ command: "start", description: "Menyunu aç" }] });
    }
    if (!this.get("owner")) {
      let c = this.get("claim"); if (!c) this.set("claim", (c = crypto.randomUUID().replace(/-/g, "")));
      return { title: "✅ Bot qoşuldu", html: `Bot: <b>@${esc(me.username)}</b><br><br>Son addım — özünüzü administrator edin. Düyməyə basın, Telegram açılanda <b>START</b> seçin:<br><br><a style="background:#14213d;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none" href="https://t.me/${me.username}?start=admin_${c}">Administrator ol</a>` };
    }
    return { title: "✅ Bot işləyir", html: `Bot: <b>@${esc(me.username)}</b><br>Administrator təyin edilib.<br>Paylaşma pəncərəsi (inline mode): <b>${me.supports_inline_queries ? "aktivdir" : "aktiv deyil"}</b>` };
  }

  /* ---------- yeniləmələr ---------- */
  async onUpdate(u) {
    if (this.seen.has(u.update_id)) return;
    this.seen.add(u.update_id); if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
    try {
      if (u.poll_answer) await this.onAnswer(u.poll_answer);
      else if (u.callback_query) await this.onButton(u.callback_query);
      else if (u.inline_query) await this.onInline(u.inline_query);
      else if (u.message) await this.onMessage(u.message);
    } catch (e) {
      console.error("update", e.stack || e);
      const chat = u.message?.chat || u.callback_query?.message?.chat;
      if (chat?.type === "private") await this.try("sendMessage", { chat_id: chat.id, text: "⚠️ Əməliyyat alınmadı. Bir neçə saniyə sonra yenidən cəhd edin." });
    }
  }

  async onMessage(m) {
    if (m.migrate_to_chat_id) { this.sql.exec(`UPDATE sessions SET chat_id=? WHERE chat_id=?`, m.migrate_to_chat_id, m.chat.id); return; }
    if (!m.from || m.from.is_bot && m.chat.type === "private") return;
    const text = (m.text || "").trim(), cmd = /^\/(\w+)(?:@(\w+))?(?:\s+(.+))?$/s.exec(text);
    if (cmd?.[2] && cmd[2].toLowerCase() !== (await this.me()).username.toLowerCase()) return;
    if (m.chat.type !== "private") {
      const q = cmd?.[1] === "start" && /^quiz_(\d+)$/.exec(cmd[3] || "");
      if (q) return this.lobby(+q[1], m.chat, m.from, m.is_topic_message ? m.message_thread_id : null);
      return;
    }
    const uid = m.from.id, admin = /^admin_(\w+)$/.exec(cmd?.[3] || "");
    if (admin && !this.get("owner") && admin[1] === this.get("claim")) { this.set("owner", uid); this.set("claim", null); return this.home(uid, "✅ Siz administrator oldunuz.\n\n"); }
    const q = /^quiz_(\d+)$/.exec(cmd?.[3] || "");
    if (q) return this.viewer(uid, +q[1]);
    if (!this.isOwner(uid)) {
      if (m.document) return void await this.say(uid, "Quizi yalnız botun administratoru yarada bilər.");
      return void await this.say(uid, "👋 <b>HR Quiz Academy</b>\n\nTestə başlamaq üçün sizə göndərilən quiz keçidini açın.");
    }
    if (m.document) return this.importFile(m);
    if (/^(?:📋\s*)?\/?(?:s[iıİI]yah[iıİI]|l[iı]nkl[əe]r)$/iu.test(text)) { this.set("edit", null); return this.sendList(uid); }
    const pend = this.get("edit");
    if (cmd || text === "📚 Quizlərim" || text === "➕ Yeni quiz") {
      this.set("edit", null);
      if (text === "📚 Quizlərim") { const l = this.listView(0); return void await this.say(uid, l.text, l.kb); }
      if (text === "➕ Yeni quiz") return void await this.say(uid, "📄 Word (.docx) və ya Excel (.xlsx) faylını bura göndərin. Hər fayl ayrıca quiz olacaq.");
      return this.home(uid);
    }
    if (pend && text) return this.applyEdit(uid, JSON.parse(pend), text);
    return this.home(uid);
  }

  home(uid, pre = "") {
    return this.say(uid, pre + "👋 <b>HR Quiz Academy</b>\n\n📄 Test faylını (.docx və ya .xlsx) bura göndərin — bot bütün sualları oxuyub hazır quiz yaradacaq.", null,
      { reply_markup: this.menu() });
  }
  menu() { return { keyboard: [[{ text: "📚 Quizlərim" }, { text: "📋 Siyahı" }], [{ text: "➕ Yeni quiz" }]], resize_keyboard: true, is_persistent: true }; }

  // "siyahı" yazanda bütün quizlər adı və keçidi ilə göndərilir
  async sendList(uid) {
    const all = this.all(`SELECT no,title,qs FROM quizzes ORDER BY no`), me = await this.me();
    if (!all.length) return void await this.say(uid, "Hələ quiz yoxdur. Word (.docx) faylını bura göndərin.");
    const parts = [`📋 <b>Bütün quizlər</b> (${all.length})`];
    for (const q of all) {
      const list = JSON.parse(q.qs), warn = list.some((x) => x.bad) ? "\n⚠️ Düzəliş gözləyən sual var, hələ başlamır" : "";
      const item = `\n\n📘 <b>${num(q.no)} | ${esc(q.title)}</b>\n📝 ${list.length} sual${warn}\nhttps://t.me/${me.username}?start=${code(q.no)}`;
      if ((parts.at(-1) + item).length > 3900) parts.push(item.trim()); else parts[parts.length - 1] += item;
    }
    for (const t of parts) await this.say(uid, t, null, { reply_markup: this.menu() });
  }

  /* ---------- fayldan quiz ---------- */
  async importFile(m) {
    const d = m.document, uid = m.from.id, ext = (/\.(\w+)$/.exec(d.file_name || "")?.[1] || "").toLowerCase();
    this.set("edit", null);
    if (ext !== "docx" && ext !== "xlsx") {
      const tip = ext === "doc" ? "Köhnə .doc faylını Word-də açın, <b>Fayl → Fərqli saxla</b> ilə .docx seçin və yenidən göndərin."
        : ext === "pdf" ? "PDF hələ dəstəklənmir. Faylı Word-də açıb .docx kimi saxlayın və göndərin." : "Word (.docx) və ya Excel (.xlsx) faylı göndərin.";
      return void await this.say(uid, "⚠️ " + tip);
    }
    if (d.file_size > 20e6) return void await this.say(uid, "⚠️ Fayl 20 MB-dan böyükdür. Telegram botlara daha böyük faylı yükləməyə icazə vermir.");
    const wait = await this.say(uid, "⏳ Fayl oxunur…");
    let r;
    try {
      const f = await this.tg("getFile", { file_id: d.file_id });
      const res = await fetch(`${this.api}/file/bot${this.token}/${f.file_path}`);
      if (!res.ok) throw new Error("download " + res.status);
      r = await parseFile(await res.arrayBuffer(), d.file_name, m.caption);
    } catch (e) {
      console.error("import", e.stack || e);
      return this.edit(wait, "⚠️ Faylı açmaq mümkün olmadı. Fayl parolla qorunursa, parolu götürün, yenidən .docx kimi saxlayıb göndərin.");
    }
    const bad = r.questions.map((q, i) => ({ ...q, i })).filter((q) => q.bad);
    if (!r.questions.length || bad.length === r.questions.length) {
      const why = r.questions.length ? `${r.questions.length} sual tapıldı, amma heç birinin düzgün cavabı müəyyən edilmədi.` : "Faylda sual tapılmadı.";
      return this.edit(wait, `⚠️ ${why} Quiz yaradılmadı.\n\nBot bu formanı tanıyır:\n\n<code>1. Sualın mətni\nA) variant\nB) variant\nC) variant\nD) variant\nDüzgün cavab: B</code>\n\nDüzgün cavab ✅ ilə, qalın şriftlə, rənglə və ya faylın sonunda “Cavablar: 1-B, 2-C” şəklində də göstərilə bilər.`);
    }
    const no = Math.max(+(this.get("last_no") || 0), this.one(`SELECT MAX(no) n FROM quizzes`).n || 0) + 1;
    this.set("last_no", no);
    this.sql.exec(`INSERT INTO quizzes(no,title,timer,created,qs) VALUES(?,?,?,?,?)`, no, r.title, DEFAULT_TIMER, Date.now(), JSON.stringify(r.questions));
    const c = await this.card(no);
    await this.edit(wait, "✅ <b>Quiz uğurla yaradıldı!</b>\n\n" + c.text, c.kb);
    const notes = [];
    if (r.gaps.length) notes.push(`🔢 Nömrələmədə boşluq var, bu nömrəli suallar tapılmadı: ${r.gaps.slice(0, 20).join(", ")}`);
    if (r.how.some((h) => /şrift|fon|işarə/.test(h))) notes.push(`🔎 Düzgün cavablar fayldakı bu əlamətə görə götürüldü: ${r.how.join(", ")}. Bir neçə sualı yoxlayın.`);
    if (r.images) notes.push("🖼 Faylda şəkil var. Şəkillər quizə daxil edilmir.");
    if (r.ignored.length) notes.push("📎 Suallara aid edilməyən sətirlər:\n" + r.ignored.slice(0, 8).map((s) => "• " + esc(s.slice(0, 120))).join("\n") + (r.ignored.length > 8 ? `\n… və daha ${r.ignored.length - 8}` : ""));
    if (notes.length) await this.say(uid, "<b>Fayl üzrə qeydlər</b>\n\n" + notes.join("\n\n"), [[btn("❓ Suallara bax", `qs:${no}:0`)]]);
  }

  /* ---------- kart və siyahı ---------- */
  quiz(no) { const q = this.one(`SELECT * FROM quizzes WHERE no=?`, no); if (q) q.list = JSON.parse(q.qs); return q; }
  save(q) { this.sql.exec(`UPDATE quizzes SET title=?,descr=?,timer=?,qs=? WHERE no=?`, q.title, q.descr, q.timer, JSON.stringify(q.list), q.no); }
  people(no) { return this.one(`SELECT COUNT(DISTINCT p.uid) n FROM players p JOIN sessions s ON s.id=p.sid WHERE s.quiz_no=? AND s.status='done'`, no).n; }
  async links(no) {
    const me = await this.me(), url = `https://t.me/${me.username}?start=${code(no)}`;
    return {
      url, group: { text: "👥 Qrupda başlat", url: `https://t.me/${me.username}?startgroup=${code(no)}` },
      share: (title) => me.supports_inline_queries ? { text: "📢 Quizi paylaş", switch_inline_query: code(no) }
        : { text: "📢 Quizi paylaş", url: `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(`⚖️ QUIZ ${num(no)} | ${title}`)}` },
    };
  }
  info(q) {
    return `⚖️ <b>QUIZ ${num(q.no)} | ${esc(q.title)}</b>\n\n📚 Mövzu: ${esc(q.title)}\n${q.descr ? `ℹ️ ${esc(q.descr)}\n` : ""}📝 ${q.list.length} sual\n⏱ Hər suala ${dur(q.timer)}\n🔀 Variantların sırası dəyişdirilmir\n👥 İştirakçı sayı: ${this.people(q.no)}`;
  }
  async card(no) {
    const q = this.quiz(no); if (!q) return { text: "Bu quiz silinib.", kb: [[btn("📚 Quizlərim", "list:0")]] };
    const l = await this.links(no), bad = q.list.map((x, i) => (x.bad ? i : -1)).filter((i) => i >= 0);
    let text = this.info(q) + `\n\n🔗 Daimi paylaşım keçidi:\n${l.url}`;
    if (bad.length) text += `\n\n⚠️ <b>${bad.length} sual düzəliş gözləyir.</b> Onlar düzələnə qədər quiz başlamır:\n` + bad.slice(0, 10).map((i) => `• Sual ${i + 1}: ${esc(q.list[i].bad)}`).join("\n") + (bad.length > 10 ? "\n…" : "");
    return { text, kb: [
      ...(bad.length ? [[btn("🛠 Problemli sualı düzəlt", `q:${no}:${bad[0]}`)]] : []),
      [btn("▶️ Quizi başlat", `play:${no}`)], [l.group], [l.share(q.title)],
      [btn("✏️ Quizi redaktə et", `edit:${no}`)], [btn("📊 Quiz statistikası", `stat:${no}`)], [btn("📚 Bütün quizlər", "list:0")]] };
  }
  async viewer(uid, no) {
    const q = this.quiz(no);
    if (!q) return void await this.say(uid, "Bu quiz tapılmadı və ya silinib.");
    const l = await this.links(no);
    await this.say(uid, this.info(q), [[btn("▶️ Quizi başlat", `play:${no}`)], [l.group], [l.share(q.title)]]);
  }
  listView(p) {
    const n = this.one(`SELECT COUNT(*) n FROM quizzes`).n, S = 8;
    if (!n) return { text: "Hələ quiz yoxdur. Word (.docx) faylını bura göndərin.", kb: [] };
    p = Math.min(p, Math.ceil(n / S) - 1);
    const kb = this.all(`SELECT no,title FROM quizzes ORDER BY no DESC LIMIT ? OFFSET ?`, S, p * S).map((q) => [btn(`${num(q.no)} | ${q.title}`.slice(0, 60), `card:${q.no}`)]);
    const nav = []; if (p > 0) nav.push(btn("⬅️", `list:${p - 1}`)); if ((p + 1) * S < n) nav.push(btn("➡️", `list:${p + 1}`));
    if (nav.length) kb.push(nav);
    return { text: `📚 <b>Quizlərim</b> (${n})\n\nQuizi seçin:`, kb };
  }
  async onInline(iq) {
    const m = /^quiz_(\d+)$/.exec(iq.query.trim()), results = [];
    const nos = m ? [+m[1]] : this.isOwner(iq.from.id) ? this.all(`SELECT no,title FROM quizzes ORDER BY no DESC LIMIT 200`).filter((q) => `${num(q.no)} ${q.title}`.toLocaleLowerCase("az").includes(iq.query.trim().toLocaleLowerCase("az"))).slice(0, 20).map((q) => q.no) : [];
    for (const no of nos) {
      const q = this.quiz(no); if (!q) continue;
      const l = await this.links(no);
      results.push({ type: "article", id: code(no), title: `QUIZ ${num(no)} | ${q.title}`, description: `${q.list.length} sual · hər suala ${dur(q.timer)}`,
        input_message_content: { message_text: this.info(q) + `\n\n🔗 ${l.url}`, parse_mode: "HTML", link_preview_options: { is_disabled: true } },
        reply_markup: { inline_keyboard: [[{ text: "▶️ Quizi başlat", url: l.url }], [l.group], [l.share(q.title)]] } });
    }
    await this.try("answerInlineQuery", { inline_query_id: iq.id, results, cache_time: 5, is_personal: true });
  }

  /* ---------- düymələr ---------- */
  async onButton(cb) {
    const m = cb.message, uid = cb.from.id, [a, x, y, z] = (cb.data || "").split(":"), no = +x;
    const ok = (text, alert) => this.try("answerCallbackQuery", { callback_query_id: cb.id, ...(text ? { text, show_alert: !!alert } : {}) });
    if (!m) return void ok();
    if (a === "rdy") return this.ready(no, cb.from, ok);
    if (a === "cxl" || a === "stop") return this.stop(no, cb.from, ok);
    if (a === "res") return this.resume(no, cb.from, ok);
    if (a === "again") { ok(); return this.lobby(no, m.chat, cb.from, m.is_topic_message ? m.message_thread_id : null); }
    if (a === "play") { ok(); return this.playPrivate(no, m.chat, cb.from); }
    if (!this.isOwner(uid) || m.chat.type !== "private") return void ok("Bu düymə yalnız administrator üçündür.", true);
    ok(); this.set("edit", null);
    if (a === "list") { const l = this.listView(no); return this.edit(m, l.text, l.kb); }
    const q = this.quiz(a === "sess" ? this.one(`SELECT quiz_no n FROM sessions WHERE id=?`, no)?.n ?? -1 : no);
    if (!q) return this.edit(m, "Bu quiz silinib.", [[btn("📚 Quizlərim", "list:0")]]);
    const back = (d, t = "⬅️ Geri") => [btn(t, d)], i = +y;
    const ask = async (what, title, cur, bk) => {
      this.set("edit", JSON.stringify({ what, no, i, j: +z }));
      await this.say(uid, `✏️ <b>${title}</b>\n\nHazırda:\n<code>${esc(cur || "—")}</code>\n\nYeni mətni yazıb göndərin.`, [[btn("❌ Ləğv et", bk)]]);
    };
    switch (a) {
      case "card": { const c = await this.card(no); return this.edit(m, c.text, c.kb); }
      case "edit": return this.edit(m, `✏️ <b>Redaktə</b>\nQUIZ ${num(no)} | ${esc(q.title)}\n\nNəyi dəyişmək istəyirsiniz?`, [
        [btn("🏷 Ad", `en:${no}`), btn("ℹ️ Təsvir", `ed:${no}`)], [btn(`⏱ Taymer: ${dur(q.timer)}`, `tm:${no}`)], [btn(`❓ Suallar (${q.list.length})`, `qs:${no}:0`)], [btn("🗑 Quizi sil", `del:${no}`)], back(`card:${no}`)]);
      case "en": return ask("title", "Quizin adı", q.title, `edit:${no}`);
      case "ed": return ask("descr", "Quizin təsviri", q.descr, `edit:${no}`);
      case "tms": if (TIMERS.includes(i)) { q.timer = i; this.save(q); } // davamı "tm"
      case "tm": {
        const b = TIMERS.map((t) => btn((t === q.timer ? "✅ " : "") + (t < 60 ? `${t} san` : t % 60 ? `${t} san` : `${t / 60} dəq`), `tms:${no}:${t}`));
        return this.edit(m, `⏱ <b>Hər suala vaxt</b>\nQUIZ ${num(no)} — hazırda ${dur(q.timer)}`, [b.slice(0, 5), b.slice(5), back(`edit:${no}`)]);
      }
      case "qs": {
        const S = 40, pg = q.list.slice(i * S, (i + 1) * S).map((v, k) => btn((v.bad ? "⚠️" : "") + (i * S + k + 1), `q:${no}:${i * S + k}`)), kb = [];
        while (pg.length) kb.push(pg.splice(0, 5));
        const nav = []; if (i > 0) nav.push(btn("⬅️ Əvvəlki", `qs:${no}:${i - 1}`)); if ((i + 1) * S < q.list.length) nav.push(btn("Növbəti ➡️", `qs:${no}:${i + 1}`)); if (nav.length) kb.push(nav);
        return this.edit(m, `❓ <b>Suallar</b>\nQUIZ ${num(no)} | ${esc(q.title)}\n\nBaxmaq və ya dəyişmək üçün sualın nömrəsini seçin.`, [...kb, back(`edit:${no}`)]);
      }
      case "qc": if (q.list[i]?.o[+z] !== undefined && q.list[i].o.length > 1) { q.list[i].c = +z; delete q.list[i].bad; this.save(q); }
      case "q": { const v = this.qView(q, i); return this.edit(m, v.text, v.kb); }
      case "qt": return q.list[i] && ask("q", `Sual ${i + 1} — mətn`, q.list[i].q, `q:${no}:${i}`);
      case "qo": return q.list[i] && ask("o", `Sual ${i + 1} — ${LET[+z]} variantı`, q.list[i].o[+z], `q:${no}:${i}`);
      case "qd": return this.edit(m, `🗑 Sual ${i + 1} silinsin? Bunu geri qaytarmaq olmur.`, [[btn("Bəli, sil", `qdd:${no}:${i}:${q.list.length}`)], back(`q:${no}:${i}`)]);
      case "qdd": {
        if (q.list.length !== +z) return; // təkrar basılma
        if (q.list.length < 2) return this.edit(m, "Quizdə ən azı 1 sual qalmalıdır.", [back(`q:${no}:${i}`)]);
        q.list.splice(i, 1); this.save(q); return this.edit(m, `✅ Sual silindi. Qalan suallar: ${q.list.length}`, [back(`qs:${no}:0`, "❓ Suallar")]);
      }
      case "del": return this.edit(m, `🗑 <b>QUIZ ${num(no)} | ${esc(q.title)}</b>\n\nQuiz, sualları və bütün nəticələri silinəcək. Bunu geri qaytarmaq olmur.`, [[btn("Bəli, sil", `deld:${no}`)], back(`card:${no}`)]);
      case "deld": return this.remove(q, m);
      case "stat": return this.stat(q, m);
      case "sess": { const r = this.results(no, 40); return this.edit(m, r[0], [back(`stat:${q.no}`)]); }
    }
  }

  qView(q, i) {
    const v = q.list[i]; if (!v) return { text: "Sual tapılmadı.", kb: [[btn("⬅️ Geri", `qs:${q.no}:0`)]] };
    const n = q.list.length, p = `${q.no}:${i}`;
    const text = `❓ <b>Sual ${i + 1}/${n}</b>\n\n${esc(v.q)}\n\n` + v.o.map((o, j) => `${j === v.c ? "✅" : "▫️"} ${LET[j]}) ${esc(o)}`).join("\n") + (v.e ? `\n\n💡 ${esc(v.e)}` : "") + (v.bad ? `\n\n⚠️ ${esc(v.bad)}` : "");
    const nav = []; if (i > 0) nav.push(btn("⬅️", `q:${q.no}:${i - 1}`)); if (i + 1 < n) nav.push(btn("➡️", `q:${q.no}:${i + 1}`));
    const kb = [[btn("✏️ Sualın mətni", `qt:${p}`)]];
    if (v.o.length) kb.push(v.o.map((_, j) => btn(`✏️ ${LET[j]}`, `qo:${p}:${j}`)));
    if (v.o.length > 1) kb.push(v.o.map((_, j) => btn((j === v.c ? "✅ " : "Düzgün: ") + LET[j], `qc:${p}:${j}`)));
    kb.push([btn("🗑 Sualı sil", `qd:${p}`)]); if (nav.length) kb.push(nav);
    kb.push([btn("❓ Bütün suallar", `qs:${q.no}:${Math.floor(i / 40)}`), btn("🗂 Quiz kartı", `card:${q.no}`)]);
    return { text, kb };
  }
  async applyEdit(uid, e, text) {
    this.set("edit", null);
    const q = this.quiz(e.no); if (!q) return this.home(uid);
    if (e.what === "title" || e.what === "descr") {
      q[e.what] = text.slice(0, e.what === "title" ? 120 : 500); this.save(q);
      const c = await this.card(e.no); return this.say(uid, "✅ Yadda saxlanıldı.\n\n" + c.text, c.kb);
    }
    const v = q.list[e.i]; if (!v) return this.home(uid);
    if (e.what === "q") v.q = text; else if (v.o[e.j] !== undefined) v.o[e.j] = text;
    this.save(q); const w = this.qView(q, e.i); await this.say(uid, "✅ Yadda saxlanıldı.\n\n" + w.text, w.kb);
  }
  remove(q, m) {
    const foreign = this.one(`SELECT COUNT(*) n FROM sessions WHERE quiz_no=? AND (kind='g' OR starter<>?)`, q.no, +this.get("owner")).n;
    this.ctx.storage.transactionSync(() => {
      for (const t of ["players", "answers", "polls"]) this.sql.exec(`DELETE FROM ${t} WHERE sid IN (SELECT id FROM sessions WHERE quiz_no=?)`, q.no);
      this.sql.exec(`DELETE FROM sessions WHERE quiz_no=?`, q.no);
      this.sql.exec(`DELETE FROM quizzes WHERE no=?`, q.no);
      // Yalnız sizin sınadığınız son quiz silinərsə, nömrəsi növbəti quizə verilir
      if (!foreign && +this.get("last_no") === q.no) this.set("last_no", q.no - 1);
    });
    return this.edit(m, `✅ QUIZ ${num(q.no)} silindi.`, [[btn("📚 Quizlərim", "list:0")]]);
  }

  /* ---------- statistika ---------- */
  ranking(no) { // hər iştirakçının ən yaxşı nəticəsi
    return this.all(`SELECT uid,name,correct,wrong,ms,total,tries FROM (SELECT p.*, s.total, COUNT(*) OVER (PARTITION BY p.uid) tries, ROW_NUMBER() OVER (PARTITION BY p.uid ORDER BY p.correct*1.0/s.total DESC, p.ms) r FROM players p JOIN sessions s ON s.id=p.sid WHERE s.quiz_no=? AND s.status='done') WHERE r=1 ORDER BY correct*1.0/total DESC, ms`, no);
  }
  async stat(q, m) {
    const R = this.ranking(q.no), a = this.one(`SELECT COUNT(*) n, AVG(p.correct*100.0/s.total) v FROM players p JOIN sessions s ON s.id=p.sid WHERE s.quiz_no=? AND s.status='done'`, q.no);
    let text = `📊 <b>QUIZ ${num(q.no)} — Statistika</b>\n${esc(q.title)}\n\n`;
    if (!R.length) text += "Hələ heç kim bu quizi tamamlamayıb.";
    else text += `👥 İştirakçı: ${R.length}\n🔁 Cəmi cəhd: ${a.n}\n📈 Orta nəticə: ${Math.round(a.v)}%\n\n🏆 <b>Reytinq</b> (hər kəsin ən yaxşı nəticəsi)\n\n` + R.slice(0, 25).map((p, i) => this.row(p, i, p.total)).join("\n") + (R.length > 25 ? `\n\n… və daha ${R.length - 25} iştirakçı` : "");
    const S = this.all(`SELECT id,chat_title,finished FROM sessions WHERE quiz_no=? AND kind='g' AND status='done' ORDER BY id DESC LIMIT 8`, q.no);
    const d = (t) => new Date(t + 4 * 36e5).toISOString().replace(/^(\d+)-(\d+)-(\d+)T(\d+:\d+).*/, "$3.$2 $4");
    return this.edit(m, text, [...S.map((s) => [btn(`👥 ${d(s.finished)} · ${s.chat_title}`.slice(0, 60), `sess:${s.id}`)]), [btn("🔄 Yenilə", `stat:${q.no}`)], [btn("⬅️ Geri", `card:${q.no}`)]]);
  }
  row(p, i, total) {
    const no = total - p.correct - p.wrong;
    return `${["🥇", "🥈", "🥉"][i] || i + 1 + "."} <b>${esc(p.name)}</b> — ${p.correct}/${total} (${pct(p.correct, total)}%)\n      ✅ ${p.correct}  ❌ ${p.wrong}  ➖ ${no}`;
  }
  results(sid, per) {
    const s = this.one(`SELECT * FROM sessions WHERE id=?`, sid), P = this.all(`SELECT * FROM players WHERE sid=? ORDER BY correct DESC, ms`, sid);
    const head = `🏆 <b>QUIZ ${num(s.quiz_no)} — Yekun nəticələr</b>\n${esc(s.title)}\n${s.status === "stopped" ? `⏹ Yarış ${Math.max(0, s.idx + 1)}-ci sualda dayandırıldı\n` : ""}\n✅ düzgün  ❌ səhv  ➖ cavabsız\n\n`;
    if (!P.length) return [head + "İştirakçı yoxdur."];
    const out = []; for (let i = 0; i < P.length; i += per) out.push((i ? "" : head) + P.slice(i, i + per).map((p, k) => this.row(p, i + k, s.total)).join("\n"));
    return out;
  }

  /* ---------- quizin gedişi ---------- */
  active(chat) { return this.one(`SELECT * FROM sessions WHERE chat_id=? AND status IN ('lobby','countdown','running','paused') ORDER BY id DESC LIMIT 1`, chat); }
  S(id) { return this.one(`SELECT * FROM sessions WHERE id=?`, id); }
  upd(id, o) { const k = Object.keys(o); this.sql.exec(`UPDATE sessions SET ${k.map((x) => x + "=?").join(",")} WHERE id=?`, ...k.map((x) => o[x]), id); }
  name(u) { return [u.first_name, u.last_name].filter(Boolean).join(" ").slice(0, 60) || "İştirakçı"; }
  join(sid, u) { return this.sql.exec(`INSERT INTO players(sid,uid,name) VALUES(?,?,?) ON CONFLICT DO NOTHING`, sid, u.id, this.name(u)).rowsWritten > 0; }
  create(q, chat, u, kind, status, thread) {
    return this.one(`INSERT INTO sessions(quiz_no,title,chat_id,thread_id,chat_title,kind,status,starter,timer,qs,total,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      q.no, q.title, chat.id, thread ?? null, chat.title || this.name(u), kind, status, u.id, q.timer, JSON.stringify(q.list), q.list.length, Date.now()).id;
  }
  blocked(q) { return !q ? "Bu quiz tapılmadı və ya silinib." : q.list.some((x) => x.bad) ? "⚠️ Bu quizdə düzəliş gözləyən suallar var. Administrator onları düzəltdikdən sonra başlamaq olar." : ""; }
  out(s) { return { chat_id: s.chat_id, ...(s.thread_id ? { message_thread_id: s.thread_id } : {}) }; }

  async playPrivate(no, chat, u) {
    if (chat.type !== "private") return;
    const q = this.quiz(no), b = this.blocked(q); if (b) return void await this.say(chat.id, b);
    const old = this.active(chat.id);
    if (old) {
      if (old.quiz_no === no && Date.now() - old.created < 4000) return; // düyməyə iki dəfə basılıb
      this.upd(old.id, { status: "stopped", finished: Date.now(), qs: "" });
      this.closePoll(old);
    }
    const id = this.create(q, chat, u, "p", "running"); this.join(id, u);
    this.upd(id, { next_at: Date.now() + 30e3 });
    try { await this.say(chat.id, `🏁 <b>QUIZ ${num(no)} | ${esc(q.title)}</b>\n\n📝 ${q.list.length} sual · ⏱ hər suala ${dur(q.timer)}\nCavab verən kimi növbəti sual gəlir.`, [[btn("⏹ Bitir", `stop:${id}`)]]); } catch (e) { console.log(e.message); }
    this.upd(id, { next_at: Date.now() }); await this.step(id);
  }

  lobbyView(s) {
    const P = this.all(`SELECT name FROM players WHERE sid=?`, s.id), n = P.length;
    const text = `🎲 <b>QUIZ ${num(s.quiz_no)} | ${esc(s.title)}</b>\n\n📝 ${s.total} sual\n⏱ Hər suala ${dur(s.timer)}\n🏆 Yekun nəticələr və reytinq\n\n` +
      (s.status === "countdown" ? `🚀 <b>Yarış ${COUNTDOWN} saniyəyə başlayır!</b>` : `Yarış ən azı ${MIN_PLAYERS} iştirakçı hazır olduqda başlayacaq.`) +
      (n ? `\n\n👥 Hazırdır (${n}): ${P.slice(0, 30).map((p) => esc(p.name)).join(", ")}${n > 30 ? "…" : ""}` : "");
    return { text, kb: [[btn(`✅ Mən hazıram!${n ? ` (${n})` : ""}`, `rdy:${s.id}`)], [btn("❌ Ləğv et", `cxl:${s.id}`)]] };
  }
  async lobby(no, chat, u, thread) {
    const say = (t) => this.say(chat.id, t, null, thread ? { message_thread_id: thread } : {});
    if (chat.type === "private") return;
    const q = this.quiz(no), b = this.blocked(q); if (b) return void await say(b);
    const old = this.active(chat.id);
    if (old && old.status !== "lobby") return void await say(`⏳ Bu qrupda QUIZ ${num(old.quiz_no)} davam edir. Əvvəlcə o bitməlidir.`);
    if (old) { if (old.quiz_no === no && Date.now() - old.created < 4000) return; this.upd(old.id, { status: "cancelled", qs: "" }); if (old.lobby_msg) await this.try("deleteMessage", { chat_id: chat.id, message_id: old.lobby_msg }); }
    const id = this.create(q, chat, u, "g", "lobby", thread), v = this.lobbyView(this.S(id));
    try { const m = await this.say(chat.id, v.text, v.kb, thread ? { message_thread_id: thread } : {}); this.upd(id, { lobby_msg: m.message_id }); }
    catch (e) { this.upd(id, { status: "cancelled", qs: "" }); throw e; }
  }
  async ready(id, u, ok) {
    const s = this.S(id);
    if (!s || !/^(lobby|countdown|running|paused)$/.test(s.status)) return void ok("Bu yarış artıq bitib.", true);
    if (!this.join(id, u)) return void ok("Siz artıq hazırsınız ✅");
    ok("Hazırsınız! ✅");
    if (s.status !== "lobby" && s.status !== "countdown") return;
    if (s.status === "lobby" && this.one(`SELECT COUNT(*) n FROM players WHERE sid=?`, id).n >= MIN_PLAYERS) {
      this.upd(id, { status: "countdown", next_at: Date.now() + COUNTDOWN * 1000 }); await this.plan();
    }
    const v = this.lobbyView(this.S(id));
    if (s.lobby_msg) await this.try("editMessageText", { chat_id: s.chat_id, message_id: s.lobby_msg, text: v.text, parse_mode: "HTML", reply_markup: { inline_keyboard: v.kb } });
  }
  async mayControl(s, u) {
    if (s.starter === u.id || this.isOwner(u.id)) return true;
    if (s.kind !== "g") return false;
    const c = await this.try("getChatMember", { chat_id: s.chat_id, user_id: u.id });
    return c?.status === "administrator" || c?.status === "creator";
  }
  async stop(id, u, ok) {
    let s = this.S(id);
    if (!s || !/^(lobby|countdown|running|paused)$/.test(s.status)) return void ok("Bu quiz artıq bitib.");
    if (!(await this.mayControl(s, u))) return void ok("Bunu yalnız yarışı başladan şəxs və ya qrup administratoru edə bilər.", true);
    ok(); s = this.S(id);
    if (s.status === "lobby" || s.status === "countdown") {
      this.upd(id, { status: "cancelled", qs: "", next_at: null });
      return void await this.try("editMessageText", { chat_id: s.chat_id, message_id: s.lobby_msg, text: `❌ QUIZ ${num(s.quiz_no)} — yarış ləğv edildi.` });
    }
    if (s.status === "running" || s.status === "paused") await this.finish(s, "stopped");
  }
  async resume(id, u, ok) {
    const s = this.S(id);
    if (!s || s.status !== "paused") return void ok("Quiz artıq davam edir və ya bitib.");
    if (!this.one(`SELECT 1 FROM players WHERE sid=? AND uid=?`, id, u.id) && !(await this.mayControl(s, u))) return void ok("Yalnız iştirakçılar davam etdirə bilər.", true);
    if (this.S(id).status !== "paused") return void ok();
    ok("Davam edirik ▶️"); this.upd(id, { status: "running", empty: 0, next_at: Date.now() }); await this.step(id);
  }

  async plan() {
    const n = this.one(`SELECT MIN(next_at) t FROM sessions WHERE status IN ('countdown','running') AND next_at IS NOT NULL`).t;
    if (n) await this.ctx.storage.setAlarm(Math.max(n, Date.now()));
  }
  async alarm() {
    const due = this.all(`SELECT id FROM sessions WHERE status IN ('countdown','running') AND next_at<=? ORDER BY next_at LIMIT 10`, Date.now());
    await Promise.all(due.map((s) => this.step(s.id, true)));
    await this.plan();
  }

  // Sessiyanı növbəti mərhələyə keçirir
  async step(id, fromAlarm) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      let s = this.S(id);
      if (!s || !/^(countdown|running)$/.test(s.status) || s.next_at > Date.now() + 5) return;
      if (s.status === "countdown") {
        this.upd(id, { status: "running", next_at: Date.now() + 20e3 });
        if (s.lobby_msg) await this.try("editMessageReplyMarkup", { chat_id: s.chat_id, message_id: s.lobby_msg, reply_markup: { inline_keyboard: [[btn("⏹ Yarışı dayandır", `stop:${id}`)]] } });
        s = this.S(id); if (s.status !== "running") return;
      }
      if (s.idx >= 0) {
        const n = this.one(`SELECT COUNT(*) n FROM answers WHERE sid=? AND idx=?`, id, s.idx).n;
        if (s.fails === 0) { s.empty = n ? 0 : s.empty + 1; this.upd(id, { empty: s.empty }); }
        if (s.kind === "g") await this.closePoll(s);
        if (this.S(id)?.status !== "running") return;
        if (s.idx + 1 >= s.total) return await this.finish(s, "done");
        if (s.empty >= PAUSE_AFTER) {
          this.upd(id, { status: "paused", next_at: null });
          return void await this.tg("sendMessage", { ...this.out(s), text: `⏸ Son ${PAUSE_AFTER} suala cavab verilmədi, quiz fasilədədir.`, reply_markup: { inline_keyboard: [[btn("▶️ Davam et", `res:${id}`), btn("⏹ Bitir", `stop:${id}`)]] } });
        }
      }
      await this.ask(s, s.idx + 1);
    } catch (e) {
      const s = this.S(id); console.error("step", id, e.message);
      if (!s || !/^(countdown|running)$/.test(s.status)) return;
      if (e.migrate) this.upd(id, { chat_id: e.migrate, next_at: Date.now() });
      else if (e.retry) this.upd(id, { fails: 1, next_at: Date.now() + e.retry * 1000 + 300 });
      else if (s.fails >= 4 || e.code === 403 || e.code === 400) {
        this.upd(id, { status: "failed", next_at: null, qs: "" });
        await this.try("sendMessage", { ...this.out(s), text: e.code === 400 || e.code === 403 ? "⚠️ Sualı göndərmək alınmadı. Qrupda botun mesaj və sorğu (poll) göndərmək icazəsini yoxlayın, sonra quizi yenidən başladın." : "⚠️ Telegram cavab vermədi. Quizi bir az sonra yenidən başladın." });
      } else this.upd(id, { fails: s.fails + 1, next_at: Date.now() + 2000 });
    } finally { this.busy.delete(id); if (!fromAlarm) await this.plan(); }
  }

  async ask(s, i) {
    const q = JSON.parse(s.qs)[i], tag = `[${i + 1}/${s.total}] `;
    this.upd(s.id, { next_at: Date.now() + 20e3 }); // ehtiyat: cavab gəlməsə, təkrar cəhd
    let question = tag + q.q, opts = q.o.map((o, j) => `${LET[j]}) ${o}`);
    // Telegram limiti: sual 300, variant 100 simvol. Uzun mətn kəsilmir, ayrıca mesajda tam göstərilir.
    if (question.length > 300 || opts.some((o) => o.length > 100)) {
      await this.tg("sendMessage", { ...this.out(s), parse_mode: "HTML", text: `<b>Sual ${i + 1}/${s.total}</b>\n\n${esc(q.q)}\n\n${opts.map(esc).join("\n\n")}` });
      question = tag + "Düzgün cavabı seçin 👆"; opts = q.o.map((_, j) => LET[j]);
      if (this.S(s.id)?.status !== "running") return;
    }
    const ex = (q.e || "").replace(/\s+/g, " ").trim();
    const m = await this.tg("sendPoll", { ...this.out(s), question, options: opts.map((text) => ({ text })), type: "quiz", correct_option_ids: [q.c], is_anonymous: false, open_period: s.timer, ...(ex ? { explanation: ex.length > 200 ? ex.slice(0, 199) + "…" : ex } : {}) });
    const now = Date.now();
    this.sql.exec(`INSERT INTO polls VALUES(?,?,?,?,?,?)`, m.poll.id, s.id, i, q.c, now, m.message_id);
    if (this.S(s.id)?.status !== "running") return void await this.try("stopPoll", { chat_id: s.chat_id, message_id: m.message_id });
    this.upd(s.id, { idx: i, fails: 0, next_at: now + s.timer * 1000 + 500 });
  }

  async closePoll(s) { // vaxt bitməmiş keçilibsə, köhnə sualı bağlayır
    const p = this.one(`SELECT * FROM polls WHERE sid=? AND idx=?`, s.id, s.idx);
    if (p && Date.now() < p.sent + s.timer * 1000) await this.try("stopPoll", { chat_id: s.chat_id, message_id: p.msg });
  }

  async onAnswer(a) {
    const p = this.one(`SELECT * FROM polls WHERE id=?`, a.poll_id);
    if (!p || !a.user || !a.option_ids?.length) return;
    const s = this.S(p.sid);
    if (!s || !/^(running|paused)$/.test(s.status)) return;
    if (s.kind === "p" && a.user.id !== s.starter) return;
    const ok = a.option_ids[0] === p.correct ? 1 : 0;
    this.join(s.id, a.user);
    if (!this.sql.exec(`INSERT INTO answers VALUES(?,?,?,?) ON CONFLICT DO NOTHING`, s.id, p.idx, a.user.id, ok).rowsWritten) return;
    this.sql.exec(`UPDATE players SET correct=correct+?, wrong=wrong+?, ms=ms+? WHERE sid=? AND uid=?`, ok, 1 - ok, Math.min(Date.now() - p.sent, s.timer * 1000), s.id, a.user.id);
    if (p.idx !== s.idx || s.status !== "running") return;
    // Bütün iştirakçılar cavab veribsə, vaxtın bitməsini gözləmirik
    const n = this.one(`SELECT (SELECT COUNT(*) FROM answers WHERE sid=? AND idx=?) a, (SELECT COUNT(*) FROM players WHERE sid=?) p`, s.id, p.idx, s.id);
    if (n.a >= n.p) { const t = Date.now() + (s.kind === "p" ? 700 : 1500); if (t < s.next_at) { this.upd(s.id, { next_at: t }); await this.plan(); } }
  }

  async finish(s, status) {
    this.upd(s.id, { status, finished: Date.now(), next_at: null, qs: "" });
    if (status === "stopped") await this.closePoll(s);
    const l = await this.links(s.quiz_no), exists = this.one(`SELECT 1 FROM quizzes WHERE no=?`, s.quiz_no);
    const send = async (text, kb) => { for (let k = 0; ; k++) try { return await this.say(s.chat_id, text, kb, s.thread_id ? { message_thread_id: s.thread_id } : {}); } catch (e) { if (k > 2 || (e.code && !e.retry)) throw e; await sleep(Math.min(e.retry || 1, 30) * 1000); } };
    if (s.kind === "g") {
      const parts = this.results(s.id, 30);
      for (let k = 0; k < parts.length; k++) await send(parts[k], k === parts.length - 1 && exists ? [[btn("🔁 Yenidən başlat", `again:${s.quiz_no}`)], [l.share(s.title)]] : null);
      return;
    }
    const p = this.one(`SELECT * FROM players WHERE sid=?`, s.id), R = this.ranking(s.quiz_no), pos = R.findIndex((r) => r.uid === p.uid) + 1;
    await send(`${status === "done" ? "🏁 <b>Quiz tamamlandı!</b>" : "⏹ <b>Quiz dayandırıldı</b>"}\n⚖️ QUIZ ${num(s.quiz_no)} | ${esc(s.title)}\n\n✅ Düzgün: ${p.correct}\n❌ Səhv: ${p.wrong}\n➖ Cavabsız: ${s.total - p.correct - p.wrong}\n📈 Nəticə: ${p.correct}/${s.total} (${pct(p.correct, s.total)}%)` +
      (status === "done" ? `\n🏆 Reytinqdə yeriniz: ${pos}/${R.length}` + (R[pos - 1]?.tries > 1 ? " (ən yaxşı nəticəniz üzrə)" : "") : "\n\nYarımçıq nəticə reytinqə daxil edilmir."),
      exists ? [[btn("🔁 Yenidən başla", `play:${s.quiz_no}`)], [l.group], [l.share(s.title)]] : null);
  }
}

// Word (.docx) və Excel (.xlsx) faylından sualları oxuyan hissə.
// Mətnlər olduğu kimi götürülür, heç bir sual və ya cavab dəyişdirilmir.

/* ---------- ZIP + XML ---------- */
async function unzip(buf) {
  const v = new DataView(buf), u = new Uint8Array(buf), files = {};
  let e = u.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("ZIP");
  let p = v.getUint32(e + 16, true);
  const n = v.getUint16(e + 10, true), dec = new TextDecoder();
  for (let i = 0; i < n; i++) {
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
    const off = v.getUint32(p + 42, true), name = dec.decode(u.subarray(p + 46, p + 46 + nl));
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    files[name.replace(/^\//, "")] = { method, data: u.subarray(start, start + size) };
    p += 46 + nl + xl + cl;
  }
  return {
    names: Object.keys(files),
    async text(name) {
      const f = files[name];
      if (!f) return null;
      if (f.method === 0) return dec.decode(f.data);
      const s = new Blob([f.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(s).text();
    },
  };
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unent = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, x) =>
  x[0] === "#" ? String.fromCodePoint(/^#x/i.test(x) ? parseInt(x.slice(2), 16) : +x.slice(1)) : ENT[x] ?? m);

function xml(src) {
  const root = { n: "", a: {}, c: [] }, st = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([^\s\/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    const top = st[st.length - 1];
    if (m[1] !== undefined) top.c.push(m[1]);
    else if (m[6] !== undefined) top.c.push(unent(m[6]));
    else if (m[3]) {
      if (m[2]) { if (st.length > 1) st.pop(); continue; }
      const node = { n: m[3].replace(/^.*:/, ""), a: {}, c: [] };
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
        node.a[a[1].replace(/^.*:/, "")] = unent(a[2] ?? a[3]);
      top.c.push(node);
      if (!m[5]) st.push(node);
    }
  }
  return root;
}
const kid = (n, name) => n && n.c.find((x) => x.n === name);
const kids = (n, name) => (n ? n.c.filter((x) => x.n === name) : []);
const find = (n, name) => {
  for (const x of n.c) if (typeof x === "object") { if (x.n === name) return x; const r = find(x, name); if (r) return r; }
  return null;
};
const txt = (n) => n.c.map((x) => (typeof x === "string" ? x : txt(x))).join("");

/* ---------- Word ---------- */
const roman = (n) => [[1000,"M"],[900,"CM"],[500,"D"],[400,"CD"],[100,"C"],[90,"XC"],[50,"L"],[40,"XL"],[10,"X"],[9,"IX"],[5,"V"],[4,"IV"],[1,"I"]]
  .reduce((r, [v, s]) => { while (n >= v) { r += s; n -= v; } return r; }, "");
function fmtNum(n, f) {
  if (f === "upperLetter") return String.fromCharCode(64 + ((n - 1) % 26) + 1);
  if (f === "lowerLetter") return String.fromCharCode(96 + ((n - 1) % 26) + 1);
  if (f === "upperRoman") return roman(n);
  if (f === "lowerRoman") return roman(n).toLowerCase();
  return String(n);
}

function numbering(numX, styX) {
  const abs = {}, nums = {}, styles = {}, cnt = {};
  if (numX) {
    const r = find(numX, "numbering");
    for (const a of kids(r, "abstractNum")) {
      const L = (abs[a.a.abstractNumId] = {});
      for (const l of kids(a, "lvl")) L[+l.a.ilvl] = {
        fmt: kid(l, "numFmt")?.a.val || "decimal", text: kid(l, "lvlText")?.a.val ?? "", start: +(kid(l, "start")?.a.val ?? 1) };
    }
    for (const x of kids(r, "num")) {
      const ov = {};
      for (const o of kids(x, "lvlOverride")) { const s = kid(o, "startOverride"); if (s) ov[+o.a.ilvl] = +s.a.val; }
      nums[x.a.numId] = { abs: kid(x, "abstractNumId")?.a.val, ov, used: {} };
    }
  }
  if (styX) for (const s of kids(find(styX, "styles"), "style"))
    styles[s.a.styleId] = { np: kid(kid(s, "pPr"), "numPr"), base: kid(s, "basedOn")?.a.val };
  return (pPr) => {
    let np = kid(pPr, "numPr"), id = kid(np, "numId")?.a.val, lv = kid(np, "ilvl")?.a.val;
    let s = kid(pPr, "pStyle")?.a.val;
    for (let i = 0; i < 8 && s && id === undefined; i++) {
      np = styles[s]?.np; id = kid(np, "numId")?.a.val; lv ??= kid(np, "ilvl")?.a.val; s = styles[s]?.base;
    }
    const num = nums[id];
    if (!num || !abs[num.abs]) return "";
    lv = +(lv ?? 0);
    const L = abs[num.abs], def = L[lv], c = (cnt[num.abs] ??= {});
    if (!def) return "";
    if (num.ov[lv] !== undefined && !num.used[lv]) { num.used[lv] = 1; c[lv] = num.ov[lv]; }
    else c[lv] = c[lv] === undefined ? def.start : c[lv] + 1;
    for (const k in c) if (+k > lv) delete c[k];
    if (def.fmt === "bullet" || def.fmt === "none") return "";
    return def.text.replace(/%(\d)/g, (_, k) => fmtNum(c[k - 1] ?? L[k - 1]?.start ?? 1, L[k - 1]?.fmt));
  };
}

function runFlags(rPr) {
  const on = (x) => x && !/^(0|false|none|off)$/.test(x.a.val ?? "1");
  const col = kid(rPr, "color")?.a.val, shd = kid(rPr, "shd")?.a.fill, hl = kid(rPr, "highlight");
  return {
    hl: !!((hl && !/^(none|white)$/.test(hl.a.val)) || (shd && !/^(auto|ffffff)$/i.test(shd))),
    col: col && !/^(auto|000000)$/i.test(col) ? col : "",
    b: !!on(kid(rPr, "b")), u: !!on(kid(rPr, "u")),
  };
}

// Bir abzas -> sətirlər: {t: mətn, r: [{s, f}], cont: eyni abzasın davamı}
function paraLines(p, label) {
  const lines = [{ t: "", r: [] }];
  const add = (s, f) => { const l = lines[lines.length - 1]; l.t += s; l.r.push({ s, f }); };
  if (label) { const f = {}; add(label + " ", f); }
  const walk = (n, f) => {
    for (const x of n.c) {
      if (typeof x === "string") continue;
      if (x.n === "r") walk(x, runFlags(kid(x, "rPr")));
      else if (x.n === "t") add(txt(x).replace(/\u00a0/g, " "), f);
      else if (x.n === "tab") add(" ", f);
      else if (x.n === "noBreakHyphen") add("-", f);
      else if (x.n === "br" || x.n === "cr") lines.push({ t: "", r: [], cont: true });
      else if (!/^(pPr|rPr|del|moveFrom|instrText|Fallback|p|tbl)$/.test(x.n)) walk(x, f);
    }
  };
  walk(p, {});
  return lines.filter((l) => l.t.trim());
}

async function readDocx(z) {
  const doc = await z.text("word/document.xml");
  if (!doc) throw new Error("DOCX");
  const nX = await z.text("word/numbering.xml"), sX = await z.text("word/styles.xml");
  const label = numbering(nX && xml(nX), sX && xml(sX));
  const blocks = [];
  let lines = [];
  const flush = () => { if (lines.length) blocks.push({ lines }); lines = []; };
  const cellLines = (tc) => { const o = []; const w = (n) => { for (const x of n.c) if (x.n === "p") o.push(...paraLines(x, label(kid(x, "pPr")))); else if (typeof x === "object") w(x); }; w(tc); return o; };
  const walk = (n) => {
    for (const x of n.c) {
      if (typeof x === "string") continue;
      if (x.n === "p") {
        const pPr = kid(x, "pPr"), raw = paraLines(x, "");
        if (raw.length) lines.push(...paraLines(x, label(pPr)));
        const box = find(x, "txbxContent");
        if (box) walk(box);
      } else if (x.n === "tbl") {
        flush();
        blocks.push({ table: kids(x, "tr").map((r) => kids(r, "tc").map(cellLines)) });
      } else if (x.n !== "Fallback" && x.n !== "del") walk(x);
    }
  };
  walk(find(xml(doc), "body"));
  flush();
  return { blocks, images: /<(?:\w+:)?(?:blip|imagedata)\b/.test(doc) };
}

/* ---------- Excel ---------- */
async function readXlsx(z) {
  const ss = await z.text("xl/sharedStrings.xml"), st = await z.text("xl/styles.xml");
  const siText = (n) => (n.c.some((x) => x.n === "r") ? kids(n, "r").map((r) => txt(kid(r, "t") ?? { c: [] })).join("") : txt(kid(n, "t") ?? { c: [] }));
  const shared = ss ? kids(find(xml(ss), "sst"), "si").map(siText) : [];
  const xfs = st ? kids(find(xml(st), "cellXfs"), "xf").map((x) => +x.a.numFmtId) : [];
  const blocks = [];
  const names = z.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => a.match(/\d+/)[0] - b.match(/\d+/)[0]);
  for (const name of names) {
    const table = [];
    for (const r of kids(find(xml(await z.text(name)), "sheetData") ?? { c: [] }, "row")) {
      const row = [];
      for (const c of kids(r, "c")) {
        let i = 0;
        for (const ch of (c.a.r || "").replace(/\d/g, "")) i = i * 26 + ch.charCodeAt(0) - 64;
        i = i ? i - 1 : row.length;
        let v = c.a.t === "inlineStr" ? siText(kid(c, "is")) : txt(kid(c, "v") ?? { c: [] });
        if (c.a.t === "s") v = shared[+v] ?? "";
        else if (v && c.a.t !== "str" && c.a.t !== "inlineStr" && !isNaN(v)) {
          const f = xfs[+c.a.s], num = +v;
          if (f === 9 || f === 10) v = +(num * 100).toFixed(2) + "%";
          else if (f >= 14 && f <= 17) v = new Date(Date.UTC(1899, 11, 30) + num * 864e5).toISOString().slice(0, 10).split("-").reverse().join(".");
          else v = String(+num.toPrecision(15));
        }
        row[i] = v.split(/\r?\n/).filter((s) => s.trim()).map((s) => ({ t: s, r: [{ s, f: {} }] }));
      }
      for (let i = 0; i < row.length; i++) row[i] ??= [];
      if (row.some((c) => c.length)) table.push(row);
    }
    blocks.push({ table });
  }
  return { blocks, images: z.names.some((n) => n.startsWith("xl/media/")) };
}

/* ---------- Mətndən suallar ---------- */
const L = "ABCDEFGH";
const latin = { А: "A", В: "B", С: "C", Е: "E", Н: "H", а: "a", с: "c", е: "e" };
const up = (c) => (latin[c] ?? c).toUpperCase();
const MARK = "(?:✅|✔️?|✓|☑️?|🟢)";
const RX = {
  opt: new RegExp(`^\\s*(${MARK}|[*+])?\\s*\\(?([A-Ha-hАВСЕНасе])(?:\\s*[).:]\\s*|\\s+[-–—]\\s+)`, "u"),
  sual: /^\s*[^\p{L}\d]*(?:sual|question|вопрос)\s*(?:№|#|n[oö]\.?)?\s*(\d{1,3})?\s*[.):\-–—]*\s*(.*)$/isu,
  sualOk: /^\s*[^\p{L}\d]*(?:sual|question|вопрос)\s*(?:(?:№|#|n[oö]\.?)?\s*\d{1,3}\s*(?:[.):\-–—]|$)|:)/iu,
  num: /^\s*(?:№\s*)?(\d{1,3})\s*(?:[.):]|[-–—](?!\d))\s*(?!\d+[.\s]*$)(.*)$/su,
  numSual: /^\s*(\d{1,3})\s*[-–]?\s*(?:c[iıuü])\s+sual\s*[.:)\-–—]*\s*(.*)$/isu,
  ans: /^\s*[^\p{L}\d]*(?:(?:düzgün|doğru|duzgun|dogru)\s+(?:cavab|variant)\p{L}*|cavab(?:ı)?|(?:correct\s+)?answer|(?:правильный\s+)?ответ)\s*(?:[:\-–—=]\s*(.*)|(?=$))$/isu,
  exp: /^\s*[^\p{L}\d]*([İIiı]zah\p{L}*|şərh\p{L}*|explanation|(?:hüquqi\s+|qanuni\s+)?əsas(?:landırma)?|mənbə|istinad)\s*[:\-–—]\s*(.*)$/isu,
  keyHead: /^\s*[^\p{L}\d]*(?:(?:düzgün|doğru)\s+)?cavab(?:lar|ların)(?:ı)?(?:\s+(?:açarı|cədvəli|vərəqi|siyahısı))?\s*:?\s*$|^\s*(?:test(?:in|lərin)?\s+)?(?:cavab\s+)?açar(?:ı|lar|ları)?\s*:?\s*$/iu,
  keyLine: /^\s*(?:\d{1,3}\s*[-–—.):=]*\s*\(?[A-Ha-hАВСЕ]\)?\s*(?:[,;|.]\s*|\s+|$)){1,}$/u,
};
const PAIR = /(\d{1,3})\s*[-–—.):=]*\s*\(?([A-Ha-hАВСЕ])(?![\p{L}\d])/gu;
const norm = (s) => s.replace(/\s+/g, " ").replace(/[.;,\s]+$/, "").trim().toLocaleLowerCase("az");
const clean = (s) => s.replace(/[ \t]+/g, " ").trim();

const slice = (l, a, b = l.t.length) => {
  const r = []; let p = 0;
  for (const x of l.r) { const s = Math.max(a, p), e = Math.min(b, p + x.s.length); if (e > s) r.push({ s: x.s.slice(s - p, e - p), f: x.f }); p += x.s.length; }
  return { t: l.t.slice(a, b), r };
};
function flagsOf(l) {
  const g = { hl: 0, col: {}, b: 0, u: 0 }; let n = 0;
  for (const x of l.r) { const k = x.s.trim().length; n += k; if (x.f.hl) g.hl += k; if (x.f.b) g.b += k; if (x.f.u) g.u += k; if (x.f.col) g.col[x.f.col] = (g.col[x.f.col] || 0) + k; }
  const big = (k) => n > 0 && k / n > 0.6;
  return { hl: big(g.hl), b: big(g.b), u: big(g.u), col: Object.keys(g.col).find((c) => big(g.col[c])) || "" };
}

// "A) x  B) y  C) z" sətrini variantlara bölür
function splitOpts(l, from) {
  const out = []; let pos = 0, idx = from;
  const m0 = RX.opt.exec(l.t);
  if (!m0 || up(m0[2]) !== L[idx]) return null;
  const sep = /\)/.test(m0[0]) ? "\\)" : "[).]";
  let mark = m0[1] || ""; pos = m0[0].length;
  for (;;) {
    const nx = L[idx + 1]; let m = null;
    if (nx) {
      const re = new RegExp(`[\\s;,](${MARK}|[*+])?\\s*\\(?(?:${nx}|${nx.toLowerCase()}${Object.keys(latin).filter((k) => up(k) === nx).map((k) => "|" + k).join("")})\\s*${sep}\\s*`, "gu");
      re.lastIndex = pos; m = re.exec(l.t);
    }
    out.push({ mark, line: slice(l, pos, m ? m.index : undefined) });
    if (!m) return out;
    mark = m[1] || ""; pos = m.index + m[0].length; idx++;
  }
}

function resolveAnswer(raw, opts) {
  const v = clean(raw);
  if (!v) return null;
  const n = norm(v);
  const same = opts.map((o, i) => (norm(o) === n ? i : -1)).filter((i) => i >= 0);
  if (same.length === 1) return { i: same[0] };
  const m = /^\(?([A-Ha-hАВСЕНасе])(?:\s+variantı?)?\s*(?:\)|(?=$|[\s.:,;\-–—(\/]))[.:]?\s*(.*)$/su.exec(v);
  if (m) {
    const i = L.indexOf(up(m[1])), rest = m[2].replace(/^[-–—:]\s*/, "");
    if (/^\s*(?:[,;\/+]|və)\s*\(?[A-H]\)?\s*(?:$|[).,;\/]|və)/iu.test(m[2])) return { bad: "birdən çox düzgün cavab göstərilib" };
    if (i >= opts.length) return { bad: `cavab "${m[1]}" göstərilib, belə variant yoxdur` };
    const other = opts.findIndex((o, k) => k !== i && norm(o) === norm(rest) && norm(rest));
    if (other >= 0 && norm(opts[i]) !== norm(rest)) return { bad: "cavabın hərfi ilə mətni uyğun gəlmir" };
    return { i };
  }
  const d = /^(\d)[.)]?$/.exec(v);
  if (d && +d[1] >= 1 && +d[1] <= opts.length) return { i: +d[1] - 1 };
  return { bad: "göstərilən cavab variantların heç biri ilə uyğun gəlmir" };
}

function finalize(q, how) {
  let o = q.opts, qLines = q.q;
  // Hərfsiz variantlar: sualdan sonrakı ayrı abzaslar
  if (!o.length && qLines.length >= 3 && qLines.length <= 8 && (q.ans || q.key || qLines.slice(1).some((l) => new RegExp(MARK, "u").test(l.t)))) {
    let c = qLines.slice(1);
    if (c.every((l, i) => new RegExp(`^\\s*${i + 1}\\s*[.)]`).test(l.t))) c = c.map((l) => slice(l, /^\s*\d\s*[.)]\s*/.exec(l.t)[0].length));
    o = c.map((line) => ({ mark: "", line })); qLines = qLines.slice(0, 1);
  }
  const hard = new RegExp(`^\\s*${MARK}\\s*|\\s*${MARK}\\s*$`, "gu"), soft = /^\s*[*+]\s*|\s+[*+]\s*$|(?<=[^\s*+])\*\s*$|\s*\((?:düzgün|doğru)(?: cavab)?\)\s*$/giu;
  const opts = o.map((x) => {
    const t = clean(x.line.t), h = t.replace(hard, "");
    return { t: clean(h), hard: h !== t || new RegExp(MARK, "u").test(x.mark), soft: !!x.mark || t.replace(soft, "") !== t, f: flagsOf(x.line) };
  });
  let correct = -1, why = "";
  const one = (fn) => { const r = opts.map((x, i) => (fn(x) ? i : -1)).filter((i) => i >= 0); return r.length === 1 ? r[0] : -1; };
  const text = opts.map((x) => x.t);
  const a = q.ans ? resolveAnswer(q.ans, text) : null;
  if (a) { if (a.bad) why = a.bad; else { correct = a.i; how.add("yazılı cavab"); } }
  if (q.key) {
    const k = L.indexOf(q.key);
    if (k >= opts.length) why = `cavab "${q.key}" göstərilib, belə variant yoxdur`;
    else if (correct >= 0 && correct !== k) { why = "sualın cavabı ilə cavab açarı uyğun gəlmir"; correct = -1; }
    else if (!why) { correct = k; how.add("cavab açarı"); }
  }
  if (correct < 0 && !why) {
    let i = one((x) => x.hard);
    if (i < 0) { i = one((x) => x.soft); if (i >= 0) { text[i] = clean(text[i].replace(soft, "")); } }
    if (i >= 0) how.add("işarə (✅, *, +)");
    if (i < 0) for (const [k, name] of [["hl", "rəngli fon"], ["col", "rəngli şrift"], ["b", "qalın şrift"], ["u", "altıxətli şrift"]]) {
      i = one((x) => x.f[k]); if (i >= 0) { how.add(name); break; }
    }
    correct = i;
    if (i < 0) why = "düzgün cavab tapılmadı";
  }
  if (opts.length < 2) { why = "variantlar tapılmadı"; correct = -1; }
  if (text.some((t) => !t)) { why = "boş variant var"; correct = -1; }
  const qt = qLines.map((l) => clean(l.t)).filter(Boolean).join("\n");
  if (!qt) { why = "sualın mətni boşdur"; correct = -1; }
  return { n: q.n, q: qt, o: text, c: correct, e: q.exp.join(" ").trim(), ...(correct < 0 ? { bad: why } : {}) };
}

function parseLines(lines, ctx) {
  const { out } = ctx;
  let cur = ctx.cur, pend = ctx.pend;
  const last = () => (cur ? cur.n : 0);
  const open = (n, line) => {
    if (cur && pend.length) ctx.ignored.push(...pend.map((l) => clean(l.t)));
    if (!cur && !ctx.pre) ctx.pre = pend.map((l) => clean(l.t));
    pend = []; cur = { n, q: [], opts: [], ans: "", exp: [], ph: "q" }; out.push(cur);
    if (line && line.t.trim()) body(line);
  };
  const body = (l) => { // sual sətrinin içində variantlar da ola bilər
    const m = /(?:^|\s)(?:✅|[*+])?\s*\(?[AaАа]\)\s*(?=\S)/u.exec(l.t);
    if (m && m.index > 0) {
      const o = splitOpts(slice(l, m.index), 0);
      if (o && o.length > 1) { cur.q.push(slice(l, 0, m.index)); cur.opts.push(...o); cur.ph = "o"; return; }
    }
    cur.q.push(l);
  };
  const setAns = (v) => {
    const m = /^(.*?)[\s.;,(]*(?:[İIiı]zah\p{L}*|(?:hüquqi\s+)?əsas|mənbə)\s*[:\-–—]\s*(.+)$/su.exec(v);
    cur.ans = m && m[1].trim() ? m[1] : v; if (m && m[1].trim()) cur.exp.push(m[2]);
    cur.ph = m ? "e" : cur.ans.trim() ? "a" : "wait";
  };
  for (const l of lines) {
    const t = l.t; let m;
    if (cur && RX.keyHead.test(t) && (cur.opts.length || cur.ph === "a" || cur.ph === "e")) { ctx.key = true; ctx.seq = 0; continue; }
    if (ctx.key || (cur && cur.opts.length > 1 && RX.keyLine.test(t) && (/\d.*\d/.test(t.replace(/^\s*\d+/, "")) || +/\d+/.exec(t)[0] <= last()))) {
      const ps = [...t.matchAll(PAIR)];
      if (ps.length) { for (const p of ps) ctx.keys.push([+p[1], up(p[2])]); ctx.seq = +ps.at(-1)[1]; ctx.key = true; continue; }
      if ((m = /^\s*([A-H])[.)]?\s*$/.exec(t))) { ctx.keys.push([++ctx.seq, m[1]]); continue; }
      if (ctx.key && !RX.sualOk.test(t) && !RX.num.test(t)) continue;
      ctx.key = false;
    }
    if (cur && cur.ph === "wait") { setAns(t); continue; }
    if (cur && (m = RX.ans.exec(t)) && !(cur.ph === "q" && !cur.q.length)) { setAns(m[1] || ""); pend = []; continue; }
    if (cur && cur.ph !== "q" && (m = RX.exp.exec(t))) { cur.exp.push(/^[İIiı]zah|^şərh|^expl/iu.test(m[1]) ? m[2] : clean(t)); cur.ph = "e"; continue; }
    if (RX.sualOk.test(t) && (m = RX.sual.exec(t))) { open(m[1] ? +m[1] : last() + 1, slice(l, t.length - m[2].length)); continue; }
    if ((m = RX.numSual.exec(t))) { open(+m[1], slice(l, t.length - m[2].length)); continue; }
    if ((m = RX.num.exec(t))) {
      const n = +m[1], done = !cur || cur.opts.length > 1 || cur.ph === "a" || cur.ph === "e";
      if (done && !l.cont && (cur ? (n > last() && n <= last() + 10) || n === 1 : n <= 1 || ctx.anyStart)) { open(n, slice(l, t.length - m[2].length)); continue; }
    }
    const next = cur ? cur.opts.length : 0;
    if (cur && cur.ph !== "a" && cur.ph !== "e" && !pend.length) {
      const o = splitOpts(l, next);
      if (o) { cur.opts.push(...o); cur.ph = "o"; continue; }
    }
    // Nömrəsiz sual: mətn, sonra "A)"
    if (pend.length || (cur && cur.ph !== "q")) {
      const o = splitOpts(l, 0);
      if (o && pend.length) {
        const q = cur ? pend : pend.slice(-1); if (!cur) ctx.pre = pend.slice(0, -1).map((x) => clean(x.t));
        pend = []; const n = last() + 1; if (cur === null || cur) { cur = { n, q, opts: o, ans: "", exp: [], ph: "o" }; out.push(cur); }
        continue;
      }
    }
    if (cur && cur.ph === "q") cur.q.push(l);
    else if (cur && cur.ph === "o" && l.cont) { const x = cur.opts.at(-1).line; x.t += " " + l.t; x.r.push({ s: " ", f: {} }, ...l.r); }
    else if (cur && cur.ph === "e" && !pend.length && l.cont) cur.exp.push(clean(t));
    else pend.push(l);
  }
  ctx.cur = cur; ctx.pend = pend;
}

/* ---------- Cədvəllər ---------- */
const cellT = (c) => c.map((l) => clean(l.t)).join("\n");
function gridQuestions(tb) {
  for (let h = 0; h < Math.min(10, tb.length); h++) {
    const col = { o: [] };
    tb[h].forEach((c, i) => {
      const t = cellT(c).replace(/\s+/g, " "); let m;
      if (!t || t.length > 40) return;
      if ((m = /^(?:(?:cavab|variant|cavab variantı|seçim|option)\s*)?([A-H])\)?\s*(?:variantı?|cavabı?)?$/iu.exec(t))) col.o[L.indexOf(m[1].toUpperCase())] = i;
      else if (/[İIi]zah|şərh|əsas|explanation/iu.test(t)) col.e = i;
      else if (/düzgün|doğru|cavab|answer|correct/iu.test(t)) col.a = i;
      else if (/^(?:sual(?:ın)?(?: mətni)?|suallar|question|test sualı)$/iu.test(t)) col.q = i;
    });
    const o = col.o.filter((x) => x !== undefined);
    if (col.q === undefined || o.length < 2) continue;
    const res = [];
    for (const r of tb.slice(h + 1)) {
      if (!r[col.q]?.length) continue;
      const q = { n: res.length + 1, q: r[col.q], opts: [], ans: "", exp: [], ph: "a" };
      o.forEach((i, k) => {
        const lines = r[i] || []; if (!lines.length) return;
        const line = { t: cellT(lines), r: lines.flatMap((l) => l.r) }, m = RX.opt.exec(line.t);
        const keep = m && up(m[2]) === L[k] && !m[1] ? slice(line, m[0].length) : line;
        q.opts.push({ mark: "", line: { t: keep.t, r: lines.flatMap((l) => l.r) } });
      });
      if (col.a !== undefined && r[col.a]) q.ans = cellT(r[col.a]);
      if (col.e !== undefined && r[col.e]) q.exp.push(cellT(r[col.e]));
      res.push(q);
    }
    if (res.length) return res;
  }
  return null;
}
function keyTable(tb) {
  const g = tb.map((r) => r.map(cellT)), num = (s) => /^(?:sual\s*)?№?\s*\d{1,3}[.)]?$/iu.test(s), let_ = (s) => /^[A-HАВСЕ]\)?$/iu.test(s), keys = [];
  const val = (s) => +/\d+/.exec(s)[0];
  for (let i = 0; i < g.length; i++) for (let j = 0; j < g[i].length; j++) if (num(g[i][j])) {
    if (g[i + 1] && let_(g[i + 1][j] || "") && !let_(g[i][j + 1] || "")) keys.push([val(g[i][j]), up(g[i + 1][j][0])]);
    else if (let_(g[i][j + 1] || "")) keys.push([val(g[i][j]), up(g[i][j + 1][0])]);
  }
  const filled = g.flat().filter(Boolean).length;
  return keys.length > 1 && keys.length * 2 >= filled * 0.6 ? keys : null;
}
function flattenTable(tb) {
  const out = [];
  for (const r of tb) {
    const cells = r.filter((c) => c.length);
    if (!cells.length) continue;
    const a = cellT(cells[0]), m = /^(\d{1,3}|[A-H])[.)]?$/i.exec(a);
    if (m && cells[1]) {
      const pre = m[1] + (/\d/.test(m[1]) ? ". " : ") "), f = cells[1][0];
      out.push({ t: pre + f.t, r: [{ s: pre, f: {} }, ...f.r] }, ...cells[1].slice(1), ...cells.slice(2).flat());
    } else out.push(...cells.flat());
  }
  return out;
}

/* ---------- Başlıq ---------- */
function pickTitle(pre, caption, file) {
  const strip = (s) => clean(s.replace(/(?:quiz|test|imtahan)\s*(?:№|#|n[oö]\.?)\s*\d+/giu, "").replace(/^[^\p{L}\d"«“]+|[\s|:\-–—]+$/gu, ""));
  const cut = (s) => { s = strip(s.split("\n")[0]); return s.length > 120 ? s.slice(0, 119) + "…" : s; };
  const cand = [caption || ""];
  for (const l of pre) { const m = /^[^\p{L}]*mövzu(?:su)?\s*[:\-–—]\s*(.+)$/iu.exec(l); if (m) cand.push(m[1].replace(/[.\s]+$/, "")); }
  const meta = /^[^\p{L}\d]*(?:sual(?:ların|lar)?\b|hər suala|vaxt|çətinlik|mənbə|məqsəd|təlimat|qeyd|ad[ıi]?,? soyad|tarix)/iu;
  for (const l of pre) if (l.length <= 120 && !meta.test(l)) cand.push(l);
  cand.push(file.replace(/\.\w+$/, "").replace(/_+/g, " "));
  return cand.map(cut).find((s) => s.length > 2) || "Yeni quiz";
}

/* ---------- Əsas funksiya ---------- */
export async function parseFile(buf, fileName, caption) {
  const z = await unzip(buf);
  const { blocks, images } = z.names.includes("word/document.xml") ? await readDocx(z) : await readXlsx(z);
  const run = (anyStart) => {
    const ctx = { out: [], cur: null, pend: [], pre: null, ignored: [], keys: [], key: false, seq: 0, anyStart };
    for (const b of blocks) {
      if (b.lines) { parseLines(b.lines, ctx); continue; }
      const k = ctx.out.length ? keyTable(b.table) : null;
      if (k) { ctx.keys.push(...k); continue; }
      const g = gridQuestions(b.table);
      if (g) {
        const base = ctx.out.length; g.forEach((q, i) => (q.n = base + i + 1)); ctx.pre ??= ctx.pend.map((l) => clean(l.t));
        ctx.pend = []; ctx.out.push(...g); ctx.cur = g.at(-1);
      } else parseLines(flattenTable(b.table), ctx);
    }
    return ctx;
  };
  let ctx = run(false);
  if (!ctx.out.length) ctx = run(true);
  if (ctx.cur && !ctx.key) ctx.ignored.push(...ctx.pend.map((l) => clean(l.t)));
  for (const [n, letter] of ctx.keys) { const q = ctx.out.find((x) => x.n === n && !x.key); if (q) q.key = letter; }
  const how = new Set(), qs = ctx.out.map((q) => finalize(q, how));
  const gaps = [];
  for (let i = 0; i < ctx.out.length; i++) {
    const p = i ? ctx.out[i - 1].n : 0, n = ctx.out[i].n;
    if (n > p + 1) for (let k = p + 1; k < n; k++) gaps.push(k);
  }
  return { title: pickTitle(ctx.pre || [], caption, fileName), questions: qs, how: [...how], gaps, ignored: ctx.ignored.filter(Boolean), images };
}

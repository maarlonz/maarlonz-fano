// Fano Insieme — server senza dipendenze: file statici, chat via SSE o long-polling, incontri.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8770;
const PUB = path.join(__dirname, 'public');
const DB_FILE = path.join(__dirname, 'data', 'db.json');
const PLACES_FILE = path.join(__dirname, 'data', 'places.json');

// Archivio: Upstash Redis se configurato (dati permanenti anche quando Render riavvia), altrimenti il file locale.
// (tolti spazi e virgolette: copiando dal riquadro ".env" di Upstash finiscono spesso nel valore)
const envClean = v => String(v || '').replace(/[\s​-‍﻿"'“”‘’`]/g, '');
const rawUrl = envClean(process.env.UPSTASH_REDIS_REST_URL);
const KV_URL = (rawUrl.match(/https:\/\/[^/]+/) || [rawUrl])[0], KV_TOKEN = envClean(process.env.UPSTASH_REDIS_REST_TOKEN);
const KV_KEY = 'fano:db';
async function kv(cmd) {
  const r = await fetch(KV_URL, { method: 'POST', body: JSON.stringify(cmd),
    headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
  return j.result;
}
const write = data => KV_URL ? kv(['SET', KV_KEY, data]) : fs.promises.writeFile(DB_FILE, data);

// Foto profilo: piccole immagini (data URL) tenute a parte, così il salvataggio della chat resta leggero.
// Su Upstash stanno nell'hash fano:av (una voce per utente), in locale in data/avatars.json.
const AV_FILE = path.join(__dirname, 'data', 'avatars.json');
const avatars = new Map(); // nick minuscolo -> data URL
async function loadAvatars() {
  if (KV_URL) {
    const flat = await kv(['HGETALL', 'fano:av']) || [];
    for (let i = 0; i < flat.length; i += 2) avatars.set(flat[i], flat[i + 1]);
  } else if (fs.existsSync(AV_FILE)) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(AV_FILE, 'utf8')))) avatars.set(k, v);
  }
}
function storeAvatar(key, img) {
  if (img) avatars.set(key, img); else avatars.delete(key);
  const p = KV_URL ? kv(img ? ['HSET', 'fano:av', key, img] : ['HDEL', 'fano:av', key])
    : fs.promises.writeFile(AV_FILE, JSON.stringify(Object.fromEntries(avatars)));
  return p.catch(e => console.error('Salvataggio foto fallito:', e.message));
}

let db = { users: {}, piazza: [], dms: [], meetups: [], reports: [], bans: [] };
async function loadDb() {
  for (let i = 1; ; i++) {
    try {
      const raw = KV_URL ? await kv(['GET', KV_KEY]) : fs.existsSync(DB_FILE) ? fs.readFileSync(DB_FILE, 'utf8') : null;
      if (raw) Object.assign(db, JSON.parse(raw));
      await loadAvatars();
      return console.log(`Dati da ${KV_URL ? 'Upstash' : 'file locale'}: ${Object.keys(db.users).length} utenti, ${avatars.size} foto`);
    } catch (e) {
      // meglio non partire che partire vuoti e sovrascrivere i dati salvati
      console.error(`Lettura dati fallita (tentativo ${i}):`, e.message);
      if (i === 1 && KV_URL) console.error(`  Controlla su Render > Environment: UPSTASH_REDIS_REST_URL deve essere solo https://….upstash.io (ora: ${JSON.stringify(KV_URL)}), UPSTASH_REDIS_REST_TOKEN solo il token (${KV_TOKEN.length} caratteri).`);
      if (i >= 5) process.exit(1);
      await new Promise(ok => setTimeout(ok, 2000 * i));
    }
  }
}
// Salvataggi raggruppati: al massimo uno ogni 1,5 s su Upstash, mai due in contemporanea.
let saveTimer = null, saving = null, dirty = false;
function save() { dirty = true; if (!saveTimer) saveTimer = setTimeout(flush, KV_URL ? 1500 : 400); }
async function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  if (saving || !dirty) return saving;
  dirty = false;
  saving = write(JSON.stringify(db))
    .catch(e => { console.error('Salvataggio fallito:', e.message); dirty = true; })
    .finally(() => { saving = null; if (dirty) save(); });
  return saving;
}
// Render spegne il server con SIGTERM: prima si salva l'ultima modifica.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  await saving; if (dirty) await flush();
  process.exit(0);
});

const clients = new Map(); // token -> Set(res) delle connessioni SSE
const pollers = new Map(); // token -> ultimo long-poll (ms)
const waiters = new Set(); // long-poll in attesa di eventi
const POLL_ALIVE = 40e3;   // chi usa il long-polling è online se ha chiesto novità negli ultimi 40 s
const byToken = t => t && Object.values(db.users).find(u => u.token === t);
const isOnline = t => clients.has(t) || Date.now() - (pollers.get(t) || 0) < POLL_ALIVE;
const online = () => Object.values(db.users).filter(u => isOnline(u.token)).map(u => u.nick);
const lastPost = new Map();
const joinHits = new Map(); // ip -> timestamp delle nuove registrazioni (anti-spam)
const ipOf = req => req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const LOC_TTL = 30 * 60e3; // una posizione condivisa vale 30 minuti
const freshLoc = u => u.loc && Date.now() - u.loc.at < LOC_TTL ? u.loc : null;
const pub = u => ({ nick: u.nick, color: u.color, emoji: u.emoji || '🙂', since: u.since, seen: u.seen || 0, loc: freshLoc(u), av: u.av || 0 });
const blocks = (a, b) => !!a.blocked?.includes(b.nick); // a ha bloccato b

function send(res, ev, data) { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); }

// Ogni evento entra in un registro numerato: le connessioni SSE lo ricevono subito,
// i client in long-polling lo leggono da lì (alcuni proxy, come i tunnel Cloudflare, bloccano lo streaming).
const log = []; let seq = 0;
const visible = (e, nick) => !e.only || e.only.includes(nick);
function emit(ev, data, only = null) {
  const e = { seq: ++seq, ev, data, only };
  log.push(e); if (log.length > 2000) log.shift();
  for (const [t, set] of clients) { const u = byToken(t); if (u && visible(e, u.nick)) for (const r of set) send(r, ev, data); }
  for (const w of [...waiters]) if (visible(e, w.u.nick)) answerWaiter(w);
}
const broadcast = (ev, data) => emit(ev, data);
function eventsFor(u, since) { return log.filter(e => e.seq > since && visible(e, u.nick)).map(e => ({ ev: e.ev, data: e.data })); }
function answerWaiter(w) {
  waiters.delete(w); clearTimeout(w.timer);
  if (!w.res.writableEnded) json(w.res, 200, { seq, events: eventsFor(w.u, w.since) });
}
function initData(u) {
  const now = Date.now();
  db.meetups = db.meetups.filter(m => m.when > now - 6 * 3600e3);
  return {
    piazza: db.piazza.slice(-120),
    dms: db.dms.filter(m => m.from === u.nick || m.to === u.nick).slice(-500),
    meetups: db.meetups, online: online(),
    users: Object.values(db.users).map(pub),
    blocked: u.blocked || [],
  };
}
function goneOffline(u) { u.seen = Date.now(); save(); broadcast('presence', { online: online(), left: pub(u) }); }
// chi usava il long-polling e ha smesso di chiedere novità passa offline
setInterval(() => {
  const now = Date.now();
  for (const [t, at] of pollers) if (now - at >= POLL_ALIVE) {
    pollers.delete(t);
    const u = byToken(t); if (u && !clients.has(t)) goneOffline(u);
  }
}, 5000);
// ---------- moderazione ----------
// Il pannello /admin.html funziona solo se su Render è impostata ADMIN_KEY (almeno 12 caratteri).
const ADMIN_KEY = envClean(process.env.ADMIN_KEY);
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const adminFails = new Map(); // ip -> tentativi sbagliati nell'ultima ora
const REASONS = ['offese', 'spam', 'molestie', 'contenuti', 'minore', 'falso', 'altro'];
const REPORT_TTL = 90 * 86400e3; // le segnalazioni si cancellano da sole dopo 90 giorni
const recent = (map, key, ms) => (map.get(key) || []).filter(t => Date.now() - t < ms);

// Toglie un utente con messaggi, foto e partecipazioni (eliminazione volontaria o esclusione).
function removeUser(u) {
  delete db.users[u.nick.toLowerCase()];
  db.piazza = db.piazza.filter(m => m.from !== u.nick);
  db.dms = db.dms.filter(m => m.from !== u.nick && m.to !== u.nick);
  db.meetups.forEach(m => { m.people = m.people.filter(n => n !== u.nick); });
  db.meetups = db.meetups.filter(m => m.people.length);
  for (const o of Object.values(db.users)) if (o.blocked) o.blocked = o.blocked.filter(n => n !== u.nick);
  if (avatars.has(u.nick.toLowerCase())) storeAvatar(u.nick.toLowerCase(), null);
  for (const c of clients.get(u.token) || []) c.end();
  clients.delete(u.token); pollers.delete(u.token);
  save(); broadcast('gone', { nick: u.nick });
}
function removeMeetup(id) {
  if (!db.meetups.some(m => m.id === id)) return;
  db.meetups = db.meetups.filter(m => m.id !== id);
  for (const m of db.piazza.filter(m => m.meetup === id)) removeMessage(m.id);
  save(); broadcast('meetup', { id, deleted: true });
}
function removeMessage(id) {
  const dm = db.dms.find(m => m.id === id);
  db.piazza = db.piazza.filter(m => m.id !== id); db.dms = db.dms.filter(m => m.id !== id);
  save(); emit('del', { id }, dm ? [dm.from, dm.to] : null);
}
// Pulizia periodica: segnalazioni vecchie, posizioni scadute, indirizzi IP usati per i limiti.
setInterval(() => {
  const now = Date.now(); let changed = false;
  const keep = db.reports.filter(x => now - x.at < REPORT_TTL);
  if (keep.length !== db.reports.length) { db.reports = keep; changed = true; }
  for (const u of Object.values(db.users)) if (u.loc && !freshLoc(u)) { delete u.loc; changed = true; }
  for (const map of [joinHits, adminFails]) for (const ip of map.keys()) if (!recent(map, ip, 3600e3).length) map.delete(ip);
  if (changed) save();
}, 10 * 60e3);

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req, max = 8000) {
  return new Promise((ok, ko) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > max) { ko(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ko(e); } });
  });
}
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

function auth(b, res, noRate) {
  const u = byToken(b.token);
  if (!u) { json(res, 401, { error: 'Sessione non valida, rientra col tuo nickname.' }); return null; }
  if (noRate) return u;
  const now = Date.now();
  if (now - (lastPost.get(u.nick) || 0) < 600) { json(res, 429, { error: 'Piano, piano! Troppi messaggi.' }); return null; }
  lastPost.set(u.nick, now);
  return u;
}

const routes = {
  'POST /api/join': async (req, res) => {
    const b = await body(req);
    const nick = clean(b.nick, 20);
    if (!/^[\p{L}\p{N}_.\- ]{3,20}$/u.test(nick)) return json(res, 400, { error: 'Nickname: 3-20 caratteri, lettere, numeri, _ . -' });
    const key = nick.toLowerCase();
    const ex = db.users[key];
    const dev = /^[0-9a-f-]{16,40}$/.test(b.dev) ? b.dev : null;
    if (db.bans.some(x => (b.token && x.token === b.token) || (dev && x.dev === dev))) return json(res, 403, { error: 'Il gestore ti ha escluso da Fano Insieme.', banned: true });
    if (!ex && db.bans.some(x => x.key === key)) return json(res, 409, { error: 'Nickname non disponibile, scegline un altro.' });
    if (ex && ex.token !== b.token) return json(res, 409, { error: 'Nickname già preso, scegline un altro!' });
    if (!ex) {
      const ip = ipOf(req), now = Date.now();
      const hits = (joinHits.get(ip) || []).filter(t => now - t < 3600e3);
      if (hits.length >= 8) return json(res, 429, { error: 'Troppe registrazioni da questa rete, riprova più tardi.' });
      hits.push(now); joinHits.set(ip, hits);
    }
    // Dopo un riavvio (dati azzerati) il dispositivo ritrova il suo nickname riusando la chiave che ha salvato.
    const keep = typeof b.token === 'string' && /^[0-9a-f]{36}$/.test(b.token) && !byToken(b.token) ? b.token : null;
    const u = ex || { nick, token: keep || crypto.randomBytes(18).toString('hex'), color: Math.floor(Math.random() * 360), since: Date.now() };
    if (b.emoji) u.emoji = clean(b.emoji, 4);
    if (dev) u.dev = dev;
    const isNew = !ex;
    db.users[key] = u; save();
    if (isNew || b.emoji) broadcast('user', pub(u));
    json(res, 200, { nick: u.nick, token: u.token, color: u.color, emoji: u.emoji || '🙂' });
  },
  'POST /api/msg': async (req, res) => {
    const b = await body(req); const u = auth(b, res); if (!u) return;
    const text = clean(b.text, 500); if (!text) return json(res, 400, { error: 'Messaggio vuoto' });
    const m = { id: crypto.randomUUID(), from: u.nick, color: u.color, emoji: u.emoji || '🙂', text, at: Date.now() };
    if (b.place) m.place = { id: clean(b.place.id, 40), name: clean(b.place.name, 80) };
    const loc = freshLoc(u); if (loc) m.loc = { lat: loc.lat, lng: loc.lng };
    if (!b.to || b.to === 'piazza') {
      db.piazza.push(m); db.piazza = db.piazza.slice(-300); broadcast('msg', m);
    } else {
      const to = db.users[String(b.to).toLowerCase()];
      if (!to) return json(res, 404, { error: 'Utente non trovato' });
      if (blocks(u, to)) return json(res, 403, { error: `Hai bloccato ${to.nick}: sbloccalo per scrivergli.` });
      if (blocks(to, u)) return json(res, 403, { error: 'Non puoi inviare messaggi privati a questo utente.' });
      m.to = to.nick; db.dms.push(m); db.dms = db.dms.slice(-2000);
      emit('dm', m, [u.nick, to.nick]);
    }
    save(); json(res, 200, { ok: true });
  },
  // Posizione facoltativa e approssimata (3 decimali ≈ 100 m): mai salvata quella precisa.
  'POST /api/loc': async (req, res) => {
    const b = await body(req); const u = auth(b, res, true); if (!u) return;
    if (b.off) delete u.loc;
    else {
      const lat = Math.round(+b.lat * 1000) / 1000, lng = Math.round(+b.lng * 1000) / 1000;
      if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(res, 400, { error: 'Posizione non valida' });
      u.loc = { lat, lng, at: Date.now() };
    }
    save(); broadcast('user', pub(u)); json(res, 200, { ok: true });
  },
  // Eliminazione dell'account: via utente, messaggi, messaggi privati e partecipazioni agli incontri.
  'POST /api/leave': async (req, res) => {
    const b = await body(req); const u = auth(b, res, true); if (!u) return;
    removeUser(u); json(res, 200, { ok: true });
  },
  // Segnalazioni. Il testo del messaggio lo copia il server: chi segnala non può inventarlo.
  'POST /api/report': async (req, res) => {
    const b = await body(req); const u = auth(b, res, true); if (!u) return;
    if (db.reports.filter(x => x.by === u.nick && Date.now() - x.at < 3600e3).length >= 10)
      return json(res, 429, { error: 'Hai già inviato molte segnalazioni, riprova più tardi.' });
    const rep = { id: crypto.randomUUID(), at: Date.now(), by: u.nick, kind: b.kind, note: clean(b.note, 400),
      reason: REASONS.includes(b.reason) ? b.reason : 'altro' };
    if (b.kind === 'msg') {
      const m = db.piazza.find(x => x.id === b.id) || db.dms.find(x => x.id === b.id && (x.from === u.nick || x.to === u.nick));
      if (!m) return json(res, 404, { error: 'Questo messaggio non c\'è più.' });
      Object.assign(rep, { target: m.id, nick: m.from, text: m.text, priv: !!m.to });
    } else if (b.kind === 'meet') {
      const m = db.meetups.find(x => x.id === b.id);
      if (!m) return json(res, 404, { error: 'Questo incontro non c\'è più.' });
      Object.assign(rep, { target: m.id, nick: m.by, text: `${m.title} @ ${m.place.name}${m.note ? ' — ' + m.note : ''}` });
    } else if (b.kind === 'user') {
      const o = db.users[String(b.nick || '').toLowerCase()];
      if (!o) return json(res, 404, { error: 'Utente non trovato' });
      rep.nick = o.nick;
    } else if (b.kind === 'info') {
      if (!rep.note) return json(res, 400, { error: 'Scrivi il messaggio per il gestore.' });
      rep.nick = null;
    } else return json(res, 400, { error: 'Richiesta non valida' });
    if (rep.nick === u.nick) return json(res, 400, { error: 'Non puoi segnalare te stesso.' });
    const same = x => x.by === rep.by && x.kind === rep.kind && x.nick === rep.nick && x.target === rep.target;
    if (b.kind !== 'info') db.reports = db.reports.filter(x => !same(x)); // la stessa segnalazione si aggiorna, non si ripete
    db.reports.push(rep); db.reports = db.reports.slice(-500);
    save(); json(res, 200, { ok: true });
  },
  // Dati del titolare mostrati nella pagina privacy (variabili OWNER_NAME e OWNER_CONTACT su Render).
  'GET /api/info': (req, res) => json(res, 200, { owner: clean(process.env.OWNER_NAME, 100), contact: clean(process.env.OWNER_CONTACT, 120) }),
  'POST /api/admin': async (req, res) => {
    const b = await body(req), ip = ipOf(req), fails = recent(adminFails, ip, 3600e3);
    if (ADMIN_KEY.length < 12) return json(res, 503, { error: 'Pannello non attivo: imposta ADMIN_KEY su Render (almeno 12 caratteri).' });
    if (fails.length >= 10) return json(res, 429, { error: 'Troppi tentativi sbagliati, riprova tra un\'ora.' });
    if (!crypto.timingSafeEqual(sha(envClean(b.key)), sha(ADMIN_KEY))) {
      adminFails.set(ip, [...fails, Date.now()]);
      return json(res, 401, { error: 'Chiave sbagliata.' });
    }
    const key = String(b.nick || '').toLowerCase(), u = db.users[key];
    if (b.action === 'dismiss') { db.reports = db.reports.filter(x => x.id !== b.id); save(); }
    if (b.action === 'delmsg') removeMessage(b.id);
    if (b.action === 'delmeet') removeMeetup(b.id);
    if (b.action === 'delphoto' && u) { await storeAvatar(key, null); u.av = 0; save(); broadcast('user', pub(u)); }
    if (b.action === 'ban' && key) {
      const nick = u?.nick || clean(b.nick, 20);
      db.bans = db.bans.filter(x => x.key !== key);
      db.bans.push({ key, nick, token: u?.token, dev: u?.dev, at: Date.now() });
      for (const m of db.meetups.filter(m => m.by === nick)) removeMeetup(m.id);
      if (u) removeUser(u);
      db.reports = db.reports.filter(x => x.nick !== nick); save();
    }
    if (b.action === 'unban') { db.bans = db.bans.filter(x => x.key !== key); save(); }
    json(res, 200, {
      reports: [...db.reports].reverse().map(x => ({ ...x, exists: x.kind === 'msg' ? [...db.piazza, ...db.dms].some(m => m.id === x.target)
        : x.kind === 'meet' ? db.meetups.some(m => m.id === x.target) : !!db.users[String(x.nick).toLowerCase()] })),
      users: Object.values(db.users).map(x => ({ ...pub(x), loc: undefined, online: isOnline(x.token) })),
      piazza: db.piazza.slice(-100).reverse().map(m => ({ id: m.id, from: m.from, text: m.text, at: m.at })),
      meetups: db.meetups.map(m => ({ id: m.id, title: m.title, note: m.note, by: m.by, when: m.when, place: m.place.name, n: m.people.length })),
      bans: db.bans.map(x => ({ nick: x.nick, at: x.at })),
    });
  },
  // Foto profilo: il telefono la ritaglia a 192×192 e la manda come JPEG/WebP/PNG in base64 (max ~50 KB).
  'POST /api/avatar': async (req, res) => {
    const b = await body(req, 90000); const u = auth(b, res, true); if (!u) return;
    const img = b.image ? String(b.image) : null;
    if (img && (img.length > 80000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(img)))
      return json(res, 400, { error: 'Immagine non valida o troppo grande.' });
    await storeAvatar(u.nick.toLowerCase(), img);
    u.av = img ? Date.now() : 0; save();
    broadcast('user', pub(u)); json(res, 200, { av: u.av });
  },
  'GET /api/avatar': (req, res, url) => {
    const img = avatars.get(String(url.searchParams.get('nick') || '').toLowerCase());
    if (!img) { res.writeHead(404); return res.end(); }
    const [, type, data] = img.match(/^data:(image\/\w+);base64,(.*)$/);
    // la versione (?v=) cambia a ogni nuova foto, quindi il browser può tenerla in cache a lungo
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.end(Buffer.from(data, 'base64'));
  },
  // Blocca/sblocca: niente più messaggi privati in nessuna delle due direzioni; i suoi messaggi spariscono per chi blocca.
  'POST /api/block': async (req, res) => {
    const b = await body(req); const u = auth(b, res, true); if (!u) return;
    const other = db.users[String(b.nick || '').toLowerCase()];
    if (!other || other === u) return json(res, 404, { error: 'Utente non trovato' });
    const list = new Set(u.blocked || []);
    if (b.on) list.add(other.nick); else list.delete(other.nick);
    u.blocked = [...list]; save();
    emit('blocks', { blocked: u.blocked }, [u.nick]);
    json(res, 200, { blocked: u.blocked });
  },
  'POST /api/meetup': async (req, res) => {
    const b = await body(req); const u = auth(b, res); if (!u) return;
    const when = Number(new Date(b.when));
    if (!when || when < Date.now() - 3600e3) return json(res, 400, { error: 'Data/ora non valida' });
    const mt = {
      id: crypto.randomUUID(), by: u.nick, title: clean(b.title, 60) || 'Ci vediamo!',
      note: clean(b.note, 240), when, at: Date.now(),
      place: { id: clean(b.place?.id, 40), name: clean(b.place?.name, 80), lat: +b.place?.lat, lng: +b.place?.lng },
      people: [u.nick],
    };
    if (!isFinite(mt.place.lat) || !isFinite(mt.place.lng)) return json(res, 400, { error: 'Scegli un luogo' });
    db.meetups.push(mt); save(); broadcast('meetup', mt);
    const sys = { id: crypto.randomUUID(), from: u.nick, color: u.color, emoji: u.emoji || '🙂', at: Date.now(), meetup: mt.id,
      text: `ha proposto un incontro: "${mt.title}" @ ${mt.place.name}` };
    db.piazza.push(sys); broadcast('msg', sys);
    json(res, 200, mt);
  },
  'POST /api/meetup/toggle': async (req, res) => {
    const b = await body(req); const u = auth(b, res); if (!u) return;
    const mt = db.meetups.find(m => m.id === b.id); if (!mt) return json(res, 404, { error: 'Incontro non trovato' });
    const i = mt.people.indexOf(u.nick);
    if (i >= 0) mt.people.splice(i, 1); else mt.people.push(u.nick);
    if (!mt.people.length) db.meetups = db.meetups.filter(m => m !== mt);
    save(); broadcast('meetup', mt.people.length ? mt : { id: mt.id, deleted: true });
    json(res, 200, { ok: true });
  },
  'GET /api/places': (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=600' });
    fs.createReadStream(PLACES_FILE).pipe(res);
  },
  'GET /api/stream': (req, res, url) => {
    const u = byToken(url.searchParams.get('token'));
    if (!u) return json(res, 401, { error: 'no' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    // Alcuni proxy (es. tunnel Cloudflare) trattengono i primi KB: un commento di riempimento li sblocca.
    res.write(':' + ' '.repeat(4096) + '\n\n');
    const wasOnline = isOnline(u.token);
    if (!clients.has(u.token)) clients.set(u.token, new Set());
    clients.get(u.token).add(res);
    send(res, 'init', initData(u));
    if (!wasOnline) broadcast('presence', { online: online(), joined: pub(u) });
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      const set = clients.get(u.token); set?.delete(res);
      if (set && !set.size) { clients.delete(u.token); if (!isOnline(u.token)) goneOffline(u); }
    });
  },
  // Long-polling: risponde subito se ci sono novità dopo `since`, altrimenti attende fino a 25 s.
  'GET /api/poll': (req, res, url) => {
    const u = byToken(url.searchParams.get('token'));
    if (!u) return json(res, 401, { error: 'Sessione non valida, rientra col tuo nickname.' });
    const since = +url.searchParams.get('since') || 0;
    const wasOnline = isOnline(u.token);
    pollers.set(u.token, Date.now());
    if (!wasOnline) broadcast('presence', { online: online(), joined: pub(u) });
    // primo poll, server riavviato o troppi eventi persi: si riparte da uno stato completo
    if (!since || since > seq || (log.length && since < log[0].seq - 1)) return json(res, 200, { seq, init: initData(u) });
    const events = eventsFor(u, since);
    if (events.length) return json(res, 200, { seq, events });
    const w = { u, since, res };
    w.timer = setTimeout(() => answerWaiter(w), 25000);
    waiters.add(w);
    req.on('close', () => { waiters.delete(w); clearTimeout(w.timer); });
  },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const r = routes[`${req.method} ${url.pathname}`];
  if (r) { try { await r(req, res, url); } catch (e) { json(res, 400, { error: 'Richiesta non valida' }); } return; }
  if (req.method !== 'GET') return json(res, 405, { error: 'no' });
  let p = path.normalize(path.join(PUB, decodeURIComponent(url.pathname)));
  if (!p.startsWith(PUB)) return json(res, 403, {});
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'geolocation=(self)' });
    res.end(data);
  });
});
loadDb().then(() => server.listen(PORT, '0.0.0.0', () => console.log(`Fano Insieme su http://localhost:${PORT}`)));

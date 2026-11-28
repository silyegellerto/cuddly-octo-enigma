// Rablóulti multiplayer szerver: privát szoba vendégeknek. Az üzenetek leírása: docs/MULTIPLAYER.md
import { DurableObject } from 'cloudflare:workers';
import * as E from '../build/engine.js';

// A motor keverése Math.random-ot használ; a szerveren kriptográfiai véletlen ossza a lapot.
Math.random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

const ORIGIN = 'https://ulti.silyegellert.cc';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // nincs 0/O, 1/I: könnyű bediktálni
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
// Időzítések (ms). Helyi tesztnél (MP_FAST) mind a tizenötödére rövidül.
const T = { bid: 45e3, play: 30e3, reconnect: 180e3, empty: 180e3, next: 30e3, bot: 850, botForHuman: 2500, collect: 1000, claim: 900, emote: 3e3, emoteWin: 30e3 };
const BOT_NAMES = ['Gellért', 'Samu'];
const MAX_MSG = 1024, RATE_N = 20, RATE_MS = 10e3;
// Emót: a képek a felületen vannak (emotes/), a szerver csak a formát nézi; ismeretlen azonosítót a kliens nem jelenít meg.
const EMOTE_RE = /^[a-z0-9-]{1,24}$/, EMOTE_N = 5;

const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_CHARS[b % 32]).join('');
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const cleanName = n => String(n || '').replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 16) || 'Vendég';
// Gép játszik az ülésen azonnal: valódi bot, kilépett (Kilépés gomb) vagy többször lejárt idejű játékos helyett.
// Megszakadt kapcsolatnál (pl. telefonon másik alkalmazásra vált) nem: ott a lépési idő végén lép a gép (Gellért, 2026.11.28.).
const botCtl = s => s.bot || s.left || s.away;

export class Table extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rate = new Map();
    this.emotes = new Map();
    ctx.blockConcurrencyWhile(async () => { this.room = (await ctx.storage.get('room')) ?? null; });
  }

  t(k) { return this.env.MP_FAST ? Math.ceil(T[k] / 15) : T[k]; }

  // A motor egyetlen közös állapottal (G) dolgozik: a hívás idejére az asztalét tesszük be.
  withG(fn) {
    E.setG(this.room.G);
    E.NAME.splice(0, 3, ...this.room.seats.map(s => (s ? s.name : '')));
    try { return fn(E.getG()); } finally { this.room.G = E.getG(); }
  }

  async fetch(req) {
    const url = new URL(req.url), code = req.headers.get('X-Room');
    const [client, ws] = Object.values(new WebSocketPair());
    const fail = msg => { ws.accept(); ws.send(JSON.stringify({ t: 'error', fatal: true, msg })); ws.close(4001, 'refused'); return new Response(null, { status: 101, webSocket: client }); };
    let r = this.room;
    if (url.pathname === '/ws/new') {
      // shortcut: ütköző véletlen kód esetén nincs újrapróbálás (32^6 kódból), ha sok szoba lesz, a Worker próbáljon újat.
      if (r) return fail('Próbáld újra.');
      r = this.room = { code, status: 'lobby', seats: [null, null, null], score: [0, 0, 0], deals: 0, ready: [false, false, false], G: null, at: {}, turnKey: null, emptySince: null };
    } else if (!r) return fail('Nincs ilyen szoba.');
    const token = url.searchParams.get('token');
    let seat = token ? r.seats.findIndex(s => s && !s.bot && s.token === token) : -1;
    if (seat < 0) {
      if (r.status !== 'lobby') return fail('A játék már elindult ebben a szobában.');
      seat = r.seats.indexOf(null);
      if (seat < 0) return fail('A szoba megtelt.');
      let name = cleanName(url.searchParams.get('name'));
      while (r.seats.some(s => s && s.name === name)) name = name.slice(0, 14) + (seat + 1);
      r.seats[seat] = { name, token: randomToken(), bot: false, online: true, away: false, misses: 0, droppedAt: null };
    } else {
      for (const old of this.ctx.getWebSockets(String(seat))) old.close(4002, 'Másik kapcsolat vette át.');
    }
    const s = r.seats[seat];
    Object.assign(s, { online: true, away: false, left: false, misses: 0, droppedAt: null });
    this.ctx.acceptWebSocket(ws, [String(seat)]);
    ws.serializeAttachment({ seat, token: s.token });
    ws.send(JSON.stringify({ t: 'welcome', code: r.code, token: s.token }));
    await this.commit();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, data) {
    const { seat, token } = ws.deserializeAttachment() || {};
    const r = this.room, s = r && r.seats[seat];
    if (!s || s.bot || s.token !== token) return ws.close(4003, 'gone');
    const now = Date.now(), hits = (this.rate.get(ws) || []).filter(x => now - x < RATE_MS);
    hits.push(now); this.rate.set(ws, hits);
    if (hits.length > RATE_N * (this.env.MP_FAST ? 15 : 1) || typeof data !== 'string' || data.length > MAX_MSG) return ws.close(4008, 'Túl sok vagy túl nagy üzenet.');
    let m;
    try { m = JSON.parse(data); } catch { m = null; }
    if (m && m.t === 'emote') return this.emote(ws, seat, m.id);
    if (m && m.t === 'leave') { s.left = true; await this.commit(); return; } // Kilépés: innentől a gép játszik helyette
    const err = m && typeof m === 'object' ? this.act(seat, m) : 'Hibás üzenet.';
    if (err) ws.send(JSON.stringify({ t: 'error', msg: err }));
    s.misses = 0; s.away = false; s.left = false;
    await this.commit();
  }

  // Emót: továbbküldjük mindenkinek (a küldőnek is), nem mentjük és nem változtat az állapoton.
  // Spam: ülésenként 3 s-onként egy, 30 s alatt legfeljebb 5; a többit csendben eldobjuk.
  // shortcut: a korlát memóriában van, hibernálás után nullázódik; ha visszaélnek vele, a socket csatolmányába kell tenni.
  emote(ws, seat, id) {
    if (typeof id !== 'string' || !EMOTE_RE.test(id)) return ws.send(JSON.stringify({ t: 'error', msg: 'Ismeretlen emót.' }));
    const now = Date.now(), sent = (this.emotes.get(seat) || []).filter(x => now - x < this.t('emoteWin'));
    if (sent.length >= EMOTE_N || (sent.length && now - sent[sent.length - 1] < this.t('emote'))) return;
    sent.push(now); this.emotes.set(seat, sent);
    for (const w of this.ctx.getWebSockets()) {
      const a = w.deserializeAttachment();
      if (a) try { w.send(JSON.stringify({ t: 'emote', from: (seat - a.seat + 3) % 3, id })); } catch {}
    }
  }

  async webSocketClose(ws) { await this.dropped(ws); }
  async webSocketError(ws) { await this.dropped(ws); }

  async dropped(ws) {
    const { seat } = ws.deserializeAttachment() || {}, r = this.room, s = r && r.seats[seat];
    this.rate.delete(ws);
    if (!s || s.bot) return;
    if (this.ctx.getWebSockets(String(seat)).some(w => w !== ws && w.readyState === 1)) return;
    s.online = false; s.droppedAt = Date.now();
    // az üres szoba ideje a kiesés pillanatától számít (a gép már nem lép azonnal, így ritkábban van ébresztő)
    if (!r.seats.some(x => x && !x.bot && x.online)) r.emptySince ??= s.droppedAt;
    await this.commit();
  }

  async alarm() {
    if (!this.room) return;
    this.tick();
    await this.commit();
  }

  // Egy játékos üzenete. Hibaszöveggel tér vissza, ha nem hajtható végre (ilyenkor az állapot nem változik).
  act(seat, m) {
    const r = this.room;
    if (m.t === 'start') {
      if (seat !== 0 || r.status !== 'lobby') return 'Csak a házigazda indíthatja, egyszer.';
      let b = 0;
      for (let i = 0; i < 3; i++) if (!r.seats[i]) r.seats[i] = { name: BOT_NAMES[b++] + ' (gép)', bot: true, token: null, online: true, away: false };
      r.status = 'playing';
      this.deal(Math.floor(Math.random() * 3));
      return null;
    }
    if (m.t === 'next') {
      if (r.status !== 'playing' || !r.G || r.G.phase !== 'result') return 'Még tart a leosztás.';
      r.ready[seat] = true;
      if (r.seats.every((x, i) => r.ready[i] || botCtl(x))) this.deal(E.nxt(r.G.dealer));
      return null;
    }
    if (r.status !== 'playing') return 'A játék még nem indult.';
    return this.withG(G => this.move(G, seat, m));
  }

  move(G, p, m) {
    if (m.t === 'claim') {
      // A játékos maga dönt: a szerver csak most számol. Hibás felmutatásnál a felmutató fél veszít.
      if (G.phase !== 'play' || G.trick.length || G.trickNo >= 9) return 'Felmutatni ütés elején lehet, az utolsó ütés előtt.';
      const betli = E.CONTRACTS[G.ci].kind === 'betli';
      if (betli && p !== G.decl) return 'Betliben csak a felvevő mutathat fel.';
      const mine = p !== G.decl ? 'def' : betli ? 'betli' : 'decl';
      if (E.claimCheck() === mine) E.resolveClaim(mine); else E.badClaim(mine);
      return null;
    }
    // a többi lépést a motor ellenőrzi (ugyanez játssza vissza a hibajelentéseket); embertől nem fogadunk előre megadott adut
    return E.applyAct(p, { ...m, suit: undefined });
  }

  // A gép lép a soron következő ülés helyett (bot, kiesett vagy lejárt idejű játékos).
  botMove(G) {
    const p = G.turn;
    if (G.phase === 'bid') {
      const a = E.botBidAction(p);
      if (a.type === 'bid') E.doBid(p, a.disc, a.ci, a.suit);
      else if (a.type === 'pickup') E.doPickUp(p);
      else if (a.type === 'concede') E.doConcede(p);
      else E.doPass(p);
    } else if (G.phase === 'trump') {
      const best = E.chooseTrump(G.hands[p], G.talon, G.bid.ci)[0];
      E.pickTrump(best ? best.suit : [1, 2, 3].find(s => !E.checkReq(G.hands[p], G.bid.ci, s)));
    } else if (G.phase === 'kontra') E.doKontra(p, E.botKontra(p));
    else if (G.phase === 'play') E.playCard(p, E.botChoose(p));
  }

  deal(dealer) {
    const r = this.room;
    r.ready = [false, false, false];
    r.turnKey = null;
    r.at = {};
    this.withG(() => E.newDeal(dealer));
  }

  // Megnézi, mi következik, és beállítja az időzítőket (lépési idő, gépi lépés, ütés begyűjtése, következő osztás).
  drive() {
    const r = this.room, at = r.at, now = Date.now();
    if (r.status !== 'playing') return;
    this.withG(G => {
      if (G.phase === 'result') {
        if (!G.scored) {
          G.scored = true; r.deals++;
          G.result.change.forEach((v, i) => { r.score[i] += v; });
          r.ready = r.seats.map(botCtl);
        }
        r.at = { next: at.next ?? now + this.t('next') };
        return;
      }
      if (G.phase === 'play' && G.trick.length === 3) { r.at = { collect: at.collect ?? now + this.t('collect') }; return; }
      if (G.phase === 'play' && !G.trick.length) {
        const side = E.claimCheck();
        if (side && E.claimers(side).every(q => botCtl(r.seats[q]))) { r.at = { claim: at.claim ?? now + this.t('claim') }; return; }
      }
      const p = G.turn, s = r.seats[p];
      const key = [G.phase, p, G.trickNo, G.trick.length, G.passes, G.kidx, G.bid ? G.bid.ci : -1, G.hands[p].length].join(':');
      if (key !== r.turnKey) { r.turnKey = key; r.at = {}; }
      r.at = botCtl(s)
        ? { bot: r.at.bot ?? now + this.t(s.bot ? 'bot' : 'botForHuman') }
        : { deadline: r.at.deadline ?? now + this.t(G.phase === 'play' ? 'play' : 'bid') };
    });
  }

  // Végrehajtja a lejárt időzítőket.
  tick() {
    const r = this.room, now = Date.now();
    for (const s of r.seats) {
      if (s && !s.bot && !s.online && s.droppedAt && now >= s.droppedAt + this.t('reconnect')) {
        Object.assign(s, { bot: true, token: null, name: s.name + ' (gép)' }); // nem jött vissza: a gép játszik a helyén
      }
    }
    if (r.seats.some(s => s && !s.bot && s.online)) r.emptySince = null;
    else if ((r.emptySince ??= now) + this.t('empty') <= now) return this.close();
    for (let guard = 0; guard < 60 && r.status === 'playing'; guard++) {
      this.drive();
      const [k, when] = Object.entries(r.at).find(([, v]) => v != null) || [];
      if (!k || when > now + 5) break; // az ébresztő ezredmásodpercekkel korábban is jöhet
      if (k === 'next') { this.deal(E.nxt(r.G.dealer)); continue; }
      this.withG(G => {
        if (k === 'collect') E.collectTrick();
        else if (k === 'claim') E.resolveClaim(G.claimAt.side);
        else {
          if (k === 'deadline') { const s = r.seats[G.turn]; if (++s.misses >= 3) s.away = true; }
          this.botMove(G);
        }
      });
      r.at = {};
    }
  }

  close() {
    for (const ws of this.ctx.getWebSockets()) ws.close(4004, 'A szoba bezárult.');
    this.room = null;
    this.ctx.storage.deleteAll();
    this.ctx.storage.deleteAlarm();
  }

  async commit() {
    const r = this.room;
    if (!r) return;
    this.drive();
    const times = [...Object.values(r.at), ...r.seats.map(s => s && !s.bot && s.droppedAt && s.droppedAt + this.t('reconnect')),
      r.seats.some(s => s && !s.bot && s.online) ? null : (r.emptySince ?? Date.now()) + this.t('empty')].filter(Boolean);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    await this.ctx.storage.put('room', r);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a) try { ws.send(JSON.stringify(this.view(a.seat))); } catch {}
    }
  }

  // Az állapot egy játékos szemszögéből: ő a 0. ülés (mint az egyjátékos módban), a mások lapjai rejtve (null).
  view(me) {
    const r = this.room, rot = p => (p < 0 ? p : (p - me + 3) % 3), perm = a => [0, 1, 2].map(i => a[(i + me) % 3]);
    const players = perm(r.seats.map((s, i) => s && { name: s.name, bot: !!s.bot, online: !!(s.bot || s.online), away: !!s.away, left: !!s.left, score: r.score[i] }));
    let G = null;
    if (r.G) {
      G = structuredClone(r.G);
      const end = G.phase === 'result';
      delete G.collect; delete G.deal; delete G.claimAt; delete G.acts; // a botok terve, az eredeti osztás, a lépésnapló (benne a talon) és a felmutathatóság (az tipp volna) titok
      for (let q = 0; q < 3; q++) if (q !== me && !end && !(G.revealed && q === G.decl)) G.hands[q] = G.hands[q].map(() => null);
      if (!end && G.talonBy !== me) { G.talon = G.talon.map(() => null); delete G.talonPts; }
      for (const k of ['hands', 'won', 'tcount', 'marr', 'lastAction', 'kmult']) if (G[k]) G[k] = perm(G[k]);
      for (const k of ['dealer', 'fh', 'turn', 'decl', 'leader', 'lastWinner', 'talonBy']) if (typeof G[k] === 'number') G[k] = rot(G[k]);
      if (G.bid) G.bid.seat = rot(G.bid.seat);
      if (G.kseq) G.kseq = G.kseq.map(rot);
      const seen = new Set(); // az ütések bejegyzései több listában is ugyanazok az objektumok: mindegyiket egyszer forgatjuk
      for (const list of [G.trick, G.lastTrick, ...(G.hist || [])]) for (const x of list || []) if (!seen.has(x)) { seen.add(x); x.p = rot(x.p); }
      if (G.result) G.result.change = perm(G.result.change);
      if (G.claimShow) { G.claimShow.rest = perm(G.claimShow.rest); G.claimShow.who = G.claimShow.who.map(rot); }
    }
    return { t: 'state', code: r.code, status: r.status, host: rot(0), players, deals: r.deals, ready: perm(r.ready), deadline: r.at.deadline ?? null, G };
  }
}

// ---- Hibajelentések (docs/HIBAJELENTES.md) ----
// A játékos a leosztásról jelentést küldhet: az eredeti osztás és a lépésnapló. Csak szabályos leosztást fogadunk el
// (a motor visszajátssza), így a tároló másra nem használható. Személyes adatot nem tárolunk: a gyakorisági korláthoz
// az IP-cím helyett annak napi sóval képzett, rövid kivonatát, egy napig.
const REP = { max: 20000, comment: 500, perHour: 3, perDay: 10, allDay: 200, keep: 2000, days: 60 };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const originOk = (req, env) => { const o = req.headers.get('Origin'); return o === ORIGIN || (env.MP_DEV && /^http:\/\/(127\.0\.0\.1|localhost|ulti\.silyegellert\.cc)(:\d+)?$/.test(o || '')); };
const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
async function keyOk(env, k) {
  if (!env.REPORT_KEY || typeof k !== 'string') return false;
  const [a, b] = await Promise.all([sha(k), sha(env.REPORT_KEY)]).then(x => x.map(h => new TextEncoder().encode(h)));
  return crypto.subtle.timingSafeEqual(a, b);
}
const esc = t => String(t).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export class Reports extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, data TEXT, summary TEXT); CREATE TABLE IF NOT EXISTS hits (who TEXT, ts INTEGER)');
  }
  async fetch(req) {
    const url = new URL(req.url), now = Date.now(), one = (q, ...a) => this.sql.exec(q, ...a).toArray()[0];
    if (url.pathname === '/add') {
      const { who, data, summary } = await req.json();
      this.sql.exec('DELETE FROM hits WHERE ts < ?', now - 864e5);
      this.sql.exec('DELETE FROM reports WHERE ts < ?', now - REP.days * 864e5);
      const mine = (ms) => one('SELECT COUNT(*) AS n FROM hits WHERE who = ? AND ts > ?', who, now - ms).n;
      if (mine(36e5) >= REP.perHour || mine(864e5) >= REP.perDay) return json({ ok: false, msg: 'Most túl sok hibajelentést küldtél. Próbáld újra később.' }, 429);
      if (one('SELECT COUNT(*) AS n FROM hits WHERE ts > ?', now - 864e5).n >= REP.allDay) return json({ ok: false, msg: 'Mára betelt a hibajelentések helye. Próbáld újra holnap.' }, 429);
      this.sql.exec('INSERT INTO hits (who, ts) VALUES (?, ?)', who, now);
      const id = one('INSERT INTO reports (ts, data, summary) VALUES (?, ?, ?) RETURNING id', now, JSON.stringify(data), JSON.stringify(summary)).id;
      this.sql.exec('DELETE FROM reports WHERE id <= ?', id - REP.keep);
      return json({ ok: true, id });
    }
    if (url.pathname === '/list') {
      const rows = this.sql.exec("SELECT id, ts, summary, json_extract(data, '$.comment') AS comment FROM reports ORDER BY id DESC LIMIT 100").toArray();
      return json(rows.map(r => ({ ...r, summary: JSON.parse(r.summary) })));
    }
    if (url.pathname === '/get') {
      const r = one('SELECT id, ts, data, summary FROM reports WHERE id = ?', Number(url.searchParams.get('id')));
      return r ? json({ id: r.id, ts: r.ts, data: JSON.parse(r.data), summary: JSON.parse(r.summary) }) : json({ ok: false, msg: 'Nincs ilyen jelentés.' }, 404);
    }
    return new Response('Not found', { status: 404 });
  }
}

const reportsStub = env => env.REPORTS.get(env.REPORTS.idFromName('reports'));

// Beküldés: POST /api/hiba (a saját oldalról, legfeljebb 20 KB). A jelentést a motor visszajátssza, csak szabályosat tárolunk.
async function addReport(req, env) {
  if (req.method !== 'POST') return json({ ok: false, msg: 'POST kell.' }, 405);
  if (!originOk(req, env)) return json({ ok: false, msg: 'Tiltott.' }, 403);
  if (!env.REPORT_KEY) return json({ ok: false, msg: 'A hibajelentés még nincs beállítva a szerveren.' }, 503);
  const body = await req.text();
  if (body.length > REP.max) return json({ ok: false, msg: 'Túl nagy jelentés.' }, 413);
  let m;
  try { m = JSON.parse(body); } catch { return json({ ok: false, msg: 'Hibás jelentés.' }, 400); }
  if (!m || typeof m !== 'object') return json({ ok: false, msg: 'Hibás jelentés.' }, 400);
  const rep = { dealer: m.dealer, deal: m.deal, acts: m.acts }, r = E.replayReport(rep);
  if (!r.ok) return json({ ok: false, msg: 'A jelentés nem egy szabályos leosztás: ' + r.err }, 400);
  const st = m.settings && typeof m.settings === 'object' ? m.settings : {};
  const data = { ...rep, settings: { risk: [0, 1, 2].includes(st.risk) ? st.risk : null, tip: [0, 1, 2].includes(st.tip) ? st.tip : null },
    comment: String(m.comment || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f<>]/g, '').trim().slice(0, REP.comment) };
  const summary = { contract: r.contract, decl: r.decl, trump: r.trump, phase: r.phase, change: r.change, acts: rep.acts.length };
  const ip = req.headers.get('CF-Connecting-IP') || '', day = new Date().toISOString().slice(0, 10);
  const who = (await sha(`${env.REPORT_KEY}|${day}|${ip}`)).slice(0, 16);
  return reportsStub(env).fetch('https://reports/add', { method: 'POST', body: JSON.stringify({ who, data, summary }) });
}

// Olvasás csak a titkos kulccsal (REPORT_KEY): /api/hibak?kulcs=…[&id=N] JSON, /hibak?kulcs=…[&id=N] egyszerű oldal.
async function readReports(req, env, html) {
  const url = new URL(req.url), k = url.searchParams.get('kulcs'), id = url.searchParams.get('id');
  if (!(await keyOk(env, k))) return html ? new Response('Hibás vagy hiányzó kulcs.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }) : json({ ok: false, msg: 'Hibás vagy hiányzó kulcs.' }, 403);
  const stub = reportsStub(env);
  let out;
  if (id) {
    out = await (await stub.fetch('https://reports/get?id=' + encodeURIComponent(id))).json();
    if (out.data) out.log = E.replayReport(out.data).log || []; // a napló a visszajátszásból, így mindig a mostani motor szövegei
  } else out = await (await stub.fetch('https://reports/list')).json();
  if (!html) return json(out);
  const t = ts => new Date(ts).toLocaleString('hu-HU', { timeZone: 'Europe/Budapest' }), q = `kulcs=${encodeURIComponent(k)}`;
  const sum = s => s ? `${esc(s.contract || '–')}${s.change ? ` · Te ${s.change[0] > 0 ? '+' : ''}${s.change[0]}` : ` · ${esc(s.phase)}`}` : '';
  const body = id
    ? (out.data ? `<p><a href="/hibak?${q}">← Lista</a></p><h1>#${out.id} · ${t(out.ts)}</h1><p>${sum(out.summary)}</p><p><b>Megjegyzés:</b> ${esc(out.data.comment || '–')}</p><ol>${out.log.map(l => `<li>${esc(l)}</li>`).join('')}</ol><h2>Nyers adat</h2><pre>${esc(JSON.stringify(out.data))}</pre>` : '<p>Nincs ilyen jelentés.</p>')
    : `<h1>Hibajelentések</h1><table>${out.map(r => `<tr><td><a href="/hibak?${q}&id=${r.id}">#${r.id}</a></td><td>${t(r.ts)}</td><td>${sum(r.summary)}</td><td>${esc(r.comment || '')}</td></tr>`).join('') || '<tr><td>Még nincs jelentés.</td></tr>'}</table>`;
  return new Response(`<!doctype html><html lang="hu"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hibajelentések</title><style>body{font:15px/1.45 system-ui,sans-serif;margin:16px;max-width:900px}td{padding:4px 8px;border-bottom:1px solid #ddd;vertical-align:top}pre{white-space:pre-wrap;word-break:break-all;background:#f4f4f4;padding:8px}</style>${body}</html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/hiba') return addReport(req, env);
    if (url.pathname === '/api/hibak' || url.pathname === '/hibak') return readReports(req, env, url.pathname === '/hibak');
    const isNew = url.pathname === '/ws/new', m = url.pathname.match(/^\/ws\/room\/([A-Za-z0-9]{6})$/);
    if (!isNew && !m) return new Response('Not found', { status: 404 });
    // helyi fejlesztésnél (MP_DEV) a wrangler dev a saját címét az útvonal hostjára írja át
    if (!originOk(req, env)) return new Response('Forbidden', { status: 403 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const code = isNew ? randomCode() : m[1].toUpperCase();
    if (!CODE_RE.test(code)) return new Response('Not found', { status: 404 });
    const fwd = new Request(req);
    fwd.headers.set('X-Room', code);
    return env.TABLE.get(env.TABLE.idFromName(code)).fetch(fwd);
  },
};

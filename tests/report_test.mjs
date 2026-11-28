// A hibajelentés (POST /api/hiba, GET /api/hibak, /hibak) próbája helyben futó Workeren.
// Indítás (két terminálban):
//   npx wrangler dev --var MP_FAST:1 --var MP_DEV:1 --var REPORT_KEY:teszt
//   node tests/report_test.mjs [http://127.0.0.1:8787]
import * as E from '../build/engine.js';

const BASE = process.argv[2] || 'http://127.0.0.1:8787', KEY = 'teszt';
const R = {};
const ok = (name, cond, info = '') => { const r = (R[name] ??= { ok: 0, bad: 0, ex: [] }); if (cond) r.ok++; else { r.bad++; if (r.ex.length < 2) r.ex.push(info); } };
// minden futás más „IP-ről” jön, hogy a gyakorisági korlát az előző futástól független legyen
const ip = `10.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}`;
const post = (body, origin = BASE) => fetch(BASE + '/api/hiba', { method: 'POST', headers: { Origin: origin, 'CF-Connecting-IP': ip, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

// egy teljes leosztás botokkal, a motor ellenőrzött lépéseivel (applyAct), ahogy a játékban
function playDeal(dealer) {
  E.newDeal(dealer);
  let G = E.getG(), guard = 0;
  while (G.phase !== 'result' && guard++ < 200) {
    const p = G.turn;
    if (G.phase === 'bid') { const a = E.botBidAction(p); E.applyAct(p, a.type === 'bid' ? { t: 'bid', ci: a.ci, suit: a.suit, disc: a.disc.map(x => x.id) } : { t: a.type }); }
    else if (G.phase === 'trump') E.applyAct(p, { t: 'trump', s: [1, 2, 3].find(s => !E.checkReq(G.hands[p], G.bid.ci, s)) });
    else if (G.phase === 'kontra') E.applyAct(p, { t: 'kontra', keys: E.botKontra(p).map(o => o.k) });
    else if (G.phase === 'play') { if (G.trick.length === 3) E.collectTrick(); else E.applyAct(p, { t: 'play', id: E.botChoose(p).id }); }
    G = E.getG();
  }
  return { dealer: G.dealer, deal: G.deal, acts: G.acts, settings: { risk: 1, tip: 0 }, comment: 'Próba <b>jelentés</b>' };
}

try {
  const rep = playDeal(1);
  ok('helyben a lépésnapló visszajátszható', E.replayReport(rep).ok);
  ok('idegen oldalról nem küldhető', (await post(rep, 'https://gonosz.example')).status === 403);
  ok('szemetet elutasít', (await post('nem json')).status === 400 && (await post({ dealer: 0, deal: [[1]], acts: [] })).status === 400);
  const bad = JSON.parse(JSON.stringify(rep)); const i = bad.acts.findIndex(a => a.t === 'play'); bad.acts[i].id = (bad.acts[i].id + 7) % 32;
  ok('szabálytalan leosztást elutasít', (await post(bad)).status === 400);
  ok('túl nagy jelentést elutasít', (await post({ ...rep, comment: 'x'.repeat(30000) })).status === 413);
  const r1 = await post(rep), j1 = await r1.json();
  ok('szabályos jelentést elfogad', r1.status === 200 && j1.ok && Number.isInteger(j1.id), JSON.stringify(j1));
  await post(playDeal(2)); await post(playDeal(0));
  const r4 = await post(playDeal(1));
  ok('óránként legfeljebb 3 jelentés egy eszközről', r4.status === 429, String(r4.status));
  ok('kulcs nélkül nem olvasható', (await fetch(BASE + '/api/hibak')).status === 403 && (await fetch(BASE + '/api/hibak?kulcs=rossz')).status === 403);
  const list = await (await fetch(`${BASE}/api/hibak?kulcs=${KEY}`)).json();
  ok('a lista tartalmazza az új jelentést', list.some(x => x.id === j1.id), JSON.stringify(list.slice(0, 2)));
  const one = await (await fetch(`${BASE}/api/hibak?kulcs=${KEY}&id=${j1.id}`)).json();
  ok('a jelentés visszaolvasható, naplóval', one.data && one.data.acts.length === rep.acts.length && one.log.length > 5, JSON.stringify(one).slice(0, 200));
  ok('a megjegyzésből a HTML-jelek kiszűrve', one.data && !/[<>]/.test(one.data.comment), one.data && one.data.comment);
  const html = await fetch(`${BASE}/hibak?kulcs=${KEY}&id=${j1.id}`);
  ok('olvasóoldal kulccsal működik', html.status === 200 && (await html.text()).includes('#' + j1.id));
} catch (e) { ok('a próba végigfutott', false, e.message); }

let bad = 0;
for (const [k, r] of Object.entries(R)) { bad += r.bad; console.log(`${r.bad ? 'HIBA' : 'OK  '} ${k.padEnd(48)} ${r.ok} jó, ${r.bad} rossz${r.bad ? '  ' + r.ex.join(' | ') : ''}`); }
process.exit(bad ? 1 : 0);

# Hibajelentés

A játékos egy leosztásról hibajelentést küldhet (menü → *Hiba bejelentése*, vagy az eredménynél a *Hibát láttál ebben a
leosztásban?* link). A jelentésben az eredeti osztás (mindhárom kéz), a teljes lépésnapló (licit, talon, adu, kontra,
kijátszás, felmutatás), a beállítások (kockázat, Tipp) és egy legfeljebb 500 karakteres megjegyzés van. Személyes adat
nincs benne. Egyelőre csak egyjátékos módban (multiplayerben a többiek lapjait a kliens nem ismeri).

## Hogyan működik

- A motor minden lépést a `G.acts` naplóba ír (`rec`); a próbajátékok G-jében nincs `acts`, ott nem.
- `replayReport({dealer, deal, acts})` az eredeti osztásból lépésenként visszajátssza a leosztást a közös, ellenőrzött
  `applyAct`-tal (ugyanezzel dolgozik a multiplayer szerver is). Szabálytalan vagy hamisított naplót elutasít.
- A szerver (`src/worker.js`) a beküldött jelentést visszajátssza, és csak szabályos leosztást tárol, a `Reports`
  Durable Object SQLite-tárolójában. A multiplayer nézetből a `G.acts` törölve van (benne a talon is látszana).

## Címek

| Cím | Mire |
|---|---|
| `POST /api/hiba` | Beküldés a saját oldalról (Origin), legfeljebb 20 KB. Válasz: `{ok:true, id}` vagy `{ok:false, msg}`. |
| `GET /api/hibak?kulcs=…` | Az utolsó 100 jelentés listája (JSON). |
| `GET /api/hibak?kulcs=…&id=N` | Egy jelentés: `data` (osztás, lépések, beállítások, megjegyzés), `summary`, és a visszajátszott `log`. |
| `GET /hibak?kulcs=…[&id=N]` | Ugyanez egyszerű weboldalként. |

## Korlátok (visszaélés ellen)

- Csak szabályos, visszajátszható leosztás; méret legfeljebb 20 KB; megjegyzés legfeljebb 500 karakter, `<` `>` nélkül.
- Eszközönként óránként 3, naponta 10 jelentés; összesen naponta 200. Az eszközt az IP-cím helyett annak napi sóval
  képzett, 16 jegyű kivonata azonosítja, egy napig.
- Legfeljebb 2 000 tárolt jelentés, 60 napig.
- Olvasás csak a `REPORT_KEY` titkos kulccsal (időzítésbiztos összehasonlítás).

## Beállítás (egyszer)

0. A Cloudflare „ulti - csak GET es HEAD” biztonsági szabálya kivételt kapott: `and not (http.request.method eq "POST" and http.request.uri.path eq "/api/hiba")` (2026.11.29.), különben a beküldést a Cloudflare blokkolja.
1. Titkos kulcs: `npx wrangler secret put REPORT_KEY` (vagy Cloudflare → Workers & Pages → rabloulti → Settings →
   Variables and Secrets → Secret). Kulcs nélkül a beküldés 503-at ad, az olvasás 403-at.
2. Telepítés: a `Reports` tárolót a `wrangler.jsonc` `v2` migrációja hozza létre az első telepítéskor.
3. Claude a Chrome-bővítményen át olvassa (a sandbox nem éri el a domaint, a szervezeti fiókban a domain-engedélyezés nem elérhető):
   a kulcsot Gellért adja meg a beszélgetésben (a repóba soha ne kerüljön).

## Helyi próba

```
npx wrangler dev --var MP_FAST:1 --var MP_DEV:1 --var REPORT_KEY:teszt
node tests/report_test.mjs
```

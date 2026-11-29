# Server MCP pentru pompa NIBE (myUplink) pe Cloudflare Workers

Fișiere: `worker.js` (tot codul, fără dependențe) și `wrangler.toml` (doar pentru varianta B).

## 1. Credențiale myUplink

1. Intră pe https://dev.myuplink.com și autentifică-te cu același cont ca în aplicația myUplink.
2. La **Applications** creează o aplicație nouă. Nume: orice. Callback URL: `https://localhost` (nu se folosește).
3. Notează **Client Identifier** și **Client Secret**.

## 2. Un secret pentru adresă

Alege un șir lung și aleator, de minimum 16 caractere (de exemplu 40 de litere și cifre dintr-un generator de parole). Acesta este `MCP_SECRET` și face parte din adresa serverului. Cine are adresa are acces la pompă, deci nu o publica.

## 3A. Instalare din dashboard-ul Cloudflare (fără calculator)

1. dash.cloudflare.com → **Workers & Pages** → **Create** → **Worker** → nume `nibe-mcp` → **Deploy**.
2. **Edit code** → șterge tot, lipește conținutul din `worker.js` → **Deploy**.
3. **Settings → Variables and Secrets**, adaugă:
   - `MYUPLINK_CLIENT_ID` (Secret)
   - `MYUPLINK_CLIENT_SECRET` (Secret)
   - `MCP_SECRET` (Secret)
   - `ALLOW_WRITE` (Text) = `false`
4. Istoric (opțional, recomandat): **Storage & Databases → D1 → Create**, nume `nibe-istoric`. Apoi în worker: **Settings → Bindings → Add → D1 database**, nume variabilă `DB`, baza `nibe-istoric`. Tabelele se creează singure.
5. **Settings → Triggers → Cron Triggers → Add**: `*/15 * * * *`.

## 3B. Instalare cu wrangler (din calculator)

```
npx wrangler login
npx wrangler d1 create nibe-istoric        # copiază database_id în wrangler.toml
npx wrangler secret put MYUPLINK_CLIENT_ID
npx wrangler secret put MYUPLINK_CLIENT_SECRET
npx wrangler secret put MCP_SECRET
npx wrangler deploy
```

## 4. Verificare

Deschide în browser:

```
https://nibe-mcp.<contul-tau>.workers.dev/mcp/<MCP_SECRET>/test
```

Trebuie să vezi `"myuplink":"ok"` și numele pompei. Dacă apare `eroare`, mesajul spune ce lipsește. Dacă lista de sisteme e goală, pompa nu este asociată contului cu care ai creat aplicația.

## 5. Conectare în Claude

1. Claude → **Setări → Conectori → Adaugă conector personalizat**.
2. Nume: `Pompa NIBE`. URL:
   `https://nibe-mcp.<contul-tau>.workers.dev/mcp/<MCP_SECRET>`
3. Fără OAuth. Salvează și activează conectorul în conversație.

Întrebări de probă: „Ce temperatură are turul acum?”, „Câte porniri a avut compresorul în ultimele 24 de ore?”, „Am alarme active?”.

## Panoul web

```
https://nibe-mcp.<contul-tau>.workers.dev/mcp/<MCP_SECRET>/panou
```

Trei secțiuni, în bara de jos:

- **Sistem**, cu două taburi: „Exterior (Casă)” (imaginea casei, temperaturile pe niveluri, unitatea exterioară, temperaturile dorite, acțiuni rapide) și „Cameră tehnică” (imaginea instalației cu valori pe conducte, turul cerut de regulator, starea echipamentelor, cantitatea de apă caldă).
- **Statistici**, pe 24 h, 7 zile sau 30 de zile: consum, căldură produsă, randament, porniri, consum pe ore sau zile, cum a lucrat compresorul și grafice de evoluție.
- **Setări**: prețul pe kWh (păstrat pe dispozitiv) și date despre pompă.

Pe telefon o poți adăuga pe ecranul principal (Partajare → Adaugă pe ecranul principal).

Din panou se pot modifica doar setările din lista `PANOU_EDIT` din `worker.js`. Temperatura dorită la parter se trimite și coloanei principale, fiindcă senzorii lor stau în aceeași cutie. Pagina se editează în `panou.html`, imaginile stau în `img/`; `panou.js` și `imagini.js` sunt generate la deploy cu `node build.mjs`.

### Aplicație instalată și notificări

Panoul este o aplicație web instalabilă. Pe iPhone: deschide adresa în Safari, Partajare → „Adaugă pe ecranul principal”, apoi deschide aplicația de pe ecranul principal. În Setări → Notificări apeși „Activează notificările”. Pe iPhone notificările merg doar din aplicația instalată (iOS 16.4 sau mai nou).

Ecranul **Verificări** arată ce evaluează serverul la fiecare 5 minute: alarme, legătura cu pompa, randament, reprizele compresorului, rezistența electrică, tur cerut, debit, apă caldă. O notificare pleacă doar când o verificare se înrăutățește, nu la fiecare rulare. Cheile de semnare și abonările stau în baza D1 (tabelele `config` și `abonari`).

### Link scurt, cu parolă

1. La worker: Settings → Domains & Routes → Add → Custom domain, de exemplu `pompa.domeniul-tau.ro` (domeniul trebuie să fie în contul Cloudflare).
2. Settings → Variables and Secrets → Add, Type **Secret**, nume `PANOU_PAROLA`, minimum 10 caractere.
3. Deschizi `https://pompa.domeniul-tau.ro`, introduci parola o dată; dispozitivul rămâne autentificat un an.

Schimbarea parolei deconectează toate dispozitivele. După 5 parole greșite, adresa IP respectivă este blocată 10 minute. Adresa lungă cu `MCP_SECRET` rămâne valabilă și este cea folosită de conectorul din Claude.

## 6. Modificarea setărilor (opțional)

`ALLOW_WRITE` este acum `true` în `wrangler.toml`. Cu el activ merg comenzile din panou și apare unealta MCP `seteaza_parametru`. Pune `false` și fă push ca să revii la doar citire. myUplink poate cere abonament Premium Manage pentru scriere; dacă valoarea nu se schimbă, acesta e motivul probabil.

## Unelte disponibile

| Unealtă | Ce face |
|---|---|
| `lista_sisteme` | sistemele și dispozitivele din cont |
| `citeste_parametri` | valorile curente, cu filtru după text sau ID |
| `alarme` | alarme active sau tot istoricul lor |
| `istoric` | evoluția unui parametru din citirile salvate la 5 minute (valorile principale) sau la 15 minute (restul) |
| `seteaza_parametru` | modifică o setare (doar cu `ALLOW_WRITE=true`) |

## De știut

- Testat local cu un API myUplink simulat; pe contul real, numele și ID-urile parametrilor sunt cele pe care le întoarce pompa ta.
- Istoricul începe din momentul în care pornește cron-ul; datele mai vechi nu sunt disponibile prin API.
- Consum estimat: circa 100 de rulări cron pe zi și sub 20.000 de rânduri scrise în D1 pe zi, în limitele planului gratuit Cloudflare.
- Limba numelor de parametri: variabila `MYUPLINK_LANG` (implicit `en-US`).
- Dacă secretul ajunge la altcineva: schimbă `MCP_SECRET` și actualizează adresa în Claude.

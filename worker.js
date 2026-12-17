/**
 * NIBE myUplink — server MCP pentru Cloudflare Workers
 * ----------------------------------------------------
 * Fără dependențe externe. Pagina panoului vine din panou.js, generat
 * din panou.html cu `node build.mjs` (rulat automat la deploy).
 *
 * Variabile (Settings -> Variables and Secrets):
 *   MYUPLINK_CLIENT_ID      (secret)  de pe https://dev.myuplink.com/apps
 *   MYUPLINK_CLIENT_SECRET  (secret)
 *   MCP_SECRET              (secret)  șir lung, aleator; face parte din URL
 *   ALLOW_WRITE             (text)    "true" ca să permiți modificarea setărilor
 *   MYUPLINK_LANG           (text)    opțional, implicit "en-US"
 *   DEVICE_ID               (text)    opțional; implicit primul dispozitiv din cont
 *   RETENTIE_ZILE           (text)    opțional, implicit 730
 *   PANOU_PAROLA            (secret)  opțional, minimum 10 caractere; activează
 *                                     intrarea cu parolă la adresa de bază (/)
 *
 * Legături (Bindings):
 *   DB  -> bază de date D1 (opțional, pentru istoric)
 *
 * Cron (Triggers): la 5 minute salvează valorile care se schimbă repede, la 15 minute pe toate.
 *
 * Adresa pentru Claude:  https://<worker>.<cont>.workers.dev/mcp/<MCP_SECRET>
 * Panoul web:            https://<worker>.<cont>.workers.dev/mcp/<MCP_SECRET>/panou
 */

import PANOU from "./panou.js";
import IMAGINI from "./imagini.js";

const VERSIUNE = "2.10.0";
// Setările pe care panoul web are voie să le modifice (restul rămân doar prin unealta MCP)
const PANOU_EDIT = ["45001", "45002", "45003", "30338", "7086", "30337", "8982"];
const API_IMPLICIT = "https://api.myuplink.com";
const PROTOCOALE = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FUS = "Europe/Bucharest";

// ---------------------------------------------------------------------------
// Client myUplink
// ---------------------------------------------------------------------------

let tokenCache = null; // { token, expira }
let sistemeCache = null; // { date, expira }

function apiBase(env) {
  return (env.MYUPLINK_API_BASE || API_IMPLICIT).replace(/\/+$/, "");
}

async function iaToken(env) {
  const acum = Date.now();
  if (tokenCache && tokenCache.expira > acum + 60_000) return tokenCache.token;
  if (!env.MYUPLINK_CLIENT_ID || !env.MYUPLINK_CLIENT_SECRET) {
    throw new Error("Lipsesc MYUPLINK_CLIENT_ID / MYUPLINK_CLIENT_SECRET din setările workerului.");
  }
  const scope = env.ALLOW_WRITE === "true" ? "READSYSTEM WRITESYSTEM" : "READSYSTEM";
  const r = await fetch(apiBase(env) + "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.MYUPLINK_CLIENT_ID,
      client_secret: env.MYUPLINK_CLIENT_SECRET,
      scope,
    }),
  });
  if (!r.ok) {
    throw new Error(`Autentificarea la myUplink a eșuat (HTTP ${r.status}). Verifică client ID și secret.`);
  }
  const j = await r.json();
  tokenCache = { token: j.access_token, expira: acum + (j.expires_in || 3600) * 1000 };
  return tokenCache.token;
}

async function api(env, cale, opt = {}) {
  const token = await iaToken(env);
  const r = await fetch(apiBase(env) + cale, {
    method: opt.method || "GET",
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      "Accept-Language": env.MYUPLINK_LANG || "en-US",
      ...(opt.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
  });
  if (r.status === 401) tokenCache = null;
  const text = await r.text();
  if (!r.ok) {
    throw new Error(`myUplink a răspuns HTTP ${r.status} la ${cale}: ${text.slice(0, 300)}`);
  }
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function iaSisteme(env) {
  const acum = Date.now();
  if (sistemeCache && sistemeCache.expira > acum) return sistemeCache.date;
  const j = await api(env, "/v2/systems/me?page=1&itemsPerPage=50");
  const date = (j && j.systems) || [];
  sistemeCache = { date, expira: acum + 10 * 60_000 };
  return date;
}

async function dispozitivImplicit(env, cerut) {
  if (cerut) return cerut;
  if (env.DEVICE_ID) return env.DEVICE_ID;
  const sisteme = await iaSisteme(env);
  for (const s of sisteme) {
    if (s.devices && s.devices.length) return s.devices[0].id;
  }
  throw new Error("Nu am găsit niciun dispozitiv în contul myUplink.");
}

async function iaPuncte(env, deviceId, ids) {
  const q = ids && ids.length ? "?parameters=" + encodeURIComponent(ids.join(",")) : "";
  const j = await api(env, `/v2/devices/${encodeURIComponent(deviceId)}/points${q}`);
  return Array.isArray(j) ? j : [];
}

// ---------------------------------------------------------------------------
// Formatare
// ---------------------------------------------------------------------------

function curat(s) {
  return String(s == null ? "" : s).replace(/­/g, "").replace(/\s+/g, " ").trim();
}

function oraLocala(ms) {
  return new Date(ms).toLocaleString("ro-RO", {
    timeZone: FUS, day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}

function valoareText(p) {
  if (p.enumValues && p.enumValues.length) {
    const e = p.enumValues.find((x) => String(x.value) === String(p.value));
    if (e) return `${p.value} (${curat(e.text)})`;
  }
  const u = curat(p.parameterUnit);
  return `${p.value}${u ? " " + u : ""}`;
}

function rotund(x, z = 2) {
  if (x == null || Number.isNaN(x)) return null;
  const f = 10 ** z;
  return Math.round(x * f) / f;
}

// ---------------------------------------------------------------------------
// Istoric (D1)
// ---------------------------------------------------------------------------

let schemaGata = false;

async function asiguraSchema(db) {
  if (schemaGata) return;
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS citiri (device_id TEXT NOT NULL, parameter_id TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL, PRIMARY KEY (device_id, parameter_id, ts)) WITHOUT ROWID"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS parametri (device_id TEXT NOT NULL, parameter_id TEXT NOT NULL, name TEXT, unit TEXT, category TEXT, PRIMARY KEY (device_id, parameter_id)) WITHOUT ROWID"
    ),
    db.prepare("CREATE TABLE IF NOT EXISTS config (cheie TEXT PRIMARY KEY, valoare TEXT) WITHOUT ROWID"),
    db.prepare("CREATE TABLE IF NOT EXISTS abonari (endpoint TEXT PRIMARY KEY, creat INTEGER) WITHOUT ROWID"),
  ]);
  schemaGata = true;
}

// Valorile care se schimbă repede (cele din panou și din verificări) se salvează la 5 minute.
// Toate celelalte se salvează o dată la 15 minute, ca baza de date să nu crească degeaba.
const RAPIDE = ["4", "54", "57", "121", "7", "98", "6", "97", "11", "12", "32628", "781", "1708", "1707", "1706", "2494", "2491", "2495", "2496", "2497", "2767",
  "3094", "3095", "3096", "3170", "3354", "23899", "3098", "2002", "14952", "10897", "15069", "24391", "55087", "1755", "2505", "2506", "24982", "25165", "27335",
  "24386", "32814", "65", "829", "56135", "25154", "25155", "25157", "25158", "25159", "25161", "25162", "25163", "28392", "28393", "48351", "48352", "48353",
  "45001", "45002", "45003", "30338", "7086", "8982", "30337", "1839", "1841", "1842", "1843"];

async function colecteaza(env, fortat) {
  if (!env.DB) return { salvat: 0, mesaj: "Baza de date D1 nu este legată (binding DB)." };
  await asiguraSchema(env.DB);
  const sisteme = await iaSisteme(env);
  const ts = Math.floor(Date.now() / 1000);
  const minut = new Date(ts * 1000).getUTCMinutes();
  const complet = fortat === true || minut % 15 < 5;
  const cuNume = fortat === true || (complet && minut < 5);
  let salvat = 0;
  for (const s of sisteme) {
    for (const d of s.devices || []) {
      if (env.DEVICE_ID && d.id !== env.DEVICE_ID) continue;
      const puncte = await iaPuncte(env, d.id, complet ? null : RAPIDE);
      const st = [];
      for (const p of puncte) {
        const v = Number(p.value);
        // -32768 (brut) înseamnă senzor nemontat
        if (!Number.isFinite(v) || v <= -3276) continue;
        st.push(
          env.DB.prepare("INSERT OR REPLACE INTO citiri (device_id, parameter_id, ts, value) VALUES (?1, ?2, ?3, ?4)")
            .bind(d.id, String(p.parameterId), ts, v)
        );
        if (cuNume) {
          st.push(
            env.DB.prepare("INSERT OR REPLACE INTO parametri (device_id, parameter_id, name, unit, category) VALUES (?1, ?2, ?3, ?4, ?5)")
              .bind(d.id, String(p.parameterId), curat(p.parameterName), curat(p.parameterUnit), curat(p.category))
          );
        }
        salvat++;
      }
      for (let i = 0; i < st.length; i += 100) {
        await env.DB.batch(st.slice(i, i + 100));
      }
      try {
        const v = {};
        for (const p of puncte) {
          const x = Number(p.value);
          if (Number.isFinite(x) && x > -3276) v[String(p.parameterId)] = x;
        }
        await jurnalLive(env, d.id, v, ts);
      } catch (e) {
        console.error("Jurnal eșuat:", e && e.message);
      }
    }
  }
  // curățare o dată pe zi (în jurul orei 03:00 UTC)
  const d = new Date();
  if (d.getUTCHours() === 3 && d.getUTCMinutes() < 5) {
    const zile = parseInt(env.RETENTIE_ZILE || "730", 10);
    await env.DB.prepare("DELETE FROM citiri WHERE ts < ?1").bind(ts - zile * 86400).run();
    await env.DB.prepare("DELETE FROM jurnal WHERE ts < ?1").bind(ts - 365 * 86400).run();
  }
  return { salvat, ts };
}

// ---------------------------------------------------------------------------
// Jurnal: evenimente deduse din citirile de la 5 minute
// ---------------------------------------------------------------------------

const J_IDS = ["781", "2495", "3096", "2505", "3098", "2002", "24391", "45001", "45002", "45003", "8982", "7086", "30337",
  "25165", "27335", "57", "4", "2494", "2491", "11", "48351", "48352", "48353"];
const J_ZONE = { "45001": "Tur general", "45002": "Parter", "45003": "Etaj" };
const J_COMUTATOARE = { "8982": "Plecat de acasă", "7086": "Mai multă apă caldă", "30337": "Control inteligent" };

function jNr(x, z = 1) {
  if (x === undefined || x === null || !Number.isFinite(x)) return "–";
  return String(rotund(x, z)).replace(".", ",");
}

function jStare(r) {
  const p = Number.isFinite(r["25165"]) ? r["25165"] : r["27335"];
  return `${jNr(r["3096"], 0)}\u00a0Hz · ${jNr(p, 1)}\u00a0kW · DM ${jNr(r["781"], 0)} · tur ${jNr(r["57"])}\u00a0°C · afară ${jNr(r["4"])}\u00a0°C`;
}

function jMin(a, b) {
  return Math.max(1, Math.round((b - a) / 60));
}

// Un pas: compară citirea curentă `v` cu starea `st` și întoarce evenimentele. Funcție pură (folosită și la reconstituire).
function jurnalPas(st, v, ts) {
  const ev = [];
  const add = (nivel, tip, text) => ev.push({ ts, nivel, tip, text });
  if (!st || !st.ref) return { st: { ref: v, prev: v, refTs: ts, ultimTs: ts, inceput: {} }, ev };
  // citiri forțate la câteva secunde una de alta (test, actualizare manuală): nu spun nimic nou
  if (ts - (st.ultimTs || 0) < 150) return { st, ev };
  const r = st.ref;
  const p = st.prev || r;
  const ac = (id) => Number.isFinite(v[id]) && Number.isFinite(p[id]);
  st.inceput = st.inceput || {};

  // Date înghețate: aceleași valori la mai mulți senzori care se schimbă mereu => automatizarea nu mai trimite.
  // (la funcționare stabilă DM poate sta pe loc ore întregi; de aceea cerem să stea pe loc și refularea și puterea)
  const inghetat = ["781", "2494", "2491", "4", "2495", "25165"].every((id) => !Number.isFinite(v[id]) || v[id] === p[id]) &&
    ["781", "2494", "2491", "4"].every((id) => Number.isFinite(v[id]));
  if (inghetat) {
    st.inghetat = (st.inghetat || 0) + 1;
    if (st.inghetat === 2) add("atentie", "offline", `Automatizarea nu mai trimite date. Ultima stare: ${jStare(r)}`);
    st.prev = v;
    st.ultimTs = ts;
    return { st, ev };
  }

  // Repornire automatizare: gradele-minut sar brusc spre zero.
  const dm0 = r["781"], dm1 = v["781"];
  // (cu compresorul oprit gradele-minut nu au cum să urce brusc; după pornire SMO începe de la ~ -40)
  const repornit = Number.isFinite(dm0) && Number.isFinite(dm1) && dm0 <= -70 && dm1 - dm0 >= 30 &&
    ((dm1 >= -60 && (v["3096"] === 0 || st.inghetat > 0 || dm1 - dm0 >= 60)) || (dm1 >= -90 && dm1 - dm0 >= 150));
  if (repornit) {
    const fara = st.inghetat ? `, după ~${jMin(st.refTs, ts)} min fără date` : "";
    add("problema", "repornire", `Automatizarea a repornit${fara}. Înainte: ${jStare(r)}. Acum: DM ${jNr(dm1, 0)}`);
  } else if (st.inghetat >= 2) {
    add("ok", "online", `Datele au revenit după ~${jMin(st.refTs, ts)}\u00a0min, fără repornire`);
  }
  st.inghetat = 0;

  // Degivrare
  if (ac("3098") && p["3098"] === 0 && v["3098"] === 1) {
    add("info", "degivrare", `Degivrare pornită · afară ${jNr(v["4"])}\u00a0°C`);
    st.inceput.degivrare = ts;
  } else if (ac("3098") && p["3098"] === 1 && v["3098"] === 0) {
    const d = st.inceput.degivrare ? ` după ~${jMin(st.inceput.degivrare, ts)}\u00a0min` : "";
    add("info", "degivrare", `Degivrare terminată${d}`);
    st.inceput.degivrare = null;
  }

  // Apă caldă (vana QN10 pe boiler). La degivrare vana trece și ea pe boiler: nu e ciclu de apă caldă.
  const degivreaza = v["3098"] === 1 || p["3098"] === 1;
  if (degivreaza && !st.inceput.apa) {
    // vana pe boiler din cauza degivrării
  } else if (ac("2002") && p["2002"] === 0 && v["2002"] === 1) {
    add("info", "apa", `Încălzire apă caldă pornită · boiler ${jNr(v["11"])}\u00a0°C`);
    st.inceput.apa = ts;
  } else if (ac("2002") && p["2002"] === 1 && v["2002"] === 0) {
    const d = st.inceput.apa ? ` după ~${jMin(st.inceput.apa, ts)}\u00a0min` : "";
    add("info", "apa", `Apă caldă gata${d} · boiler ${jNr(v["11"])}\u00a0°C`);
    st.inceput.apa = null;
  }

  // Compresor
  if (!repornit && !degivreaza && ac("3096")) {
    if (p["3096"] === 0 && v["3096"] > 0) add("info", "compresor", `Compresor pornit · ${jNr(v["3096"], 0)}\u00a0Hz · DM ${jNr(dm1, 0)}`);
    else if (p["3096"] > 0 && v["3096"] === 0) add("info", "compresor", `Compresor oprit · mergea la ${jNr(p["3096"], 0)}\u00a0Hz · DM ${jNr(dm1, 0)}`);
  }
  if (ac("2505") && ac("3096")) {
    const porniri = v["2505"] - p["2505"];
    const vazute = p["3096"] === 0 && v["3096"] > 0 ? 1 : 0;
    if (porniri - vazute >= 2) add("atentie", "compresor", `${porniri - vazute} porniri scurte ale compresorului în 5\u00a0min`);
  }

  // Rezistență electrică
  if (ac("24391") && p["24391"] === 0 && v["24391"] > 0) add("atentie", "rezistenta", `Rezistența electrică a pornit · ${jNr(v["24391"] / 1000, 0)}\u00a0kW · DM ${jNr(dm1, 0)}`);
  else if (ac("24391") && p["24391"] > 0 && v["24391"] === 0) add("info", "rezistenta", "Rezistența electrică s-a oprit");

  // Setări
  for (const id of Object.keys(J_ZONE)) {
    if (ac(id) && v[id] !== p[id]) add("setare", "setare", `Temperatură cerută ${J_ZONE[id]}: ${jNr(p[id])} → ${jNr(v[id])}\u00a0°C`);
  }
  for (const id of Object.keys(J_COMUTATOARE)) {
    if (ac(id) && v[id] !== p[id]) add("setare", "setare", `${J_COMUTATOARE[id]}: ${v[id] ? "pornit" : "oprit"}`);
  }

  st.ref = v;
  st.prev = v;
  st.refTs = ts;
  st.ultimTs = ts;
  return { st, ev };
}

async function jurnalScrie(env, ev) {
  for (let i = 0; i < ev.length; i += 50) {
    await env.DB.batch(ev.slice(i, i + 50).map((e) =>
      env.DB.prepare("INSERT INTO jurnal (ts, nivel, tip, text) VALUES (?1, ?2, ?3, ?4)").bind(e.ts, e.nivel, e.tip, e.text)));
  }
}

async function jurnalSchema(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS jurnal (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, nivel TEXT, tip TEXT, text TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS jurnal_ts ON jurnal (ts)"),
  ]);
}

// Prima rulare: reconstituie ultimele 7 zile din citirile salvate.
async function jurnalReconstituie(env, deviceId, panaLa) {
  const de = panaLa - 7 * 86400;
  const semne = J_IDS.map((_, i) => "?" + (i + 4)).join(",");
  const rez = await env.DB.prepare(
    `SELECT ts, parameter_id, value FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND ts <= ?3 AND parameter_id IN (${semne}) ORDER BY ts`
  ).bind(deviceId, de, panaLa, ...J_IDS).all();
  const pe = new Map();
  for (const r of rez.results || []) {
    if (!pe.has(r.ts)) pe.set(r.ts, {});
    pe.get(r.ts)[r.parameter_id] = r.value;
  }
  let st = null;
  const toate = [];
  for (const [ts, v] of pe) {
    if (!["781", "2494", "2491", "4", "3096"].every((id) => Number.isFinite(v[id]))) continue;
    const r = jurnalPas(st, v, ts);
    st = r.st;
    toate.push(...r.ev);
  }
  await jurnalScrie(env, toate);
  return st;
}

async function jurnalLive(env, deviceId, v, ts) {
  if (!Number.isFinite(v["781"])) return;
  await jurnalSchema(env);
  const cheie = "jurnal_st_" + deviceId;
  let st = await cfgGet(env, cheie);
  if (!st) st = await jurnalReconstituie(env, deviceId, ts - 1);
  if (st && st.ultimTs >= ts) return;
  const mic = {};
  for (const id of J_IDS) if (Number.isFinite(v[id])) mic[id] = v[id];
  // La citirile rapide lipsesc unele valori: le păstrăm pe cele anterioare.
  const prev = (st && st.prev) || {};
  for (const id of J_IDS) if (!(id in mic) && id in prev) mic[id] = prev[id];
  const r = jurnalPas(st, mic, ts);
  await jurnalScrie(env, r.ev);
  await cfgSet(env, cheie, r.st);
}

async function jurnalJson(env, ore) {
  if (!env.DB) return { evenimente: [] };
  await jurnalSchema(env);
  const h = Math.min(Math.max(parseFloat(ore) || 48, 1), 24 * 90);
  const de = Math.floor(Date.now() / 1000) - h * 3600;
  const rez = await env.DB.prepare("SELECT ts, nivel, tip, text FROM jurnal WHERE ts >= ?1 ORDER BY ts DESC, id DESC LIMIT 1500").bind(de).all();
  return { ore: h, evenimente: rez.results || [] };
}

// ---------------------------------------------------------------------------
// Unelte MCP
// ---------------------------------------------------------------------------

function unelte(env) {
  const lista = [
    {
      name: "lista_sisteme",
      title: "Sisteme și dispozitive",
      description:
        "Listează sistemele și dispozitivele NIBE din contul myUplink (nume, stare conexiune, versiune firmware, dacă există alarme).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
      name: "citeste_parametri",
      title: "Citește parametrii pompei",
      description:
        "Citește valorile curente ale pompei de căldură (temperaturi tur/retur/exterior, grade-minute, porniri și ore compresor, apă caldă, setări). " +
        "Folosește 'cauta' ca să filtrezi după text din nume, categorie sau ID (de exemplu 'BT1', 'compressor', 'hot water', '40004'). " +
        "Fără filtru întoarce toți parametrii.",
      inputSchema: {
        type: "object",
        properties: {
          cauta: { type: "string", description: "Text de căutat în nume, categorie sau ID. Mai multe cuvinte separate prin virgulă = oricare dintre ele." },
          ids: { type: "array", items: { type: "string" }, description: "Listă exactă de ID-uri de parametri." },
          doar_modificabili: { type: "boolean", description: "Întoarce doar parametrii care pot fi modificați." },
          device_id: { type: "string", description: "Opțional; implicit primul dispozitiv." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
      name: "alarme",
      title: "Alarme și notificări",
      description: "Întoarce alarmele și notificările pompei. Implicit doar cele active.",
      inputSchema: {
        type: "object",
        properties: {
          toate: { type: "boolean", description: "true = include și alarmele vechi, deja închise." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
      name: "istoric",
      title: "Istoric parametru",
      description:
        "Istoricul unui parametru din citirile salvate (la 5 minute pentru valorile principale, la 15 minute pentru restul): prima și ultima valoare, diferența (utilă pentru contoare precum porniri sau ore de funcționare), minim, maxim, medie și seria de valori. " +
        "ID-ul parametrului se află cu 'citeste_parametri'.",
      inputSchema: {
        type: "object",
        properties: {
          parameter_id: { type: "string", description: "ID-ul parametrului, de exemplu '40004'." },
          ore: { type: "number", description: "Câte ore în urmă (implicit 24). 168 = o săptămână." },
          agregare: { type: "string", enum: ["brut", "ora", "zi"], description: "Implicit: brut până la 48 h, pe oră până la 14 zile, altfel pe zi." },
          device_id: { type: "string" },
        },
        required: ["parameter_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
  ];
  if (env.ALLOW_WRITE === "true") {
    lista.push({
      name: "seteaza_parametru",
      title: "Modifică o setare a pompei",
      description:
        "Modifică o setare a pompei de căldură (de exemplu curba de încălzire, offsetul, modul de apă caldă). " +
        "Schimbă funcționarea reală a instalației: cere confirmarea utilizatorului înainte și citește mai întâi valoarea curentă și limitele cu 'citeste_parametri'.",
      inputSchema: {
        type: "object",
        properties: {
          parameter_id: { type: "string", description: "ID-ul parametrului modificabil." },
          valoare: { type: "number", description: "Noua valoare, în aceeași unitate în care e afișată." },
          device_id: { type: "string" },
        },
        required: ["parameter_id", "valoare"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    });
  }
  return lista;
}

async function ruleaza(env, nume, a) {
  a = a || {};
  switch (nume) {
    case "lista_sisteme": {
      const sisteme = await iaSisteme(env);
      if (!sisteme.length) return "Contul myUplink nu are niciun sistem vizibil prin API.";
      const linii = [];
      for (const s of sisteme) {
        linii.push(`Sistem: ${curat(s.name)} | id ${s.systemId} | alarmă activă: ${s.hasAlarm ? "DA" : "nu"} | țară: ${curat(s.country)}`);
        for (const d of s.devices || []) {
          linii.push(
            `  Dispozitiv: ${curat(d.product && d.product.name)} | id ${d.id} | serie ${curat(d.product && d.product.serialNumber)} | conexiune: ${curat(d.connectionState)} | firmware ${curat(d.currentFwVersion)}`
          );
        }
      }
      return linii.join("\n");
    }

    case "citeste_parametri": {
      const dev = await dispozitivImplicit(env, a.device_id);
      let puncte = await iaPuncte(env, dev, a.ids);
      if (a.cauta) {
        const termeni = String(a.cauta).toLowerCase().split(",").map((t) => t.trim()).filter(Boolean);
        puncte = puncte.filter((p) => {
          const fan = `${p.parameterId} ${p.parameterName} ${p.category}`.toLowerCase().replace(/­/g, "");
          return termeni.some((t) => fan.includes(t));
        });
      }
      if (a.doar_modificabili) puncte = puncte.filter((p) => p.writable);
      if (!puncte.length) return "Niciun parametru nu se potrivește. Încearcă fără filtru sau cu termeni în engleză.";
      const linii = puncte.map((p) => {
        let l = `${p.parameterId} | ${curat(p.parameterName)} | ${valoareText(p)}`;
        if (p.writable) {
          l += " | modificabil";
          if (p.minValue != null && p.maxValue != null) {
            const sc = Number(p.scaleValue) || 1;
            l += ` (${rotund(p.minValue * sc)}…${rotund(p.maxValue * sc)}, pas ${rotund((p.stepValue || 1) * sc)})`;
          }
          if (p.enumValues && p.enumValues.length) {
            l += " [" + p.enumValues.map((e) => `${e.value}=${curat(e.text)}`).join(", ") + "]";
          }
        }
        return l;
      });
      const ts = puncte.map((p) => Date.parse(p.timestamp)).filter(Number.isFinite);
      const antet = `${puncte.length} parametri` + (ts.length ? ` | ultima actualizare ${oraLocala(Math.max(...ts))}` : "");
      return antet + "\nID | nume | valoare\n" + linii.join("\n");
    }

    case "alarme": {
      const sisteme = await iaSisteme(env);
      const linii = [];
      for (const s of sisteme) {
        const cale = `/v2/systems/${encodeURIComponent(s.systemId)}/notifications${a.toate ? "" : "/active"}?page=1&itemsPerPage=50`;
        const j = await api(env, cale);
        for (const n of (j && j.notifications) || []) {
          linii.push(
            `${oraLocala(Date.parse(n.createdDatetime))} | alarmă ${n.alarmNumber} | ${curat(n.header)} | ${curat(n.description)} | stare: ${curat(n.status)} | ${curat(n.equipName)}`
          );
        }
      }
      return linii.length ? linii.join("\n") : a.toate ? "Nu există alarme înregistrate." : "Nu există alarme active.";
    }

    case "istoric": {
      if (!env.DB) return "Istoricul nu este activ: leagă o bază de date D1 la worker cu numele DB și adaugă declanșatorul cron.";
      await asiguraSchema(env.DB);
      const dev = await dispozitivImplicit(env, a.device_id);
      const pid = String(a.parameter_id);
      const ore = Math.max(1, Math.min(Number(a.ore) || 24, 24 * 800));
      const deLa = Math.floor(Date.now() / 1000) - Math.round(ore * 3600);
      const meta = await env.DB.prepare("SELECT name, unit FROM parametri WHERE device_id = ?1 AND parameter_id = ?2").bind(dev, pid).first();
      const st = await env.DB.prepare(
        "SELECT COUNT(*) AS n, MIN(value) AS mn, MAX(value) AS mx, AVG(value) AS av, MIN(ts) AS t0, MAX(ts) AS t1 FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts >= ?3"
      ).bind(dev, pid, deLa).first();
      if (!st || !st.n) {
        return `Nu există citiri salvate pentru parametrul ${pid} în ultimele ${ore} ore. Colectarea rulează la 5 minute după ce ai activat cron-ul.`;
      }
      const prima = await env.DB.prepare("SELECT value FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts = ?3").bind(dev, pid, st.t0).first();
      const ultima = await env.DB.prepare("SELECT value FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts = ?3").bind(dev, pid, st.t1).first();
      const agregare = a.agregare || (ore <= 48 ? "brut" : ore <= 24 * 14 ? "ora" : "zi");
      let rows;
      if (agregare === "brut") {
        rows = (await env.DB.prepare(
          "SELECT ts, value AS v FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts >= ?3 ORDER BY ts DESC LIMIT 600"
        ).bind(dev, pid, deLa).all()).results.reverse();
      } else {
        const pas = agregare === "ora" ? 3600 : 86400;
        rows = (await env.DB.prepare(
          "SELECT CAST(ts / ?4 AS INTEGER) * ?4 AS ts, AVG(value) AS v, MIN(value) AS mn, MAX(value) AS mx FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts >= ?3 GROUP BY CAST(ts / ?4 AS INTEGER) ORDER BY 1 DESC LIMIT 400"
        ).bind(dev, pid, deLa, pas).all()).results.reverse();
      }
      const u = meta && meta.unit ? " " + meta.unit : "";
      const linii = [
        `Parametru ${pid}${meta ? " — " + meta.name : ""}`,
        `Interval: ${oraLocala(st.t0 * 1000)} → ${oraLocala(st.t1 * 1000)} | ${st.n} citiri`,
        `Prima: ${rotund(prima.value)}${u} | Ultima: ${rotund(ultima.value)}${u} | Diferență: ${rotund(ultima.value - prima.value)}${u}`,
        `Minim: ${rotund(st.mn)}${u} | Maxim: ${rotund(st.mx)}${u} | Medie: ${rotund(st.av)}${u}`,
        `Serie (${agregare === "brut" ? "valori brute" : agregare === "ora" ? "medie pe oră, min–max" : "medie pe zi, min–max"}):`,
      ];
      for (const r of rows) {
        linii.push(
          agregare === "brut"
            ? `${oraLocala(r.ts * 1000)} | ${rotund(r.v)}`
            : `${oraLocala(r.ts * 1000)} | ${rotund(r.v)} | ${rotund(r.mn)}–${rotund(r.mx)}`
        );
      }
      return linii.join("\n");
    }

    case "seteaza_parametru": {
      if (env.ALLOW_WRITE !== "true") throw new Error("Scrierea este dezactivată (ALLOW_WRITE nu este 'true').");
      const dev = await dispozitivImplicit(env, a.device_id);
      const pid = String(a.parameter_id);
      const val = Number(a.valoare);
      if (!Number.isFinite(val)) throw new Error("Valoarea trebuie să fie un număr.");
      const [p] = await iaPuncte(env, dev, [pid]);
      if (!p) throw new Error(`Parametrul ${pid} nu există pe acest dispozitiv.`);
      if (!p.writable) throw new Error(`Parametrul ${pid} (${curat(p.parameterName)}) nu este modificabil.`);
      if (p.enumValues && p.enumValues.length && !p.enumValues.some((e) => Number(e.value) === val)) {
        throw new Error("Valoare nepermisă. Opțiuni: " + p.enumValues.map((e) => `${e.value}=${curat(e.text)}`).join(", "));
      }
      const rasp = await api(env, `/v2/devices/${encodeURIComponent(dev)}/points`, { method: "PATCH", body: { [pid]: val } });
      return `Trimis: ${pid} (${curat(p.parameterName)}) de la ${valoareText(p)} la ${val}. Răspuns myUplink: ${JSON.stringify(rasp)}. Verifică peste un minut cu 'citeste_parametri' că valoarea a fost preluată; dacă nu, contul poate avea nevoie de abonament Premium Manage.`;
    }

    default:
      throw Object.assign(new Error("Unealtă necunoscută: " + nume), { cod: -32602 });
  }
}

// ---------------------------------------------------------------------------
// API pentru panoul web
// ---------------------------------------------------------------------------

let stareCache = null; // { date, expira }

function limite(p) {
  const sc = Number(p.scaleValue) || 1;
  return {
    min: p.minValue != null ? rotund(p.minValue * sc) : null,
    max: p.maxValue != null ? rotund(p.maxValue * sc) : null,
    pas: rotund((p.stepValue || 1) * sc),
    optiuni: (p.enumValues || []).map((e) => ({ v: Number(e.value), t: curat(e.text) })),
  };
}

// Zăpadă la Dumbrăvița (Open-Meteo, fără cheie): ninge acum sau e strat de zăpadă. Se verifică cel mult o dată la 15 minute.
let vremeCache = null;
async function eIarna() {
  const acum = Date.now();
  if (vremeCache && vremeCache.expira > acum) return vremeCache.iarna;
  let iarna = vremeCache ? vremeCache.iarna : false;
  try {
    const r = await fetch("https://api.open-meteo.com/v1/forecast?latitude=45.80&longitude=21.24&current=snowfall,snow_depth,weather_code", { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const c = (await r.json()).current || {};
      iarna = [71, 73, 75, 77, 85, 86].includes(Number(c.weather_code)) || Number(c.snowfall) > 0 || Number(c.snow_depth) >= 0.01;
    }
  } catch (e) {
    // fără date meteo rămâne ultima stare cunoscută
  }
  vremeCache = { iarna, expira: acum + 15 * 60_000 };
  return iarna;
}

async function stare(env) {
  const acum = Date.now();
  if (stareCache && stareCache.expira > acum) return stareCache.date;
  const sisteme = await iaSisteme(env);
  const dev = await dispozitivImplicit(env);
  const puncte = await iaPuncte(env, dev);
  const p = {};
  const edit = {};
  let ultima = 0;
  for (const x of puncte) {
    const id = String(x.parameterId);
    const o = { v: x.value, u: curat(x.parameterUnit) };
    const e = (x.enumValues || []).find((k) => String(k.value) === String(x.value));
    if (e) o.t = curat(e.text);
    p[id] = o;
    const t = Date.parse(x.timestamp);
    if (Number.isFinite(t) && t > ultima) ultima = t;
    if (PANOU_EDIT.includes(id) && x.writable) edit[id] = limite(x);
  }
  const alarme = [];
  let dispozitiv = null;
  for (const s of sisteme) {
    for (const d of s.devices || []) {
      if (d.id === dev) dispozitiv = { nume: curat(d.product && d.product.name), conexiune: curat(d.connectionState), fw: curat(d.currentFwVersion), sistem: curat(s.name) };
    }
    try {
      const j = await api(env, `/v2/systems/${encodeURIComponent(s.systemId)}/notifications/active?page=1&itemsPerPage=20`);
      for (const n of (j && j.notifications) || []) {
        alarme.push({ t: Date.parse(n.createdDatetime), nr: n.alarmNumber, titlu: curat(n.header), text: curat(n.description) });
      }
    } catch (e) {
      // alarmele sunt opționale pentru panou
    }
  }
  const date = { ts: acum, actualizat: ultima || acum, iarna: await eIarna(), versiune: VERSIUNE, scriere: env.ALLOW_WRITE === "true", istoric: !!env.DB, dispozitiv, p, edit, alarme };
  stareCache = { date, expira: acum + 15_000 };
  return date;
}

async function istoricJson(env, ids, ore) {
  if (!env.DB) return { pas: 0, serii: {} };
  await asiguraSchema(env.DB);
  const dev = await dispozitivImplicit(env);
  ids = ids.filter((x) => /^\d{1,7}$/.test(x)).slice(0, 12);
  if (!ids.length) return { pas: 0, serii: {} };
  ore = Math.max(1, Math.min(Number(ore) || 24, 24 * 400));
  const deLa = Math.floor(Date.now() / 1000) - Math.round(ore * 3600);
  const pas = ore <= 48 ? 0 : ore <= 24 * 21 ? 3600 : 86400;
  const semne = ids.map((_, i) => "?" + (i + 3)).join(",");
  const sql = pas
    ? `SELECT parameter_id AS id, CAST(ts / ${pas} AS INTEGER) * ${pas} AS ts, AVG(value) AS v FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN (${semne}) GROUP BY parameter_id, CAST(ts / ${pas} AS INTEGER) ORDER BY 2`
    : `SELECT parameter_id AS id, ts, value AS v FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN (${semne}) ORDER BY ts`;
  const r = await env.DB.prepare(sql).bind(dev, deLa, ...ids).all();
  const serii = {};
  for (const id of ids) serii[id] = [];
  for (const x of r.results) {
    if (serii[x.id]) serii[x.id].push([Number(x.ts), rotund(Number(x.v))]);
  }
  return { pas, deLa, serii };
}

// Energie pe ore, din valorile „în ultima oră” ale pompei. Pompa le actualizează imediat
// după fiecare oră fixă, deci o citire făcută în ora H (minutele 10–55) descrie ora H-1.
const E_CONSUM = ["25158", "25159", "25161", "25162", "25163"];
const E_PRODUS = ["25154", "25155", "25157"];
const E_REZISTENTA = ["25162", "25163"];

async function energieJson(env, ore) {
  if (!env.DB) return { ore: [] };
  await asiguraSchema(env.DB);
  const dev = await dispozitivImplicit(env);
  ore = Math.max(1, Math.min(Number(ore) || 24, 24 * 62));
  const deLa = Math.floor(Date.now() / 1000) - Math.round(ore * 3600);
  const ids = E_CONSUM.concat(E_PRODUS);
  const semne = ids.map((_, i) => "?" + (i + 3)).join(",");
  const r = await env.DB.prepare(
    `SELECT CAST(ts / 3600 AS INTEGER) * 3600 AS h, parameter_id AS id, MAX(value) AS v FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN (${semne}) AND (ts % 3600) BETWEEN 600 AND 3300 GROUP BY 1, 2 ORDER BY 1`
  ).bind(dev, deLa, ...ids).all();
  const pe = new Map();
  for (const x of r.results) {
    const h = Number(x.h) - 3600;
    if (!pe.has(h)) pe.set(h, [h, 0, 0, 0]);
    const rand = pe.get(h);
    if (E_REZISTENTA.includes(String(x.id))) rand[3] += Number(x.v) || 0;
    if (E_CONSUM.includes(String(x.id))) rand[1] += Number(x.v) || 0;
    else rand[2] += Number(x.v) || 0;
  }
  return { ore: Array.from(pe.values()).map((a) => [a[0], rotund(a[1]), rotund(a[2]), rotund(a[3])]) };
}

// Cum a lucrat compresorul: din citirile salvate, fiecare citire este încadrată
// la încălzire, apă caldă, degivrare sau oprit. Pornirile vin din contorul pompei.
async function functionareJson(env, ore) {
  const gol = { citiri: 0, incalzire: 0, apa: 0, degivrare: 0, oprit: 0, porniri: null, pasMin: 5 };
  if (!env.DB) return gol;
  await asiguraSchema(env.DB);
  const dev = await dispozitivImplicit(env);
  ore = Math.max(1, Math.min(Number(ore) || 24, 24 * 62));
  const deLa = Math.floor(Date.now() / 1000) - Math.round(ore * 3600);
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n,
       SUM(CASE WHEN def > 0 THEN 1 ELSE 0 END) AS deg,
       SUM(CASE WHEN def = 0 AND hz > 0 AND apa <> 0 THEN 1 ELSE 0 END) AS apa,
       SUM(CASE WHEN def = 0 AND hz > 0 AND apa = 0 THEN 1 ELSE 0 END) AS inc,
       MIN(porn) AS p0, MAX(porn) AS p1, MIN(ts) AS t0, MAX(ts) AS t1
     FROM (SELECT ts,
         MAX(CASE WHEN parameter_id = '3096' THEN value END) AS hz,
         COALESCE(MAX(CASE WHEN parameter_id = '2002' THEN value END), 0) AS apa,
         COALESCE(MAX(CASE WHEN parameter_id = '3098' THEN value END), 0) AS def,
         MAX(CASE WHEN parameter_id = '2505' THEN value END) AS porn
       FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN ('3096', '2002', '3098', '2505') GROUP BY ts)
     WHERE hz IS NOT NULL`
  ).bind(dev, deLa).first();
  if (!r || !r.n) return gol;
  const n = Number(r.n), inc = Number(r.inc) || 0, apa = Number(r.apa) || 0, deg = Number(r.deg) || 0;
  const pasMin = n > 1 ? Math.max(1, (Number(r.t1) - Number(r.t0)) / (n - 1) / 60) : 5;
  return { citiri: n, incalzire: inc, apa, degivrare: deg, oprit: Math.max(0, n - inc - apa - deg), pasMin: Math.round(pasMin * 10) / 10,
    porniri: r.p0 != null && r.p1 != null ? Math.round(Number(r.p1) - Number(r.p0)) : null };
}

// Cât cere coloana (sistemul 1) peste grupuri și câte porniri are compresorul pe zi
async function coloanaJson(env, ore) {
  const gol = { citiri: 0, medie: null, maxim: null, medieMers: null, zile: [] };
  if (!env.DB) return gol;
  await asiguraSchema(env.DB);
  const dev = await dispozitivImplicit(env);
  ore = Math.max(1, Math.min(Number(ore) || 24, 24 * 62));
  const acum = Math.floor(Date.now() / 1000), deLa = acum - Math.round(ore * 3600);
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n, AVG(dif) AS medie, MAX(dif) AS maxim, AVG(CASE WHEN hz > 0 THEN dif END) AS mers
     FROM (SELECT s1 - MAX(s2, s3) AS dif, hz FROM (SELECT ts,
         MAX(CASE WHEN parameter_id = '1708' THEN value END) AS s1,
         MAX(CASE WHEN parameter_id = '1707' THEN value END) AS s2,
         MAX(CASE WHEN parameter_id = '1706' THEN value END) AS s3,
         MAX(CASE WHEN parameter_id = '3096' THEN value END) AS hz
       FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN ('1708', '1707', '1706', '3096') GROUP BY ts)
       WHERE s1 IS NOT NULL AND s2 IS NOT NULL AND s3 IS NOT NULL)`
  ).bind(dev, deLa).first();
  // zilele se taie la miezul nopții din România
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(acum * 1000)).map((x) => [x.type, x.value]));
  const decalaj = Math.round(Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000) - acum;
  const azi = Math.floor((acum + decalaj) / 86400);
  const z = await env.DB.prepare(
    `SELECT CAST((ts + ?3) / 86400 AS INTEGER) AS zi, MIN(value) AS p0, MAX(value) AS p1 FROM citiri
     WHERE device_id = ?1 AND parameter_id = '2505' AND ts >= ?2 GROUP BY zi ORDER BY zi`
  ).bind(dev, (azi - 7) * 86400 - decalaj, decalaj).all();
  const rand = (z.results || []).map((x) => ({ zi: Number(x.zi), p0: Number(x.p0), p1: Number(x.p1) }));
  const zile = [];
  for (let d = azi - 6; d <= azi; d++) {
    const x = rand.find((q) => q.zi === d);
    if (!x) { zile.push({ ts: d * 86400 - decalaj, porniri: null }); continue; }
    const ieri = rand.filter((q) => q.zi < d).pop();
    zile.push({ ts: d * 86400 - decalaj, porniri: Math.max(0, Math.round(x.p1 - (ieri ? ieri.p1 : x.p0))) });
  }
  const rot = (x) => (x == null ? null : Math.round(Number(x) * 10) / 10);
  return { citiri: Number(r && r.n) || 0, medie: rot(r && r.medie), maxim: rot(r && r.maxim), medieMers: rot(r && r.mers), zile };
}

async function seteazaDinPanou(env, id, valoare) {
  if (env.ALLOW_WRITE !== "true") throw new Error("Modificarea setărilor este oprită pe server.");
  id = String(id);
  if (!PANOU_EDIT.includes(id)) throw new Error("Această setare nu poate fi modificată din panou.");
  const val = Number(valoare);
  if (!Number.isFinite(val)) throw new Error("Valoarea trebuie să fie un număr.");
  const dev = await dispozitivImplicit(env);
  const [p] = await iaPuncte(env, dev, [id]);
  if (!p || !p.writable) throw new Error("Pompa nu permite modificarea acestei setări.");
  const l = limite(p);
  if (l.optiuni.length && !l.optiuni.some((o) => o.v === val)) throw new Error("Valoare nepermisă.");
  if (!l.optiuni.length && l.min != null && l.max != null && l.max > l.min && (val < l.min || val > l.max)) {
    throw new Error(`Valoarea trebuie să fie între ${l.min} și ${l.max}.`);
  }
  const rasp = await api(env, `/v2/devices/${encodeURIComponent(dev)}/points`, { method: "PATCH", body: { [id]: val } });
  stareCache = null;
  return { ok: true, id, valoare: val, raspuns: rasp };
}

// ---------------------------------------------------------------------------
// Configurare păstrată în D1 (chei VAPID, abonări push, ultima alertă)
// ---------------------------------------------------------------------------

async function cfgGet(env, cheie) {
  const r = await env.DB.prepare("SELECT valoare FROM config WHERE cheie = ?1").bind(cheie).first();
  if (!r) return null;
  try {
    return JSON.parse(r.valoare);
  } catch {
    return null;
  }
}

async function cfgSet(env, cheie, valoare) {
  await env.DB.prepare("INSERT OR REPLACE INTO config (cheie, valoare) VALUES (?1, ?2)").bind(cheie, JSON.stringify(valoare)).run();
}

// ---------------------------------------------------------------------------
// Notificări push (Web Push cu VAPID, fără conținut: textul îl cere aplicația de la server)
// ---------------------------------------------------------------------------

function b64url(octeti) {
  let s = "";
  const a = octeti instanceof Uint8Array ? octeti : new Uint8Array(octeti);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function vapid(env) {
  let v = await cfgGet(env, "vapid");
  if (v && v.pub && v.jwk) return v;
  const pereche = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  v = { pub: b64url(await crypto.subtle.exportKey("raw", pereche.publicKey)), jwk: await crypto.subtle.exportKey("jwk", pereche.privateKey) };
  await cfgSet(env, "vapid", v);
  return v;
}

async function jwtVapid(v, aud, sub) {
  const enc = new TextEncoder();
  const cap = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const corp = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const cheie = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const semn = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cheie, enc.encode(cap + "." + corp));
  return cap + "." + corp + "." + b64url(semn);
}

async function trimitePush(env) {
  const rez = { trimise: 0, esuate: 0, sterse: 0 };
  if (!env.DB) return rez;
  await asiguraSchema(env.DB);
  const ab = (await env.DB.prepare("SELECT endpoint FROM abonari").all()).results;
  if (!ab.length) return rez;
  const v = await vapid(env);
  const sub = (await cfgGet(env, "origine")) || "https://workers.dev";
  const jwtPe = {};
  for (const a of ab.slice(0, 20)) {
    try {
      const aud = new URL(a.endpoint).origin;
      if (!jwtPe[aud]) jwtPe[aud] = await jwtVapid(v, aud, sub);
      const r = await fetch(a.endpoint, {
        method: "POST",
        headers: { TTL: "86400", Urgency: "high", Authorization: `vapid t=${jwtPe[aud]}, k=${v.pub}`, "Content-Length": "0" },
      });
      if (r.status === 404 || r.status === 410) {
        await env.DB.prepare("DELETE FROM abonari WHERE endpoint = ?1").bind(a.endpoint).run();
        rez.sterse++;
      } else if (r.ok) rez.trimise++;
      else rez.esuate++;
    } catch {
      rez.esuate++;
    }
  }
  return rez;
}

async function rutePush(request, env, actiune) {
  if (!env.DB) return json({ ok: false, eroare: "Notificările au nevoie de baza de date D1." }, 503);
  await asiguraSchema(env.DB);
  const url = new URL(request.url);
  if (actiune === "push-cheie" && request.method === "GET") {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM abonari").first();
    return json({ cheie: (await vapid(env)).pub, abonati: Number(n && n.n) || 0 });
  }
  if (actiune === "alerta" && request.method === "GET") {
    return json((await cfgGet(env, "alerta")) || { titlu: "Casa Aron Gabor", text: "Deschide aplicația pentru detalii." });
  }
  if (request.method !== "POST") return null;
  let corp = {};
  try {
    corp = await request.json();
  } catch {
    corp = {};
  }
  if (actiune === "abonare") {
    const ep = corp && corp.endpoint;
    let gazda = "";
    try {
      const u = new URL(String(ep));
      if (u.protocol === "https:") gazda = u.hostname;
    } catch {
      gazda = "";
    }
    // doar serviciile de push ale browserelor, ca serverul să nu poată fi pus să apeleze adrese arbitrare
    const permis = /(^|\.)push\.apple\.com$|(^|\.)googleapis\.com$|(^|\.)push\.services\.mozilla\.com$|(^|\.)notify\.windows\.com$/.test(gazda);
    if (!permis || String(ep).length > 1000) return json({ ok: false, eroare: "Abonare nerecunoscută." }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO abonari (endpoint, creat) VALUES (?1, ?2)").bind(String(ep), Math.floor(Date.now() / 1000)).run();
    await env.DB.prepare("DELETE FROM abonari WHERE endpoint NOT IN (SELECT endpoint FROM abonari ORDER BY creat DESC LIMIT 20)").run();
    await cfgSet(env, "origine", url.origin);
    return json({ ok: true });
  }
  if (actiune === "dezabonare") {
    await env.DB.prepare("DELETE FROM abonari WHERE endpoint = ?1").bind(String((corp && corp.endpoint) || "")).run();
    return json({ ok: true });
  }
  if (actiune === "push-test") {
    await cfgSet(env, "alerta", { ts: Date.now(), titlu: "Notificările funcționează", text: "Așa vei fi anunțat când pompa are nevoie de atenție." });
    return json({ ok: true, ...(await trimitePush(env)) });
  }
  return null;
}

// ---------------------------------------------------------------------------
// Verificări automate
// ---------------------------------------------------------------------------

const RANG = { ok: 0, necunoscut: 0, atentie: 1, problema: 2 };
let verifCache = null; // { date, expira }

async function verificari(env, p, alarme, actualizat) {
  const acum = Math.floor(Date.now() / 1000);
  const v = (id) => (p[id] && typeof p[id].v === "number" && p[id].v > -3000 ? p[id].v : null);
  const n1 = (x, z) => (x == null ? "–" : String(rotund(x, z == null ? 1 : z)).replace(".", ","));
  const lista = [];
  const pune = (id, nivel, titlu, valoare, sfat, push) => lista.push({ id, nivel, titlu, valoare, sfat, push: push !== false });

  // 1. alarme ale pompei
  if (alarme && alarme.length) pune("alarma", "problema", "Alarmă pe pompă", `${alarme.length} activă: ${alarme[0].titlu || "alarmă " + alarme[0].nr}`, "Vezi detaliile în myUplink sau pe ecranul SMO S40. Dacă revine, sună instalatorul.");
  else pune("alarma", "ok", "Alarme pe pompă", "niciuna activă", "");

  // 2. date proaspete
  const vechi = actualizat ? Math.round((Date.now() - actualizat) / 60000) : null;
  if (vechi != null && vechi > 180) pune("legatura", "problema", "Pompa nu mai trimite date", `ultima valoare nouă acum ${vechi} min`, "Verifică Wi-Fi-ul din camera tehnică și că SMO S40 apare conectat în myUplink.");
  else pune("legatura", "ok", "Legătura cu pompa", vechi == null ? "activă" : `date de acum ${vechi} min`, "");

  const wifi = v("61561");
  if (wifi != null && wifi < 30) pune("wifi", "atentie", "Semnal Wi-Fi slab", `${n1(wifi, 0)}%`, "Apropie routerul sau pune un repetor lângă camera tehnică.", false);
  else pune("wifi", "ok", "Semnal Wi-Fi", wifi == null ? "–" : `${n1(wifi, 0)}%`, "");

  // 3. setări
  const rP = v("48352"), rE = v("48353"), sP = v("45002"), sE = v("45003"), sC = v("45001");
  if (rP != null && rE != null && sP != null && sE != null && sP < rP - 1 && sE < rE - 1) {
    pune("zone", "atentie", "Zonele nu cer căldură", `dorit ${n1(sP)}° și ${n1(sE)}°, în casă ${n1(rP)}° și ${n1(rE)}°`, "Dacă vrei temperatura de acum, ridică valorile dorite până la ea. Altfel casa se răcește până la valoarea setată.", false);
  } else pune("zone", "ok", "Temperaturile dorite", sP == null ? "–" : `parter ${n1(sP)}°, etaj ${n1(sE)}°`, "");
  if (sC != null && sP != null && Math.abs(sC - sP) >= 0.5) pune("coloana", "atentie", "Coloana și parterul au ținte diferite", `coloană ${n1(sC)}°, parter ${n1(sP)}°`, "Senzorii lor stau în aceeași cutie. Schimbă o dată temperatura de la parter din aplicație și se aliniază singure.", false);

  // 4. funcționare acum
  const hz = v("3096") || 0, degiv = v("3098") === 1, apa = (v("2002") || 0) !== 0;
  const incalzeste = hz > 0 && !degiv && !apa;
  const cCol = v("1708"), cPar = v("1707"), cEt = v("1706");
  if (incalzeste && cCol != null && cPar != null && cEt != null && cCol - Math.max(cPar, cEt) > 4) {
    pune("curba", "atentie", "Pompa face apă mai caldă decât cer zonele", `coloană ${n1(cCol)}°, zone cel mult ${n1(Math.max(cPar, cEt))}°`, "Grupurile nu pot trece peste sistemul 1, deci nu îl coborî sub ele. Întreabă instalatorul de funcția „sistem de climatizare prioritizat”, care aliniază coloana la cel mai cald grup.", false);
  } else pune("curba", "ok", "Tur cerut de coloană și de zone", cCol == null ? "–" : `coloană ${n1(cCol)}°, zone ${n1(Math.max(cPar || 0, cEt || 0))}°`, "");
  const gm = v("781");
  if (gm != null && gm < -400) pune("gm", "problema", "Pompa nu ține pasul cu cererea", `grade-minute ${n1(gm, 0)}`, "Dacă durează mai mult de câteva ore pe ger, verifică filtrele și debitul. Altfel poate porni rezistența electrică.");
  else pune("gm", "ok", "Grade-minute", gm == null ? "–" : n1(gm, 0), "");
  const bSus = v("11");
  if (bSus != null && bSus < 42) pune("boiler", "atentie", "Apă caldă puțină în boiler", `${n1(bSus)}° sus`, "Apasă „Mai multă apă caldă” sau treci cantitatea pe Medie.");
  else pune("boiler", "ok", "Apă caldă", bSus == null ? "–" : `${n1(bSus)}° sus`, "");
  if ((v("24391") || 0) > 0) pune("rezistenta", "atentie", "Rezistența electrică lucrează acum", `${n1(v("24391"), 0)} W`, "E normal doar la ger puternic sau la ciclul antilegionella. Altfel verifică de ce compresorul nu ajunge.");

  // 5. din istoric
  if (env.DB) {
    await asiguraSchema(env.DB);
    const dev = await dispozitivImplicit(env);
    const fn = await functionareJson(env, 24);
    const merge = fn.incalzire + fn.apa + fn.degivrare;
    const destule = fn.citiri * fn.pasMin >= 480;
    if (destule && fn.porniri != null && fn.porniri > 0) {
      const med = (merge * fn.pasMin) / fn.porniri;
      const val = `${fn.porniri} porniri în 24 h, în medie ${n1(med, 0)} min`;
      if (med < 10) pune("ciclare", "problema", "Compresorul pornește și se oprește prea des", val, "Ține zonele deschise (temperaturi dorite egale cu cele reale) și cere instalatorului să coboare pragul de pornire la grade-minute.");
      else if (med < 20) pune("ciclare", "atentie", "Reprize scurte ale compresorului", val, "Urmărește câteva zile. Dacă rămâne așa la vreme blândă, coboară pragul de pornire la grade-minute.");
      else pune("ciclare", "ok", "Reprizele compresorului", val, "");
      if (destule && fn.degivrare / fn.citiri > 0.15) pune("degivrare", "atentie", "Degivrări dese", `${n1((fn.degivrare / fn.citiri) * 100, 0)}% din timp`, "E normal la 0–5 °C cu ceață. Dacă apare pe vreme uscată, verifică unitatea exterioară să nu fie obturată.", false);
    } else pune("ciclare", "necunoscut", "Reprizele compresorului", "se adună date", "");

    const en = (await energieJson(env, 24 * 8)).ore;
    const sum = (a, i) => a.reduce((s, x) => s + (x[i] || 0), 0);
    const zi = en.filter((x) => x[0] >= acum - 25 * 3600);
    const inainte = en.filter((x) => x[0] < acum - 25 * 3600);
    const c24 = sum(zi, 1), p24 = sum(zi, 2), r24 = sum(zi, 3);
    if (zi.length >= 12 && c24 > 2) {
      const cop = p24 / c24;
      const cI = sum(inainte, 1), copI = cI > 10 ? sum(inainte, 2) / cI : null;
      if (cop < 2.5) pune("cop", "problema", "Randament foarte mic", `${n1(cop)} în ultimele 24 h`, "Verifică dacă a lucrat rezistența, dacă turul e prea cald sau dacă unitatea exterioară e înghețată.");
      else if (copI && cop < copI * 0.85) pune("cop", "atentie", "Randamentul a scăzut", `${n1(cop)} acum, ${n1(copI)} media zilelor dinainte`, "Poate fi doar vremea mai rece. Dacă afară e la fel, verifică turul cerut și degivrările.");
      else if (cop < 3) pune("cop", "atentie", "Randament sub așteptări", `${n1(cop)} în ultimele 24 h`, "La pardoseală ar trebui peste 3,5 la vreme blândă. Coboară curba dacă turul trece de 30 °C.", false);
      else pune("cop", "ok", "Randament", `${n1(cop)} în ultimele 24 h`, "");
    } else pune("cop", "necunoscut", "Randament", "se adună date", "");
    if (r24 > 0.2) pune("rezistenta24", "atentie", "Rezistența electrică a consumat curent", `${n1(r24)} kWh în 24 h`, "Verifică în Statistici când a pornit. Dacă nu a fost ger, cere instalatorului să limiteze temperatura sub care are voie să pornească.");
    else pune("rezistenta24", "ok", "Rezistența electrică", "nu a consumat în ultimele 24 h", "");

    const dt = await env.DB.prepare(
      `SELECT AVG(tur - ret) AS d, COUNT(*) AS n FROM (SELECT ts,
         MAX(CASE WHEN parameter_id = '2494' THEN value END) AS tur, MAX(CASE WHEN parameter_id = '2491' THEN value END) AS ret,
         MAX(CASE WHEN parameter_id = '3096' THEN value END) AS hz, COALESCE(MAX(CASE WHEN parameter_id = '3098' THEN value END), 0) AS def,
         COALESCE(MAX(CASE WHEN parameter_id = '2002' THEN value END), 0) AS apa
       FROM citiri WHERE device_id = ?1 AND ts >= ?2 AND parameter_id IN ('2494', '2491', '3096', '3098', '2002') GROUP BY ts)
       WHERE hz > 0 AND def = 0 AND apa = 0 AND tur IS NOT NULL AND ret IS NOT NULL`
    ).bind(dev, acum - 6 * 3600).first();
    if (dt && Number(dt.n) >= 4) {
      const d = Number(dt.d);
      if (d < 1.5) pune("debit", "atentie", "Diferență mică între tur și retur la pompă", `${n1(d)}° în medie`, "Pompa de circulație merge prea tare. Cere instalatorului să o treacă pe mod automat, cu ținta de 5°.", false);
      else if (d > 8) pune("debit", "atentie", "Diferență mare între tur și retur la pompă", `${n1(d)}° în medie`, "Debit prea mic: verifică filtrele, robineții și că zonele sunt deschise.");
      else pune("debit", "ok", "Diferența tur–retur la pompă", `${n1(d)}° în medie`, "");
    } else pune("debit", "necunoscut", "Diferența tur–retur la pompă", "se adună date", "");

    const leg = await env.DB.prepare("SELECT MAX(value) AS mx, MIN(ts) AS t0 FROM citiri WHERE device_id = ?1 AND parameter_id = '11' AND ts >= ?2").bind(dev, acum - 14 * 86400).first();
    if (leg && leg.t0 != null && acum - Number(leg.t0) > 13 * 86400) {
      if (Number(leg.mx) < 60) pune("legionella", "atentie", "Boilerul nu a ajuns la 60° în ultimele 14 zile", `maxim ${n1(Number(leg.mx))}°`, "Activează creșterea periodică a temperaturii apei calde din meniul de apă caldă al pompei.", false);
      else pune("legionella", "ok", "Protecție antilegionella", `maxim ${n1(Number(leg.mx))}° în 14 zile`, "");
    }
  }
  lista.sort((a, b) => RANG[b.nivel] - RANG[a.nivel] || (a.nivel === "necunoscut") - (b.nivel === "necunoscut"));
  return lista;
}

async function verificariJson(env) {
  const acum = Date.now();
  if (verifCache && verifCache.expira > acum) return verifCache.date;
  const s = await stare(env);
  const lista = await verificari(env, s.p, s.alarme, s.actualizat);
  const date = { ts: acum, lista, deUrmarit: lista.filter((x) => RANG[x.nivel] > 0).length };
  verifCache = { date, expira: acum + 60_000 };
  return date;
}

// Rulat de cron: compară cu starea de data trecută și anunță doar ce s-a înrăutățit.
async function verificaSiAnunta(env) {
  if (!env.DB) return;
  stareCache = null;
  const s = await stare(env);
  const lista = await verificari(env, s.p, s.alarme, s.actualizat);
  const vechi = (await cfgGet(env, "stari")) || {};
  const noi = {};
  const deAnuntat = [];
  for (const x of lista) {
    noi[x.id] = x.nivel;
    if (x.push && RANG[x.nivel] > 0 && RANG[x.nivel] > (RANG[vechi[x.id]] || 0)) deAnuntat.push(x);
  }
  await cfgSet(env, "stari", noi);
  if (!deAnuntat.length) return;
  const prima = deAnuntat[0];
  await cfgSet(env, "alerta", {
    ts: Date.now(),
    titlu: deAnuntat.length > 1 ? `${prima.titlu} și încă ${deAnuntat.length - 1}` : prima.titlu,
    text: `${prima.valoare}. ${prima.sfat}`.trim(),
  });
  await trimitePush(env);
}

const ANTETE_PAGINA = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const MANIFEST = JSON.stringify({
  name: "Casa Aron Gabor", short_name: "Casa", description: "Pompa de căldură și temperaturile din casă",
  lang: "ro", start_url: ".", scope: ".", display: "standalone", orientation: "portrait",
  background_color: "#14171c", theme_color: "#14171c",
  icons: [
    { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

const SERVICE_WORKER = `const CACHE = "casa-v12";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== CACHE).map((x) => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || u.pathname.includes("/api/")) return;
  if (r.mode === "navigate") {
    e.respondWith(fetch(r).then((x) => { if (x.ok) { const c = x.clone(); caches.open(CACHE).then((k) => k.put(r, c)); } return x; }).catch(() => caches.match(r).then((x) => x || Response.error())));
  } else if (/\\.(jpg|png)$/.test(u.pathname)) {
    e.respondWith(caches.match(r).then((x) => x || fetch(r).then((y) => { if (y.ok) { const c = y.clone(); caches.open(CACHE).then((k) => k.put(r, c)); } return y; })));
  }
});
self.addEventListener("push", (e) => {
  e.waitUntil(fetch("api/alerta", { credentials: "include", cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then((a) =>
    self.registration.showNotification(a.titlu || "Casa Aron Gabor", { body: a.text || "Deschide aplicația pentru detalii.", icon: "icon-192.png", badge: "icon-192.png", tag: "casa", renotify: true })));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((l) => {
    for (const c of l) if (c.url.startsWith(self.registration.scope) && "focus" in c) return c.focus();
    return self.clients.openWindow(self.registration.scope + "#verificari");
  }));
});
`;

// Fișierele aplicației instalabile: manifest, service worker, pictograme. Nu conțin date.
function fisierStatic(nume) {
  if (nume === "manifest.webmanifest") return new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" } });
  if (nume === "sw.js") return new Response(SERVICE_WORKER, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" } });
  if (/^icon-(180|192|512)\.png$/.test(nume) && IMAGINI[nume]) {
    const bin = atob(IMAGINI[nume]);
    const oct = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) oct[i] = bin.charCodeAt(i);
    return new Response(oct, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
  }
  return null;
}

// sub = segmentele de cale de după prefix: ["panou"] sau ["api", "<acțiune>"]
async function rutePanou(request, env, sub, sesiune) {
  const url = new URL(request.url);
  if (sub[0] === "panou" && sub.length === 1 && request.method === "GET") {
    return new Response(PANOU, { status: 200, headers: ANTETE_PAGINA });
  }
  if (sub.length === 1 && request.method === "GET") {
    const st = fisierStatic(sub[0]);
    if (st) return st;
  }
  if (sub[0] === "img" && sub.length === 2 && request.method === "GET") {
    const b64 = IMAGINI[sub[1]];
    if (!b64 || !sub[1].endsWith(".jpg")) return null;
    const bin = atob(b64);
    const oct = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) oct[i] = bin.charCodeAt(i);
    return new Response(oct, { status: 200, headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=604800", "X-Content-Type-Options": "nosniff" } });
  }
  if (sub[0] !== "api" || sub.length !== 2) return null;
  const parti = [null, null, "api", sub[1]];
  try {
    if (parti[3] === "stare" && request.method === "GET") return json({ ...(await stare(env)), sesiune: !!sesiune });
    if (parti[3] === "istoric" && request.method === "GET") {
      const ids = (url.searchParams.get("ids") || "").split(",").map((x) => x.trim()).filter(Boolean);
      return json(await istoricJson(env, ids, url.searchParams.get("ore")));
    }
    if (["push-cheie", "alerta", "abonare", "dezabonare", "push-test"].includes(parti[3])) {
      const r = await rutePush(request, env, parti[3]);
      if (r) return r;
    }
    if (parti[3] === "verificari" && request.method === "GET") return json(await verificariJson(env));
    if (parti[3] === "functionare" && request.method === "GET") return json(await functionareJson(env, url.searchParams.get("ore")));
    if (parti[3] === "coloana" && request.method === "GET") return json(await coloanaJson(env, url.searchParams.get("ore")));
    if (parti[3] === "energie" && request.method === "GET") return json(await energieJson(env, url.searchParams.get("ore")));
    if (parti[3] === "jurnal" && request.method === "GET") return json(await jurnalJson(env, url.searchParams.get("ore")));
    if (parti[3] === "seteaza" && request.method === "POST") {
      let corp;
      try {
        corp = await request.json();
      } catch {
        return json({ ok: false, eroare: "Cerere invalidă." }, 400);
      }
      return json(await seteazaDinPanou(env, corp && corp.id, corp && corp.valoare));
    }
  } catch (e) {
    return json({ ok: false, eroare: e && e.message ? e.message : "Eroare internă" }, 502);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Intrare cu parolă (adresa de bază, fără secret în link)
// ---------------------------------------------------------------------------

const COOKIE = "nibe_s";
const AN = 365 * 86400;
const incercari = new Map(); // ip -> { n, pana }

function parolaActiva(env) {
  return typeof env.PANOU_PAROLA === "string" && env.PANOU_PAROLA.length >= 10;
}

async function semneaza(env, text) {
  const enc = new TextEncoder();
  const cheie = await crypto.subtle.importKey("raw", enc.encode("panou|" + env.PANOU_PAROLA + "|" + (env.MCP_SECRET || "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cheie, enc.encode(text));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sesiuneValida(request, env) {
  const antet = request.headers.get("Cookie") || "";
  const m = antet.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=(\\d+)\\.([0-9a-f]{64})"));
  if (!m) return false;
  if (Number(m[1]) < Date.now() / 1000) return false;
  return egalSigur(m[2], await semneaza(env, m[1]));
}

function paginaIntrare(mesaj, status) {
  const html = `<!doctype html><html lang="ro"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#22252a"><meta name="robots" content="noindex,nofollow">
<title>Pompa de căldură</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#22252a;color:#f1eee7;
font-family:"Avenir Next","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;font-size:16px;padding:24px;box-sizing:border-box}
form{width:100%;max-width:340px}
h1{font-family:"DIN Alternate","Bahnschrift","Roboto Condensed",system-ui,sans-serif;font-size:28px;margin:0 0 20px}
p{margin:0 0 20px;color:#b9bcc1}
label{display:block;font-size:14px;color:#b9bcc1;margin-bottom:6px}
input{width:100%;box-sizing:border-box;height:50px;border-radius:12px;border:1px solid #474d57;background:#2b2f35;color:#f1eee7;font-size:17px;padding:0 14px}
button{width:100%;height:50px;margin-top:14px;border:0;border-radius:12px;background:#d6a54a;color:#1f1a10;font-size:17px;font-weight:600;cursor:pointer}
input:focus-visible,button:focus-visible{outline:2px solid #d6a54a;outline-offset:2px}
.er{color:#f0a394;margin:12px 0 0;font-size:14px}
</style></head><body>
<form method="post" action="/intra">
<h1>Pompa de căldură</h1>
<label for="p">Parolă</label>
<input id="p" name="parola" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Intră</button>
${mesaj ? '<p class="er" role="alert">' + mesaj + "</p>" : ""}
</form></body></html>`;
  return new Response(html, {
    status: status || 200,
    headers: { ...ANTETE_PAGINA, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" },
  });
}

async function ruteParola(request, env, parti) {
  const url = new URL(request.url);
  if (url.protocol === "http:") {
    url.protocol = "https:";
    return Response.redirect(url.toString(), 301);
  }
  const cale = parti.join("/");

  if (cale === "intra" && request.method === "POST") {
    const ip = request.headers.get("CF-Connecting-IP") || "necunoscut";
    const acum = Date.now();
    const st = incercari.get(ip);
    if (st && st.pana > acum && st.n >= 5) {
      return paginaIntrare("Prea multe încercări greșite. Încearcă din nou peste 10 minute.", 429);
    }
    let parola = "";
    try {
      parola = String((await request.formData()).get("parola") || "");
    } catch {
      parola = "";
    }
    if (!egalSigur(parola, env.PANOU_PAROLA)) {
      incercari.set(ip, { n: st && st.pana > acum ? st.n + 1 : 1, pana: acum + 10 * 60_000 });
      if (incercari.size > 500) incercari.clear();
      await new Promise((r) => setTimeout(r, 700));
      return paginaIntrare("Parola nu este corectă.", 401);
    }
    incercari.delete(ip);
    const exp = Math.floor(acum / 1000) + AN;
    const token = exp + "." + (await semneaza(env, String(exp)));
    return new Response(null, {
      status: 303,
      headers: { Location: "/?intrat=1", "Set-Cookie": `${COOKIE}=${token}; Max-Age=${AN}; Path=/; HttpOnly; Secure; SameSite=Lax`, "Cache-Control": "no-store" },
    });
  }

  if (cale === "iesire") {
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Set-Cookie": `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`, "Cache-Control": "no-store" },
    });
  }

  if (parti.length === 1 && request.method === "GET") {
    const st = fisierStatic(parti[0]);
    if (st) return st;
  }
  const ok = await sesiuneValida(request, env);
  if (cale === "") {
    if (ok) return rutePanou(request, env, ["panou"], true);
    // Parola a fost corectă, dar browserul nu a trimis cookie-ul înapoi.
    if (url.searchParams.get("intrat") === "1") {
      return paginaIntrare("Parola e corectă, dar browserul nu a păstrat sesiunea. Deschide adresa direct în Safari sau Chrome (nu din Messenger, WhatsApp sau Gmail), cu https:// la început, și verifică să nu fie blocate cookie-urile.");
    }
    return paginaIntrare("");
  }
  if (parti[0] === "img") return ok ? rutePanou(request, env, parti, true) : new Response("Not found", { status: 404 });
  if (parti[0] === "api") {
    if (!ok) return json({ ok: false, eroare: "Sesiunea a expirat. Reîncarcă pagina și introdu parola." }, 401);
    // cererile care modifică ceva trebuie să vină chiar din pagina noastră
    if (request.method !== "GET") {
      const origine = request.headers.get("Origin");
      if (origine && origine !== url.origin) return json({ ok: false, eroare: "Cerere respinsă." }, 403);
    }
    return rutePanou(request, env, parti, true);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Protocol MCP (Streamable HTTP, fără sesiune, răspuns JSON)
// ---------------------------------------------------------------------------

async function trateazaMesaj(env, m) {
  const eNotificare = m.id === undefined || m.id === null;
  const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  try {
    switch (m.method) {
      case "initialize": {
        const ceruta = m.params && m.params.protocolVersion;
        return ok({
          protocolVersion: PROTOCOALE.includes(ceruta) ? ceruta : PROTOCOALE[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "nibe-myuplink", title: "Pompa de căldură NIBE", version: VERSIUNE },
          instructions:
            "Server pentru o pompă de căldură NIBE prin myUplink. Începe cu 'citeste_parametri' (cu filtru) pentru valori curente; " +
            "folosește 'istoric' pentru evoluție în timp și 'alarme' pentru erori. Numele parametrilor pot fi în engleză.",
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: unelte(env) });
      case "tools/call": {
        const nume = m.params && m.params.name;
        if (!unelte(env).some((u) => u.name === nume)) return err(-32602, "Unealtă necunoscută: " + nume);
        try {
          const text = await ruleaza(env, nume, m.params.arguments);
          return ok({ content: [{ type: "text", text }], isError: false });
        } catch (e) {
          return ok({ content: [{ type: "text", text: "Eroare: " + (e && e.message ? e.message : String(e)) }], isError: true });
        }
      }
      case "resources/list":
        return ok({ resources: [] });
      case "prompts/list":
        return ok({ prompts: [] });
      default:
        if (eNotificare) return null;
        return err(-32601, "Metodă necunoscută: " + m.method);
    }
  } catch (e) {
    if (eNotificare) return null;
    return err(-32603, e && e.message ? e.message : "Eroare internă");
  }
}

function egalSigur(a, b) {
  a = String(a || "");
  b = String(b || "");
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parti = url.pathname.split("/").filter(Boolean); // ["mcp", "<secret>", ...]

    if (parti[0] !== "mcp" && parolaActiva(env)) {
      const r = await ruteParola(request, env, parti);
      return r || new Response("Not found", { status: 404 });
    }
    if (parti.length === 0) return new Response("nibe-myuplink MCP " + VERSIUNE, { status: 200 });
    if (parti[0] !== "mcp" || !env.MCP_SECRET || env.MCP_SECRET.length < 16 || !egalSigur(parti[1], env.MCP_SECRET)) {
      return new Response("Not found", { status: 404 });
    }

    // Pagină de verificare: /mcp/<secret>/test
    if (parti[2] === "test" && request.method === "GET") {
      const rez = { versiune: VERSIUNE, scriere: env.ALLOW_WRITE === "true", d1: !!env.DB };
      try {
        const s = await iaSisteme(env);
        rez.myuplink = "ok";
        rez.sisteme = s.map((x) => ({ nume: x.name, dispozitive: (x.devices || []).map((d) => d.product && d.product.name) }));
      } catch (e) {
        rez.myuplink = "eroare: " + e.message;
      }
      if (env.DB) {
        try {
          const c = await colecteaza(env, true);
          rez.colectare = c;
        } catch (e) {
          rez.colectare = "eroare: " + e.message;
        }
      }
      return json(rez);
    }

    if (parti.length > 2) {
      const r = await rutePanou(request, env, parti.slice(2), false);
      return r || new Response("Not found", { status: 404 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
        },
      });
    }
    if (request.method !== "POST") {
      // Fără flux SSE inițiat de server și fără sesiuni
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } });
    }

    let corp;
    try {
      corp = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON invalid" } }, 400);
    }

    if (Array.isArray(corp)) {
      const rasp = (await Promise.all(corp.map((m) => trateazaMesaj(env, m)))).filter(Boolean);
      return rasp.length ? json(rasp) : new Response(null, { status: 202 });
    }
    const rasp = await trateazaMesaj(env, corp);
    return rasp ? json(rasp) : new Response(null, { status: 202 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      colecteaza(env)
        .catch((e) => console.error("Colectare eșuată:", e && e.message))
        .then(() => verificaSiAnunta(env))
        .catch((e) => console.error("Verificări eșuate:", e && e.message))
    );
  },
};

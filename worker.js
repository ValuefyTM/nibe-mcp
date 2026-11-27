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
 * Cron (Triggers): la 15 minute, salvează citirile în D1.
 *
 * Adresa pentru Claude:  https://<worker>.<cont>.workers.dev/mcp/<MCP_SECRET>
 * Panoul web:            https://<worker>.<cont>.workers.dev/mcp/<MCP_SECRET>/panou
 */

import PANOU from "./panou.js";
import IMAGINI from "./imagini.js";

const VERSIUNE = "2.0.0";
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
  ]);
  schemaGata = true;
}

async function colecteaza(env) {
  if (!env.DB) return { salvat: 0, mesaj: "Baza de date D1 nu este legată (binding DB)." };
  await asiguraSchema(env.DB);
  const sisteme = await iaSisteme(env);
  const ts = Math.floor(Date.now() / 1000);
  let salvat = 0;
  for (const s of sisteme) {
    for (const d of s.devices || []) {
      if (env.DEVICE_ID && d.id !== env.DEVICE_ID) continue;
      const puncte = await iaPuncte(env, d.id);
      const st = [];
      for (const p of puncte) {
        const v = Number(p.value);
        // -32768 (brut) înseamnă senzor nemontat
        if (!Number.isFinite(v) || v <= -3276) continue;
        st.push(
          env.DB.prepare("INSERT OR REPLACE INTO citiri (device_id, parameter_id, ts, value) VALUES (?1, ?2, ?3, ?4)")
            .bind(d.id, String(p.parameterId), ts, v)
        );
        st.push(
          env.DB.prepare("INSERT OR REPLACE INTO parametri (device_id, parameter_id, name, unit, category) VALUES (?1, ?2, ?3, ?4, ?5)")
            .bind(d.id, String(p.parameterId), curat(p.parameterName), curat(p.parameterUnit), curat(p.category))
        );
        salvat++;
      }
      for (let i = 0; i < st.length; i += 100) {
        await env.DB.batch(st.slice(i, i + 100));
      }
    }
  }
  // curățare o dată pe zi (în jurul orei 03:00 UTC)
  const d = new Date();
  if (d.getUTCHours() === 3 && d.getUTCMinutes() < 15) {
    const zile = parseInt(env.RETENTIE_ZILE || "730", 10);
    await env.DB.prepare("DELETE FROM citiri WHERE ts < ?1").bind(ts - zile * 86400).run();
  }
  return { salvat, ts };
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
        "Istoricul unui parametru din citirile salvate la 15 minute: prima și ultima valoare, diferența (utilă pentru contoare precum porniri sau ore de funcționare), minim, maxim, medie și seria de valori. " +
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
        return `Nu există citiri salvate pentru parametrul ${pid} în ultimele ${ore} ore. Colectarea rulează la 15 minute după ce ai activat cron-ul.`;
      }
      const prima = await env.DB.prepare("SELECT value FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts = ?3").bind(dev, pid, st.t0).first();
      const ultima = await env.DB.prepare("SELECT value FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts = ?3").bind(dev, pid, st.t1).first();
      const agregare = a.agregare || (ore <= 48 ? "brut" : ore <= 24 * 14 ? "ora" : "zi");
      let rows;
      if (agregare === "brut") {
        rows = (await env.DB.prepare(
          "SELECT ts, value AS v FROM citiri WHERE device_id = ?1 AND parameter_id = ?2 AND ts >= ?3 ORDER BY ts DESC LIMIT 300"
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
  const date = { ts: acum, actualizat: ultima || acum, versiune: VERSIUNE, scriere: env.ALLOW_WRITE === "true", istoric: !!env.DB, dispozitiv, p, edit, alarme };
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

// Cum a lucrat compresorul: din citirile la 15 minute, fiecare citire este încadrată
// la încălzire, apă caldă, degivrare sau oprit. Pornirile vin din contorul pompei.
async function functionareJson(env, ore) {
  const gol = { citiri: 0, incalzire: 0, apa: 0, degivrare: 0, oprit: 0, porniri: null };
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
       MIN(porn) AS p0, MAX(porn) AS p1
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
  return { citiri: n, incalzire: inc, apa, degivrare: deg, oprit: Math.max(0, n - inc - apa - deg),
    porniri: r.p0 != null && r.p1 != null ? Math.round(Number(r.p1) - Number(r.p0)) : null };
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

const ANTETE_PAGINA = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// sub = segmentele de cale de după prefix: ["panou"] sau ["api", "<acțiune>"]
async function rutePanou(request, env, sub, sesiune) {
  const url = new URL(request.url);
  if (sub[0] === "panou" && sub.length === 1 && request.method === "GET") {
    return new Response(PANOU, { status: 200, headers: ANTETE_PAGINA });
  }
  if (sub[0] === "img" && sub.length === 2 && request.method === "GET") {
    const b64 = IMAGINI[sub[1]];
    if (!b64) return null;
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
    if (parti[3] === "functionare" && request.method === "GET") return json(await functionareJson(env, url.searchParams.get("ore")));
    if (parti[3] === "energie" && request.method === "GET") return json(await energieJson(env, url.searchParams.get("ore")));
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
      headers: { Location: "/", "Set-Cookie": `${COOKIE}=${token}; Max-Age=${AN}; Path=/; HttpOnly; Secure; SameSite=Lax`, "Cache-Control": "no-store" },
    });
  }

  if (cale === "iesire") {
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Set-Cookie": `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`, "Cache-Control": "no-store" },
    });
  }

  const ok = await sesiuneValida(request, env);
  if (cale === "") return ok ? rutePanou(request, env, ["panou"], true) : paginaIntrare("");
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
          const c = await colecteaza(env);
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
      colecteaza(env).catch((e) => console.error("Colectare eșuată:", e && e.message))
    );
  },
};

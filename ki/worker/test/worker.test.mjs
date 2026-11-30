import { test } from "node:test";
import assert from "node:assert/strict";
import { beraten, produkteZeigen, nachrichtenAus, SYSTEM, NACH_SKU } from "../src/berater.js";
import { pruefen, mailText, mailHtml, senden } from "../src/bestellung.js";
import KATALOG from "../src/katalog.json" with { type: "json" };

// Unterschiebbarer Client: gibt vorbereitete Antworten zurück und merkt sich die Anfragen.
function falscherClient(antworten) {
  const anfragen = [];
  return { anfragen, messages: { create: async (a) => { anfragen.push(structuredClone(a)); return antworten.shift(); } } };
}

test("Katalog enthält nur Produkte mit Preis und keine internen Daten", () => {
  assert.ok(KATALOG.length > 150);
  for (const p of KATALOG) assert.ok(p.preis || p.varianten.length, p.sku);
  const roh = JSON.stringify(KATALOG) + SYSTEM;
  for (const wort of ["ek_netto", "bezugsquelle", "bestell_url", "preis_quelle"]) assert.ok(!roh.includes(wort), wort);
});

test("produkte_zeigen filtert unbekannte Nummern und begrenzt auf 4", () => {
  const nr = KATALOG.slice(0, 6).map((p) => p.sku);
  const r = produkteZeigen({ artikelnummern: [...nr, "GIBTSNICHT"] });
  assert.equal(r.karten.length, 4);
  assert.ok(produkteZeigen({ artikelnummern: ["GIBTSNICHT"] }).fehler);
  assert.ok(produkteZeigen({}).fehler);
});

test("Verlauf beginnt immer mit dem Kunden", () => {
  const m = nachrichtenAus([{ rolle: "berater", text: "Hallo" }, { rolle: "kunde", text: "M10" }]);
  assert.deepEqual(m, [{ role: "user", content: "M10" }]);
});

test("Beraterschleife: Werkzeug, Ergebnis, Abschlusstext", async () => {
  const [a, b] = KATALOG;
  const client = falscherClient([
    { stop_reason: "tool_use", content: [{ type: "text", text: "Moment." },
      { type: "tool_use", id: "t1", name: "produkte_zeigen", input: { artikelnummern: [a.sku, "X", b.sku] } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Diese beiden passen." }] },
  ]);
  const r = await beraten(client, [{ rolle: "kunde", text: "Ich brauche Füße M10" }]);
  assert.equal(r.antwort, "Diese beiden passen.");
  assert.deepEqual(r.produkte.map((k) => k.sku), [a.sku, b.sku]);
  assert.equal(client.anfragen.length, 2);
  const erste = client.anfragen[0];
  assert.equal(erste.model, "claude-opus-5-5");
  assert.equal(erste.system[0].cache_control.type, "ephemeral");
  const ergebnis = client.anfragen[1].messages.at(-1).content[0];
  assert.equal(ergebnis.type, "tool_result");
  assert.match(ergebnis.content, /Unbekannt und nicht angezeigt: X/);
});

test("Leere letzte Runde: Text aus der Werkzeugrunde wird die Antwort", async () => {
  const [a] = KATALOG;
  const client = falscherClient([
    { stop_reason: "tool_use", content: [{ type: "text", text: "Für 400 kg auf vier Füßen passt dieser Fuß." },
      { type: "tool_use", id: "t1", name: "produkte_zeigen", input: { artikelnummern: [a.sku] } }] },
    { stop_reason: "end_turn", content: [] },
  ]);
  const r = await beraten(client, [{ rolle: "kunde", text: "Stellfuß M12, 400 kg" }]);
  assert.equal(r.antwort, "Für 400 kg auf vier Füßen passt dieser Fuß.");
  assert.deepEqual(r.produkte.map((k) => k.sku), [a.sku]);
});

test("Ablehnung führt zu freundlicher Absage ohne Produkte", async () => {
  const client = falscherClient([{ stop_reason: "refusal", content: [] }]);
  const r = await beraten(client, [{ rolle: "kunde", text: "..." }]);
  assert.deepEqual(r.produkte, []);
});

const KUNDE = { name: "Max Muster", email: "max@example.com", adresse: "Weg 1, 12345 Ort", zustimmung: true };

test("Bestellung prüfen: Varianten, Menge, Pflichtfelder, Falle", () => {
  const mitVar = KATALOG.find((p) => p.varianten.length);
  const ohne = KATALOG.find((p) => !p.varianten.length && !Object.keys(p.optionen || {}).length);
  assert.match(pruefen({ ...KUNDE, sku: mitVar.sku, menge: 2 }).fehler, /Ausführung/);
  const ok = pruefen({ ...KUNDE, sku: mitVar.sku, variante: mitVar.varianten[1].sku, menge: 3 });
  assert.equal(ok.summe, Math.round(mitVar.varianten[1].preis * 300) / 100);
  assert.ok(pruefen({ ...KUNDE, sku: ohne.sku, menge: 0 }).fehler);
  assert.ok(pruefen({ ...KUNDE, sku: ohne.sku, menge: 1, email: "kaputt" }).fehler);
  assert.ok(pruefen({ ...KUNDE, sku: ohne.sku, menge: 1, zustimmung: false }).fehler);
  assert.ok(pruefen({ ...KUNDE, sku: ohne.sku, menge: 1, website: "spam" }).fehler);
  assert.ok(pruefen({ ...KUNDE, sku: "GIBTSNICHT", menge: 1 }).fehler);
});

test("Bestellmail enthält Bezugsquelle, EK und Aufschlag", async () => {
  const p = KATALOG.find((p) => !p.varianten.length && !Object.keys(p.optionen || {}).length);
  const b = pruefen({ ...KUNDE, sku: p.sku, menge: 10 });
  const text = mailText("BF-1", b, { bezugsquelle: "Händler X", bestell_url: "https://x.example/a", ek_netto: p.preis / 1.1, hersteller: "H" });
  assert.match(text, /Bezugsquelle: Händler X/);
  assert.match(text, /Bestell-Link: https:\/\/x\.example\/a/);
  assert.match(text, /Aufschlag gesamt/);
  assert.match(mailText("BF-2", b, null), /Keine Bezugsquelle hinterlegt/);
  let gesendet;
  await senden({ RESEND_API_KEY: "k", ABSENDER: "a@b.de", BESTELL_EMAIL: "sales@ts-systec.de" }, "BF-1", b, text,
    async (url, opt) => { gesendet = JSON.parse(opt.body); return { ok: true }; });
  assert.deepEqual(gesendet.to, ["sales@ts-systec.de"]);
  assert.equal(gesendet.reply_to, "max@example.com");
  assert.match(gesendet.html, /Bezugsquelle: Händler X/);
  assert.match(gesendet.html, /<a href="https:\/\/x\.example\/a">/);
  assert.doesNotMatch(mailHtml("<b>"), /<b>/);
});

test("Wählbares Gewinde wird geprüft und steht in der Bestellmail", () => {
  // Seit den festen Preisen (09.11.2026) hat keine Serie mehr ein wählbares Gewinde; die Prüfung bleibt für künftige Serien
  const p = { ...structuredClone(KATALOG.find((p) => !p.varianten.length)), sku: "TEST-GEWINDE", optionen: { Gewinde: ["M8", "M10", "M12"] } };
  NACH_SKU.set(p.sku, p);
  const werte = p.optionen.Gewinde;
  assert.match(pruefen({ ...KUNDE, sku: p.sku, menge: 2 }).fehler, /Gewinde/);
  assert.match(pruefen({ ...KUNDE, sku: p.sku, menge: 2, optionen: { Gewinde: "M999" } }).fehler, /Gewinde/);
  const b = pruefen({ ...KUNDE, sku: p.sku, menge: 2, optionen: { Gewinde: werte[1] }, wunsch: "Länge 125 mm" });
  assert.ok(!b.fehler, b.fehler);
  const text = mailText("BF-3", b, null);
  assert.match(text, new RegExp(`BESTELLTE AUSFÜHRUNG: Gewinde ${werte[1]}`));
  assert.match(text, /Wunsch des Kunden zur Ausführung: Länge 125 mm/);
  assert.match(text, new RegExp(`Kennung: ${p.sku}\\|Gewinde=${werte[1]}`));
  NACH_SKU.delete(p.sku);
});

test("Gewählte Variante steht mit Artikelnummer in der Bestellmail", () => {
  const p = KATALOG.find((p) => p.varianten.length > 1);
  const v = p.varianten[1];
  const b = pruefen({ ...KUNDE, sku: p.sku, variante: v.sku, menge: 3 });
  assert.equal(b.stueck, v.preis);
  const text = mailText("BF-4", b, null);
  assert.match(text, new RegExp(`BESTELLTE AUSFÜHRUNG: .*Artikelnummer ${v.sku}`));
  assert.match(text, new RegExp(`Kennung: ${v.sku}`));
});

test("Feste Preise: Ausführungen mit Merkmalen, kein „ab“ bei bestätigten Produkten", () => {
  const p = KATALOG.find((p) => p.varianten.length > 2 && p.varianten.every((v) => v.wahl));
  assert.ok(p, "Produkt mit wählbaren Merkmalen");
  assert.equal(p.preis_ab, false);
  const v = p.varianten.at(-1);
  const b = pruefen({ ...KUNDE, sku: p.sku, variante: v.sku, menge: 2 });
  assert.equal(b.stueck, v.preis);
  assert.match(mailText("BF-5", b, null), new RegExp(`BESTELLTE AUSFÜHRUNG: ${v.ausfuehrung}`));
  assert.ok(pruefen({ ...KUNDE, sku: p.sku, menge: 2 }).fehler, "ohne Ausführung keine Bestellung");
  assert.ok(SYSTEM.includes("je nach Ausführung"));
});

test("Mindermengenzuschlag gestaffelt, nur für Händlerware", async () => {
  const { betrag } = await import("../src/bezahlen.js");
  const h = KATALOG.find((p) => p.mindermenge && !p.mindestwert && !p.varianten.length && p.preis < 10);
  const mw = KATALOG.find((p) => p.mindestwert && !p.varianten.length);
  assert.match(pruefen({ ...KUNDE, sku: mw.sku, menge: 1 }).fehler, /Mindestbestellwert/);
  assert.ok(!pruefen({ ...KUNDE, sku: mw.sku, menge: Math.ceil(mw.mindestwert / mw.preis) }).fehler);
  const ts = KATALOG.find((p) => !p.mindermenge && p.varianten.length);
  const klein = pruefen({ ...KUNDE, sku: h.sku, menge: 1 });
  assert.equal(klein.zuschlag, 25);
  assert.match(mailText("BF-6", klein, null), /Mindermengenzuschlag: 25,00 €/);
  const g = betrag(klein);
  assert.equal(g.zuschlag, 2500);
  assert.equal(g.mwst, Math.round((g.ware + 2500 + g.versand) * 0.19));
  assert.equal(pruefen({ ...KUNDE, sku: h.sku, menge: Math.ceil(20 / h.preis) }).zuschlag, 20);
  assert.equal(pruefen({ ...KUNDE, sku: h.sku, menge: Math.ceil(40 / h.preis) }).zuschlag, 15);
  assert.equal(pruefen({ ...KUNDE, sku: h.sku, menge: Math.ceil(60 / h.preis) }).zuschlag, 0);
  assert.equal(pruefen({ ...KUNDE, sku: ts.sku, variante: ts.varianten[0].sku, menge: 1 }).zuschlag, 0);
});

test("Überweisung: Bestellnummer als Verwendungszweck und Betrag in der Mail", () => {
  const p = KATALOG.find((p) => !p.mindermenge && p.varianten.length);
  const b = pruefen({ ...KUNDE, sku: p.sku, variante: p.varianten[0].sku, menge: 2, land: "Deutschland", zahlart: "Überweisung (Vorkasse)" });
  assert.ok(!b.fehler, b.fehler);
  const text = mailText("BF-20261111-ABCD", b, null);
  assert.match(text, /Verwendungszweck BF-20261111-ABCD/);
  assert.match(text, /Betrag \d+,\d\d € brutto/);
});

test("Eingangsbestätigung an den Kunden: ohne interne Daten, nur wenn eingeschaltet", async () => {
  const { kundenText, kundeBenachrichtigen } = await import("../src/bestellung.js");
  const p = KATALOG.find((p) => p.mindermenge && p.varianten.length && !p.mindestwert);
  const b = pruefen({ ...KUNDE, sku: p.sku, variante: p.varianten[0].sku, menge: 1, land: "Deutschland", zahlart: "Überweisung (Vorkasse)" });
  assert.ok(!b.fehler, b.fehler);
  const env = { BANK_INHABER: "T&S Systemtechnik GmbH", BANK_IBAN: "DE17 5084 0005 0610 6090 00", BESTELL_EMAIL: "vertrieb@example.com",
    KUNDEN_ABSENDER: "Bein und Fuss <bestellung@example.com>", RESEND_API_KEY: "x" };
  const t = kundenText("BF-20261111-ABCD", b, env);
  assert.match(t, /IBAN: DE17 5084 0005 0610 6090 00/);
  assert.match(t, /Verwendungszweck: BF-20261111-ABCD/);
  assert.match(t, /Gesamtbetrag: \d+,\d\d €/);
  assert.match(t, /Mindermengenzuschlag/);
  assert.match(t, /Auftragsbestätigung/);
  for (const intern of [p.sku, p.varianten[0].sku, "Bezugsquelle", "EK", "INTERN", p.marke].filter(Boolean)) assert.ok(!t.includes(intern), intern);
  let gesendet = null;
  const abruf = async (url, o) => { gesendet = JSON.parse(o.body); return { ok: true }; };
  assert.equal(await kundeBenachrichtigen({ ...env, KUNDENMAIL: "aus" }, "BF-1", b, null, abruf), false);
  assert.equal(gesendet, null);
  assert.equal(await kundeBenachrichtigen({ ...env, KUNDENMAIL: "an" }, "BF-1", b, null, abruf), true);
  assert.deepEqual(gesendet.to, [KUNDE.email]);
  assert.equal(gesendet.reply_to, "vertrieb@example.com");
  assert.doesNotMatch(gesendet.subject, /[:ß×]/);
  // Fehler beim Versand stoppen die Bestellung nicht
  assert.equal(await kundeBenachrichtigen({ ...env, KUNDENMAIL: "an" }, "BF-1", b, null, async () => ({ ok: false, status: 403, text: async () => "nein" })), false);
  const bez = pruefen({ ...KUNDE, sku: p.sku, variante: p.varianten[0].sku, menge: 1, land: "Deutschland", zahlart: "PayPal" });
  const tb = kundenText("BF-2", bez, env, { nr: "BF-2" });
  assert.match(tb, /Hiermit bestätigen wir Ihren Auftrag/);
  assert.match(tb, /AUFTRAGSBESTÄTIGUNG/);
  assert.doesNotMatch(tb, /IBAN|Eingangsbestätigung/);
  assert.doesNotMatch(kundenText("BF-3", bez, env), /IBAN/);
  gesendet = null;
  await kundeBenachrichtigen({ ...env, KUNDENMAIL: "an" }, "BF-2", bez, { nr: "BF-2" }, abruf);
  assert.match(gesendet.subject, /^Auftragsbestätigung BF-2/);
  assert.doesNotMatch(gesendet.subject, /[:ß×]/);
  // HTML-Fassung: gleicher Inhalt, keine internen Daten, Bankdaten nur bei Überweisung
  assert.doesNotMatch(gesendet.html, /IBAN|Eingangsbestätigung/);
  assert.match(gesendet.html, /Auftragsbestätigung/);
  const { kundenHtml } = await import("../src/bestellung.js");
  const h = kundenHtml("BF-20261111-ABCD", b, env);
  assert.match(h, /DE17 5084 0005 0610 6090 00/);
  assert.match(h, /BF-20261111-ABCD/);
  for (const intern of [p.sku, p.varianten[0].sku, "Bezugsquelle", "INTERN", p.marke].filter(Boolean)) assert.ok(!h.includes(intern), intern);
  assert.doesNotMatch(h, /<img|<script/);
});

test("Bezugsquelle kommt aus der mitgelieferten Datei", async () => {
  const { bezugsquelle } = await import("../src/bestellung.js");
  assert.equal(bezugsquelle("GIBTSNICHT"), null);
});

test("Lieferland und USt-IdNr.: EU-Ausland nur mit USt-IdNr., Nicht-EU mit Hinweis", () => {
  const p = KATALOG.find((p) => !p.varianten.length && !p.mindestwert && !Object.keys(p.optionen || {}).length);
  const basis = { ...KUNDE, sku: p.sku, menge: 1 };
  const inland = pruefen(basis);
  assert.ok(!inland.fehler, inland.fehler);
  assert.match(mailText("BF-5", inland, null), /LIEFERADRESSE\n.*\nDeutschland\n/);
  assert.doesNotMatch(mailText("BF-5", inland, null), /AUSLANDSBESTELLUNG/);
  assert.match(pruefen({ ...basis, land: "Österreich" }).fehler, /USt-IdNr/);
  assert.match(pruefen({ ...basis, land: "Atlantis" }).fehler, /Lieferland/);
  const at = pruefen({ ...basis, land: "Österreich", ust_id: "atu 1234 5678" });
  assert.ok(!at.fehler, at.fehler);
  const mail = mailText("BF-6", at, null);
  assert.match(mail, /LIEFERADRESSE\n.*\nÖsterreich\n/);
  assert.match(mail, /USt-IdNr\.: ATU12345678/);
  assert.match(mail, /AUSLANDSBESTELLUNG: EU, ohne deutsche MwSt/);
  const ch = pruefen({ ...basis, land: "Schweiz" });
  assert.ok(!ch.fehler, ch.fehler);
  assert.match(mailText("BF-7", ch, null), /Nicht-EU: Zoll/);
});

test("Bestellung: Zahlung nur Vorkasse, Zahlungsart aus der Liste", () => {
  const p = KATALOG.find((x) => !x.varianten.length && !Object.keys(x.optionen || {}).length);
  const basis = { sku: p.sku, menge: 2, name: "Max", email: "max@example.com", adresse: "Weg 1", zustimmung: true };
  const ohne = pruefen(basis);
  assert.equal(ohne.kunde.zahlart, "Überweisung (Vorkasse)");
  assert.match(mailText("BF-8", ohne, null), /ZAHLUNG: Vorkasse per Überweisung\. .*Verwendungszweck BF-8/);
  assert.match(mailText("BF-9", pruefen({ ...basis, zahlart: "PayPal" }), null), /Vorkasse per PayPal/);
  assert.match(pruefen({ ...basis, zahlart: "Rechnung" }).fehler, /Zahlungsart/);
});

test("Zählung: nur erlaubte Ereignisse und Quellen, Einstieg nur beim Besuch", async () => {
  const { meldungPruefen } = await import("../src/statistik.js");
  assert.equal(meldungPruefen({ ereignis: "hack" }), null);
  assert.equal(meldungPruefen(null), null);
  assert.deepEqual(meldungPruefen({ ereignis: "chat_start", quelle: "boese" }), [{ art: "ereignis", wert: "chat_start", quelle: "direkt" }]);
  const b = meldungPruefen({ ereignisse: ["seitenaufruf", "besuch", "besuch"], quelle: "werbung", seite: "produkt" });
  assert.deepEqual(b, [
    { art: "ereignis", wert: "seitenaufruf", quelle: "werbung" },
    { art: "ereignis", wert: "besuch", quelle: "werbung" },
    { art: "einstieg", wert: "produkt", quelle: "werbung" },
  ]);
  // „bestellung“ zählt nur der Server
  assert.equal(meldungPruefen({ ereignis: "bestellung" }), null);
});

test("Statistik: Bericht und Schlüssel", async () => {
  const { bericht, schluesselPasst } = await import("../src/statistik.js");
  const r = bericht([
    { tag: "2026-10-22", art: "ereignis", wert: "besuch", quelle: "werbung", n: 3 },
    { tag: "2026-10-22", art: "ereignis", wert: "besuch", quelle: "google", n: 5 },
    { tag: "2026-10-22", art: "ereignis", wert: "bestellung", quelle: "werbung", n: 1 },
    { tag: "2026-10-21", art: "einstieg", wert: "produkt", quelle: "google", n: 2 },
    { tag: "2026-10-21", art: "luecke", wert: "Stellfuß: Traglast zu hoch", quelle: "berater", n: 4 },
  ], 7);
  assert.equal(r.summe.besuch, 8);
  assert.equal(r.werbung.besuch, 3);
  assert.equal(r.werbung.bestellung, 1);
  assert.deepEqual(r.quellen, { werbung: 3, google: 5 });
  assert.equal(r.proTag["2026-10-22"].besuch, 8);
  assert.equal(r.einstieg.produkt, 2);
  assert.equal(r.luecken["Stellfuß: Traglast zu hoch"], 4);
  assert.deepEqual(r.umsatz, { netto_cent: 0, werbung_cent: 0, proTag: {} });
  // sha256("test")
  assert.ok(await schluesselPasst("test", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"));
  assert.ok(!(await schluesselPasst("falsch", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08")));
  assert.ok(!(await schluesselPasst("", "")));
});

test("Berater meldet „nichts passend“ nur als Kategorie", async () => {
  const client = falscherClient([
    { stop_reason: "tool_use", content: [{ type: "text", text: "Dafür haben wir leider nichts." },
      { type: "tool_use", id: "t1", name: "nichts_passend", input: { bauform: "Stellfuß", grund: "Traglast zu hoch" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Schreiben Sie uns gern." }] },
  ]);
  const r = await beraten(client, [{ rolle: "kunde", text: "Fuß für 20 Tonnen, Firma Muster" }]);
  assert.equal(r.luecke, "Stellfuß: Traglast zu hoch");
  assert.deepEqual(r.produkte, []);
  assert.equal(client.anfragen[1].messages.at(-1).content[0].content, "Notiert.");
  // Ungültige Kategorien werden nicht gezählt
  const c2 = falscherClient([
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "nichts_passend", input: { bauform: "Firma Muster", grund: "x" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Ok." }] },
  ]);
  assert.equal((await beraten(c2, [{ rolle: "kunde", text: "?" }])).luecke, null);
});

test("Statistik: Bestellung zählt nur Summen aus Katalogpreis und Menge", async () => {
  const { bestellEintraege, bericht } = await import("../src/statistik.js");
  const b = { produkt: { sku: "A-1", name: "Stellfuß M10" }, menge: 4, summe: 12.34, kunde: { name: "Muster", email: "a@b.de" } };
  const e = bestellEintraege({ herkunft: "werbung", summe: 999999 }, b);
  assert.deepEqual(e, [
    { art: "ereignis", wert: "bestellung", quelle: "werbung" },
    { art: "umsatz", wert: "netto_cent", quelle: "werbung", n: 1234 },
    { art: "artikel", wert: "A-1 Stellfuß M10", quelle: "werbung", n: 4 },
  ]);
  assert.ok(!JSON.stringify(e).includes("Muster"));
  const r = bericht([
    ...e.map((x) => ({ tag: "2026-10-22", ...x, n: x.n ?? 1 })),
    { tag: "2026-10-23", art: "umsatz", wert: "netto_cent", quelle: "sonstige", n: 500 },
    { tag: "2026-10-23", art: "artikel", wert: "A-1 Stellfuß M10", quelle: "sonstige", n: 2 },
  ], 7);
  assert.deepEqual(r.umsatz, { netto_cent: 1734, werbung_cent: 1234, proTag: { "2026-10-22": 1234, "2026-10-23": 500 } });
  assert.equal(r.artikel["A-1 Stellfuß M10"], 6);
  assert.equal(r.summe.bestellung, 1);
});

test("Sofortbezahlen: Betrag, Pauschale, Fingerabdruck und Prüfung vor dem Einziehen", async () => {
  const { betrag, versandPauschale, bezahlbar, anlegen, abschliessen } = await import("../src/bezahlen.js");
  // Fester Preis gibt es bei den T&S-Produkten mit gewählter Ausführung
  const p = KATALOG.find((x) => x.varianten.length && !Object.keys(x.optionen || {}).length);
  const v = p.varianten[0];
  const basis = { sku: p.sku, variante: v.sku, menge: 3, name: "Max", email: "max@example.com", adresse: "Weg 1", zustimmung: true, zahlart: "PayPal" };
  const de = pruefen(basis);
  assert.ok(!de.fehler, de.fehler);
  assert.equal(versandPauschale("Deutschland"), 4.99);
  const g = betrag(de);
  assert.equal(g.ware, Math.round(v.preis * 3 * 100));
  assert.equal(g.versand, 499);
  assert.equal(g.mwst, Math.round((g.ware + 499) * 0.19));
  assert.equal(g.gesamt, g.ware + g.versand + g.mwst);
  const at = pruefen({ ...basis, land: "Österreich", ust_id: "ATU12345678" });
  assert.match(bezahlbar(at), /nur bei Lieferung nach Deutschland/);
  assert.equal(bezahlbar(de), null);
  // Serie ohne gesicherten Preis je Ausführung (seit 09.11.2026 ausgeblendet, die Sperre bleibt)
  const serie = { ...structuredClone(KATALOG.find((x) => !x.varianten.length)), sku: "TEST-SERIE", preis_ab: true };
  NACH_SKU.set(serie.sku, serie);
  const { variante, ...ohneVariante } = basis;
  assert.match(bezahlbar(pruefen({ ...ohneVariante, sku: serie.sku })), /Überweisung/);
  NACH_SKU.delete(serie.sku);

  // PayPal nachgebildet: merkt sich die angelegte Bestellung
  const env = { PAYPAL_CLIENT_ID: "id", PAYPAL_SECRET: "geheim" };
  let gespeichert, eingezogen = 0;
  const abruf = async (url, o) => {
    const j = (d) => new Response(JSON.stringify(d), { status: 200 });
    if (url.endsWith("/v1/oauth2/token")) return j({ access_token: "t" });
    if (url.endsWith("/v2/checkout/orders") && o.method === "POST") { gespeichert = JSON.parse(o.body).purchase_units[0]; return j({ id: "ABCD1234EFGH" }); }
    if (url.endsWith("/capture")) { eingezogen++; return j({ status: "COMPLETED", purchase_units: [{ payments: { captures: [{ id: "CAP1", status: "COMPLETED", amount: { value: gespeichert.amount.value } }] } }] }); }
    if (o.method === "GET") return j({ purchase_units: [gespeichert] });
    throw new Error("unerwartet " + url);
  };
  const o = await anlegen(env, "BF-TEST-1", de, abruf);
  assert.equal(o.id, "ABCD1234EFGH");
  assert.equal(gespeichert.amount.value, (g.gesamt / 100).toFixed(2));
  // Andere Menge als beim Anlegen: nichts einziehen
  const anders = pruefen({ ...basis, menge: 1 });
  assert.match((await abschliessen(env, o.id, anders, abruf)).fehler, /passt nicht/);
  assert.equal(eingezogen, 0);
  const z = await abschliessen(env, o.id, de, abruf);
  assert.equal(z.nr, "BF-TEST-1");
  assert.equal(z.transaktion, "CAP1");
  assert.equal(eingezogen, 1);
  const mail = mailText(z.nr, de, null, { ...z, zahlart: "PayPal" });
  assert.match(mail, /BEZAHLT über PayPal \(PayPal\)/);
  assert.doesNotMatch(mail, /Zahlungsdaten bzw\. Zahlungslink/);
  assert.match((await abschliessen(env, "x y", de, abruf)).fehler, /Ungültige/);
});

test("Lieferadresse in Feldern und abweichende Rechnungsadresse", async () => {
  const { pruefen, mailText } = await import("../src/bestellung.js");
  const { NACH_SKU } = await import("../src/berater.js");
  const p = [...NACH_SKU.values()].find((x) => !x.varianten.length && !Object.keys(x.optionen || {}).length);
  const basis = { sku: p.sku, menge: 2, name: "Max", firma: "Muster GmbH", email: "max@example.com", zustimmung: true,
    strasse: "Hauptstr. 5", plz: "64319", ort: "Pfungstadt" };
  const b = pruefen(basis);
  assert.ok(!b.fehler, b.fehler);
  assert.equal(b.kunde.adresse, "Hauptstr. 5, 64319 Pfungstadt");
  let t = mailText("BF-1", b, null);
  assert.match(t, /LIEFERADRESSE\nMuster GmbH\nMax\nHauptstr\. 5\n64319 Pfungstadt\nDeutschland/);
  assert.match(t, /RECHNUNGSADRESSE\ngleich Lieferadresse/);
  assert.match(pruefen({ ...basis, plz: "123" }).fehler, /Postleitzahl/);
  assert.match(pruefen({ ...basis, ort: "" }).fehler, /Straße, PLZ und Ort/);
  assert.match(pruefen({ ...basis, rechnung_gleich: false, rechnung: { firma: "X" } }).fehler, /Rechnungsadresse/);
  const r = pruefen({ ...basis, rechnung_gleich: false,
    rechnung: { firma: "Muster Holding", strasse: "Ring 1", plz: "60311", ort: "Frankfurt", land: "Deutschland" } });
  assert.ok(!r.fehler, r.fehler);
  t = mailText("BF-1", r, null);
  assert.match(t, /RECHNUNGSADRESSE\nMuster Holding\nRing 1\n60311 Frankfurt\nDeutschland/);
});

test("Lager: Morgendatei ersetzt, Bestellung zieht ab, Sperre bei zu wenig", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { LagerKern, lagerArtikel, lagerFehler, TS_ARTIKEL } = await import("../src/lagerkern.js");
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q, ...w) => { const st = db.prepare(q); const r = /^\s*SELECT/i.test(q) ? st.all(...w) : (st.run(...w), []); return { toArray: () => r }; } };
  const l = new LagerKern(sql);
  assert.deepEqual(l.abziehen("X", 5), { ok: true, rest: null }); // ohne Datei: unbegrenzt
  l.setzen([{ artikel: "A", menge: 10 }, { artikel: "B", menge: 0 }], "2026-11-12T07:00:00Z", "test");
  assert.deepEqual(l.abziehen("A", 4), { ok: true, rest: 6 });
  assert.deepEqual(l.abziehen("A", 7), { ok: false, rest: 6 });
  assert.deepEqual(l.pruefen("B", 1), { ok: false, rest: 0 });
  l.erzwingen("A", 9);
  assert.equal(l.alle().artikel.A, 0);
  l.zurueck("A", 2);
  assert.equal(l.alle().artikel.A, 2);
  l.setzen([{ artikel: "A", menge: 50 }], "2026-11-13T07:00:00Z", "test");
  assert.deepEqual(l.alle(), { stand: "2026-11-13T07:00:00Z", artikel: { A: 50 } });
  // Nur T&S-Ware hat Bestand
  const ts = KATALOG.find((p) => !p.mindermenge && p.varianten.length);
  assert.ok(TS_ARTIKEL.has(ts.varianten[0].sku));
  assert.equal(lagerArtikel({ produkt: ts, variante: ts.varianten[0] }), ts.varianten[0].sku);
  assert.equal(lagerArtikel({ produkt: KATALOG.find((p) => p.mindermenge), variante: null }), null);
  assert.match(lagerFehler(3, "a@b.de"), /Nur 3 Stück sofort lieferbar.*a@b\.de/);
  assert.match(lagerFehler(0, "a@b.de"), /aktuell nicht verfügbar/);
});

test("Lagerdatei: Excel lesen, Webhook prüfen, nur freigegebener Absender", async () => {
  const fs = await import("node:fs");
  const { xlsxZeilen, csvZeilen, bestandAus } = await import("../src/tabelle.js");
  const { signaturOk, lagerEingang, sha256 } = await import("../src/eingang.js");
  const xlsx = fs.readFileSync(new URL("./daten/lager.xlsx", import.meta.url));
  const z = await xlsxZeilen(xlsx);
  assert.deepEqual(z[1], ["1099-1404-2100", "Einschlagfuß & Co", "37"]);
  const r = bestandAus(z);
  assert.deepEqual(r.spalten, { artikel: "Artikelnummer", bestand: "Lagerbestand" });
  assert.deepEqual(r.liste, [{ artikel: "1099-1404-2100", menge: 37 }, { artikel: "1099-1404-2120", menge: 0 }, { artikel: "9999-FREMD", menge: 5 }]);
  assert.deepEqual(bestandAus(csvZeilen("Art.-Nr.;Verfügbar\n1099-1404-2100;1.234,00\n")).liste, [{ artikel: "1099-1404-2100", menge: 1234 }]);

  // Signatur wie bei Resend/Svix
  const secret = "whsec_" + Buffer.from("geheim-geheim-geheim").toString("base64");
  const roh = JSON.stringify({ type: "email.received", data: { email_id: "m1" } });
  const zeit = String(Math.floor(Date.now() / 1000));
  const crypto = await import("node:crypto");
  const sig = crypto.createHmac("sha256", Buffer.from("geheim-geheim-geheim")).update(`id1.${zeit}.${roh}`).digest("base64");
  const kopf = new Headers({ "svix-id": "id1", "svix-timestamp": zeit, "svix-signature": `v1,${sig}` });
  assert.equal(await signaturOk(secret, kopf, roh), true);
  assert.equal(await signaturOk(secret, kopf, roh + " "), false);

  const env = { RESEND_WEBHOOK_SECRET: secret, RESEND_LESEN_KEY: "k", RESEND_API_KEY: "s", KUNDEN_ABSENDER: "Bein und Fuss <b@example.com>",
    LAGER_ABSENDER_HASH: await sha256("lager@example.com") };
  let gesetzt = null; const mails = [];
  const lager = { setzen: async (l) => { gesetzt = l; } };
  const abruf = (von, auth = { spf: "pass", dkim: "pass" }) => async (url, o) => {
    if (url.endsWith("/emails/receiving/m1")) return { ok: true, json: async () => ({ from: von, headers: { from: `Lager <${von}>` }, authentication: auth }) };
    if (url.endsWith("/attachments")) return { ok: true, json: async () => ({ data: [{ filename: "Bestand.xlsx", download_url: "https://dl/x" }] }) };
    if (url === "https://dl/x") return { ok: true, arrayBuffer: async () => xlsx };
    if (url.endsWith("/emails")) { mails.push(JSON.parse(o.body)); return { ok: true }; }
    throw new Error(url);
  };
  const anfrage = () => new Request("https://w/lager/eingang", { method: "POST", headers: kopf, body: roh });
  // fremder Absender: nichts passiert
  assert.equal((await lagerEingang(anfrage(), env, lager, abruf("fremd@example.com"))).text, "Absender nicht freigegeben");
  assert.equal(gesetzt, null);
  // gefälscht (SPF/DKIM fehlgeschlagen)
  assert.equal((await lagerEingang(anfrage(), env, lager, abruf("Lager@Example.com", { spf: "fail", dkim: "fail" }))).text, "Echtheit nicht bestätigt");
  // echt
  assert.equal((await lagerEingang(anfrage(), env, lager, abruf("Lager@Example.com"))).text, "ok");
  assert.deepEqual(gesetzt, [{ artikel: "1099-1404-2100", menge: 37 }, { artikel: "1099-1404-2120", menge: 0 }]);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ["lager@example.com"]);
  assert.match(mails[0].text, /Übernommen: 2 von \d+ T&S-Artikeln/);
  assert.match(mails[0].text, /nicht verfügbar \(Bestand 0\): 1099-1404-2120/);
});

test("Statistik: Testbestellungen einmalig gelöscht, Besucher bleiben", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { testBestellungenLoeschen } = await import("../src/statistik.js");
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q, ...w) => { const st = db.prepare(q); const r = /^\s*SELECT/i.test(q) ? st.all(...w) : (st.run(...w), []); return { toArray: () => r }; } };
  sql.exec("CREATE TABLE zahlen (tag TEXT, art TEXT, wert TEXT, quelle TEXT, n INTEGER, PRIMARY KEY (tag, art, wert, quelle))");
  const rein = (tag, art, wert, n) => sql.exec("INSERT INTO zahlen VALUES (?, ?, ?, 'sonstige', ?)", tag, art, wert, n);
  rein("2026-11-11", "ereignis", "besuch", 30);
  rein("2026-11-11", "ereignis", "bestellformular", 4);
  rein("2026-11-11", "ereignis", "bestellung", 3);
  rein("2026-11-11", "umsatz", "netto_cent", 12345);
  rein("2026-11-11", "artikel", "X Fuß", 2);
  rein("2026-11-18", "ereignis", "bestellung", 1);
  assert.equal(testBestellungenLoeschen(sql), 3);
  const rest = sql.exec("SELECT tag, art, wert FROM zahlen ORDER BY tag, wert").toArray().map((z) => `${z.tag} ${z.wert}`);
  assert.deepEqual(rest, ["2026-11-11 bestellformular", "2026-11-11 besuch", "2026-11-18 bestellung"]);
  rein("2026-11-12", "ereignis", "bestellung", 1);
  assert.equal(testBestellungenLoeschen(sql), null); // nur einmal
});

test("Statistik: nur die Testbestellung vom 19.11. wird abgezogen", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { testBestellung1911Loeschen } = await import("../src/statistik.js");
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q, ...w) => { const st = db.prepare(q); const r = /^\s*SELECT/i.test(q) ? st.all(...w) : (st.run(...w), []); return { toArray: () => r }; } };
  sql.exec("CREATE TABLE zahlen (tag TEXT, art TEXT, wert TEXT, quelle TEXT, n INTEGER, PRIMARY KEY (tag, art, wert, quelle))");
  const rein = (tag, art, wert, n) => sql.exec("INSERT INTO zahlen VALUES (?, ?, ?, 'sonstige', ?)", tag, art, wert, n);
  rein("2026-11-19", "ereignis", "besuch", 12);
  rein("2026-11-19", "ereignis", "bestellung", 2);
  rein("2026-11-19", "umsatz", "netto_cent", 1140);
  rein("2026-11-19", "artikel", "BF-V-201F27B6 Stellfuß Kunststoff", 4);
  rein("2026-11-19", "artikel", "BF-X Anderer Fuß", 1);
  rein("2026-11-20", "ereignis", "bestellung", 1);
  assert.equal(testBestellung1911Loeschen(sql), 3);
  const rest = Object.fromEntries(sql.exec("SELECT tag, wert, n FROM zahlen").toArray().map((z) => [`${z.tag} ${z.wert}`, z.n]));
  assert.deepEqual(rest, { "2026-11-19 besuch": 12, "2026-11-19 bestellung": 1, "2026-11-19 netto_cent": 1000, "2026-11-19 BF-X Anderer Fuß": 1, "2026-11-20 bestellung": 1 });
  assert.equal(testBestellung1911Loeschen(sql), null);
});

// Privatkunden (Lenn, 30.11.2026): Bruttopreis je Stück × Menge, Versand brutto, MwSt. darin enthalten
test("Privatkunde zahlt Bruttopreise, auf den Cent wie angezeigt", async () => {
  const { bruttoCent, PRIVAT } = await import("../src/preise.js");
  const { betrag } = await import("../src/bezahlen.js");
  assert.equal(bruttoCent(9.25), 1101); // 11,0075 -> 11,01
  assert.equal(bruttoCent(4.99), 594);
  assert.equal(bruttoCent(4.59), 546); // 5,4621 -> 5,46
  const b = { stueck: 9.25, menge: 100, summe: 925, zuschlag: 0, kunde: { land: "Deutschland", kundentyp: "privat" } };
  const g = betrag(b);
  assert.equal(g.ware, 110100);
  assert.equal(g.versand, 594);
  assert.equal(g.gesamt, 110694);
  assert.equal(g.mwst, 110694 - Math.round(110694 / 1.19));
  // Firmen wie bisher: netto + MwSt. auf die Summe
  const f = betrag({ ...b, kunde: { land: "Deutschland", kundentyp: "firma" } });
  assert.equal(f.gesamt, 92500 + 499 + Math.round((92500 + 499) * 0.19));
  // Ohne Schalter keine Privatbestellung
  const p = KATALOG.find((x) => !x.mindermenge && x.varianten.length && !(x.optionen && Object.keys(x.optionen).length));
  const pv = { sku: p.sku, variante: p.varianten[0].sku };
  const haendler = KATALOG.find((x) => x.mindermenge && !x.varianten.length && !x.preis_ab && !x.mindestwert && !(x.optionen && Object.keys(x.optionen).length));
  if (PRIVAT) assert.match(pruefen({ ...KUNDE, sku: haendler.sku, menge: 50, kundentyp: "privat" }).fehler, /nur für Firmen/);
  const r = pruefen({ ...KUNDE, ...pv, menge: 1, kundentyp: "privat" });
  if (PRIVAT) assert.ok(!r.fehler); else assert.match(r.fehler, /Gewerbekunden/);
  if (PRIVAT) assert.match(pruefen({ ...KUNDE, ...pv, menge: 1, kundentyp: "privat", land: "Österreich" }).fehler, /Deutschland/);
});

test("Online-Widerruf: Pflichtfelder, Eingangsbestätigung an Kunde mit Zeit, Kopie an Vertrieb", async () => {
  const { widerrufPruefen, widerrufSenden } = await import("../src/widerruf.js");
  assert.match(widerrufPruefen({ name: "", bestellnummer: "BF-1", email: "a@b.de" }).fehler, /Namen/);
  assert.match(widerrufPruefen({ name: "Max", bestellnummer: "", email: "a@b.de" }).fehler, /Bestellnummer/);
  assert.match(widerrufPruefen({ name: "Max", bestellnummer: "BF-1", email: "x" }).fehler, /E-Mail/);
  const w = widerrufPruefen({ name: "Max", bestellnummer: "bf-20261130-ab12", email: "max@example.com" });
  assert.equal(w.bestellnummer, "BF-20261130-AB12");
  const mails = [];
  const abruf = async (_, o) => { mails.push(JSON.parse(o.body)); return new Response("{}", { status: 200 }); };
  const env = { RESEND_API_KEY: "x", KUNDEN_ABSENDER: "k@x", ABSENDER: "a@x", BESTELL_EMAIL: "sales@x" };
  const zeit = await widerrufSenden(env, w, { abruf, jetzt: new Date("2026-11-30T17:42:07Z") });
  assert.equal(zeit, "30.11.2026, 18:42:07 Uhr");
  assert.equal(mails.length, 2);
  assert.deepEqual(mails[0].to, ["max@example.com"]);
  assert.match(mails[0].text, /18:42:07/);
  assert.match(mails[0].text, /BF-20261130-AB12/);
  assert.deepEqual(mails[1].to, ["sales@x"]);
});

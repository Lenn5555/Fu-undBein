// Bestellung: prüft die Angaben, holt die interne Bezugsquelle und schickt eine Mail an den Vertrieb.
// Die Bezugsquellen (Händler, EK) stecken in src/bezugsquellen.json. Die Datei steht NICHT im Repo:
// Beim Veröffentlichen entsteht sie aus dem GitHub-Secret BEZUGSQUELLEN und landet nur im Worker bei Cloudflare.
import { NACH_SKU } from "./berater.js";
import BEZUGSQUELLEN from "./bezugsquellen.json" with { type: "json" };
import VERSAND from "./versandkosten.json" with { type: "json" };
import { zahlungsZeilen, betrag } from "./bezahlen.js";
import { PRIVAT, brutto } from "./preise.js";
// Text der Widerrufsbelehrung samt Muster-Formular, erzeugt von werkzeuge/build_ki.py aus daten/rechtstexte/widerruf.html
import BELEHRUNG from "./widerrufsbelehrung.json" with { type: "json" };

// Lieferländer aus der Versandtabelle; EU-Ausland nur mit USt-IdNr. (Lieferung ohne deutsche MwSt.)
const LAENDER = new Map([["Deutschland", { eu: true }], ...VERSAND.europa.laender.map((l) => [l.land, l])]);

const ZAHLARTEN = ["Überweisung (Vorkasse)", "Kreditkarte", "PayPal"];

const FELDER = { firma: 120, name: 120, email: 160, telefon: 60, adresse: 400, strasse: 120, zusatz: 120, plz: 10, ort: 80,
  hinweis: 1000, wunsch: 200, land: 60, ust_id: 20, zahlart: 40 };
// Abweichende Rechnungsadresse (nur wenn „gleich Lieferadresse“ abgewählt ist)
const R_FELDER = { firma: 120, name: 120, strasse: 120, zusatz: 120, plz: 10, ort: 80, land: 60 };

function plzOk(plz, land) {
  return land === "Deutschland" ? /^\d{5}$/.test(plz) : /^[0-9A-Za-z][0-9A-Za-z -]{1,9}$/.test(plz);
}
function zeilenAdresse(a) {
  return [a.firma, a.name, a.strasse, a.zusatz, `${a.plz} ${a.ort}`.trim(), a.land].filter(Boolean);
}

function euro(x) {
  return x.toFixed(2).replace(".", ",") + " €";
}

export function pruefen(d) {
  if (!d || typeof d !== "object") return { fehler: "Ungültige Anfrage." };
  if (d.website) return { fehler: "Ungültige Anfrage." }; // verstecktes Feld, füllen nur Bots aus
  const p = NACH_SKU.get(d.sku);
  if (!p) return { fehler: "Unbekanntes Produkt." };
  let variante = null;
  if (p.varianten.length) {
    variante = p.varianten.find((v) => v.sku === d.variante);
    if (!variante) return { fehler: "Bitte eine Ausführung wählen." };
  }
  // Wählbare Merkmale ohne eigenen Preis (z. B. Gewinde): nur Werte aus dem Katalog
  const gewaehlt = {};
  for (const [merkmal, werte] of Object.entries(p.optionen || {})) {
    const wahl = d.optionen && typeof d.optionen === "object" ? d.optionen[merkmal] : undefined;
    if (!werte.includes(wahl)) return { fehler: `Bitte ${merkmal} wählen.` };
    gewaehlt[merkmal] = wahl;
  }
  const menge = Number(d.menge);
  if (!Number.isInteger(menge) || menge < 1 || menge > 100000) return { fehler: "Bitte eine Menge zwischen 1 und 100000 angeben." };
  const k = {};
  for (const [feld, max] of Object.entries(FELDER)) k[feld] = String(d[feld] ?? "").trim().slice(0, max);
  if (!k.name) return { fehler: "Bitte einen Namen angeben." };
  // Privat oder Firma (Lenn, 30.11.2026). Ohne Schalter "privatkunden" verkauft der Shop nur an Firmen wie bisher.
  k.kundentyp = d.kundentyp === "privat" ? "privat" : "firma";
  if (k.kundentyp === "privat") {
    if (!PRIVAT) return { fehler: "Wir verkaufen derzeit nur an Gewerbekunden." };
    // Händlerware ohne Herstellerangaben für Verbraucher (GPSR): nur für Firmen bestellbar
    if (p.mindermenge) return { fehler: "Dieser Artikel ist nur für Firmen bestellbar." };
    if ((d.land ?? "Deutschland") !== "Deutschland") return { fehler: "Als Privatkunde liefern wir derzeit nur innerhalb Deutschlands." };
    k.firma = ""; k.ust_id = "";
  } else if (PRIVAT && d.kundentyp === "firma" && !k.firma) return { fehler: "Bitte den Firmennamen angeben oder „Privatperson“ wählen." };
  // Lieferadresse in einzelnen Feldern; „adresse“ (ein Textfeld) nur noch für alte Seitenstände
  if (k.strasse || k.plz || k.ort) {
    if (!k.strasse || !k.plz || !k.ort) return { fehler: "Bitte Straße, PLZ und Ort der Lieferadresse angeben." };
  } else if (!k.adresse) return { fehler: "Bitte die Lieferadresse angeben." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k.email)) return { fehler: "Bitte eine gültige E-Mail-Adresse angeben." };
  if (!k.land) k.land = "Deutschland";
  const land = LAENDER.get(k.land);
  if (!land) return { fehler: "Bitte ein Lieferland aus der Liste wählen." };
  if (k.plz && !plzOk(k.plz, k.land)) return { fehler: "Bitte eine gültige Postleitzahl der Lieferadresse angeben." };
  if (k.strasse) k.adresse = [k.strasse, k.zusatz, `${k.plz} ${k.ort}`].filter(Boolean).join(", ");
  // Rechnungsadresse: gleich Lieferadresse, außer der Kunde hat eine andere angegeben
  k.rechnung = null;
  if (d.rechnung_gleich === false) {
    const r = {};
    const roh = d.rechnung && typeof d.rechnung === "object" ? d.rechnung : {};
    for (const [feld, max] of Object.entries(R_FELDER)) r[feld] = String(roh[feld] ?? "").trim().slice(0, max);
    if (!r.firma && !r.name) return { fehler: "Bitte Firma oder Name für die Rechnungsadresse angeben." };
    if (!r.strasse || !r.plz || !r.ort || !r.land) return { fehler: "Bitte Straße, PLZ, Ort und Land der Rechnungsadresse angeben." };
    if (!plzOk(r.plz, r.land)) return { fehler: "Bitte eine gültige Postleitzahl der Rechnungsadresse angeben." };
    k.rechnung = r;
  }
  k.ust_id = k.ust_id.replace(/[\s.-]/g, "").toUpperCase();
  if (k.land !== "Deutschland" && land.eu && !/^[A-Z]{2}[0-9A-Z+*]{2,12}$/.test(k.ust_id))
    return { fehler: "Für Lieferungen ins EU-Ausland brauchen wir Ihre USt-IdNr. (z. B. IT12345678901)." };
  if (!k.zahlart) k.zahlart = ZAHLARTEN[0];
  if (!ZAHLARTEN.includes(k.zahlart)) return { fehler: "Bitte eine Zahlungsart wählen." };
  if (d.zustimmung !== true) return { fehler: "Bitte der Datenverarbeitung zustimmen." };
  const stueck = variante ? variante.preis : p.preis;
  const summe = Math.round(stueck * menge * 100) / 100;
  if (p.mindestwert && summe < p.mindestwert)
    return { fehler: `Für diesen Artikel gilt ein Mindestbestellwert von ${k.kundentyp === "privat" ? `${euro(brutto(p.mindestwert))} inkl. MwSt.` : `${euro(p.mindestwert)} netto`}, also ab ${Math.ceil(p.mindestwert / stueck)} Stück.` };
  return { produkt: p, variante, gewaehlt, menge, kunde: k, stueck, summe, zuschlag: mindermenge(p, summe) };
}

// Mindermengenzuschlag für Händlerware unter dem Mindestwarenwert (Lenn, 10.11.2026)
export function mindermenge(p, summe) {
  const s = p.mindermenge && VERSAND.mindermenge ? VERSAND.mindermenge.stufen.find((x) => summe < x.unter) : null;
  return s ? s.zuschlag : 0;
}

export function bestellnummer(jetzt = new Date()) {
  const tag = jetzt.toISOString().slice(0, 10).replaceAll("-", "");
  return `BF-${tag}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

// zahlung: nur bei Sofortbezahlung über PayPal (siehe bezahlen.js)
export function mailText(nr, b, quelle, zahlung = null) {
  const { produkt: p, variante: v, gewaehlt = {}, menge, kunde: k, stueck, summe } = b;
  const wahl = Object.entries(gewaehlt).map(([m, w]) => `${m} ${w}`).join(", ");
  // Eindeutige Kennung der bestellten Ausführung, auch für die Preisüberwachung
  const kennung = v ? v.sku : [p.sku, ...Object.entries(gewaehlt).map(([m, w]) => `${m}=${w}`)].join("|");
  const zeilen = [
    `Neue Bestellung über den KI-Berater auf beinundfuß.de`,
    `Bestellnummer: ${nr}`,
    ``,
    `PRODUKT`,
    `${p.name}${p.marke ? ` (${p.marke})` : ""}`,
    `Artikelnummer Shop: ${p.sku}`,
    `BESTELLTE AUSFÜHRUNG: ${v ? `${v.ausfuehrung} (Artikelnummer ${v.sku})` : wahl || "Serie wie angezeigt, keine Auswahl nötig"}`,
    ...(k.wunsch ? [`Wunsch des Kunden zur Ausführung: ${k.wunsch}`] : []),
    `Kennung: ${kennung}`,
    `Menge: ${menge}`,
    ...(k.kundentyp === "privat" ? [`Stückpreis brutto (so im Shop angezeigt): ${euro(brutto(stueck))}`] : []),
    `Stückpreis netto: ${euro(stueck)}${p.preis_ab ? " (ab-Preis, günstigste Ausführung der Serie: Ausführung mit dem Kunden klären)" : ""}`,
    `Summe netto: ${euro(summe)} zzgl. MwSt. und Versand`,
    ...(k.kundentyp === "privat" ? [`Gesamtbetrag Privatkunde: ${euro(betrag(b).gesamt / 100)} brutto inkl. Versand (aus Bruttopreisen gerechnet, so zahlt der Kunde)`] : []),
    ...(b.zuschlag ? [`Mindermengenzuschlag: ${euro(b.zuschlag)} netto (Warenwert unter ${euro(VERSAND.mindermenge.stufen.find((x) => b.summe < x.unter).unter)})`] : []),
    `Versand: ${k.land === "Deutschland" ? `pauschal ${euro(VERSAND.deutschland.pauschal)} netto` : "nach GLS-Tarif je Paketgewicht (siehe Versandkosten)"}`,
    ``,
    `KUNDE`,
    ...(k.kundentyp === "privat" ? [`PRIVATKUNDE (Verbraucher): 14 Tage Widerrufsrecht ab Erhalt der Ware. Rechnung mit ausgewiesener MwSt.`] : []),
    `Firma: ${k.firma || "-"}`,
    `Name: ${k.name}`,
    `E-Mail: ${k.email}`,
    `Telefon: ${k.telefon || "-"}`,
    `USt-IdNr.: ${k.ust_id || "-"}`,
    `Hinweis: ${k.hinweis || "-"}`,
    ``,
    `LIEFERADRESSE`,
    ...(k.strasse ? zeilenAdresse({ firma: k.firma, name: k.name, strasse: k.strasse, zusatz: k.zusatz, plz: k.plz, ort: k.ort, land: k.land })
      : [k.adresse, k.land]),
    ``,
    `RECHNUNGSADRESSE`,
    ...(k.rechnung ? zeilenAdresse(k.rechnung) : [`gleich Lieferadresse`]),
    ``,
    ...(zahlung ? zahlungsZeilen(zahlung) : (k.zahlart.startsWith("Überweisung")
      ? [`ZAHLUNG: Vorkasse per Überweisung. Der Kunde hat nach der Bestellung unsere Bankverbindung mit Verwendungszweck ${nr} gesehen` +
         (k.land === "Deutschland" ? `, Betrag ${euro(betrag(b).gesamt / 100)} brutto${k.kundentyp === "privat" ? " (Privatkunde, Bruttopreise)" : ""}.` : `, Betrag folgt mit der Auftragsbestätigung (Ausland).`) +
         ` Erst nach Zahlungseingang versenden.`]
      : [`ZAHLUNG: Vorkasse per ${k.zahlart}. Zahlungslink mit der Auftragsbestätigung schicken, erst nach Zahlungseingang versenden.`])),
    ``,
    ...(k.land === "Deutschland" ? [] : [
      `AUSLANDSBESTELLUNG: ${LAENDER.get(k.land)?.eu ? "EU, ohne deutsche MwSt. (Reverse Charge). USt-IdNr. vor der Auftragsbestätigung im EU-System VIES prüfen, Lieferung in die Zusammenfassende Meldung." : "Nicht-EU: Zoll und Ausfuhrpapiere klären, Versand mit dem Kunden absprechen."}`,
      ``,
    ]),
    `INTERN: HIER BESTELLEN (nicht an den Kunden weitergeben)`,
  ];
  if (!quelle) {
    zeilen.push(`Keine Bezugsquelle hinterlegt. Bitte in bezugsquellen.xlsx nachsehen.`);
  } else {
    zeilen.push(`Bezugsquelle: ${quelle.bezugsquelle || "-"}`);
    if (quelle.hersteller) zeilen.push(`Hersteller / Artikel: ${quelle.hersteller}${quelle.artikel ? `, ${quelle.artikel}` : ""}`);
    if (quelle.bestell_url) zeilen.push(`Bestell-Link: ${quelle.bestell_url}`);
    if (quelle.ek_netto != null) {
      zeilen.push(`EK netto laut Recherche: ${euro(quelle.ek_netto)} pro Stück${quelle.preis_bezug ? ` (${quelle.preis_bezug})` : ""}`);
      zeilen.push(`EK gesamt: ${euro(quelle.ek_netto * menge)}, Aufschlag gesamt: ${euro(summe - quelle.ek_netto * menge)}`);
    }
    if (quelle.notiz) zeilen.push(`Notiz: ${quelle.notiz}`);
  }
  zeilen.push(``, `Antworten Sie direkt auf diese Mail, um den Kunden zu erreichen.`);
  return zeilen.join("\n");
}

// Manche Mail-Apps zeigen reine Textmails leer an, deshalb geht der gleiche Text auch als HTML mit.
// Einfaches HTML mit <br> statt CSS-Umbrüchen, weil Outlook am Computer kaum CSS kennt.
export function mailHtml(text) {
  const sicher = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')
    .replace(/\n/g, "<br>\n");
  return `<!DOCTYPE html><html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head>` +
    `<body style="background:#ffffff;color:#000000"><p style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:20px;color:#000000">${sicher}</p></body></html>`;
}

// Bei Ausführungen mit eigenem Händlerartikel (feste Preise je Ausführung) gilt deren Artikel und EK
export function bezugsquelle(sku, varianteSku = null) {
  const q = BEZUGSQUELLEN[sku];
  if (!q) return null;
  const { varianten, ...rest } = q;
  const v = varianteSku && varianten ? varianten[varianteSku] : null;
  return v ? { ...rest, ...v } : rest;
}

export async function senden(env, nr, b, text, abruf = fetch, bezahlt = false) {
  const r = await abruf(env.RESEND_URL || "https://api.resend.com/emails", { // RESEND_URL nur für lokale Tests
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.ABSENDER,
      to: [env.BESTELL_EMAIL],
      reply_to: b.kunde.email,
      // Nur einfache Zeichen im Betreff: Outlook am Computer meldet sonst "Dateiname ungültig" und zeigt die Mail leer
      subject: `Bestellung ${nr}${bezahlt ? " (bezahlt)" : ""}`,
      text,
      html: mailHtml(text),
    }),
  });
  if (!r.ok) throw new Error(`Mailversand fehlgeschlagen: ${r.status} ${await r.text()}`);
}

// Mail an den Kunden (Lenn, 11.11.2026): bei Sofortbezahlen die Auftragsbestätigung (AGB § 2 Abs. 3: Annahme mit der Zahlung),
// sonst eine Eingangsbestätigung; Bankdaten nur bei Überweisung. Ohne Bezugsquelle, Hersteller und Artikelnummern.
// Verbindlich wird die Bestellung erst mit der Auftragsbestätigung des Innendienstes.
// Absender: "Bein und Fuss <bestellung@beinundfuss.de>", geht nur, wenn beinundfuss.de bei Resend bestätigt ist.
export function kundenText(nr, b, env, zahlung = null) {
  const { produkt: p, variante: v, gewaehlt = {}, menge, kunde: k, stueck, summe } = b;
  const wahl = v ? v.ausfuehrung : Object.entries(gewaehlt).map(([m, w]) => `${m} ${w}`).join(", ");
  const de = k.land === "Deutschland";
  const s = betrag(b);
  const iban = env.BANK_IBAN, inhaber = env.BANK_INHABER;
  const zeilen = [
    `Guten Tag ${k.name},`,
    ``,
    ...(zahlung
      ? [`vielen Dank für Ihren Auftrag. Ihre Zahlung über ${euro(s.gesamt / 100)} per ${k.zahlart} ist eingegangen.`,
         `Hiermit bestätigen wir Ihren Auftrag.`]
      : [`vielen Dank für Ihre Bestellung. Sie ist bei uns eingegangen.`]),
    ``,
    `Bestellnummer: ${nr}`,
    ``,
    zahlung ? `AUFTRAGSBESTÄTIGUNG` : `IHRE BESTELLUNG`,
    p.name,
    ...(wahl ? [`Ausführung: ${wahl}`] : []),
    ...(k.wunsch ? [`Ihr Wunsch zur Ausführung: ${k.wunsch}`] : []),
    `Menge: ${menge}`,
    ...(s.brutto ? [
      `Stückpreis: ${euro(brutto(stueck))}`,
      `Warenwert: ${euro(s.ware / 100)}`,
      ...(s.zuschlag ? [`Mindermengenzuschlag: ${euro(s.zuschlag / 100)}`] : []),
      `Versand: ${euro(s.versand / 100)}`,
      `Gesamtbetrag: ${euro(s.gesamt / 100)}`,
      `Darin enthalten 19 % MwSt.: ${euro(s.mwst / 100)}`,
    ] : [
    `Stückpreis netto: ${euro(stueck)}`,
    `Warenwert netto: ${euro(summe)}`,
    ...(b.zuschlag ? [`Mindermengenzuschlag netto: ${euro(b.zuschlag)}`] : []),
    ...(de
      ? [`Versand netto: ${euro(s.versand / 100)}`, `MwSt. 19 %: ${euro(s.mwst / 100)}`, `Gesamtbetrag: ${euro(s.gesamt / 100)}`]
      : [`Versand: nach Paketgewicht, den Betrag nennen wir Ihnen mit der Auftragsbestätigung.`]),
    ]),
    ``,
    `LIEFERADRESSE`,
    ...(k.strasse ? zeilenAdresse({ firma: k.firma, name: k.name, strasse: k.strasse, zusatz: k.zusatz, plz: k.plz, ort: k.ort, land: k.land })
      : [k.adresse, k.land]),
    ``,
    `RECHNUNGSADRESSE`,
    ...(k.rechnung ? zeilenAdresse(k.rechnung) : [`gleich Lieferadresse`]),
    ``,
    `ZAHLUNG`,
  ];
  if (zahlung) {
    zeilen.push(`Bezahlt per ${k.zahlart}: ${euro(s.gesamt / 100)}.`);
  } else if (k.zahlart.startsWith("Überweisung") && iban) {
    zeilen.push(
      `Bitte überweisen Sie ${de ? euro(s.gesamt / 100) : "den Betrag aus der Auftragsbestätigung"} auf dieses Konto:`,
      `Empfänger: ${inhaber}`,
      `IBAN: ${iban}`,
      `Verwendungszweck: ${nr}`,
      `Bitte geben Sie die Bestellnummer als Verwendungszweck an, damit wir Ihre Zahlung zuordnen können.`,
    );
  } else {
    zeilen.push(`Vorkasse per ${k.zahlart}. Den Zahlungslink schicken wir Ihnen mit der Auftragsbestätigung.`);
  }
  zeilen.push(
    ``,
    zahlung
      ? `Wir versenden so schnell wie möglich.`
      : `Dies ist eine automatische Eingangsbestätigung. Verbindlich wird Ihre Bestellung mit unserer Auftragsbestätigung, die wir Ihnen gesondert schicken. Wir versenden nach Zahlungseingang.`,
    ...(k.kundentyp === "privat" ? [``, WIDERRUF_HINWEIS] : []),
    ``,
    `Fragen? Antworten Sie einfach auf diese Mail.`,
    ``,
    `Mit freundlichen Grüßen`,
    `Bein und Fuss`,
    `T&S Systemtechnik GmbH, Pfungstadt`,
    `www.beinundfuss.de`,
  );
  return zeilen.join("\n");
}

// Verbraucher: Hinweis auf das Widerrufsrecht mit Link auf die Widerrufsbelehrung (Text vom Rechts-Thread)
const WIDERRUF_HINWEIS = "Als Verbraucher haben Sie ein 14-tägiges Widerrufsrecht. Online widerrufen: https://beinundfuss.de/vertrag-widerrufen/" +
  (BELEHRUNG.text ? `\n\nWIDERRUFSBELEHRUNG UND MUSTER-WIDERRUFSFORMULAR\n\n${BELEHRUNG.text}` : "\nWiderrufsbelehrung: https://beinundfuss.de/widerruf/");

// HTML-Fassung der Kundenmail (Lenn, 20.11.2026: "hübsch machen"). Nur Tabellen und Inline-Styles, damit Outlook sie sauber zeigt;
// keine Bilder (Outlook blockiert sie oft), Farben wie im Shop (dunkel #111827, gelb #fece14). Inhalt wie kundenText.
const H = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SCHRIFT = "font-family:Arial,Helvetica,sans-serif;";
export function kundenHtml(nr, b, env, zahlung = null) {
  const { produkt: p, variante: v, gewaehlt = {}, menge, kunde: k, stueck, summe } = b;
  const wahl = v ? v.ausfuehrung : Object.entries(gewaehlt).map(([m, w]) => `${m} ${w}`).join(", ");
  const de = k.land === "Deutschland";
  const s = betrag(b);
  const zeile = (l, w, fett = false) =>
    `<tr><td style="${SCHRIFT}font-size:14px;color:#4b5563;padding:6px 0;border-bottom:1px solid #e5e7eb">${H(l)}</td>` +
    `<td align="right" style="${SCHRIFT}font-size:14px;color:#111827;padding:6px 0;border-bottom:1px solid #e5e7eb;white-space:nowrap${fett ? ";font-weight:bold" : ""}">${H(w)}</td></tr>`;
  const ueberschrift = (t) => `<p style="${SCHRIFT}font-size:12px;font-weight:bold;letter-spacing:1px;color:#4b5563;margin:28px 0 8px">${H(t)}</p>`;
  const absatz = (t, extra = "") => `<p style="${SCHRIFT}font-size:15px;line-height:22px;color:#111827;margin:0 0 12px${extra}">${t}</p>`;
  const adresse = (zeilen) => absatz(zeilen.map(H).join("<br>"));

  const preise = s.brutto ? [
    zeile("Menge", `${menge} Stück`),
    zeile("Stückpreis", euro(brutto(stueck))),
    zeile("Warenwert", euro(s.ware / 100)),
    ...(s.zuschlag ? [zeile("Mindermengenzuschlag", euro(s.zuschlag / 100))] : []),
    zeile("Versand", euro(s.versand / 100)),
    zeile("Gesamtbetrag", euro(s.gesamt / 100), true),
    zeile("Darin enthalten 19 % MwSt.", euro(s.mwst / 100)),
  ].join("") : [
    zeile("Menge", `${menge} Stück`),
    zeile("Stückpreis netto", euro(stueck)),
    zeile("Warenwert netto", euro(summe)),
    ...(b.zuschlag ? [zeile("Mindermengenzuschlag netto", euro(b.zuschlag))] : []),
    ...(de
      ? [zeile("Versand netto", euro(s.versand / 100)), zeile("MwSt. 19 %", euro(s.mwst / 100)), zeile("Gesamtbetrag", euro(s.gesamt / 100), true)]
      : [zeile("Versand", "nach Paketgewicht, folgt mit der Auftragsbestätigung")]),
  ].join("");

  let zahlteil;
  if (zahlung) {
    zahlteil = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#dcfce7;border-radius:6px"><tr><td style="${SCHRIFT}font-size:15px;color:#14532d;padding:14px 16px">` +
      `<b>Bezahlt</b> per ${H(k.zahlart)}: ${H(euro(s.gesamt / 100))}</td></tr></table>`;
  } else if (k.zahlart.startsWith("Überweisung") && env.BANK_IBAN) {
    const bz = (l, w) => `<tr><td style="${SCHRIFT}font-size:13px;color:#4b5563;padding:4px 16px 0">${H(l)}</td></tr>` +
      `<tr><td style="${SCHRIFT}font-size:16px;font-weight:bold;color:#111827;padding:0 16px 6px;white-space:nowrap">${H(w)}</td></tr>`;
    zahlteil = absatz(`Bitte überweisen Sie ${de ? `<b>${H(euro(s.gesamt / 100))}</b>` : "den Betrag aus der Auftragsbestätigung"} auf dieses Konto:`) +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff7d1;border-left:4px solid #fece14;border-radius:6px">` +
      `<tr><td style="height:8px;line-height:8px">&nbsp;</td></tr>` +
      bz("Empfänger", env.BANK_INHABER) + bz("IBAN", env.BANK_IBAN) + bz("Verwendungszweck", nr) +
      `<tr><td style="height:8px;line-height:8px">&nbsp;</td></tr></table>` +
      absatz("Bitte geben Sie die Bestellnummer als Verwendungszweck an, damit wir Ihre Zahlung zuordnen können.", ";margin-top:12px;font-size:13px;color:#4b5563");
  } else {
    zahlteil = absatz(`Vorkasse per ${H(k.zahlart)}. Den Zahlungslink schicken wir Ihnen mit der Auftragsbestätigung.`);
  }

  const einleitung = zahlung
    ? `vielen Dank für Ihren Auftrag. Ihre Zahlung über ${H(euro(s.gesamt / 100))} per ${H(k.zahlart)} ist eingegangen. Hiermit bestätigen wir Ihren Auftrag.`
    : "vielen Dank für Ihre Bestellung. Sie ist bei uns eingegangen.";
  const schluss = zahlung
    ? "Wir versenden so schnell wie möglich."
    : "Dies ist eine automatische Eingangsbestätigung. Verbindlich wird Ihre Bestellung mit unserer Auftragsbestätigung, die wir Ihnen gesondert schicken. Wir versenden nach Zahlungseingang.";

  return `<!DOCTYPE html><html lang="de"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${H(zahlung ? "Auftragsbestätigung" : "Ihre Bestellung")} ${H(nr)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f3f4f6">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:8px;overflow:hidden">` +
    // Kopf
    `<tr><td style="background:#111827;padding:22px 28px"><span style="${SCHRIFT}font-size:22px;font-weight:bold;color:#ffffff">Bein und </span><span style="${SCHRIFT}font-size:22px;font-weight:bold;color:#fece14">Fuss</span>` +
    `<br><span style="${SCHRIFT}font-size:13px;color:#d1d5db">Stellfüße und Einschlagfüße</span></td></tr>` +
    `<tr><td style="background:#fece14;height:4px;line-height:4px;font-size:0">&nbsp;</td></tr>` +
    // Inhalt
    `<tr><td style="padding:28px">` +
    `<p style="${SCHRIFT}font-size:22px;font-weight:bold;color:#111827;margin:0 0 4px">${zahlung ? "Auftragsbestätigung" : "Ihre Bestellung ist eingegangen"}</p>` +
    `<p style="${SCHRIFT}font-size:14px;color:#4b5563;margin:0 0 22px">Bestellnummer <b style="color:#111827">${H(nr)}</b></p>` +
    absatz(`Guten Tag ${H(k.name)},`) + absatz(einleitung) +
    ueberschrift(zahlung ? "AUFTRAG" : "IHRE BESTELLUNG") +
    `<p style="${SCHRIFT}font-size:16px;font-weight:bold;color:#111827;margin:0 0 2px">${H(p.name)}</p>` +
    (wahl ? `<p style="${SCHRIFT}font-size:14px;color:#4b5563;margin:0 0 2px">Ausführung: ${H(wahl)}</p>` : "") +
    (k.wunsch ? `<p style="${SCHRIFT}font-size:14px;color:#4b5563;margin:0 0 2px">Ihr Wunsch zur Ausführung: ${H(k.wunsch)}</p>` : "") +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px">${preise}</table>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>` +
    `<td valign="top" width="50%" style="padding-right:10px">${ueberschrift("LIEFERADRESSE")}${adresse(k.strasse ? zeilenAdresse({ firma: k.firma, name: k.name, strasse: k.strasse, zusatz: k.zusatz, plz: k.plz, ort: k.ort, land: k.land }) : [k.adresse, k.land])}</td>` +
    `<td valign="top" width="50%" style="padding-left:10px">${ueberschrift("RECHNUNGSADRESSE")}${adresse(k.rechnung ? zeilenAdresse(k.rechnung) : ["gleich Lieferadresse"])}</td>` +
    `</tr></table>` +
    ueberschrift("ZAHLUNG") + zahlteil +
    `<div style="height:16px;line-height:16px">&nbsp;</div>` +
    absatz(H(schluss), ";font-size:14px;color:#4b5563") +
    (k.kundentyp === "privat" ? absatz('Als Verbraucher haben Sie ein 14-tägiges Widerrufsrecht. <a href="https://beinundfuss.de/vertrag-widerrufen/" style="color:#111827">Vertrag online widerrufen</a>', ";font-size:14px;color:#4b5563") +
      (BELEHRUNG.text ? ueberschrift("WIDERRUFSBELEHRUNG UND MUSTER-WIDERRUFSFORMULAR") +
        BELEHRUNG.text.split(/\n{2,}/).map((t) => absatz(H(t).replace(/\n/g, "<br>"), ";font-size:13px;line-height:19px;color:#374151")).join("") : "") : "") +
    absatz("Fragen? Antworten Sie einfach auf diese Mail.") +
    absatz("Mit freundlichen Grüßen<br><b>Bein und Fuss</b>", ";margin-top:20px") +
    `</td></tr>` +
    // Fuß
    `<tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 28px"><p style="${SCHRIFT}font-size:12px;line-height:18px;color:#6b7280;margin:0">` +
    `Bein und Fuss · T&amp;S Systemtechnik GmbH, Pfungstadt<br><a href="https://www.beinundfuss.de" style="color:#111827">www.beinundfuss.de</a></p></td></tr>` +
    `</table></td></tr></table></body></html>`;
}

// Schickt die Eingangsbestätigung, nur wenn KUNDENMAIL = "an". Fehler stoppen die Bestellung nicht.
export async function kundeBenachrichtigen(env, nr, b, zahlung = null, abruf = fetch) {
  if (env.KUNDENMAIL !== "an" || !env.KUNDEN_ABSENDER) {
    console.log(`Kundenmail ${nr}: ausgeschaltet`);
    return false;
  }
  try {
    const text = kundenText(nr, b, env, zahlung);
    const r = await abruf(env.RESEND_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.KUNDEN_ABSENDER,
        to: [b.kunde.email],
        reply_to: env.BESTELL_EMAIL,
        // Kein ":" und kein "ß" im Betreff (Outlook, siehe senden)
        subject: zahlung ? `Auftragsbestätigung ${nr} Bein und Fuss` : `Ihre Bestellung ${nr} bei Bein und Fuss`,
        text,
        html: kundenHtml(nr, b, env, zahlung),
      }),
    });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    console.log(`Kundenmail ${nr}: an Resend übergeben`);
    return true;
  } catch (err) {
    console.error(`Eingangsbestätigung ${nr} an den Kunden fehlgeschlagen:`, err.message);
    return false;
  }
}

// Online-Widerruf für Verbraucher nach § 356a BGB (Pflicht seit 19.06.2026; Rechts-Thread, 30.11.2026).
// Seite /vertrag-widerrufen/: Schritt 1 Name, Bestellnummer, E-Mail (Grund freiwillig), Schritt 2 „Widerruf bestätigen“.
// Erst Schritt 2 ruft POST /widerruf auf. Der Kunde bekommt sofort eine Eingangsbestätigung mit Inhalt, Datum und
// Uhrzeit des Eingangs; der Vertrieb (BESTELL_EMAIL) eine Kopie. Ohne Login, ohne Prüfung gegen Bestellungen.

const FELDER = { name: 120, bestellnummer: 40, email: 160, grund: 1000 };

export function widerrufPruefen(d) {
  if (!d || typeof d !== "object" || d.website) return { fehler: "Ungültige Anfrage." };
  const w = {};
  for (const [feld, max] of Object.entries(FELDER)) w[feld] = String(d[feld] ?? "").trim().slice(0, max);
  if (!w.name) return { fehler: "Bitte Ihren Namen angeben." };
  if (!w.bestellnummer) return { fehler: "Bitte die Bestellnummer angeben (z. B. BF-20261130-AB12)." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(w.email)) return { fehler: "Bitte eine gültige E-Mail-Adresse angeben." };
  w.bestellnummer = w.bestellnummer.toUpperCase();
  return w;
}

// Eingangszeit in deutscher Zeit, z. B. „30.11.2026, 18:42:07 Uhr“
export function eingangszeit(jetzt = new Date()) {
  return new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(jetzt) + " Uhr";
}

export function widerrufText(w, zeit) {
  return [
    `Guten Tag ${w.name},`,
    ``,
    `wir bestätigen den Eingang Ihres Widerrufs.`,
    ``,
    `EINGANG DES WIDERRUFS`,
    `Datum und Uhrzeit: ${zeit}`,
    ``,
    `INHALT IHRES WIDERRUFS`,
    `Hiermit widerrufe ich den Vertrag zur Bestellung ${w.bestellnummer}.`,
    `Name: ${w.name}`,
    `E-Mail: ${w.email}`,
    `Bestellnummer: ${w.bestellnummer}`,
    `Grund (freiwillig): ${w.grund || "-"}`,
    ``,
    `WIE ES WEITERGEHT`,
    `Bitte senden Sie die Ware innerhalb von 14 Tagen an:`,
    `T&S Systemtechnik GmbH, Am Hintergraben 26, 64319 Pfungstadt`,
    `Die unmittelbaren Kosten der Rücksendung tragen Sie. Wir erstatten Ihre Zahlung einschließlich der Versandkosten`,
    `der Standardlieferung spätestens 14 Tage nach Eingang des Widerrufs, sobald die Ware zurück ist oder Sie die Rücksendung nachweisen.`,
    ``,
    `Fragen? Antworten Sie einfach auf diese Mail.`,
    ``,
    `Mit freundlichen Grüßen`,
    `Bein und Fuss`,
    `T&S Systemtechnik GmbH, Pfungstadt`,
    `www.beinundfuss.de`,
  ].join("\n");
}

async function mail(env, abruf, inhalt) {
  const r = await abruf(env.RESEND_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(inhalt),
  });
  if (!r.ok) throw new Error(`Mailversand fehlgeschlagen: ${r.status} ${await r.text()}`);
}

export async function widerrufSenden(env, w, { abruf = fetch, jetzt = new Date(), mailHtml } = {}) {
  const zeit = eingangszeit(jetzt);
  const text = widerrufText(w, zeit);
  // Kein ":" und kein "ß" im Betreff (Outlook am Computer)
  const betreff = `Widerruf ${w.bestellnummer} eingegangen`;
  await mail(env, abruf, {
    from: env.KUNDEN_ABSENDER || env.ABSENDER, to: [w.email], reply_to: env.BESTELL_EMAIL,
    subject: betreff, text, ...(mailHtml ? { html: mailHtml(text) } : {}),
  });
  const intern = [`WIDERRUF über das Online-Formular (Verbraucher, § 356a BGB)`, `Eingang: ${zeit}`,
    `Der Kunde hat die Eingangsbestätigung unten per Mail bekommen. Bitte Bestellung ${w.bestellnummer} prüfen,`,
    `Rücksendung abwarten und spätestens 14 Tage nach Eingang erstatten (auch Versand der Standardlieferung).`, ``, `---`, ``, text].join("\n");
  await mail(env, abruf, {
    from: env.ABSENDER, to: [env.BESTELL_EMAIL], reply_to: w.email,
    subject: `Widerruf ${w.bestellnummer}`, text: intern, ...(mailHtml ? { html: mailHtml(intern) } : {}),
  });
  return zeit;
}

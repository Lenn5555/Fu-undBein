// Privatkunden (Lenn, 30.11.2026): Schalter "privatkunden" in daten/site.json. Ist er an, verkauft der Shop auch an
// Verbraucher; Preise erscheinen dann brutto (inkl. 19 % MwSt.). Intern bleiben alle Preise netto (Katalog, Bezugsquellen).
import SITE from "../../../daten/site.json" with { type: "json" };

export const PRIVAT = SITE.privatkunden === true;
export const MWST = 0.19;

// Bruttopreis in Cent aus einem Nettopreis in Euro, kaufmännisch gerundet. Nur ganze Zahlen, damit Seite,
// Berater, Bestellformular und Mail auf den Cent gleich rechnen (gleiche Formel in werkzeuge/build_ki.py und ki.js).
export function bruttoCent(netto) {
  return Math.floor((Math.round(netto * 100) * 119 + 50) / 100);
}
export const brutto = (netto) => bruttoCent(netto) / 100;

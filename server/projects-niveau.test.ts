// Un LCP relevé chaque jour est un niveau : la période affiche le dernier relevé, jamais la somme des jours.
import { test } from "node:test";
import assert from "node:assert/strict";
import { indicatorView, record, saveIndicator, saveProject } from "./projects.ts";

test("niveau : un LCP « par jour » s'affiche au dernier relevé, pas en somme", () => {
  const p = saveProject(null, { name: "Niveau", sites: [] })!;
  const lcp = saveIndicator(null, p.id, { label: "LCP", mode: "daily", source: "pagespeed", config: { url: "https://exemple.fr/aides", metric: "lcp", strategy: "mobile" } })!;
  for (const [day, value] of [["2026-11-15", 2.45], ["2026-11-16", 2.44], ["2026-11-17", 2.46], ["2026-11-18", 2.59]] as const) record(lcp.id, day, value);
  const v = indicatorView(lcp, { from: "2026-11-17", to: "2026-11-18" });
  assert.equal(v.value, 2.59, "dernière mesure de la période");
  assert.equal(v.previous, 2.44, "dernière mesure de la période précédente");
});

test("niveau : un CLS nul reste nul et ne cache plus une valeur fausse", () => {
  const p = saveProject(null, { name: "CLS", sites: [] })!;
  const cls = saveIndicator(null, p.id, { label: "CLS", mode: "daily", source: "pagespeed", config: { url: "https://exemple.fr/fonds", metric: "cls", strategy: "mobile" } })!;
  for (const day of ["2026-11-16", "2026-11-17", "2026-11-18"]) record(cls.id, day, 0);
  assert.equal(indicatorView(cls, { from: "2026-11-16", to: "2026-11-18" }).value, 0);
});

test("compteur : un chiffre journalier saisi à la main reste une somme", () => {
  const p = saveProject(null, { name: "Compteur", sites: [] })!;
  const ins = saveIndicator(null, p.id, { label: "Inscriptions", mode: "daily", source: "manual", config: {} })!;
  record(ins.id, "2026-11-16", 3); record(ins.id, "2026-11-17", 4); record(ins.id, "2026-11-18", 5);
  assert.equal(indicatorView(ins, { from: "2026-11-16", to: "2026-11-18" }).value, 12);
});

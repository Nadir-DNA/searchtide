import { createHash, randomBytes } from "node:crypto";
import { db, type Site, localDay } from "./db.ts";
import { migrate } from "./migrations.ts";

// Mesure d'audience exemptée de consentement (17/11) : étiquette la provenance de chaque ligne.
// 'consent' = pixel historique chargé après accord ; 'exempt' = mesure sans cookie, chargée pour tous.
export const MEASURE_MIGRATION = `ALTER TABLE events ADD COLUMN measure TEXT NOT NULL DEFAULT 'consent';
CREATE INDEX IF NOT EXISTS events_measure ON events(site_id, day, measure);`;
migrate("2026-11-17-mesure-etiquetee", MEASURE_MIGRATION);
// Visites internes et de test : elles ne sont JAMAIS écrites dans events. Elles restent tracées ici,
// avec leur motif, pour audit ; aucune lecture de trafic ni règle d'alerte ne les voit.
export const EXCLUDED_MIGRATION = `CREATE TABLE IF NOT EXISTS excluded_hits (
  id INTEGER PRIMARY KEY,
  site_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  day TEXT NOT NULL,
  path TEXT,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS excluded_site_day ON excluded_hits(site_id, day);`;
migrate("2026-11-17-visites-exclues", EXCLUDED_MIGRATION);



// 1.1 / A1 : dernière visite acceptée, pour dire dans Installation si le script fonctionne.
export const LAST_HIT_MIGRATION = `ALTER TABLE sites ADD COLUMN last_hit INTEGER;
UPDATE sites SET last_hit = (SELECT MAX(ts) FROM events WHERE events.site_id = sites.id);`;
migrate("2026-11-10-derniere-visite", LAST_HIT_MIGRATION);

// Remplissage pour les bases déjà migrées sans la valeur initiale, et index du MAX(ts) par site.
export const LAST_HIT_FILL_MIGRATION = `UPDATE sites SET last_hit = (SELECT MAX(ts) FROM events WHERE events.site_id = sites.id)
  WHERE last_hit IS NULL OR last_hit < COALESCE((SELECT MAX(ts) FROM events WHERE events.site_id = sites.id), 0);
CREATE INDEX IF NOT EXISTS events_site_ts ON events(site_id, ts);`;
migrate("2026-11-11-derniere-visite-remplissage", LAST_HIT_FILL_MIGRATION);
// Visite de test du 17/11 sur fund-road.com (1 visiteur, 2 pages : / et /cgv, Firefox, FR) : déplacée hors
// du trafic réel, et dernière visite réelle recalculée pour que l'alerte « aucune visite » reparte de 14/11.
export const EXCLUDE_TEST_17_MIGRATION = `INSERT INTO excluded_hits (site_id, ts, day, path, reason)
  SELECT site_id, ts, day, path, 'visite de test du 17/11'
  FROM events WHERE day = '2026-11-17' AND type = 'pageview' AND browser = 'Firefox' AND country = 'FR'
    AND path IN ('/', '/cgv') AND site_id = (SELECT id FROM sites WHERE domain = 'fund-road.com');
DELETE FROM events WHERE day = '2026-11-17' AND type = 'pageview' AND browser = 'Firefox' AND country = 'FR'
  AND path IN ('/', '/cgv') AND site_id = (SELECT id FROM sites WHERE domain = 'fund-road.com');
UPDATE sites SET last_hit = (SELECT MAX(ts) FROM events WHERE events.site_id = sites.id AND type = 'pageview')
  WHERE domain = 'fund-road.com';`;
migrate("2026-11-17-visite-test-exclue", EXCLUDE_TEST_17_MIGRATION);

const LAST_HIT_EVERY = 30_000;              // une écriture au plus toutes les 30 s par site
const lastHitWrites = new Map<string, number>();

// D3 : visites refusées, comptées en mémoire (aucune IP, aucun user-agent), remises à zéro au redémarrage.
const MAX_SITES = 50;
const refused = new Map<string, Record<string, number>>();
export const REFUSAL_REASONS = ["domaine inconnu", "robot ou outil", "hôte différent", "requête invalide", "trop de visites"] as const;
export type RefusalReason = typeof REFUSAL_REASONS[number];

// F3 : limite en mémoire par site ET par IP (burst généreux), pour ne pas perdre un pic légitime.
const BURST = 120;
const PER_SECOND = 20;
// Seaux séparés : vider les IP ne doit jamais réinitialiser la limite par site.
const siteBuckets = new Map<string, { tokens: number; at: number }>();
const ipBuckets = new Map<string, { tokens: number; at: number }>();
function underLimit(buckets: Map<string, { tokens: number; at: number }>, key: string, now: number, cap: number) {
  if (!buckets.has(key) && buckets.size >= cap) {
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  }
  const b = buckets.get(key) ?? { tokens: BURST, at: now };
  b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * PER_SECOND);
  b.at = now;
  const ok = b.tokens >= 1;
  if (ok) b.tokens -= 1;
  buckets.set(key, b);
  return ok;
}

function noteRefusal(key: string, reason: RefusalReason) {
  if (!refused.has(key)) {
    if (refused.size >= MAX_SITES) {
      const oldest = refused.keys().next().value;
      if (oldest !== undefined) refused.delete(oldest);
    }
    refused.set(key, {});
  }
  const row = refused.get(key)!;
  row[reason] = (row[reason] ?? 0) + 1;
}

/** Compteurs de refus d'un site depuis le dernier redémarrage (clé : id ou domaine). */
export function refusals(siteId: string, domain: string): Record<string, number> {
  const out: Record<string, number> = { ...(refused.get(siteId) ?? {}) };
  if (domain !== siteId) for (const [reason, n] of Object.entries(refused.get(domain) ?? {})) out[reason] = (out[reason] ?? 0) + n;
  return out;
}

// Sel journalier de la mesure exemptée : 16 octets aléatoires gardés en mémoire seulement, remplacés au
// changement de jour (et à chaque redémarrage). Il n'est jamais écrit en base ni dans un journal : les
// empreintes de visiteurs du jour ne peuvent donc pas être recalculées après coup.
let saltDay = "";
let salt = randomBytes(16).toString("hex");
function dailySalt(day: string): string {
  if (day !== saltDay) { saltDay = day; salt = randomBytes(16).toString("hex"); }
  return salt;
}

// Visites internes : IP exactes (réglage TRAFFIC_EXCLUDED_IPS, séparées par des virgules) et user-agents
// connus des outils de test (TRAFFIC_EXCLUDED_UAS). Rien n'est déduit du visiteur lui-même.
const excludedIps = () =>
  (process.env.TRAFFIC_EXCLUDED_IPS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
/** IP exacte, ou préfixe IPv6 terminé par « : » (une box change d'adresse d'interface, pas de /64). */
const ipExclue = (ip: string) => excludedIps().some((v) => (v.endsWith(":") ? ip.startsWith(v) : ip === v));
const excludedUas = () => (process.env.TRAFFIC_EXCLUDED_UAS ?? "OpenBot,headless,Playwright,puppeteer")
  .split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
export function isInternal(ip: string, ua: string): boolean {
  if (ipExclue(ip)) return true;
  const agent = (ua ?? "").toLowerCase();
  return excludedUas().some((v) => v && agent.includes(v));
}

const insertExcluded = db.prepare("INSERT INTO excluded_hits (site_id, ts, day, path, reason) VALUES (?, ?, ?, ?, ?)");

/** Visites internes et de test exclues sur une période : jour, motif, nombre. Aucune donnée de visiteur. */
export function excludedHits(siteId: string, from: string, to: string) {
  return db.prepare(`SELECT day, reason, COUNT(*) AS count FROM excluded_hits
    WHERE site_id = ? AND day BETWEEN ? AND ? GROUP BY day, reason ORDER BY day`).all(siteId, from, to) as
    { day: string; reason: string; count: number }[];
}


const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|qwant|yandex|baidu|brave|startpage)\./;
const SOCIAL = /(^|\.)(facebook|instagram|linkedin|lnkd|twitter|x|t|tiktok|youtube|reddit|pinterest|threads|whatsapp|snapchat)\.(com|co|in|net)$/;
const AI = /(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|gemini\.google\.com|copilot\.microsoft\.com|claude\.ai|you\.com|phind\.com|meta\.ai|chat\.mistral\.ai|grok\.com|deepseek\.com)$/;
const MAIL = /(^|\.)(mail\.google|outlook\.live|mail\.yahoo|webmail)\./;

export function channelOf(referrer: string | null, utmMedium: string | null): string {
  const m = utmMedium?.toLowerCase();
  if (m && /cpc|ppc|paid|ads/.test(m)) return "paid";
  if (m === "email" || m === "newsletter") return "email";
  if (!referrer) return m === "social" ? "social" : "direct";
  // AI avant search : gemini.google.com serait sinon compté comme Google
  if (AI.test(referrer)) return "ai";
  if (SEARCH.test(referrer)) return "search";
  if (SOCIAL.test(referrer)) return "social";
  if (MAIL.test(referrer)) return "email";
  return "referral";
}

// shortcut: détection par regex, suffisante pour les navigateurs courants ; passer à une lib si besoin de précision
export function parseUA(ua: string) {
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung"
    : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Autre";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Autre";
  const device = /iPad|Tablet/.test(ua) ? "tablette" : /Mobi|iPhone|Android/.test(ua) ? "mobile" : "ordinateur";
  return { browser, os, device };
}

export const isBot = (ua: string) => !ua || /bot|crawl|spider|slurp|headless|lighthouse|preview|curl|wget|python|axios/i.test(ua);

const hostOf = (u: string | undefined) => {
  try { return u ? new URL(u).hostname.replace(/^www\./, "") : null; } catch { return null; }
};

const findSite = db.prepare("SELECT * FROM sites WHERE id = ? OR domain = ?");
const insert = db.prepare(`INSERT INTO events (site_id, ts, day, visitor, type, name, path, referrer, channel,
  utm_source, utm_medium, utm_campaign, country, device, browser, os, lang, measure)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

export type Hit = { site: string; url: string; referrer?: string; name?: string; lang?: string; measure?: "consent" | "exempt" };

/** Enregistre une page vue ou un événement. Retourne false si ignoré. */
export function collect(hit: Hit, ip: string, ua: string, country: string | null, now = Date.now()): boolean {
  const key = typeof hit?.site === "string" ? hit.site.slice(0, 200) : "";
  if (isBot(ua) || typeof hit?.site !== "string" || typeof hit?.url !== "string") {
    noteRefusal(key || "inconnu", "robot ou outil"); return false;
  }
  const site = findSite.get(hit.site, hit.site) as Site | undefined;
  if (!site) { noteRefusal(key, "domaine inconnu"); return false; }
  // F3 : seuils par site et par IP ; la réponse HTTP reste 202 (aucun indice pour l'appelant).
  if (!underLimit(siteBuckets, site.id, now, 500) || !underLimit(ipBuckets, ip.slice(0, 60), now, 2_000)) { noteRefusal(site.id, "trop de visites"); return false; }
  let url: URL;
  try { url = new URL(hit.url); } catch { noteRefusal(site.id, "requête invalide"); return false; }
  // Ne compte que le domaine déclaré (et ses sous-domaines) : évite les données polluées par des tiers
  const host = url.hostname.replace(/^www\./, "");
  if (host !== site.domain && !host.endsWith("." + site.domain) && host !== "localhost") { noteRefusal(site.id, "hôte différent"); return false; }

  let referrer = hostOf(hit.referrer);
  if (referrer === host) referrer = null; // navigation interne
  const q = url.searchParams;
  const utm = (k: string) => q.get("utm_" + k)?.slice(0, 100) ?? null;
  const day = localDay(now);
  // Empreinte sans cookie : sel aléatoire jeté au changement de jour (jamais stocké), impossible de suivre
  // quelqu'un d'un jour à l'autre, IP absente de la base.
  const visitor = createHash("sha256").update(`${dailySalt(day)}|${site.id}|${ip}|${ua}`).digest("hex").slice(0, 16);
  const { browser, os, device } = parseUA(ua);
  const mesure = hit.measure === "exempt" ? "exempt" : "consent";
  const path = url.pathname.slice(0, 500);

  // Visite interne ou de test : marquée puis écartée, elle ne touche ni le trafic ni last_hit.
  if (isInternal(ip, ua)) {
    insertExcluded.run(site.id, now, day, path, "interne ou test");
    return false;
  }
  // Le pixel consenti ne recompte pas une page déjà comptée par la mesure exemptée.
  if (mesure === "consent" && !hit.name && db.prepare(
    "SELECT 1 FROM events WHERE site_id = ? AND visitor = ? AND day = ? AND path = ? AND type = 'pageview' AND measure = 'exempt' LIMIT 1",
  ).get(site.id, visitor, day, path)) return true;

  insert.run(site.id, now, day, visitor, hit.name ? "event" : "pageview", hit.name?.slice(0, 100) ?? null,
    path, referrer, channelOf(referrer, utm("medium")),
    utm("source"), utm("medium"), utm("campaign"), country, device, browser, os, hit.lang?.slice(0, 10) ?? null, mesure);
  // last_hit : au plus une écriture toutes les 30 s par site (chaque visite écrit déjà un événement).
  const previous = lastHitWrites.get(site.id) ?? 0;
  if (now - previous >= LAST_HIT_EVERY) {
    db.prepare("UPDATE sites SET last_hit = ? WHERE id = ?").run(now, site.id);
    lastHitWrites.set(site.id, now);
  }
  return true;
}

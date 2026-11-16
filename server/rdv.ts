// Module Rendez-vous : une page de réservation publique par type de RDV (/rdv/:slug), façon Calendly.
// Le client choisit un créneau, reçoit une invitation .ics ; vous la recevez aussi, et un flux iCal d'abonnement liste tous les RDV.
// Les RDV se rangent par projet. Hôte unique pour l'instant (host_id prévu pour une équipe plus tard).
import type { Hono } from "hono";
import type { McpServer } from "@modelcontextprotocol/server";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { db } from "./db.ts";
import "./projects.ts";
import { migrate } from "./migrations.ts";
import { mailSetup } from "./connectors/channels.ts";
import { clientIp } from "./net.ts";
import { zonedTs } from "./tz.ts";
import { connections, getSecrets } from "./connections.ts";
import * as dav from "./connectors/caldav.ts";
import * as gcal from "./gcal.ts";
import { isEnabled } from "./modules/state.ts";

migrate("2026-11-13-rdv", `
CREATE TABLE booking_types (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, host_id TEXT NOT NULL DEFAULT 'admin',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL, location_kind TEXT NOT NULL, location_value TEXT NOT NULL DEFAULT '',
  min_notice_h INTEGER NOT NULL DEFAULT 4, buffer_min INTEGER NOT NULL DEFAULT 0, horizon_days INTEGER NOT NULL DEFAULT 60, step_min INTEGER NOT NULL DEFAULT 30,
  tz TEXT NOT NULL DEFAULT 'Europe/Paris', rules TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE booking_blocks (day TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '');
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, type_id TEXT NOT NULL REFERENCES booking_types(id) ON DELETE CASCADE,
  start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
  name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', client_tz TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed', token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, cancelled_at INTEGER
);
CREATE INDEX bookings_start ON bookings(start_ts);
`);
migrate("2026-11-13-rdv-meet", "ALTER TABLE bookings ADD COLUMN location_override TEXT");
// Thème de la page publique (JSON : accent, hôte, texte…) ; la page déjà diffusée garde son lien et prend l'identité de nadirdaoudi.com
migrate("2026-11-16-rdv-theme", `ALTER TABLE booking_types ADD COLUMN theme TEXT;
UPDATE booking_types SET theme = '{"preset":"nadir","title":"Échange de 15 min avec Nadir"}' WHERE slug = 'echange-15';`);
migrate("2026-11-16-rdv-projets", `ALTER TABLE bookings ADD COLUMN company TEXT NOT NULL DEFAULT '';
ALTER TABLE bookings ADD COLUMN project_key TEXT;
ALTER TABLE bookings ADD COLUMN project_id TEXT;
UPDATE booking_types SET theme = '{"preset":"nadir","title":"Échange de 15 min avec Nadir","chooser":true}' WHERE slug = 'echange-15';`);

migrate("2026-11-17-rdv-locio", `INSERT INTO booking_types (id, slug, host_id, project_id, name, description, duration_min, location_kind, location_value, min_notice_h, buffer_min, horizon_days, step_min, tz, rules, active, theme, created_at)
SELECT lower(hex(randomblob(16))), 'locio-15', host_id, project_id, 'Échange de 15 min avec Locio', description, duration_min, location_kind, location_value, min_notice_h, buffer_min, horizon_days, step_min, tz, rules, 1,
  '{"preset":"locio","title":"Échange de 15 min avec Locio","host":"Nadir Daoudi","tagline":"Locio prépare un service d’installation et de maintenance d’agents IA à Marseille. Échangeons sur votre besoin et sur les conditions d’une mise en place."}', created_at
FROM booking_types WHERE slug = 'echange-15';`);

type Row = Record<string, any>;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
const RESERVED = new Set(["c", "feed", "assets"]);
const KINDS: Record<string, string> = { meet: "Google Meet", teams: "Microsoft Teams", zoom: "Zoom", phone: "Téléphone", other: "Autre" };
const baseUrl = () => process.env.PUBLIC_URL ?? "";
const validTz = (tz: string) => { try { new Intl.DateTimeFormat("fr", { timeZone: tz }); return true; } catch { return false; } };
const WEEK = Object.fromEntries(["1", "2", "3", "4", "5"].map((d) => [d, [["09:00", "12:00"], ["14:00", "18:00"]]]));

// ── Calcul des créneaux ──
export { zonedTs };
const dayIn = (ts: number, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(ts);
const addDays = (day: string, n: number) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

/** Créneaux libres (ms UTC) d'un type entre deux instants : horaires de la semaine, jours bloqués, préavis, horizon, RDV existants + tampon. */
export function freeSlots(t: Row, fromTs: number, toTs: number, now = Date.now(), extra: [number, number][] = []): number[] {
  const rules = JSON.parse(t.rules) as Record<string, [string, string][]>;
  const blocked = new Set((db.prepare("SELECT day FROM booking_blocks").all() as Row[]).map((r) => r.day));
  const busy = [...db.prepare("SELECT start_ts, end_ts FROM bookings WHERE status = 'confirmed' AND end_ts > ?").all(now - 864e5) as Row[], ...extra.map(([start_ts, end_ts]) => ({ start_ts, end_ts }))];
  const earliest = Math.max(fromTs, now + t.min_notice_h * 3600e3), latest = Math.min(toTs, now + t.horizon_days * 864e5);
  const dur = t.duration_min * 60e3, buf = t.buffer_min * 60e3, step = t.step_min * 60e3, out: number[] = [];
  const last = dayIn(latest, t.tz);
  for (let day = addDays(dayIn(earliest, t.tz), 0); day <= last; day = addDays(day, 1)) {
    if (blocked.has(day)) continue;
    for (const [a, b] of rules[String(new Date(day + "T00:00:00Z").getUTCDay())] ?? []) {
      const end = zonedTs(day, b, t.tz);
      for (let s = zonedTs(day, a, t.tz); s + dur <= end; s += step)
        if (s >= earliest && s <= latest && !busy.some((x) => s < x.end_ts + buf && s + dur + buf > x.start_ts)) out.push(s);
    }
  }
  return out;
}

// ── Réservation ──
const bookingFields = z.object({
  start: z.number().int(), name: z.string().trim().min(1).max(100), email: z.string().trim().max(200).pipe(z.email()),
  phone: z.string().trim().max(40).default(""), company: z.string().trim().max(120).default(""), project: z.string().max(30).optional(), message: z.string().trim().max(2000).default(""),
  tz: z.string().refine(validTz).optional(), reschedule: z.string().max(100).optional(), website: z.string().max(200).optional(),
});
const joined = "SELECT b.*, t.name AS type_name, t.slug, t.location_kind, t.location_value, t.duration_min, t.tz, COALESCE(b.project_id, t.project_id) AS project_id, t.theme, p.name AS project_name, p.color AS project_color FROM bookings b JOIN booking_types t ON t.id = b.type_id LEFT JOIN projects p ON p.id = COALESCE(b.project_id, t.project_id)";
const byId = (id: string) => db.prepare(`${joined} WHERE b.id = ?`).get(id) as Row | undefined;
const byToken = (token: string) => db.prepare(`${joined} WHERE b.token = ?`).get(token) as Row | undefined;

/** Réserve un créneau de façon atomique (transaction immédiate) ; `reschedule` annule l'ancien RDV au même moment. */
export function book(t: Row, input: Omit<z.infer<typeof bookingFields>, "company"> & { company?: string }, extra: [number, number][] = []) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (input.reschedule) {
      const old = byToken(input.reschedule);
      if (!old || old.status !== "confirmed" || old.type_id !== t.id) throw new Error("Rendez-vous à déplacer introuvable");
      db.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(Date.now(), old.id);
    }
    if (!freeSlots(t, input.start, input.start, Date.now(), extra).includes(input.start)) throw new Error("Ce créneau n'est plus disponible");
    const n = (db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE type_id = ? AND email = ? AND status = 'confirmed' AND start_ts > ?").get(t.id, input.email.toLowerCase(), Date.now()) as Row).n;
    if (n >= 3) throw new Error("Vous avez déjà 3 rendez-vous à venir pour ce motif");
    const id = randomUUID();
    // Projet choisi (types « chooser » seulement) : clé de la page, et projet Searchtide du même nom pour le rattacher au RDV
    const key = themeOf(t.theme).chooser && input.project && PROJECTS[input.project] ? input.project : null;
    const pid = key ? (db.prepare("SELECT id FROM projects WHERE name = ?").get(PROJECTS[key].name) as Row | undefined)?.id ?? null : null;
    db.prepare("INSERT INTO bookings (id, type_id, start_ts, end_ts, name, email, phone, company, project_key, project_id, message, client_tz, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, t.id, input.start, input.start + t.duration_min * 60e3, input.name, input.email.toLowerCase(), input.phone, input.company ?? "", key, pid, input.message, input.tz ?? null, randomBytes(18).toString("base64url"), Date.now());
    db.exec("COMMIT");
    return byId(id)!;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function cancel(id: string) {
  const b = byId(id);
  if (!b || b.status !== "confirmed") return null;
  db.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(Date.now(), id);
  return byId(id)!;
}

// ── iCalendar ──
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
// shortcut: pliage par caractères (pas par octets), tolérable pour des textes courts ; à revoir si un client d'agenda rejette les accents.
const fold = (l: string) => l.length <= 72 ? l : l.match(/.{1,72}/g)!.join("\r\n ");
const stamp = (ts: number) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
// Lien généré automatiquement (Meet) prioritaire sur le lien saisi dans le type de RDV
const link = (b: Row) => b.location_override || b.location_value;
/** Titre côté hôte : « [PRO] <projet> : <prospect> » quand un projet a été choisi, sinon « <type> — <prospect> ». */
const hostTitle = (b: Row) => b.project_key && PROJECTS[b.project_key] ? `[PRO] ${PROJECTS[b.project_key].name} : ${b.name}` : `${b.type_name} — ${b.name}`;
const details = (b: Row) => [`${KINDS[b.location_kind]} : ${where(b)}`, b.project_key && PROJECTS[b.project_key] && `Projet : ${PROJECTS[b.project_key].name}`, b.company && `Entreprise : ${b.company}`, b.phone && `Tél. : ${b.phone}`, `E-mail : ${b.email}`, b.message].filter(Boolean).join("\n");
const where = (b: Row) => link(b) || (b.location_kind === "meet" ? "lien communiqué avant le rendez-vous" : "");
const place = (b: Row) => link(b) || KINDS[b.location_kind] || "";

export function ics(list: Row[], method: "PUBLISH" | "REQUEST" | "CANCEL" | "STORE", host = "", publicTitle = false): string {
  // STORE : ressource CalDAV, qui ne doit pas porter de METHOD (RFC 4791 §4.1)
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Searchtide//Rendez-vous//FR", "CALSCALE:GREGORIAN", ...(method === "STORE" ? [] : [`METHOD:${method}`]), "X-WR-CALNAME:Rendez-vous Searchtide"];
  for (const b of list) {
    const cancelled = b.status === "cancelled";
    lines.push("BEGIN:VEVENT", `UID:${b.id}@searchtide`, `DTSTAMP:${stamp(b.cancelled_at ?? b.created_at)}`, `DTSTART:${stamp(b.start_ts)}`, `DTEND:${stamp(b.end_ts)}`,
      `SUMMARY:${esc(publicTitle ? `${publicName(b.type_name, b.theme)} — ${b.name}` : hostTitle(b))}`,
      `DESCRIPTION:${esc(details(b))}`,
      `LOCATION:${esc(place(b))}`, `STATUS:${cancelled ? "CANCELLED" : "CONFIRMED"}`, `SEQUENCE:${cancelled ? 1 : 0}`);
    if (host) lines.push(`ORGANIZER:mailto:${host}`);
    lines.push(`ATTENDEE;CN=${esc(b.name)}:mailto:${b.email}`, "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

const feedToken = () => createHmac("sha256", process.env.SECRET ?? "dev-secret").update("rdv-feed").digest("base64url").slice(0, 32);
export const feedUrl = () => `${baseUrl()}/rdv/feed/${feedToken()}.ics`;
const when = (ts: number, tz: string) => new Intl.DateTimeFormat("fr-FR", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(ts);

// ── Courriels ──
/** Version HTML du message au client, aux couleurs du projet choisi (styles en ligne, sans image distante). */
function mailHtml(b: Row, cancelled: boolean, manage: string) {
  const th = bookingTheme(b), pj = PROJECTS[b.project_key];
  const c = { card: th.card || "#ffffff", side: th.side || th.bg, ink: th.ink, accent: th.accent, on: textOn(th.accent, th.ink), sideInk: th.side ? textOn(th.side, th.ink) : th.ink };
  const meet = link(b), quand = when(b.start_ts, b.client_tz ?? b.tz), title = publicName(b.type_name, b.theme);
  return `<div style="background:${th.bg};padding:24px 12px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif"><div style="max-width:520px;margin:0 auto;background:${c.card};border-radius:16px;overflow:hidden;color:${c.ink}">
<div style="background:${c.side};color:${c.sideInk};padding:18px 24px;font-size:18px;font-weight:700">${h(pj?.name ?? "Nadir Daoudi")}</div>
<div style="padding:24px;line-height:1.55"><p style="margin:0 0 12px">Bonjour ${h(b.name)},</p>
${cancelled ? `<p>Votre rendez-vous du <b>${h(quand)}</b> est annulé.</p><p><a href="${h(baseUrl())}/rdv/${h(b.slug)}" style="color:${c.ink}">Reprendre un créneau</a></p>`
  : `<p style="margin:0 0 12px">Votre rendez-vous est confirmé :</p><p style="margin:0 0 16px;font-size:18px;font-weight:700">${h(quand)}</p><p style="margin:0 0 16px">${h(title)}<br>${h(KINDS[b.location_kind])}</p>
${/^https:\/\//.test(meet ?? "") ? `<p style="margin:0 0 16px"><a href="${h(meet)}" style="display:inline-block;background:${c.accent};color:${c.on};padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:700">Rejoindre la visio</a></p>` : ""}
<p style="margin:0;color:${c.ink}">L'invitation est jointe : elle s'ajoute à votre agenda.<br><a href="${h(manage)}" style="color:${c.ink}">Annuler ou déplacer</a></p>`}</div></div></div>`;
}
type Mailer = { sendMail: (m: Row) => Promise<unknown> };
/** Invitation (ou annulation) au client et à l'hôte. Une panne d'envoi n'annule jamais le RDV : elle est journalisée. */
export async function notify(b: Row, kind: "created" | "cancelled", opts: { transport?: Mailer } = {}) {
  const mail = opts.transport ? null : mailSetup();
  const transport = opts.transport ?? mail?.transport;
  if (!transport) return { sent: false };
  const from = mail?.from || process.env.REPORT_FROM || "rdv@searchtide.local";
  const hostTo = process.env.RDV_NOTIFY_TO || mail?.to || "";
  const manage = `${baseUrl()}/rdv/c/${b.token}`;
  const cancelled = kind === "cancelled", method = cancelled ? "CANCEL" : "REQUEST";
  const msg = (to: string, subject: string, text: string, tz: string, publicTitle = false, html = "") => transport.sendMail({
    from, to, subject, text: text.replaceAll("{quand}", when(b.start_ts, tz)), ...(html ? { html } : {}), icalEvent: { method, content: ics([b], method, hostTo || from, publicTitle) },
  });
  try {
    const detail = `${b.type_name}\n${KINDS[b.location_kind]} : ${where(b)}`;
    await msg(b.email, cancelled ? `Rendez-vous annulé : ${publicName(b.type_name, b.theme)}` : `Rendez-vous confirmé : ${publicName(b.type_name, b.theme)}`,
      cancelled ? `Bonjour ${b.name},\n\nVotre rendez-vous du {quand} est annulé.\n\nReprendre un créneau : ${baseUrl()}/rdv/${b.slug}`
        : `Bonjour ${b.name},\n\nVotre rendez-vous est confirmé : {quand}.\n${publicName(b.type_name, b.theme)}\n${KINDS[b.location_kind]} : ${where(b)}\n\nL'invitation est jointe : elle s'ajoute à votre agenda.\nAnnuler ou déplacer : ${manage}`, b.client_tz ?? b.tz, true, mailHtml(b, cancelled, manage));
    if (hostTo) await msg(hostTo, `${cancelled ? "RDV annulé" : "Nouveau RDV"} : ${hostTitle(b)}`,
      `${cancelled ? "Annulé" : "Réservé"} : {quand}\n${b.type_name}\n${details(b)}\n\n${b.name} <${b.email}>`, b.tz);
    return { sent: true };
  } catch (e) { console.error("[rdv] e-mail non envoyé :", (e as Error).message); return { sent: false, error: (e as Error).message }; }
}


// ── Agenda de l'hôte (facultatif) : Google Agenda ou CalDAV. Lit les occupations, écrit les RDV, crée le lien Meet ──
type Provider = { id: string; kind: "google" | "caldav"; name: string; busy(a: number, b: number): Promise<[number, number][]>; put(b: Row): Promise<string | undefined>; del(id: string): Promise<void> };
const rowToCfg = (c: Row) => ({ config: c.config, secrets: getSecrets(c) });
export function providerOf(): Provider | null {
  try {
    const g = connections("gcal").find((c) => c.status !== "reconnect");
    if (g) {
      const cfg = rowToCfg(g);
      return { id: g.id, kind: "google", name: String(g.config.email ?? g.label), busy: (a, b) => gcal.busyTimes(cfg, a, b), del: (id) => gcal.deleteEvent(cfg, id),
        put: (b) => gcal.putEvent(cfg, { id: b.id, summary: hostTitle(b), start: b.start_ts, end: b.end_ts, tz: b.tz,
          description: details(b),
          location: link(b), meet: b.location_kind === "meet" && !b.location_value }) };
    }
    const c = connections("caldav").find((x) => x.status !== "reconnect");
    if (c) {
      const cfg = rowToCfg(c);
      return { id: c.id, kind: "caldav", name: String(c.config.calendar_name ?? c.label), busy: (a, b) => dav.busyTimes(cfg, a, b), del: (id) => dav.deleteEvent(cfg, id),
        put: async (b) => { await dav.putEvent(cfg, b.id, ics([b], "STORE", "")); return undefined; } };
    }
  } catch { /* coffre illisible : comme sans agenda */ }
  return null;
}
const busyCache = new Map<string, { at: number; busy: [number, number][] }>();
/** Plages occupées de l'agenda connecté. Si l'agenda ne répond pas, on n'écarte rien : les RDV ne dépendent jamais de lui. */
export async function externalBusy(fromTs: number, toTs: number): Promise<[number, number][]> {
  const p = providerOf();
  if (!p) return [];
  const a = Math.floor(fromTs / 864e5) * 864e5, b = Math.ceil(toTs / 864e5) * 864e5, key = `${p.id}:${a}:${b}`, hit = busyCache.get(key);
  if (hit && hit.at > Date.now() - 60_000) return hit.busy;
  try {
    const busy = await p.busy(a, b);
    if (busyCache.size > 50) busyCache.clear();
    busyCache.set(key, { at: Date.now(), busy });
    return busy;
  } catch (e) { console.error("[rdv] agenda illisible :", (e as Error).message); return []; }
}
/** Écrit (ou supprime) le RDV dans l'agenda connecté. Même UID que l'invitation : aucun doublon. Renvoie le lien Meet s'il vient d'être créé. */
export async function calendarSync(b: Row, kind: "created" | "cancelled"): Promise<string | undefined> {
  const p = providerOf();
  if (!p) return undefined;
  try {
    busyCache.clear();
    if (kind === "created") return await p.put(b);
    await p.del(b.id);
  } catch (e) { console.error("[rdv] agenda non mis à jour :", (e as Error).message); }
  return undefined;
}
/** Agenda d'abord (il peut fournir le lien Meet), puis e-mails : l'invitation porte le bon lien. */
export const after = async (b: Row, kind: "created" | "cancelled", opts: { transport?: Mailer } = {}) => {
  const meet = await calendarSync(b, kind);
  if (meet) db.prepare("UPDATE bookings SET location_override = ? WHERE id = ?").run(meet, b.id);
  return notify(meet ? byId(b.id) ?? b : b, kind, opts);
};

// ── Thèmes de la page publique (par type de RDV : accent, fond, encre, hôte, texte, portrait ; ou choix du projet) ──
type Theme = { bg: string; ink: string; accent: string; card: string; side: string; host: string; tagline: string; title: string; portrait: string; font: string; num: string; r: number; R: number; pill: number; chooser: boolean };
const HEX = /^#[0-9a-f]{6}$/i;
const FONT_KEYS = ["bricolage", "archivo", "geist", "plex"] as const;
const STACKS: Record<string, string> = {
  bricolage: `"Bricolage Grotesque",system-ui,sans-serif`, archivo: `"Archivo",system-ui,sans-serif`, geist: `"Geist",system-ui,sans-serif`, plex: `"IBM Plex Sans",system-ui,sans-serif`,
  "": `Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`,
};
/** Chartes réelles : nadirdaoudi.com (papier/encre/tomate), locio.net (noir/orange), fund-road.com (bleu nuit/orange, DESIGN), amens.fr (menthe), Searchtide (sombre/corail, IBM Plex). */
const PROJECT_THEMES: Record<string, Partial<Theme>> = {
  nadir: { bg: "#f4eee3", ink: "#14213d", accent: "#ff5a36", host: "Nadir Daoudi", tagline: "Un échange en visio pour voir si notre outil vous convient.", portrait: "nadir.webp", font: "bricolage" },
  locio: { bg: "#0b0c0e", card: "#16181c", side: "#101114", ink: "#f2f2f3", accent: "#ff6a00", font: "", r: 14, R: 28 },
  fundroad: { bg: "#e9eef5", card: "#ffffff", side: "#0a192c", ink: "#0a192c", accent: "#eb743c", font: "archivo", r: 10, R: 20 },
  searchtide: { bg: "#08090b", card: "#0f1114", side: "#0b0d10", ink: "#f2f4f7", accent: "#ff7a52", font: "plex", num: `ui-monospace,SFMono-Regular,Menlo,monospace`, r: 6, R: 10, pill: 6 },
  amens: { bg: "#f8f6f1", card: "#ffffff", side: "#eeeadf", ink: "#0a0a0a", accent: "#00d9a5", font: "geist", r: 12, R: 20 },
};
type ProjectInfo = { name: string; hook: string; blurb: string; logo: "avatar" | "wordmark" | "img" | "monogram"; img?: string; imgOnSide?: string };
/** Textes de présentation validés par Nadir (accroche en gras, puis 1-2 lignes) : sans promesse de prix ni de gratuité. */
const PROJECTS: Record<string, ProjectInfo> = {
  locio: { name: "Locio", logo: "wordmark", hook: "Votre équipe IA pour votre entreprise.", blurb: "Des agents installés sur votre ordinateur : ils prospectent, relancent vos devis et répondent à vos clients." },
  fundroad: { name: "Fund Road", logo: "img", img: "fundroad-mark.png", imgOnSide: "fundroad-mark-white.png", hook: "Construire un dossier de financement n'a jamais été aussi simple.", blurb: "Un dossier sourcé à partir de votre business plan et de votre deck : ce qui manque est signalé." },
  searchtide: { name: "Searchtide", logo: "monogram", hook: "Tous vos chiffres, au même endroit.", blurb: "Trafic sans cookie, Search Console, CRM et indicateurs de vos projets dans un tableau de bord auto-hébergé." },
  amens: { name: "Amens", logo: "img", img: "amens-mark.svg", imgOnSide: "amens-mark.svg", hook: "Réservez votre séance en quelques clics.", blurb: "La plateforme pour réserver un coach sportif, un ostéopathe, un kiné ou un sophrologue." },
  nadir: { name: "Nadir Daoudi", logo: "avatar", hook: "Consultant finance et SAP, je construis des applications avec l'IA.", blurb: "Parlons de votre projet." },
};
const PROJECT_KEYS = Object.keys(PROJECTS) as [string, ...string[]];
const ASSETS: Record<string, string> = Object.fromEntries(["nadir.webp", "fundroad-mark.png", "fundroad-mark-white.png", "amens-mark.svg", "bricolage.woff2", "instrument-italic.woff2", "archivo.woff2", "geist.woff2", "plex-400.woff2", "plex-600.woff2"]
  .map((f) => [f, f.endsWith(".webp") ? "image/webp" : f.endsWith(".png") ? "image/png" : f.endsWith(".svg") ? "image/svg+xml" : "font/woff2"]));
const themeFields = z.object({
  preset: z.enum(["nadir", "locio"]), bg: z.string().regex(HEX), ink: z.string().regex(HEX), accent: z.string().regex(HEX), card: z.string().regex(HEX), side: z.string().regex(HEX),
  host: z.string().trim().max(80), tagline: z.string().trim().max(300), title: z.string().trim().max(100),
  portrait: z.enum(["nadir.webp"]), font: z.enum(FONT_KEYS), fonts: z.boolean(), chooser: z.boolean(),
}).partial().strict();
const BASE: Theme = { bg: "#f5f6f8", ink: "#182235", accent: "#2563eb", card: "", side: "", host: "", tagline: "", title: "", portrait: "", font: "", num: "inherit", r: 12, R: 24, pill: 12, chooser: false };
const TAG = "Un échange en visio pour voir si notre outil vous convient.";
const projectTheme = (key: string): Theme => ({ ...BASE, tagline: TAG, ...(PROJECT_THEMES[key] ?? PROJECT_THEMES.nadir) } as Theme);
function themeOf(raw: unknown, projectColor = ""): Theme {
  let stored: Record<string, any> = {};
  try { stored = themeFields.parse(JSON.parse(String(raw || "{}"))); } catch { /* thème illisible : valeurs par défaut */ }
  if (stored.fonts && !stored.font) stored.font = "bricolage";
  delete stored.fonts;
  const base: Theme = { ...BASE, accent: HEX.test(projectColor) ? projectColor : BASE.accent, ...PROJECT_THEMES[stored.preset] };
  return { ...base, ...Object.fromEntries(Object.entries(stored).filter(([k]) => k !== "preset")) } as Theme;
}
const lum = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
/** Meilleur texte (encre du thème, blanc ou presque noir) sur une couleur de fond. */
const textOn = (bg: string, ink: string) => [ink, "#ffffff", "#0b0c0e"].sort((a, b) => contrast(bg, b) - contrast(bg, a))[0];
const cssVars = (th: Theme) => {
  const card = th.card || `color-mix(in srgb,${th.bg} 30%,#fff)`, side = th.side || `color-mix(in srgb,${th.bg} 70%,${th.card || "#fff"})`;
  const sideHex = th.side || (th.card ? th.bg : th.bg), dark = lum(th.bg) < 0.25;
  return `--bg:${th.bg};--ink:${th.ink};--accent:${th.accent};--on:${textOn(th.accent, th.ink)};--card:${card};--side:${side};--side-ink:${th.side ? textOn(sideHex, th.ink) : th.ink};--err:${dark ? "#ff9b9b" : "#a32121"};--sans:${STACKS[th.font] ?? STACKS[""]};--serif:${th.font === "bricolage" ? `"Instrument Serif",Georgia,serif` : "Georgia,serif"};--num:${th.num};--r:${th.r}px;--R:${th.R}px;--accent-text:${contrast(th.accent, th.card || "#ffffff") >= 3 ? th.accent : th.ink};--pill:${th.pill}px;--dayr:${th.r < 8 ? "6px" : "50%"}`;
};
function publicName(name: string, theme?: unknown) { return themeOf(theme).title || name.replace(/^\[PRO\]\s*/i, ""); }
/** Thème d'une réservation : celui du projet choisi s'il y en a un, sinon celui du type de RDV. */
const bookingTheme = (b: Row) => b.project_key && PROJECTS[b.project_key] ? { ...projectTheme(b.project_key), title: themeOf(b.theme).title } as Theme : themeOf(b.theme, b.project_color);

// ── Pages publiques (rendues côté serveur, sans framework) ──
const h = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const face = (family: string, file: string, extra = "") => `@font-face{font-family:"${family}";${extra}font-display:swap;src:url(/rdv/assets/${file}) format("woff2")}`;
const FONTS = face("Bricolage Grotesque", "bricolage.woff2", "font-weight:200 800;") + face("Instrument Serif", "instrument-italic.woff2", "font-style:italic;font-weight:400;") + face("Archivo", "archivo.woff2", "font-weight:100 900;")
  + face("Geist", "geist.woff2", "font-weight:100 900;") + face("IBM Plex Sans", "plex-400.woff2", "font-weight:400;") + face("IBM Plex Sans", "plex-600.woff2", "font-weight:600 700;");
const CSS = `*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 var(--sans);-webkit-font-smoothing:antialiased;transition:background-color .4s,color .4s}
.wrap{min-height:100vh;display:flex;justify-content:center;align-items:flex-start;padding:12px}
.frame{width:100%;max-width:980px;background:var(--card);border:1px solid var(--line);border-radius:var(--R);box-shadow:0 24px 48px -28px color-mix(in srgb,var(--ink) 35%,transparent);overflow:hidden;display:grid;animation:rise .4s ease-out both;transition:background-color .4s,border-color .4s}
.frame.solo{max-width:560px;margin-top:24px}
.profile{padding:22px 20px;background:var(--side);color:var(--side-ink);border-bottom:1px solid var(--line);transition:background-color .4s,color .4s}
.profile .muted,.profile .who div span,.profile .facts{color:color-mix(in srgb,var(--side-ink) 78%,var(--side))}
.main{padding:22px 20px;container-type:inline-size;min-width:0}
.who{display:flex;align-items:center;gap:14px}.who[data-p],.pres[data-p]{display:none}.pres strong{display:block;font-weight:700;line-height:1.35}.pres p{margin:6px 0 0}.pres{margin:12px 0 0}
.avatar{width:72px;height:72px;border-radius:50%;object-fit:cover;object-position:50% 5%;background:#ebe2d2;border:2px solid var(--card);box-shadow:0 0 0 1px var(--line);flex:none}
.logo{width:44px;height:44px;flex:none;display:grid;place-items:center;font-weight:800;border-radius:var(--r)}.logo img{max-width:100%;max-height:100%;object-fit:contain;display:block}
.wm{font-weight:800;font-size:1.5rem;letter-spacing:-.04em;line-height:1}.wm i{font-style:normal;color:#ff6a00}
.mono{background:#ff7a52;color:#1a0a05;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:20px}
.who b{display:block;font-weight:600}.who div span,.muted{color:var(--muted)}.who div span{font-size:14px}
h1{margin:18px 0 6px;font-size:clamp(1.7rem,1.3rem + 1.6vw,2.3rem);line-height:1.1;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
h1 em{font-style:normal}html[data-serif] h1 em,html[data-p="nadir"] h1 em{font-family:var(--serif);font-style:italic;font-weight:400;font-size:1.12em;letter-spacing:0}html[data-p="locio"] h1 em,html[data-p="fundroad"] h1 em{color:var(--accent)}
.deco{display:none;gap:6px;margin-top:20px}html[data-p="locio"] .deco{display:flex}.deco i{width:26px;height:8px;border-radius:99px}
h2{margin:0 0 4px;font-size:1.25rem;font-weight:650;letter-spacing:-.01em}h3{margin:0 0 10px;font-size:15px;font-weight:600}h3::first-letter,.calhead strong::first-letter,.when::first-letter{text-transform:uppercase}
.facts{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px}.facts li{display:flex;gap:10px;align-items:center}.facts svg{width:18px;height:18px;flex:none}
.tag{margin:16px 0 0}.eyebrow{margin:18px 0 0;font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.note{margin:16px 0 0;padding:12px 14px;border-radius:var(--r);background:var(--soft);font-size:14px}
button,.btn{font:inherit;color:var(--ink);background:var(--card);border:1.5px solid var(--line);border-radius:var(--r);padding:10px 16px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:background-color .3s,border-color .3s,color .3s,transform .15s,box-shadow .15s}
button:hover:not(:disabled),.btn:hover{border-color:var(--accent);background:var(--soft)}button:active:not(:disabled),.btn:active{transform:scale(.98)}
button:focus-visible,a:focus-visible,input:focus-visible,textarea:focus-visible,[tabindex]:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.primary{background:var(--accent);border-color:var(--accent);color:var(--on);font-weight:650;padding:12px 22px;border-radius:var(--pill)}.primary:hover:not(:disabled),.primary.btn:hover{background:var(--accent);filter:brightness(.94);box-shadow:0 6px 16px -8px var(--accent)}
button:disabled{cursor:default}.primary:disabled{opacity:.65}
.link{background:none;border:0;padding:6px 0;color:var(--muted);text-decoration:underline;text-underline-offset:3px;justify-self:start}.link:hover:not(:disabled){background:none;color:var(--ink)}
.cards{display:grid;gap:12px;margin-top:18px}
.pcard{display:grid;grid-template-columns:minmax(44px,auto) 1fr;gap:4px 14px;text-align:left;padding:16px;align-items:center;border-radius:calc(var(--r) + 4px);width:100%}.pcard .logo{grid-row:span 3;align-self:start}.pcard b{font-weight:650;font-size:1.05rem}.pcard .hook{grid-column:2;font-weight:700;font-size:.95rem;line-height:1.35}.pcard p{margin:0;grid-column:2;font-size:14px;line-height:1.45;color:var(--muted)}
.pcard:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 10px 24px -14px color-mix(in srgb,var(--ink) 50%,transparent)}
.pcard .avatar{width:44px;height:44px}.pcard .logo,.pcard .avatar{grid-column:1}.pcard b{grid-column:2}.pcard b:last-child{grid-row:1/span 2;align-self:center}
.picker{display:grid;gap:22px;margin-top:18px}
.calhead{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}.calhead strong{font-weight:600}
.calhead button{width:40px;height:40px;padding:0;border-radius:50%;font-size:20px;line-height:1}.calhead button:disabled{opacity:.35}
.dow,.days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px}
.dow span{text-align:center;font-size:12px;font-weight:600;color:var(--muted);padding:4px 0}
.days button{aspect-ratio:1;width:100%;min-width:0;padding:0;border:0;border-radius:var(--dayr,50%);background:none;color:color-mix(in srgb,var(--ink) 38%,var(--card));position:relative}
.days button.has{background:var(--soft);color:var(--ink);font-weight:700}.days button.has:hover{background:var(--accent);color:var(--on);transform:scale(1.1)}
.days button.on,.days button.on:hover{background:var(--ink);color:var(--card)}
.days button.today::after{content:"";position:absolute;left:50%;bottom:6px;width:4px;height:4px;margin-left:-2px;border-radius:50%;background:currentColor}
.wheelbox{position:relative;--ih:44px}
.wheelbox::before{content:"";position:absolute;left:0;right:0;top:calc(var(--ih)*2);height:var(--ih);border-radius:var(--r);background:var(--soft);border:1.5px solid var(--accent);pointer-events:none}
.wheel{position:relative;height:calc(var(--ih)*5);overflow-y:auto;scroll-snap-type:y mandatory;overscroll-behavior:contain;scrollbar-width:none;padding:calc(var(--ih)*2) 0;border-radius:var(--r);touch-action:pan-y;cursor:grab;-webkit-mask-image:linear-gradient(transparent,#000 32%,#000 68%,transparent);mask-image:linear-gradient(transparent,#000 32%,#000 68%,transparent);user-select:none}
.wheel::-webkit-scrollbar{display:none}.wheel.drag{cursor:grabbing}
.opt{height:var(--ih);display:flex;align-items:center;justify-content:center;scroll-snap-align:center;font-weight:600;font-size:1rem;font-variant-numeric:tabular-nums;font-family:var(--num);opacity:.28;transform:scale(.86);transition:opacity .25s,transform .25s,color .25s}
.opt[data-d="1"]{opacity:.6;transform:scale(.93)}.opt[data-d="2"]{opacity:.4;transform:scale(.89)}.opt[data-d="0"]{opacity:1;transform:scale(1.25);font-weight:700;color:var(--accent-text)}
.wheel:not(.plain) .opt:hover:not([data-d="0"]){opacity:.85}
.wheel.plain{height:auto;padding:0;overflow:visible;-webkit-mask-image:none;mask-image:none;display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px;scroll-snap-type:none;cursor:default}
.wheel.plain .opt{opacity:1;transform:none;border:1.5px solid var(--line);border-radius:var(--r);cursor:pointer;background:var(--card);color:var(--ink)}.wheel.plain .opt:hover{border-color:var(--accent);background:var(--soft)}
.wheelbox.plainbox::before,.wheelbox.plainbox+.slotgo{display:none}.slotgo{margin-top:12px;width:100%}
.tz{font-size:13px;margin:6px 0 0}
form{display:grid;gap:14px;margin-top:6px}.sum{margin:0;padding:12px 14px;border-radius:var(--r);background:var(--soft);font-weight:600}
label{display:block;font-size:14px;font-weight:600}label small{font-weight:400;color:var(--muted)}
input,textarea{display:block;width:100%;font:inherit;color:var(--ink);background:var(--card);border:1.5px solid var(--line);border-radius:var(--r);padding:11px 12px;margin-top:6px;transition:border-color .3s,box-shadow .3s,background-color .3s}
input:hover,textarea:hover{border-color:color-mix(in srgb,var(--ink) 40%,var(--bg))}input:focus,textarea:focus{border-color:var(--ink)}textarea{resize:vertical;min-height:84px}
.cols{display:grid;gap:14px}.legal{margin:0;font-size:13px;color:var(--muted)}
.err{margin:0;color:var(--err);font-weight:600}.err:empty{display:none}.hp{position:absolute;left:-9999px}
.done{text-align:center;padding:12px 0}.done:focus{outline:0}.done:not([hidden]) .check{animation:pop .55s cubic-bezier(.2,1.4,.4,1) both}.check path{stroke-dasharray:1;stroke-dashoffset:1;animation:draw .45s .3s ease-out forwards}
.check{width:56px;height:56px;margin:0 auto 12px;border-radius:50%;background:var(--accent);color:var(--on);display:grid;place-items:center}.check svg{width:28px;height:28px}
.when{margin:8px 0 2px;font-size:1.15rem;font-weight:650}.actions{display:grid;gap:10px;margin:22px auto 0;max-width:320px}
[hidden]{display:none!important}
@keyframes pop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}@keyframes draw{to{stroke-dashoffset:0}}@keyframes fadein{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
#pick:not([hidden]),#form:not([hidden]),#choose:not([hidden]),.done:not([hidden]){animation:fadein .35s ease-out}.pcard{animation:rise .5s ease-out both;animation-delay:calc(var(--i,0)*70ms)}
@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media(min-width:760px){.wrap{padding:48px 24px}.frame{grid-template-columns:300px minmax(0,1fr)}.frame.solo{display:block}.profile{border-bottom:0;border-right:1px solid var(--line);padding:36px 28px}.main{padding:36px}.avatar{width:88px;height:88px}}
@container (min-width:500px){.picker{grid-template-columns:minmax(0,1fr) 190px;gap:28px}.cols{grid-template-columns:1fr 1fr}.cards{grid-template-columns:1fr 1fr}.pcard:last-child:nth-child(odd){grid-column:1/-1}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.check path{stroke-dashoffset:0}}`;
/** Dérivés communs à tous les thèmes (--line, --muted, --soft suivent le fond et l'encre courants). */
const DERIVED = `:root,html[data-p]{--muted:color-mix(in srgb,var(--ink) 74%,var(--card));--line:color-mix(in srgb,var(--ink) 15%,var(--bg));--soft:color-mix(in srgb,var(--accent) 16%,var(--card))}`;
const shell = (title: string, th: Theme, body: string, script = "", opts: { chooser?: boolean; key?: string } = {}) => `<!doctype html><html lang="fr"${opts.chooser ? ` data-p="${h(opts.key)}"` : th.font === "bricolage" ? " data-serif" : ""}><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="${th.bg}"><title>${h(title)}</title>
${th.font ? `<link rel="preload" href="/rdv/assets/${{ bricolage: "bricolage", archivo: "archivo", geist: "geist", plex: "plex-400" }[th.font]}.woff2" as="font" type="font/woff2" crossorigin>` : ""}<style>${FONTS}${CSS}${DERIVED}:root{${cssVars(th)}}${opts.chooser ? Object.keys(PROJECTS).map((k) => `html[data-p="${k}"]{${cssVars(projectTheme(k))}}html[data-p="${k}"] .who[data-p="${k}"]{display:flex}html[data-p="${k}"] .pres[data-p="${k}"]{display:block}`).join("") : ""}</style><body><div class="wrap">${body}</div>${script ? `<script>${script}</script>` : ""}</body></html>`;

const ICON = {
  clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 6-3v10l-6-3"/></svg>`,
  phone: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>`,
  ok: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path pathLength="1" d="m5 12.5 4.5 4.5L19 7"/></svg>`,
};
/** Logo d'un projet : `side` pour la colonne de présentation (fond de la charte), `card` pour les cartes de choix. */
function logoHtml(key: string, where: "side" | "card") {
  const p = PROJECTS[key];
  if (p.logo === "avatar") return `<img class="avatar" src="/rdv/assets/nadir.webp" alt="" width="88" height="88">`;
  if (p.logo === "wordmark") return `<span class="logo" style="width:auto"><span class="wm">${h(p.name)}<i>.</i></span></span>`;
  if (p.logo === "monogram") return `<span class="logo mono" aria-hidden="true">S</span>`;
  const dark = where === "side" && p.imgOnSide !== p.img;
  return `<span class="logo${dark ? "" : ""}"><img src="/rdv/assets/${dark ? p.imgOnSide : p.img}" alt="" width="44" height="44"></span>`;
}
/** Colonne de gauche : hôte ou projet, titre public, durée, lieu et texte d'accroche (un seul texte : l'accroche du thème, sinon la description). */
function profileHtml(th: Theme, title: string, t: Row, eyebrow = "", chooser = false) {
  const em = h(title).replace(/ avec (\S+)$/, " avec <em>$1</em>");
  const text = th.tagline || t.description || "";
  const who = chooser
    ? Object.keys(PROJECTS).map((k) => k === "nadir" ? `<div class="who" data-p="nadir">${logoHtml(k, "side")}<div><b>Nadir Daoudi</b><span>Votre hôte</span></div></div>`
      : `<div class="who" data-p="${k}">${logoHtml(k, "side")}<div><b>${h(PROJECTS[k].name)}</b><span>Avec Nadir Daoudi</span></div></div>`).join("")
    : th.host ? `<div class="who">${th.portrait ? `<img class="avatar" src="/rdv/assets/${h(th.portrait)}" alt="Portrait de ${h(th.host)}" width="88" height="88">` : ""}<div><b>${h(th.host)}</b><span>Votre hôte</span></div></div>` : "";
  const pres = chooser ? Object.keys(PROJECTS).map((k) => `<div class="pres" data-p="${k}"><strong>${h(PROJECTS[k].hook)}</strong><p>${h(PROJECTS[k].blurb)}</p></div>`).join("") : "";
  return `<aside class="profile">${who}${eyebrow ? `<p class="eyebrow">${h(eyebrow)}</p>` : ""}<h1>${em}</h1>${pres}
    <ul class="facts">${t.duration_min ? `<li>${ICON.clock}<span>${t.duration_min} min</span></li>` : ""}<li>${t.location_kind === "phone" ? ICON.phone : ICON.video}<span>${h(KINDS[t.location_kind])}</span></li></ul>${!chooser && text ? `<p class="tag">${h(text)}</p>` : ""}${chooser ? `<div class="deco" aria-hidden="true">${["#2fd4b8", "#9b7bff", "#ff6a00", "#ff4f9a", "#3b82f6"].map((c) => `<i style="background:${c}"></i>`).join("")}</div>` : ""}</aside>`;
}
const chooseHtml = (hidden: boolean) => `<div id="choose"${hidden ? " hidden" : ""}><h2>Pour quel projet souhaitez-vous ce rendez-vous ?</h2><p class="muted tz">Choisissez celui qui vous concerne : la suite s'adapte.</p>
  <div class="cards">${["locio", "fundroad", "searchtide", "amens", "nadir"].map((k) => `<button type="button" class="pcard" data-k="${k}" style="--i:${["locio", "fundroad", "searchtide", "amens", "nadir"].indexOf(k)}">${logoHtml(k, "card").replace('class="logo"', `class="logo${k === "fundroad" ? "" : ""}"`)}<b>${h(PROJECTS[k].name)}</b><strong class="hook">${h(PROJECTS[k].hook)}</strong><p>${h(PROJECTS[k].blurb)}</p></button>`).join("")}</div></div>`;

function bookingPage(t: Row, project: Row | undefined, reschedule: Row | undefined, wanted = "") {
  const th = themeOf(t.theme, project?.color), title = publicName(t.name, t.theme), chooser = th.chooser;
  const key = reschedule?.project_key && PROJECTS[reschedule.project_key] ? reschedule.project_key as string : PROJECTS[wanted] ? wanted : "";
  const first = chooser ? projectTheme(key || "nadir") : th;
  const body = `<div class="frame">${profileHtml(first, title, t, first.host || chooser ? "" : project?.name, chooser)}
  <main class="main">${chooser ? chooseHtml(!!key) : ""}<div id="pick"${chooser && !key ? " hidden" : ""}>${chooser ? `<button type="button" class="link" id="change">← Changer de projet</button>` : ""}<h2>Choisissez un créneau</h2>${reschedule ? `<p class="note">Vous déplacez le rendez-vous du ${h(when(reschedule.start_ts, t.tz))}.</p>` : ""}<p class="muted tz" id="tz"></p><p class="err" id="pickErr" role="alert"></p>
    <div class="picker" id="cal"><div><div class="calhead"><button type="button" id="prev" aria-label="Mois précédent">‹</button><strong id="month" aria-live="polite"></strong><button type="button" id="next" aria-label="Mois suivant">›</button></div>
      <div class="dow" aria-hidden="true"><span>L</span><span>M</span><span>M</span><span>J</span><span>V</span><span>S</span><span>D</span></div><div id="days" class="days" role="group" aria-label="Calendrier mensuel"></div></div>
      <div><h3 id="dayLabel"></h3><div class="wheelbox" id="wbox"><div id="slots" class="wheel" role="listbox" tabindex="0" aria-label="Horaires disponibles : flèches haut et bas pour choisir, Entrée pour valider"></div></div><button type="button" class="primary slotgo" id="slotGo">Confirmer ce créneau</button></div></div>
    <p id="none" class="muted" hidden>Aucun créneau disponible pour le moment.</p></div>
    <form id="form" hidden><button type="button" class="link" id="back">← Changer de créneau</button><h2>Vos coordonnées</h2><p class="sum" id="chosen"></p>
      <label>Prénom et nom<input name="name" required maxlength="100" autocomplete="name"></label><label>E-mail<input name="email" type="email" required maxlength="200" autocomplete="email"></label>
      <div class="cols"><label>Téléphone <small>(facultatif)</small><input name="phone" type="tel" maxlength="40" autocomplete="tel"></label><label>Entreprise <small>(facultatif)</small><input name="company" maxlength="120" autocomplete="organization"></label></div>
      <label>Message <small>(facultatif)</small><textarea name="message" rows="3" maxlength="2000"></textarea></label>
      <input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"><p class="legal">Ces informations servent uniquement à organiser ce rendez-vous.</p><p class="err" id="err" role="alert"></p><button class="primary" id="go">${reschedule ? "Confirmer le nouveau créneau" : "Confirmer le rendez-vous"}</button></form>
    <div class="done" id="done" tabindex="-1" hidden><div class="check">${ICON.ok}</div><h2>Rendez-vous confirmé</h2><p class="when" id="doneWhen"></p><p class="muted tz" id="doneTz"></p><p id="doneText"></p>
      <div class="actions"><a id="meet" class="btn primary" hidden>Rejoindre Google Meet</a><a id="ics" class="btn">Ajouter à mon agenda</a><a id="manage" class="btn">Annuler ou déplacer</a></div></div></main></div>`;
  const script = `const slug=${JSON.stringify(t.slug)},resched=${JSON.stringify(reschedule?.token ?? "")},chooser=${chooser},goLabel=${JSON.stringify(reschedule ? "Confirmer le nouveau créneau" : "Confirmer le rendez-vous")};
const $=i=>document.getElementById(i),tz=Intl.DateTimeFormat().resolvedOptions().timeZone,p2=n=>String(n).padStart(2,"0"),key=(y,m,d)=>y+"-"+p2(m+1)+"-"+p2(d);
let chosen=0,grouped={},month=new Date(),minM=0,maxM=0,selDay="",project=${JSON.stringify(key)};
$("tz").textContent="Heures affichées dans votre fuseau : "+tz.replace("_"," ");
const dayKey=s=>{const d=new Date(s);return key(d.getFullYear(),d.getMonth(),d.getDate())},fmtLong=s=>new Date(s).toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long",year:"numeric"}),fmtHour=s=>new Date(s).toLocaleTimeString("fr-FR",{hour:"2-digit",minute:"2-digit"});
function setProject(k){project=k;document.documentElement.dataset.p=k;$("choose").hidden=true;$("pick").hidden=false;try{history.replaceState(null,"","?projet="+k)}catch{}document.querySelector("#pick h2").focus?.()}
if(chooser){for(const c of document.querySelectorAll(".pcard"))c.onclick=()=>{setProject(c.dataset.k);$("pick").querySelector("#change").focus()};
$("change").onclick=()=>{const prev=document.documentElement.dataset.p;document.documentElement.dataset.p="nadir";project="";$("pick").hidden=true;$("choose").hidden=false;try{history.replaceState(null,"",location.pathname)}catch{}document.querySelector(".pcard[data-k=\\""+prev+"\\"]")?.focus()}}
function render(){const y=month.getFullYear(),m=month.getMonth(),last=new Date(y,m+1,0).getDate(),off=(new Date(y,m,1).getDay()+6)%7,today=dayKey(Date.now()),box=$("days");
$("month").textContent=month.toLocaleDateString("fr-FR",{month:"long",year:"numeric"});$("prev").disabled=y*12+m<=minM;$("next").disabled=y*12+m>=maxM;box.replaceChildren();
for(let i=0;i<off;i++)box.append(document.createElement("span"));
for(let d=1;d<=last;d++){const k=key(y,m,d),b=document.createElement("button");b.type="button";b.textContent=d;b.dataset.k=k;b.setAttribute("aria-label",new Date(y,m,d).toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long"})+(grouped[k]?"":" : aucun créneau"));
if(k===today)b.classList.add("today");if(grouped[k]){b.classList.add("has");b.onclick=()=>pickDay(k)}else b.disabled=true;if(k===selDay){b.classList.add("on");b.setAttribute("aria-pressed","true")}box.append(b)}}
const plain=!(window.CSS&&CSS.supports("scroll-snap-type","y mandatory"))||/[?&]liste=1/.test(location.search);
const W=$("slots"),clamp=(i,n)=>Math.max(0,Math.min(n-1,i)),behav=()=>matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth";
let list=[],idx=0,raf=0,drag=null;
if(plain){W.classList.add("plain");$("wbox").classList.add("plainbox");W.removeAttribute("tabindex");W.setAttribute("aria-label","Horaires disponibles");$("slotGo").hidden=true}
const ih=()=>(W.firstElementChild&&W.firstElementChild.offsetHeight)||44;
function mark(i){idx=i;[...W.children].forEach((o,j)=>{o.dataset.d=Math.min(Math.abs(j-i),3);o.setAttribute("aria-selected",j===i?"true":"false")});if(W.children[i])W.setAttribute("aria-activedescendant",W.children[i].id)}
function go(i,b){i=clamp(i,list.length);mark(i);W.scrollTo({top:i*ih(),behavior:b||behav()})}
function pickDay(k){selDay=k;for(const b of $("days").querySelectorAll("button")){const on=b.dataset.k===k;b.classList.toggle("on",on);on?b.setAttribute("aria-pressed","true"):b.removeAttribute("aria-pressed")}
const [y,m,d]=k.split("-").map(Number);$("dayLabel").textContent=new Date(y,m-1,d).toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long"});
list=grouped[k];W.replaceChildren();list.forEach((s,i)=>{const o=document.createElement("div");o.id="o"+i;o.className="opt";o.setAttribute("role","option");o.dataset.ts=s;o.textContent=fmtHour(s);o.onclick=()=>{if(plain)choose(s);else if(!W.dataset.moved)go(i)};W.append(o)});
const at=Math.max(0,list.indexOf(chosen));mark(at);if(!plain)W.scrollTop=at*ih()}
W.addEventListener("scroll",()=>{if(plain)return;cancelAnimationFrame(raf);raf=requestAnimationFrame(()=>{const i=clamp(Math.round(W.scrollTop/ih()),list.length);if(i!==idx)mark(i)})});
W.addEventListener("keydown",e=>{if(plain)return;const m={ArrowDown:idx+1,ArrowUp:idx-1,PageDown:idx+3,PageUp:idx-3,Home:0,End:list.length-1}[e.key];if(m!==undefined){e.preventDefault();go(m)}else if(e.key==="Enter"){e.preventDefault();choose(list[idx])}});
W.addEventListener("pointerdown",e=>{if(plain||e.pointerType!=="mouse"||e.button!==0)return;drag={y:e.clientY,top:W.scrollTop};delete W.dataset.moved;W.style.scrollSnapType="none";W.classList.add("drag");W.setPointerCapture(e.pointerId)});
W.addEventListener("pointermove",e=>{if(!drag)return;const dy=e.clientY-drag.y;if(Math.abs(dy)>4)W.dataset.moved="1";W.scrollTop=drag.top-dy});
const endDrag=()=>{if(!drag)return;drag=null;W.style.scrollSnapType="";W.classList.remove("drag");go(clamp(Math.round(W.scrollTop/ih()),list.length));setTimeout(()=>delete W.dataset.moved)};
W.addEventListener("pointerup",endDrag);W.addEventListener("pointercancel",endDrag);
$("slotGo").onclick=()=>choose(list[idx]);
function choose(s){chosen=s;$("chosen").textContent=fmtLong(s)+" à "+fmtHour(s);$("pick").hidden=true;$("form").hidden=false;$("pickErr").textContent="";$("form").elements.name.focus()}
$("back").onclick=()=>{$("form").hidden=true;$("pick").hidden=false;pickDay(selDay);W.focus()};
$("prev").onclick=()=>{month.setMonth(month.getMonth()-1);render()};$("next").onclick=()=>{month.setMonth(month.getMonth()+1);render()};
async function load(){let j;try{const r=await fetch("/rdv/"+slug+"/slots?from="+Date.now()+"&to="+(Date.now()+${t.horizon_days} * 864e5));j=await r.json();if(!r.ok)throw 0}catch{$("none").textContent="Impossible de charger les créneaux. Rechargez la page.";$("none").hidden=false;$("cal").hidden=true;return}
const slots=j.slots.sort((a,b)=>a-b),g={};for(const s of slots)(g[dayKey(s)]??=[]).push(s);grouped=g;$("none").hidden=slots.length>0;$("cal").hidden=!slots.length;if(!slots.length)return;
const n=new Date(),f=new Date(slots[0]),l=new Date(slots[slots.length-1]);minM=n.getFullYear()*12+n.getMonth();maxM=l.getFullYear()*12+l.getMonth();month=new Date(f.getFullYear(),f.getMonth(),1);selDay=dayKey(slots[0]);render();pickDay(selDay)}
$("form").onsubmit=async e=>{e.preventDefault();$("err").textContent="";const d=Object.fromEntries(new FormData(e.target));$("go").disabled=true;$("go").textContent="Confirmation…";let r=null,j={};
try{r=await fetch("/rdv/"+slug+"/book",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...d,start:chosen,tz,project:chooser&&project?project:undefined,reschedule:resched||undefined})});j=await r.json().catch(()=>({}))}catch{}
$("go").disabled=false;$("go").textContent=goLabel;
if(!r){$("err").textContent="Connexion impossible : vérifiez votre réseau puis réessayez.";return}
if(!r.ok){if(r.status===409){chosen=0;$("form").hidden=true;$("pick").hidden=false;$("pickErr").textContent="Ce créneau vient d'être pris : choisissez-en un autre.";await load();return}$("err").textContent=j.error||"Une erreur est survenue, réessayez.";return}
$("form").hidden=true;$("done").hidden=false;$("doneWhen").textContent=fmtLong(chosen)+" à "+fmtHour(chosen);$("doneTz").textContent="Fuseau : "+tz.replace("_"," ");
$("doneText").textContent=j.mail?"Un e-mail de confirmation avec l'invitation vous a été envoyé.":"Gardez le lien d'annulation ci-dessous.";
$("manage").href=j.manage;if(j.ics)$("ics").href=j.ics;else $("ics").hidden=true;if(j.meet){$("meet").href=j.meet;$("meet").hidden=false}$("done").focus()};
load();`;
  return shell(title, first, body, script, { chooser, key: key || "nadir" });
}
function managePage(b: Row) {
  const th = bookingTheme(b), past = b.start_ts < Date.now(), live = b.status === "confirmed" && !past, title = publicName(b.type_name, b.theme);
  const who = b.project_key && PROJECTS[b.project_key] ? `<div class="who" style="display:flex">${logoHtml(b.project_key, "card")}<div><b>${h(PROJECTS[b.project_key].name)}</b><span>Avec Nadir Daoudi</span></div></div>`
    : th.host ? `<div class="who">${th.portrait ? `<img class="avatar" src="/rdv/assets/${h(th.portrait)}" alt="" width="88" height="88">` : ""}<div><b>${h(th.host)}</b><span>Votre hôte</span></div></div>` : "";
  const body = `<div class="frame solo"><main class="main">${who}<h1>${h(title)}</h1><p class="when">${h(when(b.start_ts, b.client_tz ?? b.tz))}</p><p class="muted">${h(KINDS[b.location_kind])} : ${h(where(b))}</p>
    ${b.status === "cancelled" ? `<p class="note">Ce rendez-vous est annulé. <a href="/rdv/${h(b.slug)}">Reprendre un créneau</a></p>` : past ? `<p class="note">Ce rendez-vous est passé.</p>`
      : `<div class="actions" style="margin-left:0"><a class="btn primary" href="/rdv/${h(b.slug)}?r=${h(b.token)}">Choisir un autre créneau</a><a class="btn" href="/rdv/c/${h(b.token)}/ics">Ajouter à mon agenda</a><button id="cancel">Annuler le rendez-vous</button></div><p id="msg" role="status"></p>`}</main></div>`;
  const script = live ? `document.getElementById("cancel").onclick=async()=>{if(!confirm("Annuler ce rendez-vous ?"))return;const r=await fetch(location.pathname+"/cancel",{method:"POST"});document.getElementById("msg").textContent=r.ok?"Rendez-vous annulé.":"Impossible d'annuler.";if(r.ok)setTimeout(()=>location.reload(),800)}` : "";
  return shell(title, th, body, script);
}

// ── Limitation par IP (mémoire du processus) ──
// shortcut: compteur en mémoire, remis à zéro au redémarrage ; suffisant pour une instance auto-hébergée, à persister si l'instance est très exposée.
const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs = 3600e3) {
  const now = Date.now(), list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > now - windowMs)) hits.delete(k);
  return list.length > max;
}

// ── Administration ──
const typeFields = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "2 à 41 caractères : minuscules, chiffres, tirets").refine((s) => !RESERVED.has(s), "Identifiant réservé"),
  name: z.string().trim().min(1).max(100), description: z.string().trim().max(1000).default(""),
  project_id: z.string().nullable().default(null),
  duration_min: z.number().int().min(5).max(480), location_kind: z.enum(["meet", "teams", "zoom", "phone", "other"]),
  location_value: z.string().trim().max(300).default(""),
  min_notice_h: z.number().int().min(0).max(720).default(4), buffer_min: z.number().int().min(0).max(120).default(0),
  horizon_days: z.number().int().min(1).max(180).default(60), step_min: z.number().int().min(5).max(240).default(30),
  tz: z.string().refine(validTz, "Fuseau inconnu").default(process.env.DAY_TZ ?? "Europe/Paris"),
  rules: z.partialRecord(z.enum(["0", "1", "2", "3", "4", "5", "6"]), z.array(z.tuple([z.string().regex(HM), z.string().regex(HM)]).refine(([a, b]) => a < b, "Début après la fin")).max(6)).default(WEEK as Record<string, [string, string][]>),
  active: z.boolean().default(true), theme: themeFields.nullable().default(null),
}).refine((v) => !["meet", "teams", "zoom"].includes(v.location_kind) || /^https:\/\/\S+$/.test(v.location_value) || (v.location_kind === "meet" && v.location_value === ""), { message: "Collez le lien https de la réunion", path: ["location_value"] });
const bad = (e: unknown) => e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")} : ${i.message}`).join(", ") : (e as Error).message;
/** Un lien Meet vide n'a de sens que si Google Agenda peut le créer à chaque réservation. */
const meetNeedsGoogle = (v: { location_kind: string; location_value: string }) => v.location_kind === "meet" && !v.location_value && providerOf()?.kind !== "google"
  ? "Collez un lien Meet, ou connectez Google Agenda pour qu'il soit créé automatiquement" : "";
const typeOut = (r: Row) => ({ ...r, theme: r.theme ? JSON.parse(r.theme) : null, rules: JSON.parse(r.rules), active: !!r.active, url: `${baseUrl()}/rdv/${r.slug}` });

export function listBookings(q: { project?: string; when?: string } = {}) {
  const w: string[] = [], a: any[] = [];
  if (q.project) { w.push("COALESCE(b.project_id, t.project_id) = ?"); a.push(q.project); }
  if (q.when === "upcoming") { w.push("b.status = 'confirmed' AND b.start_ts > ?"); a.push(Date.now()); }
  else if (q.when === "past") { w.push("b.start_ts <= ?"); a.push(Date.now()); }
  return db.prepare(`${joined} ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY b.start_ts ${q.when === "past" ? "DESC" : "ASC"} LIMIT 500`).all(...a) as Row[];
}
const hideToken = ({ token: _t, ...r }: Row) => r;

export function registerRdv(app: Hono, opts: { transport?: Mailer } = {}) {
  if (process.env.DEMO === "1") return; // coordonnées de clients : jamais en démonstration

  // Pages et API publiques, hors /api (aucune session requise)
  const live = (slug: string) => { const t = db.prepare("SELECT * FROM booking_types WHERE slug = ? AND active = 1").get(slug) as Row | undefined; return t && isEnabled("rdv") ? t : undefined; };
  const project = (t: Row) => t.project_id ? db.prepare("SELECT name, color FROM projects WHERE id = ?").get(t.project_id) as Row | undefined : undefined;
  const html = (c: any, s: string, status = 200) => c.html(s, status, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const gone = (c: any) => html(c, shell("Introuvable", themeOf(null), "<div class=\"frame solo\"><main class=\"main\"><h1>Page introuvable</h1><p class=\"muted\">Ce lien de réservation n'est plus actif.</p></main></div>"), 404);

  app.get("/rdv/feed/:file", (c) => {
    const given = c.req.param("file").replace(/\.ics$/, ""), good = feedToken();
    if (!isEnabled("rdv") || given.length !== good.length || !timingSafeEqual(Buffer.from(given), Buffer.from(good))) return c.body(null, 404);
    const rows = db.prepare(`${joined} WHERE b.status = 'confirmed' AND b.end_ts > ? ORDER BY b.start_ts`).all(Date.now() - 30 * 864e5) as Row[];
    return c.body(ics(rows, "PUBLISH", mailSetup()?.to ?? ""), 200, { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-store" });
  });
  // Polices et portrait du thème : fichiers fixes (liste blanche), servis sans session
  app.get("/rdv/assets/:file", (c) => {
    const f = c.req.param("file"), type = ASSETS[f];
    if (!type) return c.body(null, 404);
    return c.body(readFileSync(new URL(`./rdv-assets/${f}`, import.meta.url)), 200, { "Content-Type": type, "Cache-Control": "public, max-age=604800" });
  });
  app.get("/rdv/c/:token/ics", (c) => {
    const b = isEnabled("rdv") ? byToken(c.req.param("token")) : undefined;
    if (!b || b.status !== "confirmed") return gone(c);
    return c.body(ics([b], "PUBLISH", "", true), 200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="rendez-vous.ics"', "Cache-Control": "no-store" });
  });
  app.get("/rdv/c/:token", (c) => { const b = isEnabled("rdv") ? byToken(c.req.param("token")) : undefined; return b ? html(c, managePage(b)) : gone(c); });
  app.post("/rdv/c/:token/cancel", async (c) => {
    if (limited(`cancel:${clientIp(c)}`, 20)) return c.json({ error: "Trop de demandes" }, 429);
    const b = isEnabled("rdv") ? byToken(c.req.param("token")) : undefined;
    if (!b || b.start_ts < Date.now()) return c.json({ error: "Introuvable" }, 404);
    const done = cancel(b.id);
    if (!done) return c.json({ error: "Déjà annulé" }, 409);
    void after(done, "cancelled", opts);
    return c.json({ ok: true });
  });
  app.get("/rdv/:slug", (c) => {
    const t = live(c.req.param("slug"));
    if (!t) return gone(c);
    const old = c.req.query("r") ? byToken(c.req.query("r")!) : undefined;
    return html(c, bookingPage(t, project(t), old?.status === "confirmed" && old.type_id === t.id ? old : undefined, c.req.query("projet") ?? ""));
  });
  app.get("/rdv/:slug/slots", async (c) => {
    const t = live(c.req.param("slug"));
    if (!t) return c.json({ error: "Introuvable" }, 404);
    if (limited(`slots:${clientIp(c)}`, 300)) return c.json({ error: "Trop de demandes" }, 429);
    const from = Number(c.req.query("from")), to = Number(c.req.query("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 190 * 864e5) return c.json({ error: "Période invalide" }, 400);
    return c.json({ slots: freeSlots(t, from, to, Date.now(), await externalBusy(from, to)), tz: t.tz });
  });
  app.post("/rdv/:slug/book", async (c) => {
    const t = live(c.req.param("slug"));
    if (!t) return c.json({ error: "Introuvable" }, 404);
    if (limited(`book:${clientIp(c)}`, 8)) return c.json({ error: "Trop de réservations, réessayez plus tard" }, 429);
    let input: z.infer<typeof bookingFields>;
    try { input = bookingFields.parse(await c.req.json()); } catch { return c.json({ error: "Vérifiez le nom et l'e-mail" }, 400); }
    if (input.website) return c.json({ ok: true, manage: "/" }); // piège anti-robots : on fait semblant sans rien enregistrer
    try {
      const b = book(t, input, await externalBusy(input.start - 864e5, input.start + 864e5));
      await after(b, "created", opts);
      return c.json({ ok: true, manage: `/rdv/c/${b.token}`, ics: `/rdv/c/${b.token}/ics`, meet: (/^https:\/\//.test(link(byId(b.id) ?? b) ?? "") ? link(byId(b.id) ?? b) : undefined), mail: !!(opts.transport || mailSetup()) }, 201);
    } catch (e) {
      const m = (e as Error).message;
      return c.json({ error: m }, /plus disponible/.test(m) ? 409 : 400);
    }
  });

  // Administration (session ou clé principale ; /api/rdv est réservé à l'administrateur dans index.ts)
  app.get("/api/rdv", (c) => c.json({
    mail: !!mailSetup(), feed_url: feedUrl(), calendar: providerOf()?.name ?? null, meet_auto: providerOf()?.kind === "google",
    types: (db.prepare("SELECT * FROM booking_types ORDER BY name").all() as Row[]).map(typeOut),
    blocks: db.prepare("SELECT * FROM booking_blocks ORDER BY day").all(),
  }));
  app.get("/api/rdv/bookings", (c) => c.json(listBookings({ project: c.req.query("project"), when: c.req.query("when") }).map(hideToken)));
  app.post("/api/rdv/types", async (c) => {
    try {
      const v = typeFields.parse(await c.req.json()), id = randomUUID();
      if (v.project_id && !db.prepare("SELECT 1 FROM projects WHERE id = ?").get(v.project_id)) return c.json({ error: "Projet introuvable" }, 400);
      if (meetNeedsGoogle(v)) return c.json({ error: meetNeedsGoogle(v) }, 400);
      db.prepare(`INSERT INTO booking_types (id, slug, project_id, name, description, duration_min, location_kind, location_value, min_notice_h, buffer_min, horizon_days, step_min, tz, rules, active, theme, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, v.slug, v.project_id, v.name, v.description, v.duration_min, v.location_kind, v.location_value, v.min_notice_h, v.buffer_min, v.horizon_days, v.step_min, v.tz, JSON.stringify(v.rules), Number(v.active), v.theme ? JSON.stringify(v.theme) : null, Date.now());
      return c.json({ id, url: `${baseUrl()}/rdv/${v.slug}` }, 201);
    } catch (e) { return c.json({ error: /UNIQUE/.test((e as Error).message) ? "Cet identifiant existe déjà" : bad(e) }, 400); }
  });
  app.patch("/api/rdv/types/:id", async (c) => {
    const cur = db.prepare("SELECT * FROM booking_types WHERE id = ?").get(c.req.param("id")) as Row | undefined;
    if (!cur) return c.json({ error: "Introuvable" }, 404);
    try {
      const v = typeFields.parse({ ...cur, rules: JSON.parse(cur.rules), active: !!cur.active, theme: cur.theme ? JSON.parse(cur.theme) : null, ...(await c.req.json()) });
      if (v.project_id && !db.prepare("SELECT 1 FROM projects WHERE id = ?").get(v.project_id)) return c.json({ error: "Projet introuvable" }, 400);
      if (meetNeedsGoogle(v)) return c.json({ error: meetNeedsGoogle(v) }, 400);
      db.prepare(`UPDATE booking_types SET slug=?, project_id=?, name=?, description=?, duration_min=?, location_kind=?, location_value=?, min_notice_h=?, buffer_min=?, horizon_days=?, step_min=?, tz=?, rules=?, active=?, theme=? WHERE id=?`)
        .run(v.slug, v.project_id, v.name, v.description, v.duration_min, v.location_kind, v.location_value, v.min_notice_h, v.buffer_min, v.horizon_days, v.step_min, v.tz, JSON.stringify(v.rules), Number(v.active), v.theme ? JSON.stringify(v.theme) : null, cur.id);
      return c.json({ ok: true });
    } catch (e) { return c.json({ error: /UNIQUE/.test((e as Error).message) ? "Cet identifiant existe déjà" : bad(e) }, 400); }
  });
  // Supprimer un type supprime aussi ses RDV (cascade) : on propose plutôt de le désactiver tant qu'il a des RDV à venir.
  app.delete("/api/rdv/types/:id", (c) => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE type_id = ? AND status = 'confirmed' AND start_ts > ?").get(c.req.param("id"), Date.now()) as Row).n;
    if (n) return c.json({ error: `${n} rendez-vous à venir : annulez-les ou désactivez le type` }, 409);
    return db.prepare("DELETE FROM booking_types WHERE id = ?").run(c.req.param("id")).changes ? c.json({ ok: true }) : c.json({ error: "Introuvable" }, 404);
  });
  app.post("/api/rdv/bookings/:id/cancel", async (c) => {
    const done = cancel(c.req.param("id"));
    if (!done) return c.json({ error: "Introuvable ou déjà annulé" }, 404);
    void after(done, "cancelled", opts);
    return c.json({ ok: true });
  });
  app.post("/api/rdv/blocks", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    if (!DAY.test(b.day ?? "")) return c.json({ error: "Date AAAA-MM-JJ requise" }, 400);
    db.prepare("INSERT INTO booking_blocks (day, note) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET note = excluded.note").run(b.day, String(b.note ?? "").slice(0, 200));
    return c.json({ ok: true }, 201);
  });
  app.delete("/api/rdv/blocks/:day", (c) => db.prepare("DELETE FROM booking_blocks WHERE day = ?").run(c.req.param("day")).changes ? c.json({ ok: true }) : c.json({ error: "Introuvable" }, 404));
}

export function rdvTools(server: McpServer, readOnly: boolean) {
  const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
  server.registerTool("rdv_types", { description: "Types de rendez-vous et leur lien de réservation public (à envoyer au client), plus l'adresse du flux iCal d'abonnement." },
    async () => json({ feed_url: feedUrl(), types: (db.prepare("SELECT * FROM booking_types ORDER BY name").all() as Row[]).map(typeOut) }));
  server.registerTool("rdv_list", { description: "Rendez-vous réservés, filtrables par projet (id) et par période : upcoming (à venir), past, ou tous.",
    inputSchema: z.object({ project: z.string().optional(), when: z.enum(["upcoming", "past", "all"]).default("upcoming") }) },
    async ({ project, when }) => json(listBookings({ project, when }).map(hideToken)));
  if (readOnly) return;
  server.registerTool("rdv_cancel", { description: "Annule un rendez-vous (le client et vous recevez l'annulation par e-mail).", inputSchema: z.object({ id: z.string() }) },
    async ({ id }) => { const b = cancel(id); if (!b) throw new Error("Rendez-vous introuvable ou déjà annulé"); await after(b, "cancelled"); return json({ ok: true }); });
}

// Tableau de bord de l'accueil : chiffres clés, courbe des visites, rendez-vous de la semaine, visites par projet,
// pipeline des contacts et relances dues. Chaque bloc lit sa propre source ; un module inactif n'affiche aucun bloc.
import { useId, useMemo, useState, type ReactNode } from "react";
import { useData } from "./App";
import type { Overview as OverviewData } from "./api";
import { formatMeasure, type Column } from "./measures";
import { type Contact, type Summary, eur, stageName, today } from "./modules/shared";
import { Delta, EmptyBox, Pill, Skeleton, fmt } from "./ui";

type Go = (n: Record<string, string | undefined>) => void;
export type BoardProject = { id: string; name: string; color: string | null; series: Record<string, number> };
export type BoardTotal = { col: Column; now: { value: number | null; unit: string | null; mixed?: boolean }; before: { value: number | null } };
type Booking = { id: string; name: string; status: string; start_ts: number; end_ts: number; type_name: string; location_kind: string; project_name: string | null; project_color: string | null };

const PALETTE = ["var(--color-accent)", "var(--color-chart-2)", "var(--color-chart-3)", "var(--color-chart-4)"];
const PLACES: Record<string, string> = { meet: "Google Meet", teams: "Microsoft Teams", zoom: "Zoom", phone: "Téléphone", other: "Autre" };
const FUNNEL = ["new", "contacted", "qualified", "proposal", "won"] as const;
const KPI_ORDER = ["visitors", "leads", "clicks", "revenue", "mrr", "impressions"];

const shortDate = (d: Date) => d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
const hm = (ts: number) => new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
/** Pas « rond » (1, 2 ou 5 × 10ⁿ) pour graduer un axe. */
const niceStep = (x: number) => { const p = 10 ** Math.floor(Math.log10(Math.max(x, 1))); const m = x / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };

function Panel({ title, action, children, className = "" }: { title: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`min-w-0 rounded-[18px] border border-border bg-surface p-5 ${className}`}>
      <div className="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm text-muted">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" onClick={onClick} className="text-sm text-muted hover:text-ink">{children} →</button>;
}

/** Les trois premiers chiffres du portefeuille, dans l'ordre de la maquette : visites, leads, clics Google. */
function KpiRow({ totals }: { totals: BoardTotal[] }) {
  const picked = [...totals].sort((a, b) => KPI_ORDER.indexOf(a.col.key) - KPI_ORDER.indexOf(b.col.key)).slice(0, 3);
  if (!picked.length) return null;
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      {picked.map(({ col, now, before }) => (
        <div key={col.key} className="min-w-0 rounded-[18px] border border-border bg-surface px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="truncate text-sm text-muted">{col.label}</span>
            {!now.mixed && <Delta now={now.value} before={before.value} lowerIsBetter={col.lowerIsBetter} />}
          </div>
          <div className="kpi mt-3 truncate text-[28px] font-medium">
            {now.mixed ? "Devises mélangées" : now.value == null ? "—" : formatMeasure({ value: now.value, previous: null, unit: now.unit }, col.kind)}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Courbe des visiteurs par jour, tous sites confondus, remplie en dégradé. */
function VisitsCard({ days }: { days: number }) {
  const { data } = useData<OverviewData>(`/api/overview?days=${days}`);
  const gid = useId().replace(/:/g, "");
  if (!data) return <Skeleton className="h-[330px]" />;
  const pts = data.daily.map((d) => ({ day: d.day, v: d.visitors }));
  const now = data.sites.reduce((n, s) => n + s.traffic.visitors, 0);
  const before = data.sites.reduce((n, s) => n + s.trafficPrev.visitors, 0);
  const w = 600, h = 200;
  const step = niceStep(Math.max(...pts.map((p) => p.v), 1) / 3), max = step * 3;
  const xy = pts.map((p, i) => [pts.length > 1 ? (i / (pts.length - 1)) * w : 0, h - (p.v / max) * h] as const);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
  const labels = pts.length > 1 ? [0, 0.25, 0.5, 0.75, 1].map((f) => pts[Math.round(f * (pts.length - 1))].day) : [];
  return (
    <Panel title="Visiteurs par jour, tous sites" className="flex-1" action={<span className="flex items-center gap-2 text-xs text-muted"><Delta now={now} before={before} /> vs période précédente</span>}>
      <div className="kpi text-[30px] font-medium">{fmt(now)}</div>
      {pts.length < 2 ? <div className="mt-4"><EmptyBox>Pas encore assez de jours pour tracer la courbe.</EmptyBox></div> : (
        <div className="mt-4 flex gap-3">
          <div className="num flex flex-col justify-between pb-6 text-right text-[11px] text-muted" aria-hidden>
            {[3, 2, 1, 0].map((k) => <span key={k}>{fmt(step * k)}</span>)}
          </div>
          <div className="min-w-0 flex-1">
            <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="block h-[200px] w-full text-ink" role="img" aria-label={`${fmt(now)} visiteurs sur ${days} jours`}>
              <defs><linearGradient id={gid} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="currentColor" stopOpacity=".22" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></linearGradient></defs>
              <path d={`M0 ${h / 3}H${w}M0 ${(2 * h) / 3}H${w}`} stroke="var(--color-border)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
              <path d={`${line}V${h}H0Z`} fill={`url(#${gid})`} />
              <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
            </svg>
            <div className="num mt-2 flex justify-between text-[11px] text-muted">{labels.map((d, i) => <span key={i}>{shortDate(new Date(d + "T00:00:00"))}</span>)}</div>
          </div>
        </div>
      )}
    </Panel>
  );
}

/** Semaine en cours : un onglet par jour, les rendez-vous à venir du jour choisi. */
function WeekAgenda({ go }: { go: Go }) {
  const { data } = useData<Booking[]>("/api/rdv/bookings?when=upcoming");
  const now = dayStart(new Date());
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  const week = Array.from({ length: 7 }, (_, i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return d; });
  const [sel, setSel] = useState((now.getDay() + 6) % 7);
  const live = (data ?? []).filter((b) => b.status !== "cancelled");
  const on = (d: Date) => live.filter((b) => dayStart(new Date(b.start_ts)).getTime() === d.getTime());
  const list = on(week[sel]);
  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-[18px] border border-border bg-surface">
      <div className="flex items-center justify-between px-5 pt-4"><h2 className="text-sm text-muted">Rendez-vous de la semaine</h2><span className="num text-xs text-muted">{monday.toLocaleDateString("fr-FR", { month: "long", year: "numeric" })}</span></div>
      <div role="tablist" aria-label="Jours de la semaine" className="grid grid-cols-7 gap-1 px-3 pt-3 pb-3 text-center">
        {week.map((d, i) => {
          const active = i === sel, n = on(d).length, past = d < now;
          return (
            <button key={i} type="button" role="tab" aria-selected={active} onClick={() => setSel(i)}
              aria-label={`${d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}, ${n} rendez-vous`}
              className={`flex min-h-14 flex-col items-center justify-center rounded-xl py-1.5 ${active ? "bg-raised font-medium text-ink shadow-sm" : past ? "text-muted/60" : "text-muted hover:text-ink"}`}>
              <span className="text-xs capitalize">{d.toLocaleDateString("fr-FR", { weekday: "short" }).replace(".", "")}</span>
              <span className="num text-[17px]">{d.getDate()}</span>
              <span aria-hidden className={`mt-0.5 size-1 rounded-full ${n ? "bg-accent" : "bg-transparent"}`} />
            </button>
          );
        })}
      </div>
      <div className="flex flex-1 flex-col gap-3 border-t border-border bg-raised/50 p-4">
        {!data ? <Skeleton className="h-24" /> : !list.length ? (
          <p className="py-6 text-center text-sm text-muted">Aucun rendez-vous à venir ce jour-là.</p>
        ) : list.map((b) => (
          <article key={b.id} className="rounded-2xl border border-border bg-surface px-4 py-3 shadow-sm">
            <div className="flex items-start justify-between gap-2">
              <b className="min-w-0 text-sm font-semibold">{b.type_name} · {b.name}</b>
              {b.project_name && <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-raised px-2 py-0.5 text-xs"><span aria-hidden className="size-2 rounded-full" style={{ background: b.project_color ?? "var(--color-accent)" }} />{b.project_name}</span>}
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="num text-muted">{hm(b.start_ts)} – {hm(b.end_ts)}</span>
              <span className="rounded-lg border border-border px-2 py-1">{PLACES[b.location_kind] ?? b.location_kind}</span>
            </div>
          </article>
        ))}
      </div>
      <button type="button" onClick={() => go({ view: "rdv" })} className="border-t border-border px-5 py-3 text-left text-sm text-muted hover:text-ink">Voir l'agenda →</button>
    </section>
  );
}

/** Visites de chaque projet, regroupées en six périodes égales : barres groupées, une couleur par projet. */
function ProjectBars({ projects, go }: { projects: BoardProject[]; go: Go }) {
  const model = useMemo(() => {
    const keys = [...new Set(projects.flatMap((p) => Object.keys(p.series)))].sort();
    const n = Math.min(6, keys.length);
    if (!n) return null;
    const size = Math.ceil(keys.length / n);
    const chunks = Array.from({ length: Math.ceil(keys.length / size) }, (_, i) => keys.slice(i * size, (i + 1) * size));
    const top = projects.map((p) => ({ ...p, total: keys.reduce((s, k) => s + (p.series[k] ?? 0), 0) }))
      .filter((p) => p.total > 0).sort((a, b) => b.total - a.total).slice(0, 4)
      .map((p, i) => ({ ...p, fill: p.color ?? PALETTE[i % PALETTE.length], buckets: chunks.map((c) => c.reduce((s, k) => s + (p.series[k] ?? 0), 0)) }));
    const all = top.reduce((s, p) => s + p.total, 0);
    return { chunks, top, all, max: Math.max(...top.flatMap((p) => p.buckets), 1) };
  }, [projects]);
  return (
    <Panel title="Visites par projet">
      {!model || !model.top.length ? <EmptyBox>Aucune visite mesurée sur la période.</EmptyBox> : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="kpi text-[28px] font-medium">{fmt((model.top[0].total / model.all) * 100)} %</span>
            <span className="text-xs text-muted">des visites pour <button type="button" onClick={() => go({ view: "project", id: model.top[0].id })} className="text-ink hover:underline">{model.top[0].name}</button></span>
          </div>
          <div className="mt-3 mb-2 flex flex-wrap gap-4 text-xs">
            {model.top.map((p) => <span key={p.id} className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-sm" style={{ background: p.fill }} />{p.name}</span>)}
          </div>
          <div role="img" aria-label={`Visites par projet sur ${model.chunks.length} périodes`} className="grid h-[170px] items-end gap-3" style={{ gridTemplateColumns: `repeat(${model.chunks.length}, minmax(0, 1fr))` }}>
            {model.chunks.map((_, ci) => (
              <div key={ci} className="flex h-full items-end justify-center gap-1">
                {model.top.map((p) => <span key={p.id} className="w-full max-w-3 rounded-t" style={{ height: `${Math.max((p.buckets[ci] / model.max) * 100, 2)}%`, background: p.fill }} title={`${p.name} : ${fmt(p.buckets[ci])}`} />)}
              </div>
            ))}
          </div>
          <div className="num mt-2 grid gap-3 text-center text-[11px] text-muted" style={{ gridTemplateColumns: `repeat(${model.chunks.length}, minmax(0, 1fr))` }}>
            {model.chunks.map((c, i) => <span key={i}>{shortDate(new Date(c[0] + "T00:00:00"))}</span>)}
          </div>
        </>
      )}
    </Panel>
  );
}

/** Entonnoir : contacts ayant atteint au moins chaque étape (les perdus sont exclus). */
function PipelineFunnel({ go }: { go: Go }) {
  const { data: s } = useData<Summary>("/api/business");
  if (!s) return <Skeleton className="h-[330px]" />;
  const reached = FUNNEL.map((_, i) => FUNNEL.slice(i).reduce((n, k) => n + (s.stages[k] ?? 0), 0));
  const pct = reached.map((r) => (reached[0] ? r / reached[0] : 0));
  const band = (scale: number) => {
    const H = pct.map((p) => Math.max(p * 90 * scale, 3));
    const top: string[] = [], bottom: string[] = [];
    H.forEach((v, i) => {
      if (i) { top.push(`${100 * i} ${100 - H[i - 1]}`, `${100 * i + 50} ${100 - v}`); bottom.unshift(`${100 * i} ${100 + H[i - 1]}`, `${100 * i + 50} ${100 + v}`); }
      else { top.push(`0 ${100 - v}`); bottom.unshift(`0 ${100 + v}`); }
    });
    top.push(`500 ${100 - H[4]}`); bottom.unshift(`500 ${100 + H[4]}`);
    return `M${[...top, ...bottom].join("L")}Z`;
  };
  return (
    <Panel title="Pipeline des contacts" action={<LinkButton onClick={() => go({ view: "crm" })}>Voir les contacts</LinkButton>}>
      <div className="text-xs text-muted">En négociation <b className="num font-medium text-ink">{eur(s.pipelineValue)}</b> · gagnés ce mois <b className="num font-medium text-ink">{fmt(s.wonMonth)}</b></div>
      {!reached[0] ? <div className="mt-4"><EmptyBox>Aucun contact pour l'instant.</EmptyBox></div> : (
        <div className="mt-3 overflow-hidden rounded-2xl bg-raised">
          <div className="grid grid-cols-5 text-center">{reached.map((r, i) => <div key={i} className={`num py-3 text-[17px] font-medium ${i ? "border-l border-border" : ""}`}>{fmt(r)}</div>)}</div>
          <div className="relative h-[150px]">
            <svg viewBox="0 0 500 200" preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden>
              <path d={band(1)} fill="var(--color-control)" fillOpacity=".55" />
              <path d={band(0.6)} fill="var(--color-chart-4)" />
              <path d="M100 0V200M200 0V200M300 0V200M400 0V200" stroke="var(--color-border)" vectorEffect="non-scaling-stroke" />
            </svg>
            <div className="absolute inset-0 grid grid-cols-5 place-items-center">
              {pct.map((p, i) => <span key={i} className={`num rounded-full px-2.5 py-0.5 text-xs font-medium ${i === 4 ? "bg-accent text-on-accent" : "bg-ink text-surface"}`}>{fmt(p * 100)} %</span>)}
            </div>
          </div>
          <div className="grid grid-cols-5 text-center text-xs">{FUNNEL.map((k, i) => <div key={k} className={`truncate px-1 py-2.5 ${i ? "border-l border-border" : ""}`}>{stageName[k]}</div>)}</div>
        </div>
      )}
    </Panel>
  );
}

/** Relances prévues aujourd'hui ou en retard, les plus anciennes d'abord. */
function FollowUps({ go, projects }: { go: Go; projects: BoardProject[] }) {
  const { data } = useData<{ total: number; rows: Contact[] }>("/api/contacts?todo=1&limit=5");
  const proj = (id: string | null) => projects.find((p) => p.id === id);
  const late = (d: string) => Math.round((Date.parse(today()) - Date.parse(d)) / 86400000);
  return (
    <Panel title={`Contacts à relancer${data?.total ? ` · ${data.total}` : ""}`} action={<LinkButton onClick={() => go({ view: "crm", tab: "todo" })}>Tout voir</LinkButton>}>
      {!data ? <Skeleton className="h-32" /> : !data.rows.length ? <EmptyBox>Aucune relance due : tout est à jour.</EmptyBox> : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <thead><tr className="bg-raised text-left text-xs text-muted">
              <th className="rounded-l-xl px-3 py-2.5 font-medium">Contact</th><th className="px-3 py-2.5 font-medium">Projet</th><th className="px-3 py-2.5 font-medium">Étape</th>
              <th className="px-3 py-2.5 font-medium">Relance</th><th className="px-3 py-2.5 text-right font-medium">Valeur</th><th className="rounded-r-xl px-3 py-2.5"><span className="sr-only">Action</span></th>
            </tr></thead>
            <tbody>
              {data.rows.map((c) => {
                const d = c.next_at ? late(c.next_at) : 0, p = proj(c.project);
                const tone = d > 7 ? "negative" : d > 0 ? "warn" : "positive";
                const bar = tone === "negative" ? "bg-negative" : tone === "warn" ? "bg-warn" : "bg-positive";
                return (
                  <tr key={c.id} className="border-t border-border">
                    <td className="px-3 py-3"><b className="font-medium">{c.company || c.name}</b>{c.company && <div className="text-xs text-muted">{c.name}</div>}</td>
                    <td className="px-3 py-3">{p ? <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full" style={{ background: p.color ?? "var(--color-accent)" }} />{p.name}</span> : <span className="text-muted">—</span>}</td>
                    <td className="px-3 py-3"><Pill tone={c.stage === "proposal" ? "warn" : c.stage === "qualified" ? "positive" : "neutral"}>{stageName[c.stage]}</Pill></td>
                    <td className="w-48 px-3 py-3">
                      <div className="num flex justify-between gap-2 text-xs"><span>{d > 0 ? `${d} j de retard` : "aujourd'hui"}</span>{c.next_action && <span className="truncate text-muted" title={c.next_action}>{c.next_action}</span>}</div>
                      <div className="mt-1.5 h-1 rounded bg-raised"><div className={`h-1 rounded ${bar}`} style={{ width: `${Math.min(Math.max(d, 1) / 14, 1) * 100}%` }} /></div>
                    </td>
                    <td className="num px-3 py-3 text-right">{eur(c.value)}</td>
                    <td className="px-3 py-3 text-right"><button type="button" onClick={() => go({ view: "crm", tab: "todo", contact: c.id })} className="font-medium hover:text-accent">Relancer →</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

/** Le tableau de bord complet. `aside` remplace l'agenda quand le module Rendez-vous est inactif. */
export function AccueilBoard({ days, go, totals, projects, crm, rdv, aside }: {
  days: number; go: Go; totals: BoardTotal[]; projects: BoardProject[]; crm: boolean; rdv: boolean; aside?: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(340px,1fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <KpiRow totals={totals} />
          <VisitsCard days={days} />
        </div>
        {rdv ? <WeekAgenda go={go} /> : aside}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <ProjectBars projects={projects} go={go} />
        {crm && <PipelineFunnel go={go} />}
      </div>
      {crm && <FollowUps go={go} projects={projects} />}
    </div>
  );
}

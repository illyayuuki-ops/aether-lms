import { useEffect, useMemo, useState } from "react";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, LineChart, Line, Cell,
} from "recharts";
import {
  Printer, RefreshCw, Loader2, FileText, Settings2, ChevronDown, ChevronUp,
} from "lucide-react";
import { AdminLayout } from "@/components/layout/admin-layout";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";
import { cn } from "@/lib/utils";

// ─── Types ────────────────────────────────────────────────────────────────────

interface ReportData {
  period: string;
  year: number | null;
  month: number | null;
  startDate: string;
  endDate: string | null;
  totals: {
    sessions: number;
    uniqueStudents: number;
    avgDuration: number;
    totalMinutes: number;
    activeNow: number;
  };
  yearLevels: { yearLevel: string; sessions: number }[];
  byCourse: { degree: string; sessions: number; uniqueStudents: number; avgDuration: number }[];
  byCourseYear: { degree: string; yearLevel: string; sessions: number }[];
  peakHours: { hour: number; count: number }[];
  dailyTrend: { date: string; sessions: number }[];
  topStudents: {
    studentId: string; name: string; degree: string;
    yearLevel: string; visits: number; avgDuration: number;
  }[];
  busiestPcs: { pc: number; sessions: number }[];
  generatedAt: string;
}

type Period = "today" | "week" | "month" | "year" | "all";

// ─── Section registry ─────────────────────────────────────────────────────────
// Each entry is one toggle in the picker and one block on the page. Keeping
// them in a list means "what can be shown" has a single definition, so the
// picker and the report can never disagree.

const SECTIONS = [
  { id: "summary",      label: "Summary figures",        note: "Totals, averages, active now" },
  { id: "yearLevel",    label: "Usage by year level",    note: "1st–4th year breakdown" },
  { id: "byCourse",     label: "Usage by course",        note: "Sessions per program" },
  { id: "courseYear",   label: "Course × year table",    note: "Which group actually uses the library" },
  { id: "dailyTrend",   label: "Daily trend chart",      note: "Sessions per day" },
  { id: "peakHours",    label: "Peak hours chart",       note: "Busiest times of day" },
  { id: "busiestPcs",   label: "Busiest PCs",            note: "Station utilisation" },
  { id: "topStudents",  label: "Top students (named)",   note: "Includes student names — decide before printing" },
  { id: "aiInsights",   label: "AI insights",            note: "Generated commentary, if enabled" },
] as const;

type SectionId = typeof SECTIONS[number]["id"];

// Names are the sensitive part of a report, so they start switched OFF.
// Printing a student roster by accident is not something you can take back.
const DEFAULT_SECTIONS: Record<SectionId, boolean> = {
  summary: true,
  yearLevel: true,
  byCourse: true,
  courseYear: true,
  dailyTrend: true,
  peakHours: true,
  busiestPcs: true,
  topStudents: false,
  aiInsights: false,
};

const DEGREE_COLORS: Record<string, string> = {
  BSA: "#ca8a04", BSED: "#16a34a", BSHM: "#ea580c",
  BSIE: "#0891b2", BSIT: "#2563eb", BSP: "#9333ea",
  BSTM: "#db2777", KS: "#0d9488", LS: "#e11d48",
};
const colorFor = (d: string) => DEGREE_COLORS[d] ?? "#6b7280";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function formatHour(h: number): string {
  const suffix = h < 12 ? "AM" : "PM";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour} ${suffix}`;
}

function periodLabel(period: Period, year: number, month: number): string {
  switch (period) {
    case "today": return `Today — ${new Date().toLocaleDateString()}`;
    case "week":  return "Last 7 days";
    case "year":  return "Last 12 months";
    case "all":   return "All recorded time";
    default:      return `${MONTHS[month - 1]} ${year}`;
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function ReportsPage() {
  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPicker, setShowPicker] = useState(true);
  const [enabled, setEnabled] = useState<Record<SectionId, boolean>>(DEFAULT_SECTIONS);
  const [aiInsights, setAiInsights] = useState<string | null>(null);

  const now = new Date();
  const [period, setPeriod] = useState<Period>("month");
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);

  const { toast } = useToast();

  const load = async () => {
    setLoading(true);
    try {
      const token = localStorage.getItem("admin_token");
      const params = new URLSearchParams({ period });
      if (period === "month") {
        params.set("year", String(year));
        params.set("month", String(month));
      }
      const resp = await fetch(`/api/admin/analytics/report?${params}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!resp.ok) throw new Error("request failed");
      setData(await resp.json());
      setAiInsights(null);
    } catch {
      toast({ title: "Could not load the report", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [period, year, month]);

  // Only library hours are plotted: 7 AM–9 PM. Empty midnight hours made the
  // chart unreadable and wasted half the printed width.
  const libraryHours = useMemo(
    () => (data?.peakHours ?? []).filter((h) => h.hour >= 7 && h.hour <= 21),
    [data]
  );

  const peak = useMemo(() => {
    if (!libraryHours.length) return null;
    return libraryHours.reduce((a, b) => (b.count > a.count ? b : a));
  }, [libraryHours]);

  const toggle = (id: SectionId) =>
    setEnabled((prev) => ({ ...prev, [id]: !prev[id] }));

  const allOn = SECTIONS.every((s) => enabled[s.id]);

  const generateInsights = async () => {
    try {
      const token = localStorage.getItem("admin_token");
      const params = new URLSearchParams({ period });
      if (period === "month") {
        params.set("year", String(year));
        params.set("month", String(month));
      }
      const resp = await fetch(`/api/admin/analytics/ai-insights?${params}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const json = await resp.json();
      setAiInsights(json.insights ?? "No insights returned.");
    } catch {
      setAiInsights("Could not generate insights.");
    }
  };

  return (
    <AdminLayout>
      {/* Print styles live here rather than in a global sheet so the report is
          self-contained. `.no-print` marks everything the paper copy omits. */}
      <style>{`
        @media print {
          .no-print { display: none !important; }
          .print-body { margin: 0 !important; padding: 0 !important; }
          .print-block { break-inside: avoid; page-break-inside: avoid; }
          .print-page-break { break-before: page; page-break-before: always; }
          @page { size: A4 portrait; margin: 14mm; }
          body { background: #fff !important; }
          .print-plain { background: #fff !important; border-color: #ddd !important; }
          .print-text { color: #000 !important; }
        }
      `}</style>

      <div className="space-y-6">

        {/* ── Controls (never printed) ── */}
        <div className="no-print">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <h1 className="text-2xl font-display font-bold">Library Report</h1>
              <p className="text-sm text-muted-foreground mt-0.5">
                Choose what to include, then print or save as PDF.
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={load} disabled={loading} className="gap-2">
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                Refresh
              </Button>
              <Button
                onClick={() => window.print()}
                disabled={loading || !data}
                className="gap-2"
                data-testid="print-report"
              >
                <Printer className="w-4 h-4" /> Print / Save PDF
              </Button>
            </div>
          </div>

          {/* Period */}
          <div className="mt-4 flex flex-wrap items-center gap-3 bg-card border border-border rounded-2xl p-4">
            <span className="text-sm font-medium">Period</span>
            {(["today", "week", "month", "year", "all"] as Period[]).map((p) => (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                className={cn(
                  "px-3 py-1.5 rounded-lg text-sm border transition-colors",
                  period === p
                    ? "bg-primary text-primary-foreground border-primary"
                    : "border-border hover:bg-secondary"
                )}
              >
                {p === "today" ? "Today" : p === "week" ? "7 days"
                  : p === "month" ? "Month" : p === "year" ? "12 months" : "All"}
              </button>
            ))}
            {period === "month" && (
              <>
                <select
                  value={month}
                  onChange={(e) => setMonth(Number(e.target.value))}
                  className="px-3 py-1.5 rounded-lg border border-border bg-background text-sm"
                >
                  {MONTHS.map((m, i) => (
                    <option key={m} value={i + 1}>{m}</option>
                  ))}
                </select>
                <input
                  type="number"
                  value={year}
                  onChange={(e) => setYear(Number(e.target.value))}
                  className="w-24 px-3 py-1.5 rounded-lg border border-border bg-background text-sm"
                />
              </>
            )}
          </div>

          {/* Section picker */}
          <div className="mt-4 bg-card border border-border rounded-2xl overflow-hidden">
            <button
              onClick={() => setShowPicker((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-3 hover:bg-secondary/50 transition-colors"
            >
              <span className="flex items-center gap-2 text-sm font-medium">
                <Settings2 className="w-4 h-4" />
                Include in report
                <span className="text-xs text-muted-foreground font-normal">
                  ({SECTIONS.filter((s) => enabled[s.id]).length} of {SECTIONS.length})
                </span>
              </span>
              {showPicker ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>

            {showPicker && (
              <div className="px-4 pb-4 border-t border-border pt-3">
                <div className="flex items-center gap-3 mb-3">
                  <button
                    onClick={() =>
                      setEnabled(allOn
                        ? { ...DEFAULT_SECTIONS, topStudents: false, aiInsights: false, summary: false, yearLevel: false, byCourse: false, courseYear: false, dailyTrend: false, peakHours: false, busiestPcs: false }
                        : SECTIONS.reduce((acc, s) => ({ ...acc, [s.id]: true }), {} as Record<SectionId, boolean>))
                    }
                    className="text-xs text-primary hover:underline"
                  >
                    {allOn ? "Clear all" : "Select all"}
                  </button>
                  <span className="text-xs text-muted-foreground">
                    Student names are off by default.
                  </span>
                </div>

                <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {SECTIONS.map((s) => (
                    <label
                      key={s.id}
                      className={cn(
                        "flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition-colors",
                        enabled[s.id] ? "border-primary/40 bg-primary/5" : "border-border hover:bg-secondary/50"
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={enabled[s.id]}
                        onChange={() => toggle(s.id)}
                        className="mt-0.5 w-4 h-4 accent-current"
                        data-testid={`section-${s.id}`}
                      />
                      <span>
                        <span className="block text-sm font-medium leading-tight">{s.label}</span>
                        <span className="block text-xs text-muted-foreground mt-0.5">{s.note}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ── Report body (printed) ── */}
        {loading && !data ? (
          <div className="flex items-center justify-center py-24 text-muted-foreground no-print">
            <Loader2 className="w-6 h-6 animate-spin mr-2" /> Building report…
          </div>
        ) : !data ? (
          <div className="text-center py-24 text-muted-foreground no-print">
            <FileText className="w-10 h-10 mx-auto mb-3 opacity-40" />
            No data for this period.
          </div>
        ) : (
          <div className="print-body bg-white text-slate-900 rounded-2xl border border-border p-8 space-y-8">

            {/* Masthead — always shown, never optional: a report without a
                heading and period is not a report. */}
            <header className="border-b-2 border-slate-300 pb-4 print-block">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-xl font-bold tracking-tight print-text">
                    AETHER LMS — LIBRARY USAGE REPORT
                  </h2>
                  <p className="text-sm text-slate-600 mt-1">
                    {periodLabel(period, year, month)}
                  </p>
                </div>
                <div className="text-right text-xs text-slate-500">
                  <p>Generated</p>
                  <p className="font-mono">
                    {new Date(data.generatedAt).toLocaleString()}
                  </p>
                </div>
              </div>
            </header>

            {/* Summary */}
            {enabled.summary && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Summary
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
                  <Figure label="Total sessions"   value={data.totals.sessions.toLocaleString()} />
                  <Figure label="Unique students"  value={data.totals.uniqueStudents.toLocaleString()} />
                  <Figure label="Avg duration"     value={`${data.totals.avgDuration} min`} />
                  <Figure label="Total hours used" value={`${Math.round(data.totals.totalMinutes / 60)}`} />
                  <Figure label="Active right now" value={String(data.totals.activeNow)} />
                </div>
                {peak && (
                  <p className="text-xs text-slate-500 mt-3">
                    Busiest time: <strong>{formatHour(peak.hour)}</strong> ({peak.count} logins)
                  </p>
                )}
              </section>
            )}

            {/* Year level */}
            {enabled.yearLevel && data.yearLevels.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Usage by Year Level
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  {data.yearLevels.map((y) => (
                    <Figure
                      key={y.yearLevel}
                      label={`${y.yearLevel} Year`}
                      value={y.sessions.toLocaleString()}
                      sub={`${Math.round((y.sessions / Math.max(data.totals.sessions, 1)) * 100)}%`}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* By course */}
            {enabled.byCourse && data.byCourse.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Usage by Course
                </h3>
                <div style={{ width: "100%", height: Math.max(140, data.byCourse.length * 40) }}>
                  <ResponsiveContainer>
                    <BarChart
                      data={data.byCourse}
                      layout="vertical"
                      margin={{ left: 8, right: 24, top: 4, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" horizontal={false} />
                      <XAxis type="number" tick={{ fontSize: 11, fill: "#6b7280" }} />
                      <YAxis
                        type="category"
                        dataKey="degree"
                        width={64}
                        tick={{ fontSize: 11, fill: "#374151" }}
                      />
                      <Tooltip />
                      <Bar dataKey="sessions" radius={[0, 4, 4, 0]}>
                        {data.byCourse.map((c) => (
                          <Cell key={c.degree} fill={colorFor(c.degree)} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </section>
            )}

            {/* Course x year */}
            {enabled.courseYear && data.byCourseYear.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Course × Year Level
                </h3>
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
                      <th className="py-2 pr-4">Course</th>
                      <th className="py-2 pr-4">Year level</th>
                      <th className="py-2 text-right">Sessions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byCourseYear.map((r, i) => (
                      <tr key={i} className="border-b border-slate-200">
                        <td className="py-1.5 pr-4">{r.degree}</td>
                        <td className="py-1.5 pr-4">{r.yearLevel} year</td>
                        <td className="py-1.5 text-right font-mono">{r.sessions}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {/* Daily trend */}
            {enabled.dailyTrend && data.dailyTrend.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Daily Sessions
                </h3>
                <div style={{ width: "100%", height: 200 }}>
                  <ResponsiveContainer>
                    <LineChart data={data.dailyTrend} margin={{ left: 0, right: 12, top: 8, bottom: 4 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                      <XAxis
                        dataKey="date"
                        tick={{ fontSize: 10, fill: "#6b7280" }}
                        tickFormatter={(d: string) => d.slice(5)}
                        interval="preserveStartEnd"
                      />
                      <YAxis tick={{ fontSize: 10, fill: "#6b7280" }} width={32} />
                      <Tooltip />
                      <Line
                        type="monotone"
                        dataKey="sessions"
                        stroke="#2563eb"
                        strokeWidth={2}
                        dot={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </section>
            )}

            {/* Peak hours */}
            {enabled.peakHours && libraryHours.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Peak Hours
                </h3>
                <div style={{ width: "100%", height: 180 }}>
                  <ResponsiveContainer>
                    <BarChart data={libraryHours} margin={{ left: 0, right: 8, top: 8, bottom: 4 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                      <XAxis
                        dataKey="hour"
                        tick={{ fontSize: 10, fill: "#6b7280" }}
                        tickFormatter={(h: number) => formatHour(h)}
                        interval={1}
                      />
                      <YAxis tick={{ fontSize: 10, fill: "#6b7280" }} width={32} />
                      <Tooltip
                        labelFormatter={(h: number) => formatHour(h)}
                        formatter={(v: number) => [v, "logins"]}
                      />
                      <Bar dataKey="count" fill="#0891b2" radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </section>
            )}

            {/* Busiest PCs */}
            {enabled.busiestPcs && data.busiestPcs.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-3">
                  Busiest Stations
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  {data.busiestPcs.slice(0, 10).map((p) => (
                    <Figure key={p.pc} label={`PC ${p.pc}`} value={String(p.sessions)} compact />
                  ))}
                </div>
              </section>
            )}

            {/* Top students — named, opt-in */}
            {enabled.topStudents && data.topStudents.length > 0 && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-1">
                  Most Frequent Users
                </h3>
                <p className="text-xs text-slate-500 mb-3">
                  Contains student names — handle according to your data privacy policy.
                </p>
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-300 text-left text-xs uppercase text-slate-500">
                      <th className="py-2 pr-3">#</th>
                      <th className="py-2 pr-3">Name</th>
                      <th className="py-2 pr-3">Student ID</th>
                      <th className="py-2 pr-3">Course / Year</th>
                      <th className="py-2 pr-3 text-right">Visits</th>
                      <th className="py-2 text-right">Avg</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.topStudents.map((s, i) => (
                      <tr key={s.studentId} className="border-b border-slate-200">
                        <td className="py-1.5 pr-3 text-slate-400">{i + 1}</td>
                        <td className="py-1.5 pr-3 font-medium">{s.name}</td>
                        <td className="py-1.5 pr-3 font-mono text-xs">{s.studentId}</td>
                        <td className="py-1.5 pr-3">{s.degree} {s.yearLevel}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{s.visits}</td>
                        <td className="py-1.5 text-right font-mono">{s.avgDuration}m</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {/* AI insights — opt-in, clearly labelled as generated */}
            {enabled.aiInsights && (
              <section className="print-block">
                <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 mb-2">
                  AI-Generated Observations
                </h3>
                <p className="text-xs text-slate-500 mb-2">
                  Machine-generated commentary, not official statistics. Figures above are authoritative.
                </p>
                {!aiInsights ? (
                  <Button size="sm" variant="outline" onClick={generateInsights} className="no-print">
                    Generate
                  </Button>
                ) : (
                  <ul className="space-y-1.5 text-sm">
                    {aiInsights.split("\n").filter(Boolean).map((line, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="text-slate-400 shrink-0">•</span>
                        <span>{line.replace(/^[-•]\s*/, "")}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {/* Footer */}
            <footer className="border-t border-slate-300 pt-3 text-xs text-slate-500 flex justify-between print-block">
              <span>Aether LMS — generated from session records</span>
              <span>{periodLabel(period, year, month)}</span>
            </footer>
          </div>
        )}
      </div>
    </AdminLayout>
  );
}

// ─── Small figure tile ────────────────────────────────────────────────────────

function Figure({ label, value, sub, compact }: {
  label: string; value: string; sub?: string; compact?: boolean;
}) {
  return (
    <div className="border border-slate-200 rounded-lg p-3 print-plain">
      <p className="text-[11px] uppercase tracking-wide text-slate-500">{label}</p>
      <p className={cn("font-bold font-mono text-slate-900 print-text", compact ? "text-lg" : "text-2xl")}>
        {value}
      </p>
      {sub && <p className="text-xs text-slate-400 mt-0.5">{sub}</p>}
    </div>
  );
}

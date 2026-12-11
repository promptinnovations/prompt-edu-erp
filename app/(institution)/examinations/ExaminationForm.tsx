"use client";

import { useActionState, useMemo, useState } from "react";
import { createExaminationAction } from "./actions";
import { currentMonthIST } from "../../../services/datetime/ist";

/** KEMHS-style "create from template": picking one only pre-fills the Name
 *  (and the closest matching Exam type, if the institution has one). It
 *  writes nothing by itself — the exam is created by the normal Create button. */
const EXAM_TEMPLATES: Array<{ label: string; hint: string }> = [
  { label: "Monthly Test", hint: "monthly" },
  { label: "Mid Term 1", hint: "mid" },
  { label: "Mid Term 2", hint: "mid" },
  { label: "Term 1", hint: "term" },
  { label: "Term 2", hint: "term" },
  { label: "Term 3", hint: "term" },
  { label: "Series Test 1", hint: "series" },
  { label: "Series Test 2", hint: "series" },
  { label: "Series Test 3", hint: "series" },
  { label: "Pre Model", hint: "model" },
  { label: "Model", hint: "model" },
  { label: "Madrasa Term 1", hint: "term" },
  { label: "Madrasa Term 2", hint: "term" },
  { label: "Madrasa Term 3", hint: "term" },
];

interface ExamTypeOption { id: string; name: string; category: string | null; periodicity: string | null; is_daily_assessment: boolean }

/** §418 "for concerned institution an option for choosing between Academic/
 *  Islamic also should be there at the create exam" — only shown for a
 *  'both'-mode institution (§407's education_mode); everyone else keeps
 *  the plain Exam type dropdown exactly as before. The track choice is
 *  purely a client-side FILTER on the existing exam_types.category field
 *  (§409) — nothing new is written to the database, "Islamic"/"Academic"
 *  was already there, this just makes it easy to find the right exam type
 *  among a long combined list instead of scrolling through both tracks. */
export default function ExaminationForm({
  examTypes, academicYears, educationMode,
}: {
  examTypes: ExamTypeOption[];
  academicYears: Array<{ id: string; name: string; is_current: boolean }>;
  educationMode: "academic" | "islamic" | "both";
}) {
  const [state, formAction, pending] = useActionState<{ error: string | null }, FormData>(createExaminationAction, { error: null });
  const [track, setTrack] = useState<"" | "academic" | "islamic">("");
  const [examTypeId, setExamTypeId] = useState("");
  const [name, setName] = useState("");
  const [typeKey, setTypeKey] = useState(0);
  const [yearId, setYearId] = useState(academicYears.find((y) => y.is_current)?.id ?? academicYears[0]?.id ?? "");

  const visibleExamTypes = useMemo(() => {
    if (!track) return examTypes;
    const wanted = track === "academic" ? "academic" : "islamic";
    return examTypes.filter((t) => (t.category ?? "").toLowerCase() === wanted);
  }, [examTypes, track]);

  // §Daily Assessment "integrated directly into the existing Exam Create ->
  // Exam Type workflow": selecting the Daily Assessment exam type swaps the
  // free-text Name field for a Register month picker instead --
  // createExamination() auto-names/dates the register from whichever month
  // is picked here (defaulting to the current month) and reuses that
  // month's row if one already exists, so there is nothing else to type.
  // §"fix it so that i can create a daily assessment of a past month for
  // entering marks" — this picker is what was missing: previously the
  // month was always the server's current_date with no way to choose a
  // past (or future) one, and renaming the register afterwards didn't
  // change which month it actually represented.
  const selectedType = visibleExamTypes.find((t) => t.id === examTypeId) ?? visibleExamTypes[0];
  const isDailyAssessment = selectedType?.is_daily_assessment ?? false;
  const currentYearMonth = useMemo(() => currentMonthIST(), []);
  const [registerMonth, setRegisterMonth] = useState(currentYearMonth);

  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2">
      {educationMode === "both" ? (
        <div>
          <label className="mb-1 block text-xs text-zinc-500">Track</label>
          <select
            value={track}
            onChange={(e) => setTrack(e.target.value as "" | "academic" | "islamic")}
            className="rounded-lg border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
          >
            <option value="">All</option>
            <option value="academic">Academic</option>
            <option value="islamic">Islamic</option>
          </select>
        </div>
      ) : null}
      <div>
        <label className="mb-1 block text-xs text-zinc-500">Start from template</label>
        <select
          defaultValue=""
          onChange={(e) => {
            const t = EXAM_TEMPLATES.find((x) => x.label === e.target.value);
            if (!t) return;
            const yr = academicYears.find((y) => y.id === yearId)?.name;
            setName(yr ? `${t.label} ${yr}` : t.label);
            const isMadrasa = t.label.startsWith("Madrasa");
            const match = visibleExamTypes.find((x) => !x.is_daily_assessment && x.name.toLowerCase().includes(t.hint) && (isMadrasa ? (x.category ?? "").toLowerCase() === "islamic" || x.name.toLowerCase().includes("madrasa") : true));
            if (match) { setExamTypeId(match.id); setTypeKey((k) => k + 1); }
          }}
          className="rounded-lg border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
        >
          <option value="">Blank exam</option>
          {EXAM_TEMPLATES.map((t) => <option key={t.label} value={t.label}>{t.label}</option>)}
        </select>
      </div>
      <div>
        <label className="mb-1 block text-xs text-zinc-500">Exam type</label>
        <select
          key={typeKey}
          name="examTypeId"
          required
          defaultValue={examTypeId}
          onChange={(e) => setExamTypeId(e.target.value)}
          className="rounded-lg border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
        >
          <option value="" disabled>Choose…</option>
          {visibleExamTypes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}{t.periodicity ? ` (${t.periodicity})` : ""}{t.category ? ` — ${t.category}` : ""}
            </option>
          ))}
        </select>
        {visibleExamTypes.length === 0 ? (
          <p className="mt-1 text-xs text-amber-600">No exam types for this track yet — add one in Settings → Grading.</p>
        ) : null}
      </div>
      <div>
        <label className="mb-1 block text-xs text-zinc-500">Academic year</label>
        <select name="academicYearId" required value={yearId} onChange={(e) => setYearId(e.target.value)} className="rounded-lg border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400">
          {academicYears.map((y) => (
            <option key={y.id} value={y.id}>{y.name}</option>
          ))}
        </select>
      </div>
      {isDailyAssessment ? (
        <div className="max-w-xs">
          <label className="mb-1 block text-xs text-zinc-500">Register month</label>
          <input
            type="month"
            name="forDate"
            required
            value={registerMonth}
            max={currentYearMonth}
            onChange={(e) => setRegisterMonth(e.target.value)}
            className="rounded-lg border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
          />
          <p className="mt-1 text-xs text-zinc-500">
            Named &amp; dated from the month picked above — pick a past month (e.g. July or August) to create or reopen that
            month&apos;s register for entering marks. Reused automatically if that month&apos;s register already exists.
          </p>
          <input type="hidden" name="name" value="Daily Assessment" />
        </div>
      ) : (
        <div>
          <label className="mb-1 block text-xs text-zinc-500">Name</label>
          <input autoComplete="off" name="name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Term 1 Academic Main Exam" className="rounded-full border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400" />
        </div>
      )}
      <button type="submit" disabled={pending || visibleExamTypes.length === 0} className="rounded-full bg-[var(--brand)] px-3 py-1.5 text-sm text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
        Create
      </button>
      {state.error ? <span className="text-sm text-red-600">{state.error}</span> : null}
    </form>
  );
}

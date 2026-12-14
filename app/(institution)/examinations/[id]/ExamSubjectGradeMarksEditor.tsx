"use client";

import { useActionState, useState } from "react";
import { saveExamSubjectGradeMarksAction } from "../actions";
import type { ExamSubjectGradeMarkRow } from "../../../../modules/examination/service";
import { formatMarks } from "../../../../services/format/marks";

/** Total / pass marks for each subject AND grade (migration 0079) — the same
 *  idea as KEMHS's "Subjects & total marks": a subject lists the grades it is
 *  set for, each with its own Total and Pass box (English can be 40 for
 *  Grade 1 and 80 for Grade 10). Only the rows that were changed are saved. */
export default function ExamSubjectGradeMarksEditor({
  examinationId, rows, disabled,
}: { examinationId: string; rows: ExamSubjectGradeMarkRow[]; disabled: boolean }) {
  const [state, formAction, pending] = useActionState<{ error: string | null; saved?: string }, FormData>(
    saveExamSubjectGradeMarksAction, { error: null }
  );
  const keyOf = (r: ExamSubjectGradeMarkRow) => `${r.examSubjectId}|${r.classId}`;
  const [vals, setVals] = useState<Record<string, { max: string; pass: string }>>(() =>
    Object.fromEntries(rows.map((r) => [keyOf(r), { max: formatMarks(r.maxMarks), pass: formatMarks(r.passMarks) }]))
  );

  const subjects: Array<{ examSubjectId: string; name: string; rows: ExamSubjectGradeMarkRow[] }> = [];
  for (const r of rows) {
    let g = subjects.find((x) => x.examSubjectId === r.examSubjectId);
    if (!g) { g = { examSubjectId: r.examSubjectId, name: r.subjectName, rows: [] }; subjects.push(g); }
    g.rows.push(r);
  }
  subjects.sort((a, b) => a.name.localeCompare(b.name));

  const changed = rows.filter((r) => {
    const v = vals[keyOf(r)];
    return v && (v.max !== formatMarks(r.maxMarks) || v.pass !== formatMarks(r.passMarks));
  });
  const payload = JSON.stringify(changed.map((r) => ({
    examSubjectId: r.examSubjectId, classId: r.classId,
    maxMarks: Number(vals[keyOf(r)].max), passMarks: Number(vals[keyOf(r)].pass),
  })));
  const invalid = changed.some((r) => {
    const v = vals[keyOf(r)];
    const mx = Number(v.max), ps = Number(v.pass);
    return !(Number.isFinite(mx) && mx > 0 && Number.isFinite(ps) && ps >= 0 && ps <= mx) || v.max === "" || v.pass === "";
  });

  if (rows.length === 0) return null;

  const setAll = (g: { rows: ExamSubjectGradeMarkRow[] }, from: ExamSubjectGradeMarkRow) => {
    const src = vals[keyOf(from)];
    setVals((p) => ({ ...p, ...Object.fromEntries(g.rows.map((r) => [keyOf(r), { ...src }])) }));
  };

  return (
    <form action={formAction} className="mb-5 space-y-3">
      <input type="hidden" name="examinationId" value={examinationId} />
      <input type="hidden" name="entries" value={payload} />
      <p className="text-xs text-zinc-500">
        Set the total and pass marks for each grade separately — for example English can be 40 for Grade 1 and 80 for Grade 10.
      </p>
      <div className="overflow-x-auto rounded-card border">
        <table className="w-full text-sm">
          <thead className="bg-primary-50 text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
            <tr><th className="px-3 py-2">Subject</th><th className="px-3 py-2">Grade</th><th className="px-3 py-2">Total marks</th><th className="px-3 py-2">Pass marks</th><th className="px-3 py-2" /></tr>
          </thead>
          <tbody>
            {subjects.map((g) => g.rows.map((r, i) => {
              const v = vals[keyOf(r)];
              return (
                <tr key={keyOf(r)} className={`${i === 0 ? "border-t-2 border-sand-300" : "border-t"}`}>
                  <td className="px-3 py-1.5 font-medium">{i === 0 ? g.name : ""}</td>
                  <td className="px-3 py-1.5">{r.className}</td>
                  <td className="px-3 py-1.5">
                    <input autoComplete="off" inputMode="decimal" disabled={disabled} value={v.max} aria-label={`${g.name} grade ${r.className} total marks`}
                      onChange={(e) => setVals((p) => ({ ...p, [keyOf(r)]: { ...p[keyOf(r)], max: e.target.value } }))}
                      className="w-20 rounded-lg border px-2 py-1" />
                  </td>
                  <td className="px-3 py-1.5">
                    <input autoComplete="off" inputMode="decimal" disabled={disabled} value={v.pass} aria-label={`${g.name} grade ${r.className} pass marks`}
                      onChange={(e) => setVals((p) => ({ ...p, [keyOf(r)]: { ...p[keyOf(r)], pass: e.target.value } }))}
                      className="w-20 rounded-lg border px-2 py-1" />
                  </td>
                  <td className="px-3 py-1.5 text-xs">
                    {i === 0 && g.rows.length > 1 && !disabled ? (
                      <button type="button" className="underline text-zinc-600" onClick={() => setAll(g, r)}>Same for all grades</button>
                    ) : null}
                    {r.marksEntered > 0 ? <span className="text-zinc-400" title="Marks already entered">{r.marksEntered} entered</span> : null}
                  </td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>
      {!disabled ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <button type="submit" disabled={pending || changed.length === 0 || invalid}
            className="rounded-full bg-[var(--brand)] px-3 py-1.5 text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
            Save total marks{changed.length > 0 ? ` (${changed.length})` : ""}
          </button>
          {invalid ? <span className="text-xs text-red-600">Total must be above 0 and pass marks can&apos;t be more than the total.</span> : null}
          {state.saved ? <span className="text-zinc-500">{state.saved}</span> : null}
        </div>
      ) : <p className="text-xs text-zinc-500">Results are finalized — totals are locked.</p>}
      {state.error ? <p className="text-sm text-red-600">{state.error}</p> : null}
    </form>
  );
}

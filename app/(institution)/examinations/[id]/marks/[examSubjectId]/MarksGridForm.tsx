"use client";

import { Fragment, useActionState, useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { saveMarksAction, deleteMarkAction, correctMarkAction } from "../../../actions";
import ConfirmSubmitButton from "../../../../../components/ui/ConfirmSubmitButton";
import { formatMarks } from "../../../../../../services/format/marks";
import type { GradeUnit } from "../../../../../../modules/examination/grading";
import LiveGradeChip, { parseMarkInput, type LiveGradeBand } from "../../../../../components/exam/LiveGradeChip";

export interface GridStudent {
  student_id: string; student_name: string; admission_number: string;
  /** §"this (subject) should also be class wise, class should be specified
   *  on top" — used to group the grid into per-class sections with their
   *  own header, when this exam_subject's scope spans more than one class. */
  class_id: string; class_name: string | null; stage: string | null; section_name: string | null;
  mark_id: string | null; marks_obtained: string | null; is_absent: boolean; absence_kind?: string | null; entry_status: string | null;
  /** This grade's own total marks (migration 0079); falls back to the subject total. */
  grade_max?: string | null;
}

/** "Grade 5 A" style label — stage is left off (it's the institution's own
 *  grouping vocabulary, already implied by context on this page) so this
 *  stays compact as a grid section header. */
function classLabel(s: Pick<GridStudent, "class_name" | "section_name">): string {
  const parts = [s.class_name, s.section_name].filter((p): p is string => Boolean(p && p.trim()));
  return parts.length > 0 ? parts.join(" ") : "Unassigned class";
}

/** Edits a mark of any status (correctMark() — kept as its own
 *  history-preserving path rather than reusing the plain Save-marks form,
 *  which only ever touches 'draft' rows) — collapsed behind a small inline
 *  form, same "click Correct, fill in, Save" shape GradeBandRow's editing
 *  toggle uses elsewhere in the app. §"add edit & remove button ... student
 *  added mark entered" follow-up. */
function CorrectMarkRow({
  student, examinationId, examSubjectId,
}: { student: GridStudent; examinationId: string; examSubjectId: string }) {
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [absent, setAbsent] = useState(student.is_absent);
  const [state, formAction, pending] = useActionState<{ error: string | null }, FormData>(correctMarkAction, { error: null });
  // §Mark-edit fix: the form used to close the instant Save was pressed,
  // so a rejected correction (e.g. above the maximum) vanished silently.
  // It now closes only once the save has succeeded; an error stays visible.
  useEffect(() => {
    if (submitted && !pending) {
      setSubmitted(false);
      if (!state.error) setOpen(false);
    }
  }, [submitted, pending, state.error]);

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-xs text-zinc-500 underline hover:text-zinc-800">
        Correct
      </button>
    );
  }

  return (
    <form action={formAction} className="flex flex-wrap items-center justify-end gap-1.5" onSubmit={() => setSubmitted(true)}>
      <input type="hidden" name="examinationId" value={examinationId} />
      <input type="hidden" name="examSubjectId" value={examSubjectId} />
      <input type="hidden" name="markId" value={student.mark_id ?? ""} />
      <input autoComplete="off"
        name="newValue" type="number" step="0.01" min={0} defaultValue={formatMarks(student.marks_obtained)}
        disabled={absent} required={!absent}
        placeholder="Marks" className="w-20 rounded-full border px-2 py-1 text-xs disabled:bg-zinc-100"
      />
      <label className="text-[11px] text-zinc-500">
        <input type="checkbox" name="isAbsent" checked={absent} onChange={(e) => setAbsent(e.target.checked)} /> AB
      </label>
      <input autoComplete="off" name="reason" required placeholder="Reason" className="w-32 rounded-full border px-2 py-1 text-xs" />
      <button type="submit" disabled={pending} className="rounded-full border px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-50">Save</button>
      <button type="button" onClick={() => setOpen(false)} className="text-xs text-zinc-500 hover:text-zinc-700">Cancel</button>
      {state.error ? <span className="text-xs text-red-600">{state.error}</span> : null}
    </form>
  );
}

export interface GridCeComponent { id: string; name: string; maxMarks: string }
export interface GridCeMark { student_id: string; ce_component_id: string; marks_obtained: string | null; is_absent: boolean; entry_status: string }

export type GridGradeBand = LiveGradeBand;

/** Live values of one row's inputs — the inputs stay uncontrolled (the
 *  form still posts them exactly as before); this mirror only exists so the
 *  Grade column can re-resolve on every keystroke. */
interface RowValues { te: string; absent: boolean; ce: Record<string, { v: string; ab: boolean }> }

/** The subject grade for one row: TE + every CE component (LiveGradeChip). */
function GradeCell({
  row, maxMarks, ceComponents, bands,
}: { row: RowValues; maxMarks: string; ceComponents: GridCeComponent[]; bands: GridGradeBand[] }) {
  const units: GradeUnit[] = [
    { max: Number(maxMarks), obtained: parseMarkInput(row.te), absent: row.absent },
    ...ceComponents.map((c) => ({ max: Number(c.maxMarks), obtained: parseMarkInput(row.ce[c.id]?.v ?? ""), absent: row.ce[c.id]?.ab ?? false })),
  ];
  return <LiveGradeChip units={units} bands={bands} />;
}

export default function MarksGridForm({
  students, examinationId, examSubjectId, canEnter, canCorrect, examinationClosed,
  ceComponents = [], ceMarks = [], maxMarks, gradeBands = [],
}: {
  students: GridStudent[];
  examinationId: string;
  examSubjectId: string;
  canEnter: boolean;
  /** §"1 for admin 2 for teachers" — admin/principal composite; can correct
   *  any mark regardless of examinationClosed. */
  canCorrect: boolean;
  /** §"admin will switch mark entry Open > Closed > Published > Archived"
   *  — true once the admin has closed mark entry for this examination;
   *  teachers (canEnter) can no longer write marks until it's reopened. */
  examinationClosed: boolean;
  /** §CE — one extra marks + absent column pair per CE component, saved by
   *  the same Save marks submit. */
  ceComponents?: GridCeComponent[];
  ceMarks?: GridCeMark[];
  /** This exam subject's TE maximum — the Grade column's denominator. */
  maxMarks: string;
  /** The examination's grade scale; empty -> the Grade column is hidden. */
  gradeBands?: GridGradeBand[];
}) {
  const ceByKey = new Map(ceMarks.map((m) => [`${m.ce_component_id}:${m.student_id}`, m]));
  const showGrade = gradeBands.length > 0;
  const [values, setValues] = useState<Record<string, RowValues>>(() =>
    Object.fromEntries(students.map((s) => [s.student_id, {
      te: formatMarks(s.marks_obtained),
      absent: s.is_absent,
      ce: Object.fromEntries(ceComponents.map((c) => {
        const m = ceByKey.get(`${c.id}:${s.student_id}`);
        return [c.id, { v: formatMarks(m?.marks_obtained), ab: m?.is_absent ?? false }];
      })),
    }]))
  );
  // One delegated listener instead of an onChange per input: the input
  // names already encode what changed (marks_<student>, absent_<student>,
  // ce_<component>_<student>, ceabsent_<component>_<student>).
  function onGridChange(e: FormEvent<HTMLDivElement>) {
    const t = e.target as HTMLInputElement;
    const parts = (t.name ?? "").split("_");
    const kind = parts[0];
    const studentId = parts[parts.length - 1];
    if (!["marks", "absent", "ce", "ceabsent"].includes(kind) || !studentId) return;
    setValues((prev) => {
      const row = prev[studentId];
      if (!row) return prev;
      const next: RowValues = { ...row, ce: { ...row.ce } };
      if (kind === "marks") next.te = t.value;
      else if (kind === "absent") next.absent = t.checked;
      else {
        const compId = parts[1];
        const cur = next.ce[compId] ?? { v: "", ab: false };
        next.ce[compId] = kind === "ce" ? { ...cur, v: t.value } : { ...cur, ab: t.checked };
      }
      return { ...prev, [studentId]: next };
    });
  }
  const [state, formAction, pending] = useActionState<{ error: string | null; savedAt?: number }, FormData>(saveMarksAction, { error: null });
  const [, deleteAction] = useActionState<{ error: string | null }, FormData>(deleteMarkAction, { error: null });

  // §Mark-edit fix: the Remove/Correct forms used to sit INSIDE this
  // save form — nested <form>s are invalid HTML (the browser drops the
  // inner tags when parsing, which also broke hydration). The save form is
  // now an empty element the grid inputs join via the `form` attribute, so
  // the per-row forms are ordinary, separate forms.
  const gridFormId = `marks-grid-${examSubjectId}`;
  // "1 for admin, 2 for teachers": teachers write while mark entry is
  // open; the admin/principal composite (canCorrect) can also fix the grid
  // after it's Closed (only Archived stops them — then canCorrect is false).
  const rowEditable = (canEnter && !examinationClosed) || canCorrect;
  // How far along the entry is: a student counts once a mark or "absent" is on the row.
  const entered = students.filter((s) => { const v = values[s.student_id]; return v && (v.te !== "" || v.absent); }).length;

  // Enter moves to the next student's marks box instead of submitting, so a
  // whole list can be typed from the keyboard without reaching for the mouse.
  function onGridKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const t = e.target as HTMLInputElement;
    if (e.key !== "Enter" || !t.name?.startsWith("marks_")) return;
    e.preventDefault();
    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>(`input[form="${gridFormId}"][name^="marks_"]:not(:disabled)`));
    const next = boxes[boxes.indexOf(t) + 1];
    if (next) { next.focus(); next.select(); }
  }

  return (
    <div className="space-y-4" onChange={onGridChange} onKeyDown={onGridKeyDown}>
      <form id={gridFormId} action={formAction}>
        <input type="hidden" name="examinationId" value={examinationId} />
        <input type="hidden" name="examSubjectId" value={examSubjectId} />
        {ceComponents.map((c) => <input key={c.id} type="hidden" name="ceComponentId" value={c.id} />)}
      </form>
      <div>
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
            <tr>
              <th className="hidden py-1.5 sm:table-cell">Admission #</th>
              <th className="py-1.5">Student</th>
              <th className="py-1.5">Marks</th>
              <th className="py-1.5">Absent</th>
              {ceComponents.map((c) => (
                <th key={c.id} className="py-1.5">{c.name} <span className="normal-case">/{formatMarks(c.maxMarks)}</span></th>
              ))}
              {showGrade ? <th className="py-1.5">Grade</th> : null}
              <th className="py-1.5" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {students.map((s, i) => {
              // §"admin will switch mark entry Open > Closed > Published >
              // Archived ... 2 for teachers" — a teacher can write marks
              // only while the examination isn't Closed; the per-mark
              // entry_status no longer gates this (the old submit/verify/
              // approve/lock chain is retired from the UI).
              const teacherCanEdit = rowEditable;
              // §"this (subject) should also be class wise, class should be
              // specified on the top" — students is already sorted class-
              // then-division-then-roll (sortRoster(), service.ts), so a
              // group boundary is just "the label changed from the row
              // before"; one header row above the first row of each group.
              const label = classLabel(s);
              const prevLabel = i > 0 ? classLabel(students[i - 1]) : null;
              const showHeader = label !== prevLabel;
              return (
              <Fragment key={s.student_id}>
              {showHeader ? (
                <tr key={`${s.class_id}-${s.section_name ?? ""}-header`} className="bg-zinc-50">
                  <td colSpan={5 + ceComponents.length + (showGrade ? 1 : 0)} className="py-1.5 px-1 text-xs font-semibold uppercase tracking-[0.06em] text-zinc-600">
                    {label}
                  </td>
                </tr>
              ) : null}
              <tr key={s.student_id}>
                <td className="hidden py-1.5 sm:table-cell">
                  <input type="hidden" form={gridFormId} name="studentId" value={s.student_id} />
                  {s.admission_number}
                </td>
                <td className="py-1.5">{s.student_name}</td>
                <td className="py-1.5">
                  <input autoComplete="off" form={gridFormId}
                    name={`marks_${s.student_id}`}
                    type="number" inputMode="decimal" enterKeyHint="next"
                    step="0.01" min={0} max={Number(s.grade_max ?? maxMarks)}
                    defaultValue={formatMarks(s.marks_obtained)}
                    disabled={!teacherCanEdit}
                    aria-label={`Marks for ${s.student_name}`}
                    className="min-h-9 w-24 rounded-full border px-3 py-1 text-sm disabled:bg-zinc-100 focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
                  />
                </td>
                <td className="py-1.5">
                  <input autoComplete="off" form={gridFormId}
                    name={`absent_${s.student_id}`}
                    type="checkbox"
                    defaultChecked={s.is_absent}
                    disabled={!teacherCanEdit}
                  />
                  <select form={gridFormId} name={`absencekind_${s.student_id}`} defaultValue={s.absence_kind ?? "absent"}
                    disabled={!teacherCanEdit} aria-label={`Kind of absence for ${s.student_name}`}
                    className="ml-1 rounded-full border px-1 py-0.5 text-[11px] disabled:bg-zinc-100">
                    <option value="absent">Absent</option>
                    <option value="medical">Medical</option>
                    <option value="exempted">Exempted</option>
                  </select>
                </td>
                {ceComponents.map((c) => {
                  const m = ceByKey.get(`${c.id}:${s.student_id}`);
                  const ceEditable = teacherCanEdit;
                  return (
                    <td key={c.id} className="py-1.5 whitespace-nowrap">
                      <input autoComplete="off" form={gridFormId}
                        name={`ce_${c.id}_${s.student_id}`}
                        type="number" step="0.01" min={0} max={Number(c.maxMarks)}
                        defaultValue={formatMarks(m?.marks_obtained)}
                        disabled={!ceEditable}
                        aria-label={`${c.name} for ${s.student_name}`}
                        className="w-16 rounded-full border px-2 py-1 text-sm disabled:bg-zinc-100 focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
                      />
                      <label className="ml-1 text-[11px] text-zinc-500">
                        <input autoComplete="off" form={gridFormId} type="checkbox" name={`ceabsent_${c.id}_${s.student_id}`} defaultChecked={m?.is_absent ?? false} disabled={!ceEditable} /> AB
                      </label>
                    </td>
                  );
                })}
                {showGrade ? (
                  <td className="py-1.5">
                    <GradeCell row={values[s.student_id]} maxMarks={s.grade_max ?? maxMarks} ceComponents={ceComponents} bands={gradeBands} />
                  </td>
                ) : null}
                <td className="py-1.5 text-right whitespace-nowrap">
                  <div className="inline-flex items-center justify-end gap-3">
                  {teacherCanEdit && s.mark_id && s.entry_status === "draft" ? (
                    <form action={deleteAction} className="inline">
                      <input type="hidden" name="examinationId" value={examinationId} />
                      <input type="hidden" name="examSubjectId" value={examSubjectId} />
                      <input type="hidden" name="markId" value={s.mark_id} />
                      <ConfirmSubmitButton message={`Remove ${s.student_name}'s mark entry?`} className="text-xs text-red-600 underline hover:text-red-800">
                        Remove
                      </ConfirmSubmitButton>
                    </form>
                  ) : null}
                  {canCorrect && s.mark_id ? (
                    <CorrectMarkRow student={s} examinationId={examinationId} examSubjectId={examSubjectId} />
                  ) : null}
                  </div>
                </td>
              </tr>
              </Fragment>
              );
            })}
          </tbody>
        </table>
        </div>
        {rowEditable ? (
          <div className="sticky bottom-0 mt-3 flex flex-wrap items-center gap-3 bg-white/95 py-2 backdrop-blur">
            <button type="submit" form={gridFormId} disabled={pending} className="rounded-full bg-[var(--brand)] px-6 py-2 text-sm font-medium text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
              {pending ? "Saving…" : "Save marks"}
            </button>
            <span className="text-sm text-zinc-600">{entered} of {students.length} entered{entered < students.length ? ` · ${students.length - entered} left` : " ✓"}</span>
            <span className="text-xs text-zinc-400">Press Enter to go to the next student</span>
          </div>
        ) : null}
        {canEnter && examinationClosed && !canCorrect ? (
          <p className="mt-2 text-xs text-zinc-500">Mark entry is closed for this examination — ask an admin to reopen it to make changes.</p>
        ) : null}
        {canCorrect && examinationClosed ? (
          <p className="mt-2 text-xs text-zinc-500">Mark entry is closed for teachers — as an admin you can still fix marks here.</p>
        ) : null}
        {state.error ? <p className="mt-2 text-sm text-red-600">{state.error}</p> : null}
        {!state.error && state.savedAt && !pending ? <p role="status" className="mt-2 text-sm text-emerald-700">Marks saved.</p> : null}
      </div>
    </div>
  );
}

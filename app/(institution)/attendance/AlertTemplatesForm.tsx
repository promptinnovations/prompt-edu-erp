"use client";

import { useActionState, useState } from "react";
import { saveAlertTemplatesAction } from "./actions";
import {
  ALERT_TEMPLATE_PLACEHOLDERS, DEFAULT_ABSENT_TEMPLATE, DEFAULT_LATE_TEMPLATE, renderAlertTemplate,
} from "../../../modules/attendance/alert-templates";

/** The two WhatsApp message templates (Absence, Late coming), with a live
 *  example underneath each box. Empty = the built-in wording. */
export default function AlertTemplatesForm({
  absent, late, schoolName, usesOfficialTemplates,
}: {
  absent: string | null; late: string | null; schoolName: string; usesOfficialTemplates: boolean;
}) {
  const [state, formAction, pending] = useActionState<{ error: string | null; saved?: boolean }, FormData>(saveAlertTemplatesAction, { error: null });
  const [absentText, setAbsentText] = useState(absent ?? DEFAULT_ABSENT_TEMPLATE);
  const [lateText, setLateText] = useState(late ?? DEFAULT_LATE_TEMPLATE);
  const example = (t: string, lateMinutes: number | null) =>
    renderAlertTemplate(t, { student: "Aisha Rahman", className: "Grade 4 A", date: new Date().toISOString().slice(0, 10), school: schoolName, lateMinutes });

  const box = (label: string, name: string, value: string, set: (v: string) => void, def: string, lateMinutes: number | null) => (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <label className="text-xs font-medium text-zinc-700" htmlFor={`tpl-${name}`}>{label}</label>
        <button type="button" onClick={() => set(def)} className="text-xs text-[var(--brand)] underline hover:text-[var(--brand-hover)]">Use the standard wording</button>
      </div>
      <textarea
        id={`tpl-${name}`} name={name} value={value} onChange={(e) => set(e.target.value)} rows={3} maxLength={1000}
        className="w-full rounded-lg border px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
      />
      <p className="mt-1 text-xs text-zinc-500"><span className="font-medium">Parents will see:</span> {example(value, lateMinutes)}</p>
    </div>
  );

  return (
    <form action={formAction} className="space-y-4">
      <p className="text-xs text-zinc-500">
        You can use: {ALERT_TEMPLATE_PLACEHOLDERS.map((p, i) => (
          <span key={p.token}>{i > 0 ? ", " : ""}<code className="rounded bg-zinc-100 px-1">{p.token}</code> {p.meaning}</span>
        ))}.
      </p>
      {box("Absence message", "absentTemplate", absentText, setAbsentText, DEFAULT_ABSENT_TEMPLATE, null)}
      {box("Late coming message", "lateTemplate", lateText, setLateText, DEFAULT_LATE_TEMPLATE, 15)}
      {usesOfficialTemplates ? (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          This school sends through WhatsApp&apos;s official platform. After changing the wording, ask Prompt Innovations to
          submit it to WhatsApp for approval again. Until then, parents keep getting the previously approved wording.
          The {"{late_by}"} part is not used there.
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <button type="submit" disabled={pending} className="rounded-full bg-[var(--brand)] px-4 py-1.5 text-sm text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
          {pending ? "Saving…" : "Save templates"}
        </button>
        {state.error ? <span className="text-sm text-red-600">{state.error}</span> : null}
        {state.saved ? <span className="text-sm text-emerald-700">Saved.</span> : null}
      </div>
    </form>
  );
}

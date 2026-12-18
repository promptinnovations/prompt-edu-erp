"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import {
  markAttendanceAction, loadAttendanceAlertsAction, sendAttendanceAlertsAction, logManualAlertAction,
} from "./actions";

export interface AttendanceStatusOption { id: string; label: string; is_default: boolean }
export interface GridStudent {
  student_id: string; student_name: string; admission_number: string;
  record_id?: string | null;
  status_id: string | null; is_late: boolean; late_minutes: number | null;
}
export interface AlertCandidate {
  studentId: string; studentName: string; admissionNumber: string;
  statusLabel: string; statusCode: string; countsAsPresent: boolean; isLate: boolean; lateMinutes: number | null;
  kind: "absent" | "late";
  phone: string | null; waNumber: string | null;
  selectedByDefault: boolean; alreadySent: "sent" | "manual" | null;
  defaultMessage: string;
}
export interface AlertSendSetup {
  mode: "omnio" | "green_api" | "none";
  absentTemplateReady: boolean;
  lateTemplateReady: boolean;
}

const markState: { error: string | null; marked?: number; alerts?: AlertCandidate[] } = { error: null };

type RowResult = { ok: boolean; reason?: string };

/**
 * Step 2 after saving: the teacher checks the names, then sends.
 *  - Automatic (OmnioSuite / GREEN-API): tick the parents, press Send.
 *    With OmnioSuite the wording is the Meta-approved template, so the
 *    message cannot be changed here; with GREEN-API it can.
 *  - Not set up: "Open WhatsApp" next to each name opens WhatsApp on the
 *    teacher's phone with the message already typed (free, one tap each).
 */
function AlertReview({
  alerts, setup, classId, sectionId, date, onClose,
}: {
  alerts: AlertCandidate[]; setup: AlertSendSetup; classId: string; sectionId: string; date: string; onClose: () => void;
}) {
  const auto = setup.mode !== "none";
  const canEditText = setup.mode !== "omnio";
  const [messages, setMessages] = useState<Record<string, string>>(() => Object.fromEntries(alerts.map((a) => [a.studentId, a.defaultMessage])));
  const [picked, setPicked] = useState<Set<string>>(() => new Set(alerts.filter((a) => a.selectedByDefault).map((a) => a.studentId)));
  const [editing, setEditing] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, RowResult>>({});
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [sending, startSending] = useTransition();

  const sendable = alerts.filter((a) => a.phone && picked.has(a.studentId) && !results[a.studentId]?.ok);
  const groups: Array<{ kind: "absent" | "late"; title: string; rows: AlertCandidate[]; ready: boolean }> = [
    { kind: "absent", title: "Absent", rows: alerts.filter((a) => a.kind === "absent"), ready: setup.absentTemplateReady },
    { kind: "late", title: "Late coming", rows: alerts.filter((a) => a.kind === "late"), ready: setup.lateTemplateReady },
  ];

  const toggle = (id: string, on: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  const send = () => {
    setError(null);
    startSending(async () => {
      const res = await sendAttendanceAlertsAction({
        classId, sectionId, date,
        alerts: sendable.map((a) => ({ studentId: a.studentId, message: (messages[a.studentId] ?? a.defaultMessage).trim() || a.defaultMessage })),
      });
      if (res.error) { setError(res.error); return; }
      setResults((prev) => ({ ...prev, ...Object.fromEntries((res.results ?? []).map((r) => [r.studentId, { ok: r.ok, reason: r.reason }])) }));
    });
  };

  const openWhatsApp = (a: AlertCandidate) => {
    setOpened((prev) => new Set(prev).add(a.studentId));
    void logManualAlertAction({ classId, sectionId, date, studentId: a.studentId });
  };

  const sentCount = Object.values(results).filter((r) => r.ok).length;
  const failedCount = Object.values(results).filter((r) => !r.ok).length;

  return (
    <div className="mt-4 rounded-card border border-amber-200 bg-amber-50 p-4">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-amber-900">Send WhatsApp to parents ({alerts.length})</h3>
        <button type="button" onClick={onClose} className="rounded-full border bg-white px-3 py-1 text-xs text-zinc-700 hover:bg-zinc-100">Close</button>
      </div>
      <p className="mb-3 text-xs text-amber-800">
        Attendance is saved. Check the names below{auto ? ", untick anyone who should not get a message, then press Send." : ", then tap \u201cOpen WhatsApp\u201d next to each name and press Send in WhatsApp."}
        {setup.mode === "omnio" ? " Messages use the school\u2019s approved template, so the wording is fixed." : null}
      </p>

      {groups.map((g) => g.rows.length === 0 ? null : (
        <div key={g.kind} className="mb-3">
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-amber-900">{g.title} ({g.rows.length})</h4>
          {auto && setup.mode === "omnio" && !g.ready ? (
            <p className="mb-1.5 text-xs text-red-600">The {g.title.toLowerCase()} template is not approved yet, so these cannot be sent automatically.</p>
          ) : null}
          <div className="space-y-2">
            {g.rows.map((a) => {
              const result = results[a.studentId];
              const isPicked = picked.has(a.studentId);
              const message = messages[a.studentId] ?? a.defaultMessage;
              return (
                <div key={a.studentId} className="rounded-card border border-amber-200 bg-white p-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {auto ? (
                      <input
                        type="checkbox" autoComplete="off" className="h-5 w-5"
                        checked={isPicked} disabled={!a.phone || Boolean(result?.ok)}
                        onChange={(e) => toggle(a.studentId, e.target.checked)}
                        aria-label={`Send to ${a.studentName}'s parent`}
                      />
                    ) : null}
                    <span className="text-sm font-medium text-zinc-900">{a.studentName}</span>
                    <span className="text-xs text-zinc-500">
                      {a.statusLabel}{a.kind === "late" && a.lateMinutes ? ` \u00b7 ${a.lateMinutes} min` : ""}
                      {a.phone ? ` \u00b7 ${a.phone}` : ""}
                    </span>
                    <span className="ml-auto flex items-center gap-2 text-xs">
                      {!a.phone ? <span className="text-red-600">No parent phone number</span> : null}
                      {result?.ok ? <span className="text-emerald-700">✓ Sent</span> : null}
                      {result && !result.ok ? <span className="text-red-600">{result.reason ?? "Not sent"}</span> : null}
                      {!result && a.alreadySent ? <span className="text-zinc-500">Already {a.alreadySent === "sent" ? "sent" : "messaged"} today</span> : null}
                      {!result && opened.has(a.studentId) ? <span className="text-emerald-700">Opened in WhatsApp</span> : null}
                    </span>
                  </div>
                  <div className="mt-1.5">
                    {editing === a.studentId && canEditText ? (
                      <textarea
                        value={message} rows={3} autoFocus
                        onChange={(e) => setMessages((prev) => ({ ...prev, [a.studentId]: e.target.value }))}
                        className="w-full rounded-lg border px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
                      />
                    ) : (
                      <p className="text-sm text-zinc-600">{message}</p>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {canEditText ? (
                        <button
                          type="button" onClick={() => setEditing(editing === a.studentId ? null : a.studentId)}
                          className="text-xs text-[var(--brand)] underline hover:text-[var(--brand-hover)]"
                        >{editing === a.studentId ? "Done" : "Edit message"}</button>
                      ) : null}
                      {!auto && a.waNumber ? (
                        <a
                          href={`https://wa.me/${a.waNumber}?text=${encodeURIComponent(message)}`}
                          target="_blank" rel="noopener noreferrer" onClick={() => openWhatsApp(a)}
                          className="rounded-full bg-[var(--brand)] px-3 py-1 text-xs text-white hover:bg-[var(--brand-hover)]"
                        >Open WhatsApp</a>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {auto ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button" onClick={send} disabled={sending || sendable.length === 0}
            className="rounded-full bg-[var(--brand)] px-4 py-1.5 text-sm text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
          >{sending ? "Sending\u2026" : `Send to ${sendable.length} parent${sendable.length === 1 ? "" : "s"}`}</button>
          {sentCount > 0 ? <span className="text-sm text-emerald-700">{sentCount} sent</span> : null}
          {failedCount > 0 ? <span className="text-sm text-red-600">{failedCount} not sent</span> : null}
          {error ? <span className="text-sm text-red-600">{error}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export default function AttendanceGridForm({
  students, statuses, classId, sectionId, date, canEnter, alertSetup,
}: {
  students: GridStudent[];
  statuses: AttendanceStatusOption[];
  classId: string;
  sectionId: string;
  date: string;
  canEnter: boolean;
  alertSetup: AlertSendSetup;
}) {
  const [state, formAction, pending] = useActionState(markAttendanceAction, markState);
  const alreadySaved = students.some((s) => s.record_id);
  // Saved attendance opens read-only; "Edit attendance" unlocks it. A day
  // with nothing saved yet opens ready to mark.
  const [editing, setEditing] = useState(!alreadySaved);
  const [alerts, setAlerts] = useState<AlertCandidate[] | null>(null);
  const [alertsKey, setAlertsKey] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();

  // After a successful Save: lock the grid and open the review list.
  useEffect(() => {
    if (typeof state.marked === "number") {
      setEditing(false);
      setAlerts(state.alerts && state.alerts.length > 0 ? state.alerts : null);
      setAlertsKey((k) => k + 1);
    }
  }, [state]);

  const defaultStatusId = statuses.find((s) => s.is_default)?.id ?? statuses[0]?.id ?? "";
  // Everybody starts as present (the default status); the teacher only taps
  // the ones who are not.
  const [sel, setSel] = useState<Record<string, string>>(() => Object.fromEntries(students.map((s) => [s.student_id, s.status_id ?? defaultStatusId])));
  const [late, setLate] = useState<Record<string, boolean>>(() => Object.fromEntries(students.map((s) => [s.student_id, s.is_late])));
  const labelOf = new Map(statuses.map((st) => [st.id, st.label]));
  const counts = new Map<string, number>();
  for (const s of students) { const l = labelOf.get(sel[s.student_id]) ?? "\u2014"; counts.set(l, (counts.get(l) ?? 0) + 1); }
  const lateCount = students.filter((s) => late[s.student_id]).length;
  const locked = !canEnter || !editing;

  const openAlerts = () => {
    setLoadError(null);
    startLoading(async () => {
      const res = await loadAttendanceAlertsAction({ classId, sectionId, date });
      if (res.error) { setLoadError(res.error); return; }
      if (!res.alerts || res.alerts.length === 0) { setLoadError("Nobody is marked absent or late for this day."); setAlerts(null); return; }
      setAlerts(res.alerts as AlertCandidate[]);
      setAlertsKey((k) => k + 1);
    });
  };

  return (
    <div>
      <form action={formAction} className="space-y-3">
        <input type="hidden" name="classId" value={classId} />
        <input type="hidden" name="sectionId" value={sectionId} />
        <input type="hidden" name="date" value={date} />
        {students.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-zinc-50 px-3 py-2 text-sm">
            <span className="font-medium text-[var(--heading)]">{students.length} students</span>
            {[...counts.entries()].map(([l, n]) => <span key={l} className="text-zinc-600">{n} {l.toLowerCase()}</span>)}
            {lateCount > 0 ? <span className="text-zinc-600">{lateCount} late</span> : null}
            {!locked ? (
              <button
                type="button"
                onClick={() => { setSel(Object.fromEntries(students.map((s) => [s.student_id, defaultStatusId]))); setLate(Object.fromEntries(students.map((s) => [s.student_id, false]))); }}
                className="ml-auto rounded-full border border-[var(--border-subtle)] bg-white px-3 py-1 text-xs hover:bg-primary-50"
              >Everyone {labelOf.get(defaultStatusId)?.toLowerCase() ?? "present"}</button>
            ) : null}
          </div>
        ) : null}
        {canEnter && !editing && students.length > 0 ? (
          <p className="text-sm text-emerald-700">✓ Attendance saved for this day. Press &ldquo;Edit attendance&rdquo; to make a correction.</p>
        ) : null}
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
            <tr>
              <th className="hidden py-1.5 sm:table-cell">Admission #</th>
              <th className="py-1.5">Student</th>
              <th className="py-1.5">Status</th>
              <th className="py-1.5">Late</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {students.map((s) => (
              <tr key={s.student_id} className={sel[s.student_id] !== defaultStatusId || late[s.student_id] ? "bg-amber-50" : undefined}>
                <td className="hidden py-2 sm:table-cell">{s.admission_number}</td>
                <td className="py-2 pr-2">
                  <input type="hidden" name="studentId" value={s.student_id} />
                  {s.student_name}
                </td>
                <td className="py-1.5">
                  <input type="hidden" name={`status_${s.student_id}`} value={sel[s.student_id]} />
                  <select
                    value={sel[s.student_id]}
                    onChange={(e) => setSel((p) => ({ ...p, [s.student_id]: e.target.value }))}
                    disabled={locked}
                    aria-label={`${s.student_name} status`}
                    className="min-h-9 rounded-full border px-3 py-1 text-sm disabled:bg-zinc-100 focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
                  >
                    {statuses.map((st) => (
                      <option key={st.id} value={st.id}>{st.label}</option>
                    ))}
                  </select>
                </td>
                <td className="py-2">
                  <div className="flex items-center gap-2">
                    {late[s.student_id] ? <input type="hidden" name={`late_${s.student_id}`} value="on" /> : null}
                    <input
                      autoComplete="off" type="checkbox" className="h-5 w-5"
                      checked={Boolean(late[s.student_id])} disabled={locked}
                      onChange={(e) => setLate((p) => ({ ...p, [s.student_id]: e.target.checked }))}
                      aria-label={`${s.student_name} came late`}
                    />
                    {late[s.student_id] ? (
                      <input autoComplete="off"
                        type="number" min={0} placeholder="min"
                        name={`lateMinutes_${s.student_id}`}
                        defaultValue={s.late_minutes ?? ""}
                        readOnly={locked}
                        aria-label={`${s.student_name} minutes late`}
                        className="w-16 rounded-full border px-2 py-1 text-sm read-only:bg-zinc-100 focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400"
                      />
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
            {students.length === 0 ? (
              <tr>
                <td colSpan={4} className="py-6 text-center text-zinc-500">No students enrolled in this section.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
        </div>
        {canEnter && students.length > 0 ? (
          <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-3 bg-white/95 px-1 py-2 backdrop-blur">
            {editing ? (
              <>
                <button type="submit" disabled={pending} className="rounded-full bg-[var(--brand)] px-6 py-2 text-sm font-medium text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
                  {pending ? "Saving\u2026" : "Save attendance"}
                </button>
                {alreadySaved ? (
                  <button type="button" onClick={() => { setEditing(false); setSel(Object.fromEntries(students.map((s) => [s.student_id, s.status_id ?? defaultStatusId]))); setLate(Object.fromEntries(students.map((s) => [s.student_id, s.is_late]))); }} disabled={pending} className="rounded-full border px-4 py-2 text-sm text-zinc-700 hover:bg-zinc-100">
                    Cancel
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <button type="button" onClick={() => { setEditing(true); setAlerts(null); }} className="rounded-full border border-[var(--brand)] px-5 py-2 text-sm font-medium text-[var(--brand)] hover:bg-primary-50">
                  Edit attendance
                </button>
                <button type="button" onClick={openAlerts} disabled={loading} className="rounded-full bg-[var(--brand)] px-5 py-2 text-sm font-medium text-white hover:bg-[var(--brand-hover)] disabled:opacity-50">
                  {loading ? "Loading\u2026" : "WhatsApp parents"}
                </button>
              </>
            )}
            {typeof state.marked === "number" && !editing ? <span className="text-sm text-emerald-700">✓ Saved for {state.marked} students</span> : null}
            {loadError ? <span className="text-sm text-zinc-600">{loadError}</span> : null}
          </div>
        ) : null}
        {state.error ? <p className="text-sm text-red-600">{state.error}</p> : null}
      </form>
      {alerts && alerts.length > 0 && !editing ? (
        <AlertReview
          key={alertsKey} alerts={alerts} setup={alertSetup}
          classId={classId} sectionId={sectionId} date={date} onClose={() => setAlerts(null)}
        />
      ) : null}
    </div>
  );
}

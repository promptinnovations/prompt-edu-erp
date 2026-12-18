"use client";

import { useActionState } from "react";
import { updateOmnioConfigAction, submitAttendanceTemplatesAction } from "./actions";

const inputClass =
  "w-full rounded-full border px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400 focus:border-indigo-400";

/** OmnioSuite (Meta's official WhatsApp platform) settings for one
 *  institution, and the button that sends the Absence / Late wording to Meta
 *  for approval. The saved key is never shown, only its last 4 characters. */
export default function OmnioConfigForm({
  institutionId, hasApiKey, apiKeyLast4, from, absentTemplate, lateTemplate,
}: {
  institutionId: string;
  hasApiKey: boolean;
  apiKeyLast4: string | null;
  from: string | null;
  absentTemplate: string | null;
  lateTemplate: string | null;
}) {
  const [state, formAction, pending] = useActionState<{ error: string | null; saved?: boolean }, FormData>(
    updateOmnioConfigAction, { error: null }
  );
  const [submitState, submitAction, submitting] = useActionState<
    { error: string | null; results?: Array<{ kind: string; ok: boolean; slug?: string; status?: string; error?: string }> },
    FormData
  >(submitAttendanceTemplatesAction, { error: null });

  return (
    <div className="space-y-4">
      <form action={formAction} className="grid gap-3 sm:grid-cols-2">
        <input type="hidden" name="institutionId" value={institutionId} />
        <div className="sm:col-span-2">
          <label className="mb-1 block text-xs text-zinc-500" htmlFor="omnio-key">
            Secret API key {hasApiKey ? <span className="text-emerald-700">(saved, ends …{apiKeyLast4}; leave blank to keep it)</span> : null}
          </label>
          <input
            id="omnio-key" name="apiKey" type="password" autoComplete="off"
            placeholder={hasApiKey ? "Leave blank to keep the saved key" : "sandesh_live_…"}
            className={inputClass}
          />
          {hasApiKey ? (
            <label className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500">
              <input type="checkbox" name="removeApiKey" autoComplete="off" /> Remove the saved key (stops automatic sending)
            </label>
          ) : null}
        </div>
        <div>
          <label className="mb-1 block text-xs text-zinc-500" htmlFor="omnio-from">Send from number (optional)</label>
          <input id="omnio-from" name="from" defaultValue={from ?? ""} placeholder="+91… (blank = account default)" autoComplete="off" className={inputClass} />
        </div>
        <div />
        <div>
          <label className="mb-1 block text-xs text-zinc-500" htmlFor="omnio-absent">Absence template name</label>
          <input id="omnio-absent" name="absentTemplate" defaultValue={absentTemplate ?? ""} placeholder="filled in by the button below" autoComplete="off" className={inputClass} />
        </div>
        <div>
          <label className="mb-1 block text-xs text-zinc-500" htmlFor="omnio-late">Late template name</label>
          <input id="omnio-late" name="lateTemplate" defaultValue={lateTemplate ?? ""} placeholder="filled in by the button below" autoComplete="off" className={inputClass} />
        </div>
        <div className="flex items-center gap-2 sm:col-span-2">
          <button type="submit" disabled={pending} className="rounded-full bg-zinc-900 px-3 py-1.5 text-sm text-white hover:bg-zinc-800 disabled:opacity-50">
            {pending ? "Saving…" : "Save"}
          </button>
          {state.error ? <span className="text-sm text-red-600">{state.error}</span> : null}
          {state.saved ? <span className="text-sm text-emerald-600">Saved.</span> : null}
        </div>
      </form>

      <form action={submitAction} className="rounded-lg bg-zinc-50 p-3">
        <input type="hidden" name="institutionId" value={institutionId} />
        <p className="mb-2 text-xs text-zinc-600">
          Sends the institution&apos;s Absence and Late wording (set on its Attendance page) to Meta for approval and fills in
          the two template names above. Approval usually takes from a few minutes to a day. Press it again after
          changing the wording.
        </p>
        <button
          type="submit" disabled={submitting || !hasApiKey}
          className="rounded-full border bg-white px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50"
        >
          {submitting ? "Submitting…" : "Submit Absence & Late templates for approval"}
        </button>
        {!hasApiKey ? <span className="ml-2 text-xs text-zinc-500">Save the API key first.</span> : null}
        {submitState.error ? <p className="mt-2 text-sm text-red-600">{submitState.error}</p> : null}
        {submitState.results ? (
          <ul className="mt-2 space-y-1 text-sm">
            {submitState.results.map((r) => (
              <li key={r.kind} className={r.ok ? "text-emerald-700" : "text-red-600"}>
                {r.kind === "absent" ? "Absence" : "Late"}:{" "}
                {r.ok ? `submitted as "${r.slug}" (status: ${r.status || "pending"})` : r.error}
              </li>
            ))}
          </ul>
        ) : null}
      </form>
    </div>
  );
}

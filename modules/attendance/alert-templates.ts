/**
 * PROMPT EDU ERP - WhatsApp absent / late alert templates.
 *
 * Pure helpers (no database, no server-only imports) so the attendance page
 * can show a live preview of a template while an admin edits it, and the
 * service can fill in the real message for each student.
 *
 * Placeholders a template may use:
 *   {student}  the student's full name
 *   {class}    class and division, e.g. "Grade 4 A"
 *   {date}     the attendance date, e.g. "18 Dec 2026"
 *   {school}   the institution's name
 *   {late_by}  " by 15 minutes" when minutes were entered, otherwise empty
 */

export type AlertKind = "absent" | "late";

export const DEFAULT_ABSENT_TEMPLATE =
  "Dear Parent, {student} ({class}) was ABSENT today, {date}, at {school}. Please contact the class teacher if you were not aware of this.";

export const DEFAULT_LATE_TEMPLATE =
  "Dear Parent, {student} ({class}) came LATE to {school} today, {date}{late_by}. Please help them reach on time.";

export const ALERT_TEMPLATE_PLACEHOLDERS: Array<{ token: string; meaning: string }> = [
  { token: "{student}", meaning: "student's name" },
  { token: "{class}", meaning: "class and division" },
  { token: "{date}", meaning: "date" },
  { token: "{school}", meaning: "institution name" },
  { token: "{late_by}", meaning: "\"by 15 minutes\" (late only)" },
];

export interface AlertTemplateVars {
  student: string;
  className: string;
  date: string; // YYYY-MM-DD
  school: string;
  lateMinutes?: number | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-18" -> "18 Dec 2026". Anything unexpected is returned as it is. */
export function formatAlertDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m) return isoDate;
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `${Number(m[3])} ${month} ${m[1]}` : isoDate;
}

export function renderAlertTemplate(template: string, vars: AlertTemplateVars): string {
  const lateBy = vars.lateMinutes && vars.lateMinutes > 0 ? ` by ${vars.lateMinutes} minute${vars.lateMinutes === 1 ? "" : "s"}` : "";
  return template
    .replaceAll("{student}", vars.student)
    .replaceAll("{class}", vars.className)
    .replaceAll("{date}", formatAlertDate(vars.date))
    .replaceAll("{school}", vars.school)
    .replaceAll("{late_by}", lateBy)
    .trim();
}

/** The template to use: the institution's own one, or the built-in wording. */
export function effectiveTemplate(kind: AlertKind, custom: { absent: string | null; late: string | null }): string {
  const own = (kind === "absent" ? custom.absent : custom.late)?.trim();
  return own || (kind === "absent" ? DEFAULT_ABSENT_TEMPLATE : DEFAULT_LATE_TEMPLATE);
}

/** Digits WhatsApp expects (country code, no "+"). A 10-digit number is taken
 *  as an Indian local number, the same rule the GREEN-API sender uses. */
export function toWhatsAppDigits(phone: string, countryCode = "91"): string {
  const digits = phone.replace(/\D/g, "").replace(/^0+/, "");
  return digits.length === 10 ? `${countryCode}${digits}` : digits;
}

/** Variables sent with an approved WhatsApp template (OmnioSuite / Meta).
 *  {late_by} is left out: Meta refuses an empty variable, and it is empty
 *  whenever no minutes were entered. */
export function officialTemplateVariables(vars: AlertTemplateVars): Record<string, string> {
  return { student: vars.student, class: vars.className || "-", date: formatAlertDate(vars.date), school: vars.school };
}

/** Turns the app's wording into the body Meta approves: {student} becomes
 *  {{ student }}, {late_by} is dropped. Returns an error message when Meta
 *  would refuse it (a variable as the very first or last thing). */
export function toOfficialTemplateBody(template: string): { body: string; error?: string } {
  const body = template
    .split("{late_by}").join("")
    .replace(/\{(student|class|date|school)\}/g, "{{ $1 }}")
    .replace(/[ \t]+([.,!?])/g, "$1")
    .trim();
  if (/^\{\{/.test(body) || /\}\}$/.test(body)) {
    return { body, error: "WhatsApp does not allow the message to start or end with a {placeholder}. Add a word before or after it." };
  }
  return { body };
}

export const OFFICIAL_TEMPLATE_SAMPLES: Record<string, string> = {
  student: "Aisha Rahman", class: "Grade 4 A", date: "18 Dec 2026", school: "Green Valley School",
};

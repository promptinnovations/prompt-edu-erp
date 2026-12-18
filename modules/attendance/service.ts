/**
 * PROMPT EDU ERP — Attendance module service.
 * ARCHITECTURE.md §D.6 (Attendance & leave), Phase 4 (§AA.2).
 *
 * attendance_statuses is institution CONFIGURATION (§K "never hard-code
 * institutional values") — nothing in this file assumes particular status
 * codes/labels; every lookup goes through attendance_statuses for the
 * calling institution. §36's one non-negotiable rule (exactly one row is
 * is_default=true) is enforced by seed data + the UI defaulting to it, not
 * by application logic hard-coding a status.
 *
 * Every function requires an explicit institutionId and runs through
 * db.withInstitutionContext, so RLS (§E Gate 2) and this institutionId
 * (§E Gate 1) must independently agree.
 */
import { z } from "zod";
import { getDbClient } from "../../services/db/client";
import { recordAudit } from "../../services/audit/audit-service";
import { notifyUser } from "../../services/notification/notification-service";
import { getWhatsAppProvider, type GreenApiCredentials, type WhatsAppProvider } from "../../services/notification/whatsapp-provider";
import { sendOmnioTemplate, type OmnioCredentials } from "../../services/notification/omnio-whatsapp-provider";
import type { DbClient } from "../../services/db/client";
import {
  renderAlertTemplate, effectiveTemplate, toWhatsAppDigits, officialTemplateVariables,
  DEFAULT_ABSENT_TEMPLATE, DEFAULT_LATE_TEMPLATE, type AlertKind,
} from "./alert-templates";
import { sortWithinDivision, sortRoster, sortClasses } from "../../services/academic/roster-order";

export interface AttendanceStatusRecord {
  id: string; code: string; label: string; counts_as_present: boolean; is_default: boolean;
}
export interface AttendanceGridRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null;
  record_id: string | null; status_id: string | null; is_late: boolean; late_minutes: number | null;
}
export interface AttendanceSummary {
  student_id: string; total_days: number; present_days: number; absent_days: number;
  late_days: number; present_percent: number;
}
export interface LeaveApplicationRecord {
  id: string; applicant_type: string; applicant_id: string; start_date: string; end_date: string;
  reason: string | null; status: string; reviewed_by: string | null; reviewed_at: string | null;
}

// ---------------------------------------------------------------------------
// Attendance statuses (config)
// ---------------------------------------------------------------------------
export async function listAttendanceStatuses(institutionId: string, authUserId: string): Promise<AttendanceStatusRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<AttendanceStatusRecord>(
      "select id, code, label, counts_as_present, is_default from attendance_statuses order by is_default desc, label"
    );
    return rows;
  });
}

const createStatusSchema = z.object({
  code: z.string().min(1).max(50),
  label: z.string().min(1).max(100),
  countsAsPresent: z.boolean().default(true),
  isDefault: z.boolean().default(false),
});

export async function createAttendanceStatus(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof createStatusSchema>
): Promise<AttendanceStatusRecord> {
  const data = createStatusSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    if (data.isDefault) {
      await scoped.query("update attendance_statuses set is_default = false where is_default = true");
    }
    const { rows } = await scoped.query<AttendanceStatusRecord>(
      `insert into attendance_statuses (institution_id, code, label, counts_as_present, is_default)
       values ($1, $2, $3, $4, $5)
       returning id, code, label, counts_as_present, is_default`,
      [institutionId, data.code, data.label, data.countsAsPresent, data.isDefault]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "attendance", entityType: "attendance_statuses", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

// ---------------------------------------------------------------------------
// Daily attendance grid (§D.6, mirrors the marks-grid pattern in §28)
// ---------------------------------------------------------------------------
export async function getAttendanceGrid(
  institutionId: string, authUserId: string, classId: string, sectionId: string, date: string
): Promise<AttendanceGridRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<AttendanceGridRow>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number,
              se.roll_number, s.gender,
              ar.id as record_id, ar.status_id, coalesce(ar.is_late, false) as is_late, ar.late_minutes
         from student_enrollments se
         join students s on s.id = se.student_id
         join academic_years ay on ay.id = se.academic_year_id and ay.is_current = true
         left join attendance_records ar on ar.student_id = s.id and ar.date = $3
        where se.class_id = $1 and se.section_id = $2 and se.status = 'active'`,
      [classId, sectionId, date]
    );
    // Roll-number order (male-alphabetical-then-female-alphabetical for
    // anyone without a roll number yet) rather than plain name sort.
    return sortWithinDivision(rows.map((r) => ({ ...r, full_name: r.student_name })));
  });
}

/** "Attendance > Monthly register" follow-up — one row per enrolled
 *  student, one column per calendar day of the given month, cell = the
 *  attendance status CODE recorded that day (or null if unmarked/no school
 *  day was taken). Deliberately returns a sparse `Map<studentId,
 *  Map<isoDate, statusCode>>` rather than a wide pre-pivoted row shape —
 *  the UI decides how many day-columns to render (28-31, weekends
 *  greyed out, etc.), this just supplies the underlying facts. */
export interface MonthlyRegisterRow { student_id: string; student_name: string; admission_number: string; roll_number: number | null; gender: string | null }
export interface MonthlyRegisterEntry { student_id: string; date: string; status_code: string }

export async function getMonthlyAttendanceRegister(
  institutionId: string, authUserId: string, classId: string, sectionId: string, year: number, month: number
): Promise<{ students: MonthlyRegisterRow[]; entries: MonthlyRegisterEntry[] }> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: rawStudents } = await scoped.query<MonthlyRegisterRow>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender
         from student_enrollments se
         join students s on s.id = se.student_id
         join academic_years ay on ay.id = se.academic_year_id and ay.is_current = true
        where se.class_id = $1 and se.section_id = $2 and se.status = 'active'`,
      [classId, sectionId]
    );
    const students = sortWithinDivision(rawStudents.map((r) => ({ ...r, full_name: r.student_name })));
    const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
    const { rows: entries } = await scoped.query<MonthlyRegisterEntry>(
      `select ar.student_id, to_char(ar.date, 'YYYY-MM-DD') as date, ast.code as status_code
         from attendance_records ar
         join attendance_statuses ast on ast.id = ar.status_id
        where ar.class_id = $1 and ar.section_id = $2
          and ar.date >= $3::date and ar.date < ($3::date + interval '1 month')`,
      [classId, sectionId, monthStart]
    );
    return { students, entries };
  });
}

const markAttendanceEntrySchema = z.object({
  studentId: z.string().uuid(),
  statusId: z.string().uuid(),
  isLate: z.boolean().default(false),
  lateMinutes: z.number().int().nonnegative().nullable().optional(),
});
const markAttendanceSchema = z.object({
  classId: z.string().uuid(),
  sectionId: z.string().uuid(),
  date: z.string().min(1),
  entries: z.array(markAttendanceEntrySchema),
});

/** Bulk upsert for one class/section/date — one call per "take attendance" submission. */
export async function markAttendance(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof markAttendanceSchema>
): Promise<{ marked: number }> {
  const data = markAttendanceSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    // §Speed: one statement for the whole class (was one round trip per
    // student — 40 students = 40 queries over the network per save).
    data.entries = [...new Map(data.entries.map((e) => [e.studentId, e])).values()]; // one row per student, last wins
    if (data.entries.length > 0) {
      await scoped.query(
        `insert into attendance_records
           (institution_id, student_id, class_id, section_id, date, status_id, is_late, late_minutes, marked_by)
         select $1, x.student_id, $2, $3, $4::date, x.status_id, x.is_late, x.late_minutes, $5
           from unnest($6::uuid[], $7::uuid[], $8::boolean[], $9::int[]) as x(student_id, status_id, is_late, late_minutes)
         on conflict (institution_id, student_id, date)
         do update set status_id = excluded.status_id, is_late = excluded.is_late,
                        late_minutes = excluded.late_minutes, section_id = excluded.section_id,
                        class_id = excluded.class_id, marked_by = excluded.marked_by, updated_at = now()`,
        [institutionId, data.classId, data.sectionId, data.date, userId,
          data.entries.map((e) => e.studentId), data.entries.map((e) => e.statusId),
          data.entries.map((e) => e.isLate), data.entries.map((e) => e.lateMinutes ?? null)]
      );
    }
    const marked = data.entries.length;
    await recordAudit(scoped, {
      institutionId, userId, action: "mark", module: "attendance", entityType: "attendance_records",
      entityId: data.classId, after: { classId: data.classId, sectionId: data.sectionId, date: data.date, count: marked },
    });
    return { marked };
  });
}

// ---------------------------------------------------------------------------
// Attendance summary (§D.6 / feeds the analytics engine in §N once approved
// data exists — this is the raw per-student rollup other modules read from)
// ---------------------------------------------------------------------------
export async function getStudentAttendanceSummary(
  institutionId: string, authUserId: string, studentId: string, fromDate: string, toDate: string
): Promise<AttendanceSummary> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ total: string; present: string; absent: string; late: string }>(
      `select
          count(*) as total,
          count(*) filter (where st.counts_as_present) as present,
          count(*) filter (where not st.counts_as_present) as absent,
          count(*) filter (where ar.is_late) as late
        from attendance_records ar
        join attendance_statuses st on st.id = ar.status_id
       where ar.student_id = $1 and ar.date between $2 and $3`,
      [studentId, fromDate, toDate]
    );
    const total = Number(rows[0]?.total ?? 0);
    const present = Number(rows[0]?.present ?? 0);
    return {
      student_id: studentId,
      total_days: total,
      present_days: present,
      absent_days: Number(rows[0]?.absent ?? 0),
      late_days: Number(rows[0]?.late ?? 0),
      present_percent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
    };
  });
}

export interface MonthlyAttendancePoint { month: string; present: number; absent: number; total: number }

/** §Student Profile feature (Summary tab attendance bar chart) — same date
 *  range as getStudentAttendanceSummary() above, just broken down by
 *  calendar month instead of collapsed into one total. Deliberately only
 *  present/absent (via counts_as_present), NOT a third "leave" bucket —
 *  this module's own header comment above states nothing here may assume
 *  particular status codes, and attendance_statuses only carries a
 *  present/not-present boolean, not a separate "is this specifically a
 *  leave, not just an absence" flag; a status named e.g. "On Leave" is
 *  still, structurally, just one more not-counts-as-present status. */
export async function getStudentMonthlyAttendance(
  institutionId: string, authUserId: string, studentId: string, fromDate: string, toDate: string
): Promise<MonthlyAttendancePoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ month: string; present: string; absent: string; total: string }>(
      `select to_char(ar.date, 'YYYY-MM') as month,
              count(*) filter (where st.counts_as_present) as present,
              count(*) filter (where not st.counts_as_present) as absent,
              count(*) as total
         from attendance_records ar
         join attendance_statuses st on st.id = ar.status_id
        where ar.student_id = $1 and ar.date between $2 and $3
        group by to_char(ar.date, 'YYYY-MM')
        order by month`,
      [studentId, fromDate, toDate]
    );
    return rows.map((r) => ({
      month: r.month, present: Number(r.present), absent: Number(r.absent), total: Number(r.total),
    }));
  });
}

// ---------------------------------------------------------------------------
// Leave applications (§D.6)
// ---------------------------------------------------------------------------
const applyForLeaveSchema = z.object({
  applicantType: z.enum(["student", "staff"]),
  applicantId: z.string().uuid(),
  startDate: z.string().min(1),
  endDate: z.string().min(1),
  reason: z.string().max(1000).nullable().optional(),
});

export async function applyForLeave(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof applyForLeaveSchema>
): Promise<LeaveApplicationRecord> {
  const data = applyForLeaveSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<LeaveApplicationRecord>(
      `insert into leave_applications (institution_id, applicant_type, applicant_id, start_date, end_date, reason)
       values ($1, $2, $3, $4, $5, $6)
       returning id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at`,
      [institutionId, data.applicantType, data.applicantId, data.startDate, data.endDate, data.reason ?? null]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "attendance", entityType: "leave_applications", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

export async function listLeaveApplications(
  institutionId: string, authUserId: string, status?: string
): Promise<LeaveApplicationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = status
      ? await scoped.query<LeaveApplicationRecord>(
          `select id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at
             from leave_applications where status = $1 order by created_at desc`,
          [status]
        )
      : await scoped.query<LeaveApplicationRecord>(
          `select id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at
             from leave_applications order by created_at desc`
        );
    return rows;
  });
}

/** A single applicant's own leave history, regardless of type — powers the
 *  new staff self-service "My leave" section on the Attendance page (§Page-4
 *  follow-up "each staff...should have a portion for applying leave from
 *  their own page"), mirroring listLeaveApplicationsForStudent()'s exact
 *  self-scoping shape below (never the institution-wide list, so applying
 *  for your own leave never needs a broad attendance.* permission). */
export async function listLeaveApplicationsForApplicant(
  institutionId: string, authUserId: string, applicantType: "student" | "staff", applicantId: string
): Promise<LeaveApplicationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<LeaveApplicationRecord>(
      `select id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at
         from leave_applications
        where applicant_type = $1 and applicant_id = $2
        order by created_at desc`,
      [applicantType, applicantId]
    );
    return rows;
  });
}

/** A student applicant's own leave history — used by the parent portal
 *  (§D.6 follow-up "parents log in need an option to apply for leave"),
 *  scoped to one already-verified-as-own-child studentId rather than the
 *  institution-wide listLeaveApplications() above, so a parent action never
 *  needs (and is never granted) the broad attendance.view/edit permission
 *  just to see their own child's leave requests. */
export async function listLeaveApplicationsForStudent(
  institutionId: string, authUserId: string, studentId: string
): Promise<LeaveApplicationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<LeaveApplicationRecord>(
      `select id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at
         from leave_applications
        where applicant_type = 'student' and applicant_id = $1
        order by created_at desc`,
      [studentId]
    );
    return rows;
  });
}

/** Leave applications whose [start_date, end_date] range covers `date`,
 *  restricted to student applicants currently enrolled in `classId` — the
 *  Attendance page's "leaves applied for THIS class, today" list (§D.6
 *  follow-up), rather than the institution-wide list every class used to
 *  share. */
export async function listLeaveApplicationsForClassOnDate(
  institutionId: string, authUserId: string, classId: string, date: string
): Promise<LeaveApplicationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<LeaveApplicationRecord>(
      `select la.id, la.applicant_type, la.applicant_id, la.start_date, la.end_date, la.reason, la.status,
              la.reviewed_by, la.reviewed_at
         from leave_applications la
         join student_enrollments se on se.student_id = la.applicant_id and se.status = 'active'
         join academic_years ay on ay.id = se.academic_year_id and ay.is_current = true
        where la.applicant_type = 'student' and se.class_id = $1
          and $2 between la.start_date and la.end_date
        order by la.created_at desc`,
      [classId, date]
    );
    return rows;
  });
}

/** Is `callerUserId` the class teacher (teacher_assignments.role_type =
 *  'class_teacher') of the class/section a student applicant is CURRENTLY
 *  enrolled in? The application-layer scoping gate that lets the
 *  attendance.leave.review_own_class permission mean "only MY class", not
 *  "any class" — same shape as mentoring's "assigned mentor only" rule
 *  (migration 0013) and portal's isOwnChild() self-scoping. A class-teacher
 *  assignment with section_id = null covers the whole class (every
 *  section); one with a section_id only covers that section. */
export async function isClassTeacherOfStudent(
  institutionId: string, authUserId: string, callerUserId: string, studentId: string
): Promise<boolean> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ ok: boolean }>(
      `select exists (
         select 1
           from student_enrollments se
           join academic_years ay on ay.id = se.academic_year_id and ay.is_current = true
           join teacher_assignments ta on ta.class_id = se.class_id
                and ta.role_type = 'class_teacher'
                and (ta.section_id is null or ta.section_id = se.section_id)
          where se.student_id = $1 and se.status = 'active' and ta.user_id = $2
       ) as ok`,
      [studentId, callerUserId]
    );
    return rows[0]?.ok ?? false;
  });
}

/** Whether `callerUserId` may approve/reject THIS leave application —
 *  unrestricted for attendance.edit holders (institution_admin/management),
 *  scoped to "my own class only" for attendance.leave.review_own_class
 *  holders (class teachers). The caller (server action) checks this AFTER
 *  requirePermission("attendance.edit") OR requirePermission
 *  ("attendance.leave.review_own_class") already confirmed the caller has
 *  ONE of the two permissions — this function decides which rule applies. */
export async function canReviewLeaveApplication(
  institutionId: string, authUserId: string, callerUserId: string, hasUnrestrictedEdit: boolean, leaveId: string
): Promise<boolean> {
  if (hasUnrestrictedEdit) return true;
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ applicant_type: string; applicant_id: string }>(
      "select applicant_type, applicant_id from leave_applications where id = $1",
      [leaveId]
    );
    if (rows.length === 0 || rows[0].applicant_type !== "student") return false;
    return isClassTeacherOfStudent(institutionId, authUserId, callerUserId, rows[0].applicant_id);
  });
}

// ---------------------------------------------------------------------------
// Attendance alerts — absentee/late-coming WhatsApp notifications (§D.6
// follow-up: "attendance must present by default... if someone marked for
// late coming that also should go as a message... once attendance is
// saved, a preview of absentee and latecoming alert will be shown, should
// be editable, cancellable, then press confirm whatsapp message will be
// sent"). Two-step by design: markAttendance() above already persisted the
// records (attendance data must be saved regardless of whether any alert
// is ever confirmed/sent); these two functions are the separate,
// explicitly-confirmed second step.
// ---------------------------------------------------------------------------
export interface AttendanceAlertCandidate {
  studentId: string;
  studentName: string;
  admissionNumber: string;
  statusLabel: string;
  statusCode: string;
  countsAsPresent: boolean;
  isLate: boolean;
  lateMinutes: number | null;
  /** "absent" when the status does not count as present, otherwise "late". */
  kind: AlertKind;
  /** The parent's number: the primary parent's phone, else any parent's,
   *  else the student's own contact phone, else the student login's phone
   *  (that login's password is the parent's phone - see
   *  modules/portal/service.ts). null means nothing can be sent. */
  phone: string | null;
  /** phone in the digits form WhatsApp wants (country code, no "+"). */
  waNumber: string | null;
  /** Ticked by default in the review list: has a phone, was not already
   *  messaged for this day, and is a plain absence or late coming (an
   *  "On Leave" student is listed but left unticked). */
  selectedByDefault: boolean;
  /** "sent" / "manual" when this parent was already messaged for this day. */
  alreadySent: "sent" | "manual" | null;
  defaultMessage: string;
}

export interface AttendanceAlertTemplates { absent: string | null; late: string | null; schoolName: string }

export async function getAttendanceAlertTemplates(institutionId: string, authUserId: string): Promise<AttendanceAlertTemplates> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ absent: string | null; late: string | null; name: string }>(
      "select attendance_absent_template as absent, attendance_late_template as late, name from institutions where id = $1",
      [institutionId]
    );
    return { absent: rows[0]?.absent ?? null, late: rows[0]?.late ?? null, schoolName: rows[0]?.name ?? "" };
  });
}

const templatesSchema = z.object({
  absent: z.string().max(1000).nullable(),
  late: z.string().max(1000).nullable(),
});

/** Saves the institution's own wording. An empty box goes back to the
 *  built-in wording (stored as null). */
export async function updateAttendanceAlertTemplates(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof templatesSchema>
): Promise<void> {
  const data = templatesSchema.parse(input);
  // The standard wording is stored as "nothing", so a later change to the
  // standard wording reaches schools that never customised theirs.
  const absentText = data.absent?.trim() || null;
  const lateText = data.late?.trim() || null;
  const absent = absentText === DEFAULT_ABSENT_TEMPLATE ? null : absentText;
  const late = lateText === DEFAULT_LATE_TEMPLATE ? null : lateText;
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await scoped.query(
      "update institutions set attendance_absent_template = $1, attendance_late_template = $2, updated_at = now() where id = $3",
      [absent, late, institutionId]
    );
    await recordAudit(scoped, {
      institutionId, userId, action: "update", module: "attendance", entityType: "institutions", entityId: institutionId,
      after: { attendanceAbsentTemplate: absent, attendanceLateTemplate: late },
    });
  });
}

/** How this institution's alerts go out:
 *  - "omnio": OmnioSuite (Meta's official platform). Sends the approved
 *    Absence / Late templates; the wording cannot be changed per message.
 *  - "green_api": GREEN-API (the school's own paired number). Sends the
 *    message text exactly as the teacher confirmed it.
 *  - "none": nothing set up. The teacher taps "Open WhatsApp" per parent. */
export type AlertSendMode = "omnio" | "green_api" | "none";

interface AlertSender {
  mode: AlertSendMode;
  omnio?: { credentials: OmnioCredentials; absentSlug: string | null; lateSlug: string | null };
  green?: WhatsAppProvider;
}

async function loadAlertSender(scoped: DbClient, institutionId: string): Promise<AlertSender> {
  const { rows } = await scoped.query<{
    id_instance: string | null; token_instance: string | null;
    omnio_key: string | null; omnio_from: string | null; omnio_absent: string | null; omnio_late: string | null;
  }>(
    `select whatsapp_green_api_id_instance as id_instance, whatsapp_green_api_token_instance as token_instance,
            whatsapp_omnio_api_key as omnio_key, whatsapp_omnio_from as omnio_from,
            whatsapp_omnio_absent_template as omnio_absent, whatsapp_omnio_late_template as omnio_late
       from institutions where id = $1`,
    [institutionId]
  );
  const r = rows[0];
  if (r?.omnio_key) {
    return {
      mode: "omnio",
      omnio: {
        credentials: { apiKey: r.omnio_key, from: r.omnio_from },
        absentSlug: r.omnio_absent?.trim() || null,
        lateSlug: r.omnio_late?.trim() || null,
      },
    };
  }
  const green: GreenApiCredentials | null = r?.id_instance && r?.token_instance
    ? { idInstance: r.id_instance, apiTokenInstance: r.token_instance, apiUrl: process.env.GREEN_API_URL ?? null }
    : null;
  const provider = getWhatsAppProvider(green);
  return provider.isConfigured ? { mode: "green_api", green: provider } : { mode: "none" };
}

export interface AlertSendSetup {
  mode: AlertSendMode;
  /** OmnioSuite only: which approved templates are filled in. */
  absentTemplateReady: boolean;
  lateTemplateReady: boolean;
}

/** What the review list should offer: automatic sending (and with which
 *  service) or the one-tap route. */
export async function getAlertSendSetup(institutionId: string, authUserId: string): Promise<AlertSendSetup> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const sender = await loadAlertSender(scoped, institutionId);
    return {
      mode: sender.mode,
      absentTemplateReady: sender.mode !== "omnio" || Boolean(sender.omnio?.absentSlug),
      lateTemplateReady: sender.mode !== "omnio" || Boolean(sender.omnio?.lateSlug),
    };
  });
}

// The parent's number, best source first (see AttendanceAlertCandidate.phone).
const PARENT_PHONE_SQL = `coalesce(
  (select nullif(trim(p.phone), '') from student_parents sp join parents p on p.id = sp.parent_id
    where sp.student_id = s.id and nullif(trim(p.phone), '') is not null
    order by sp.is_primary_contact desc limit 1),
  nullif(trim(s.contact_phone), ''),
  nullif(trim(u.phone), '')
)`;

/** Builds the review list: every student marked absent or late for this
 *  class/division/date, with the message filled in from the institution's
 *  template. Read-only; sends nothing. */
export async function getAttendanceAlertCandidates(
  institutionId: string, authUserId: string, classId: string, sectionId: string, date: string
): Promise<AttendanceAlertCandidate[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: instRows } = await scoped.query<{ name: string; absent: string | null; late: string | null }>(
      `select name, attendance_absent_template as absent, attendance_late_template as late
         from institutions where id = $1`,
      [institutionId]
    );
    const institutionName = instRows[0]?.name ?? "the school";
    const templates = { absent: instRows[0]?.absent ?? null, late: instRows[0]?.late ?? null };
    const { rows: classRows } = await scoped.query<{ label: string }>(
      `select c.name || ' ' || sec.name as label from classes c join sections sec on sec.class_id = c.id
        where c.id = $1 and sec.id = $2`,
      [classId, sectionId]
    );
    const className = classRows[0]?.label ?? "";

    const { rows: rawRows } = await scoped.query<{
      student_id: string; student_name: string; admission_number: string; roll_number: number | null; gender: string | null;
      status_label: string; status_code: string; counts_as_present: boolean; is_late: boolean; late_minutes: number | null;
      phone: string | null; already_sent: "sent" | "manual" | null;
    }>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender,
              ast.label as status_label, ast.code as status_code, ast.counts_as_present,
              coalesce(ar.is_late, false) as is_late, ar.late_minutes,
              ${PARENT_PHONE_SQL} as phone,
              (select l.status from attendance_alert_log l
                where l.student_id = s.id and l.date = ar.date
                  and l.kind = case when ast.counts_as_present then 'late' else 'absent' end
                  and l.status in ('sent', 'manual')
                order by l.created_at desc limit 1) as already_sent
         from attendance_records ar
         join students s on s.id = ar.student_id
         join attendance_statuses ast on ast.id = ar.status_id
         left join users u on u.id = s.user_id
         left join student_enrollments se on se.student_id = s.id and se.class_id = ar.class_id and se.section_id = ar.section_id and se.status = 'active'
        where ar.class_id = $1 and ar.section_id = $2 and ar.date = $3::date
          and (ast.counts_as_present = false or coalesce(ar.is_late, false) = true or ast.code = 'late')`,
      [classId, sectionId, date]
    );
    const rows = sortWithinDivision(rawRows.map((r) => ({ ...r, full_name: r.student_name })));
    const countryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE ?? "91";

    return rows.map((r): AttendanceAlertCandidate => {
      const kind: AlertKind = r.counts_as_present ? "late" : "absent";
      const plainCase = kind === "late" || r.status_code === "absent";
      return {
        studentId: r.student_id,
        studentName: r.student_name,
        admissionNumber: r.admission_number,
        statusLabel: r.status_label,
        statusCode: r.status_code,
        countsAsPresent: r.counts_as_present,
        isLate: r.is_late || r.status_code === "late",
        lateMinutes: r.late_minutes,
        kind,
        phone: r.phone,
        waNumber: r.phone ? toWhatsAppDigits(r.phone, countryCode) : null,
        selectedByDefault: Boolean(r.phone) && !r.already_sent && plainCase,
        alreadySent: r.already_sent ?? null,
        defaultMessage: renderAlertTemplate(effectiveTemplate(kind, templates), {
          student: r.student_name, className, date, school: institutionName, lateMinutes: r.late_minutes,
        }),
      };
    });
  });
}

const sendAlertsSchema = z.object({
  classId: z.string().uuid(),
  sectionId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  alerts: z.array(z.object({
    studentId: z.string().uuid(),
    message: z.string().trim().min(1).max(1000),
  })).min(1).max(200),
});

export interface SendAttendanceAlertsResult {
  studentId: string;
  ok: boolean;
  reason?: string;
}

/** Looks up, on the server, the student's absent/late kind for that day and
 *  the parent's phone - neither is ever taken from the browser. */
async function loadAlertTarget(scoped: DbClient, studentId: string, date: string, classId: string, sectionId: string): Promise<{ kind: AlertKind; phone: string | null; studentName: string; lateMinutes: number | null } | null> {
  const { rows } = await scoped.query<{ counts_as_present: boolean; is_late: boolean; code: string; phone: string | null; full_name: string; late_minutes: number | null }>(
    `select ast.counts_as_present, coalesce(ar.is_late, false) as is_late, ast.code, ${PARENT_PHONE_SQL} as phone,
            s.full_name, ar.late_minutes
       from attendance_records ar
       join students s on s.id = ar.student_id
       join attendance_statuses ast on ast.id = ar.status_id
       left join users u on u.id = s.user_id
      where ar.student_id = $1 and ar.date = $2::date and ar.class_id = $3 and ar.section_id = $4`,
    [studentId, date, classId, sectionId]
  );
  const r = rows[0];
  if (!r) return null;
  if (r.counts_as_present && !r.is_late && r.code !== "late") return null; // present and on time: nothing to send
  return { kind: r.counts_as_present ? "late" : "absent", phone: r.phone, studentName: r.full_name, lateMinutes: r.late_minutes };
}

/** The confirm step: sends exactly the (possibly edited) messages the
 *  teacher confirmed, from the institution's own WhatsApp number, and logs
 *  each one. Refuses when automatic sending is not set up - the page then
 *  offers the one-tap "Open WhatsApp" route instead. */
export async function sendAttendanceAlerts(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof sendAlertsSchema>
): Promise<SendAttendanceAlertsResult[]> {
  const data = sendAlertsSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const sender = await loadAlertSender(scoped, institutionId);
    if (sender.mode === "none") {
      throw new Error("Automatic WhatsApp sending is not set up for this institution yet. Use \"Open WhatsApp\" next to each name instead.");
    }
    // OmnioSuite fills the approved template on its side, so it needs the
    // pieces (name, class, date, school) rather than finished text.
    const { rows: ctxRows } = await scoped.query<{ school: string; class_name: string | null }>(
      `select i.name as school,
              (select c.name || ' ' || sec.name from classes c join sections sec on sec.class_id = c.id
                where c.id = $2 and sec.id = $3) as class_name
         from institutions i where i.id = $1`,
      [institutionId, data.classId, data.sectionId]
    );
    const school = ctxRows[0]?.school ?? "";
    const className = ctxRows[0]?.class_name ?? "";
    const results: SendAttendanceAlertsResult[] = [];
    for (const alert of data.alerts) {
      const target = await loadAlertTarget(scoped, alert.studentId, data.date, data.classId, data.sectionId);
      if (!target) {
        results.push({ studentId: alert.studentId, ok: false, reason: "Not marked absent or late for this day." });
        continue;
      }
      if (!target.phone) {
        results.push({ studentId: alert.studentId, ok: false, reason: "No parent phone number on file." });
        continue;
      }
      let sent: { ok: boolean; error?: string };
      if (sender.mode === "omnio") {
        const slug = target.kind === "absent" ? sender.omnio!.absentSlug : sender.omnio!.lateSlug;
        if (!slug) {
          results.push({ studentId: alert.studentId, ok: false, reason: `The ${target.kind === "absent" ? "Absence" : "Late"} template is not approved and saved yet.` });
          continue;
        }
        sent = await sendOmnioTemplate(
          sender.omnio!.credentials, target.phone, slug,
          officialTemplateVariables({ student: target.studentName, className, date: data.date, school, lateMinutes: target.lateMinutes }),
          `att-${alert.studentId}-${data.date}-${target.kind}-${Date.now()}`
        );
      } else {
        sent = await sender.green!.sendMessage(target.phone, alert.message);
      }
      await scoped.query(
        `insert into attendance_alert_log (institution_id, student_id, date, kind, phone, status, error, sent_by)
         values ($1, $2, $3::date, $4, $5, $6, $7, $8)`,
        [institutionId, alert.studentId, data.date, target.kind, target.phone, sent.ok ? "sent" : "failed", sent.ok ? null : (sent.error ?? "Send failed").slice(0, 500), userId]
      );
      results.push(sent.ok ? { studentId: alert.studentId, ok: true } : { studentId: alert.studentId, ok: false, reason: "WhatsApp did not accept the message. Try again, or use Open WhatsApp." });
    }
    await recordAudit(scoped, {
      institutionId, userId, action: "send_alerts", module: "attendance", entityType: "attendance_records",
      entityId: null, after: { date: data.date, count: data.alerts.length, sent: results.filter((r) => r.ok).length },
    });
    return results;
  });
}

/** Records that the teacher opened WhatsApp on their own phone for this
 *  parent (the free, one-tap route), so the list shows it as done. */
export async function logManualAttendanceAlert(
  institutionId: string, authUserId: string, userId: string, input: { studentId: string; date: string; classId: string; sectionId: string }
): Promise<void> {
  const data = z.object({ studentId: z.string().uuid(), classId: z.string().uuid(), sectionId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(input);
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const target = await loadAlertTarget(scoped, data.studentId, data.date, data.classId, data.sectionId);
    if (!target) return;
    await scoped.query(
      `insert into attendance_alert_log (institution_id, student_id, date, kind, phone, status, sent_by)
       values ($1, $2, $3::date, $4, $5, 'manual', $6)`,
      [institutionId, data.studentId, data.date, target.kind, target.phone, userId]
    );
  });
}

// ---------------------------------------------------------------------------
// Daily attendance overview (§D.6 follow-up: "daily attendance + absentee
// list must be visible to principal") — an institution-wide, per-date
// rollup across every class/section, for whoever holds the unrestricted
// attendance.edit permission (institution_admin, and the "management"/
// Principal role once granted it — see services/super-admin/
// super-admin-service.ts's DEFAULT_ROLE_PERMISSION_GRANTS).
// ---------------------------------------------------------------------------
export interface DailyClassAttendanceRow {
  classId: string; className: string; sectionId: string; sectionName: string;
  enrolled: number; marked: number; present: number; absent: number; late: number;
}
export interface DailyAttendanceOverview {
  classes: DailyClassAttendanceRow[];
  absentees: Array<{ studentId: string; studentName: string; className: string; sectionName: string }>;
}

/** §Attendance-follow-up-3 role-based scoping, shared by
 *  getDailyAttendanceOverview() and getInstitutionAttendanceTrend(): pass
 *  `classIds` for a teacher (their own assigned classes, from
 *  getTeacherClassScope()) or `stages` for a Section Head (their assigned
 *  section(s)/stage(s), from getStaffSectionScope()) — never both, and
 *  omit/pass null for the institution-wide, unrestricted view. Exactly one
 *  of the two is meaningful per caller; both undefined means "no
 *  restriction" (the pre-existing behavior, Principal/Management/Admin). */
export interface AttendanceScope {
  classIds?: string[] | null;
  stages?: string[] | null;
}

export async function getDailyAttendanceOverview(
  institutionId: string, authUserId: string, date: string, scope?: AttendanceScope
): Promise<DailyAttendanceOverview> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: rawClassRows } = await scoped.query<DailyClassAttendanceRow & { enrolled: string; marked: string; present: string; absent: string; late: string; stage: string | null }>(
      `select se.class_id as "classId", c.name as "className", c.stage, se.section_id as "sectionId", sec.name as "sectionName",
              count(distinct se.student_id) as enrolled,
              count(distinct ar.student_id) as marked,
              count(distinct ar.student_id) filter (where ast.counts_as_present) as present,
              count(distinct ar.student_id) filter (where not ast.counts_as_present) as absent,
              count(distinct ar.student_id) filter (where ar.is_late) as late
         from student_enrollments se
         join academic_years ay on ay.id = se.academic_year_id and ay.is_current = true
         join classes c on c.id = se.class_id
         join sections sec on sec.id = se.section_id
         left join attendance_records ar on ar.student_id = se.student_id and ar.date = $1
         left join attendance_statuses ast on ast.id = ar.status_id
        where se.status = 'active'
          and ($2::uuid[] is null or se.class_id = any($2))
          and ($3::text[] is null or c.stage = any($3))
        group by se.class_id, c.name, c.stage, se.section_id, sec.name, c.sort_order`,
      [date, scope?.classIds ?? null, scope?.stages ?? null]
    );
    // Section (stage) -> GRADE -> division order (§users-roles follow-up)
    // -- Array.sort is stable, so sorting by division first then by class
    // preserves the division ordering within each class group.
    const classRows = sortClasses(
      [...rawClassRows].sort((a, b) => (a.sectionName ?? "").localeCompare(b.sectionName ?? "")).map((r) => ({ ...r, class_name: r.className }))
    );

    const { rows: rawAbsenteeRows } = await scoped.query<{ studentId: string; studentName: string; className: string; sectionName: string; stage: string | null; roll_number: number | null; gender: string | null }>(
      `select s.id as "studentId", s.full_name as "studentName", c.name as "className", c.stage, sec.name as "sectionName",
              se.roll_number, s.gender
         from attendance_records ar
         join students s on s.id = ar.student_id
         join attendance_statuses ast on ast.id = ar.status_id
         join classes c on c.id = ar.class_id
         join sections sec on sec.id = ar.section_id
         left join student_enrollments se on se.student_id = s.id and se.class_id = ar.class_id and se.section_id = ar.section_id and se.status = 'active'
        where ar.date = $1 and ast.counts_as_present = false
          and ($2::uuid[] is null or ar.class_id = any($2))
          and ($3::text[] is null or c.stage = any($3))`,
      [date, scope?.classIds ?? null, scope?.stages ?? null]
    );
    const absenteeRows = sortRoster(
      rawAbsenteeRows.map((r) => ({ ...r, full_name: r.studentName, class_name: r.className, section_name: r.sectionName }))
    );

    return {
      classes: classRows.map((r) => ({
        classId: r.classId, className: r.className, sectionId: r.sectionId, sectionName: r.sectionName,
        enrolled: Number(r.enrolled), marked: Number(r.marked), present: Number(r.present),
        absent: Number(r.absent), late: Number(r.late),
      })),
      absentees: absenteeRows.map((r) => ({ studentId: r.studentId, studentName: r.studentName, className: r.className, sectionName: r.sectionName })),
    };
  });
}

/** Approve/reject a leave application (§D.6). Caller (server action) must
 *  check the attendance.edit permission before invoking this. */
export async function reviewLeaveApplication(
  institutionId: string, authUserId: string, userId: string, leaveId: string, decision: "approved" | "rejected"
): Promise<LeaveApplicationRecord | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<LeaveApplicationRecord>(
      `update leave_applications set status = $1, reviewed_by = $2, reviewed_at = now()
         where id = $3 and status = 'pending'
       returning id, applicant_type, applicant_id, start_date, end_date, reason, status, reviewed_by, reviewed_at`,
      [decision, userId, leaveId]
    );
    if (rows.length === 0) return null;
    const leave = rows[0];
    await recordAudit(scoped, { institutionId, userId, action: decision, module: "attendance", entityType: "leave_applications", entityId: leaveId, after: leave });

    // §G.4 NotificationService generalizing beyond announcements (Phase 15):
    // resolve the polymorphic applicant_id (staff.id or students.id, per
    // the applicant_type check constraint) to the real users.id it's
    // linked to, and notify only if one exists — a staff member always has
    // one (createStaffMember() requires it), a student only has one if a
    // student portal account was ever provisioned (§Z, Phase 12), so a
    // missing link here is an expected, not exceptional, case.
    const { rows: linkedRows } = await scoped.query<{ user_id: string | null }>(
      leave.applicant_type === "staff"
        ? "select user_id from staff where id = $1"
        : "select user_id from students where id = $1",
      [leave.applicant_id]
    );
    const applicantUserId = linkedRows[0]?.user_id ?? null;
    if (applicantUserId) {
      await notifyUser(institutionId, authUserId, applicantUserId, {
        type: "leave_reviewed",
        title: decision === "approved" ? "Your leave application was approved" : "Your leave application was rejected",
        body: `Your leave request for ${leave.start_date} to ${leave.end_date} was ${decision}.`,
        relatedEntityType: "leave_applications", relatedEntityId: leaveId,
      }, scoped);
    }

    return leave;
  });
}

// ---------------------------------------------------------------------------
// §Page-4 follow-up: combined staff+student pending-leave widget (Dashboard)
// and the institution-wide daily attendance trend chart (Attendance page +
// Dashboard + Analysis hub).
// ---------------------------------------------------------------------------
export interface ReviewableLeaveRow {
  id: string; applicant_type: string; applicant_id: string; applicant_name: string;
  start_date: string; end_date: string; reason: string | null; status: string;
}

/** Every PENDING leave application (staff or student) this caller is
 *  actually allowed to review, name-resolved — the single source both the
 *  Dashboard's "Pending leave requests" widget and any other reviewer-facing
 *  summary read from, rather than each re-deriving the same
 *  unrestricted-vs-scoped rule canReviewLeaveApplication() already encodes
 *  per-row. Unrestricted (attendance.edit — institution_admin/management/
 *  "principal") reviewers see every pending row, staff and student alike.
 *  Scoped (attendance.leave.review_own_class — class teachers) reviewers see
 *  only pending STUDENT rows for students currently in one of their own
 *  assigned classes; they never see staff leave (§Page-4 "principal for
 *  staff...will approve" — a class teacher approving a colleague's leave was
 *  never part of the spec). Neither flag set returns an empty list rather
 *  than erroring, so a caller with no review rights just sees nothing. */
export async function getPendingLeaveApplicationsForReviewer(
  institutionId: string, authUserId: string, callerUserId: string,
  hasUnrestrictedEdit: boolean, hasScopedReview: boolean
): Promise<ReviewableLeaveRow[]> {
  if (!hasUnrestrictedEdit && !hasScopedReview) return [];
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ReviewableLeaveRow>(
      `select la.id, la.applicant_type, la.applicant_id,
              coalesce(s.full_name, stu.full_name, '—') as applicant_name,
              la.start_date, la.end_date, la.reason, la.status
         from leave_applications la
         left join students s on s.id = la.applicant_id and la.applicant_type = 'student'
         left join staff st on st.id = la.applicant_id and la.applicant_type = 'staff'
         left join users stu on stu.id = st.user_id
        where la.status = 'pending'
        order by la.created_at desc`
    );
    if (hasUnrestrictedEdit) return rows;
    // Scoped: only pending student rows the caller is class-teacher-of.
    const studentRows = rows.filter((r) => r.applicant_type === "student");
    const checks = await Promise.all(
      studentRows.map((r) => isClassTeacherOfStudent(institutionId, authUserId, callerUserId, r.applicant_id))
    );
    return studentRows.filter((_, i) => checks[i]);
  });
}

export interface AttendanceTrendPoint { date: string; presentPercent: number; totalMarked: number }

/** Institution-wide daily attendance trend, most recent `days` calendar
 *  days that actually have marked records (§Page-4 follow-up "Attendance
 *  analytics — growth and fall diagram, recent days"). Days with zero
 *  attendance_records rows (weekends, holidays, not-yet-taken) are skipped
 *  entirely rather than showing as a misleading 0% — mirrors
 *  getInstitutionPassRateTrend()'s "only count what actually happened"
 *  convention (modules/examination/service.ts). */
export async function getInstitutionAttendanceTrend(
  institutionId: string, authUserId: string, days = 14, scope?: AttendanceScope
): Promise<AttendanceTrendPoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ date: string; present: string; total: string }>(
      `select ar.date::text as date,
              count(*) filter (where ast.counts_as_present) as present,
              count(*) as total
         from attendance_records ar
         join attendance_statuses ast on ast.id = ar.status_id
         left join classes c on c.id = ar.class_id
        where ar.date >= current_date - ($1::int - 1)
          and ($2::uuid[] is null or ar.class_id = any($2))
          and ($3::text[] is null or c.stage = any($3))
        group by ar.date
        order by ar.date`,
      [days, scope?.classIds ?? null, scope?.stages ?? null]
    );
    return rows.map((r) => {
      const total = Number(r.total);
      const present = Number(r.present);
      return {
        date: r.date,
        totalMarked: total,
        presentPercent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
      };
    });
  });
}

export interface AttendanceTrendByStagePoint { stage: string; date: string; presentPercent: number; totalMarked: number }

/**
 * §Dashboard follow-up ("line should show different sections differently —
 * use different colours — in the dashboard of section head, principal,
 * management"): the same institution-wide/scoped daily trend as
 * getInstitutionAttendanceTrend() above, but broken out per school STAGE
 * ("Section" in Section Head terminology — see
 * services/scope/section-head-scope-service.ts's doc comment) instead of
 * collapsed into one line. A teacher's `classIds` scope naturally still
 * yields at most their own class(es)' stage(s) (usually just one, so
 * effectively one line); a Section Head's `stages` scope yields only their
 * own assigned stage(s); no scope (Principal/Management/Admin) yields
 * every stage in the institution — the caller decides how many lines that
 * turns into, this just does the grouping. Classes with no stage set yet
 * are grouped under 'Unspecified' rather than dropped, so nothing silently
 * vanishes from the trend just because onboarding hasn't set every class's
 * stage.
 */
export async function getInstitutionAttendanceTrendByStage(
  institutionId: string, authUserId: string, days = 15, scope?: AttendanceScope
): Promise<AttendanceTrendByStagePoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ stage: string | null; date: string; present: string; total: string }>(
      `select coalesce(c.stage, 'Unspecified') as stage, ar.date::text as date,
              count(*) filter (where ast.counts_as_present) as present,
              count(*) as total
         from attendance_records ar
         join attendance_statuses ast on ast.id = ar.status_id
         left join classes c on c.id = ar.class_id
        where ar.date >= current_date - ($1::int - 1)
          and ($2::uuid[] is null or ar.class_id = any($2))
          and ($3::text[] is null or c.stage = any($3))
        group by coalesce(c.stage, 'Unspecified'), ar.date
        order by ar.date`,
      [days, scope?.classIds ?? null, scope?.stages ?? null]
    );
    return rows.map((r) => {
      const total = Number(r.total);
      const present = Number(r.present);
      return {
        stage: r.stage ?? "Unspecified",
        date: r.date,
        totalMarked: total,
        presentPercent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
      };
    });
  });
}

export interface ConsecutiveAbsenteeRow {
  studentId: string;
  studentName: string;
  className: string;
  sectionName: string;
  stage: string | null;
  streakLength: number;
  streakStart: string;
  streakEnd: string;
}

/**
 * §Dashboard follow-up ("children absent for more than 3 consecutive days
 * also should be shown"): students whose MOST RECENT run of marked
 * attendance days is entirely absent (not counts_as_present) and is at
 * least `minDays` long — i.e. an ONGOING absence streak reaching right up
 * to their latest attendance record, not some past dip they've since
 * recovered from. Classic gaps-and-islands technique: a running count of
 * present/late days up to each row is constant across a consecutive run of
 * absences (since nothing increments it), so grouping by that running
 * count isolates each streak; `min_rn = 1` keeps only the streak that
 * contains the student's single most recent record. Looked back over a
 * bounded 45-day window so this stays cheap on a big roster — a streak
 * this long would already be well past `minDays` within that window.
 */
export async function getConsecutiveAbsentees(
  institutionId: string, authUserId: string, scope?: AttendanceScope, minDays = 3
): Promise<ConsecutiveAbsenteeRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{
      student_id: string; student_name: string; class_name: string; section_name: string; stage: string | null;
      streak_len: string; streak_start: string; streak_end: string;
    }>(
      `with marked as (
         select ar.student_id, ar.date, ast.counts_as_present,
                s.full_name as student_name, c.name as class_name, sec.name as section_name, c.stage
           from attendance_records ar
           join attendance_statuses ast on ast.id = ar.status_id
           join students s on s.id = ar.student_id
           join classes c on c.id = ar.class_id
           join sections sec on sec.id = ar.section_id
          where ar.date >= current_date - 45
            and ($1::uuid[] is null or ar.class_id = any($1))
            and ($2::text[] is null or c.stage = any($2))
       ),
       ranked as (
         select *,
           row_number() over (partition by student_id order by date desc) as rn,
           sum(case when counts_as_present then 1 else 0 end) over (partition by student_id order by date) as present_run
         from marked
       ),
       streaks as (
         select student_id, student_name, class_name, section_name, stage,
                count(*) as streak_len, min(date) as streak_start, max(date) as streak_end, min(rn) as min_rn
           from ranked
          where not counts_as_present
          group by student_id, student_name, class_name, section_name, stage, present_run
       )
       select student_id, student_name, class_name, section_name, stage,
              streak_len, streak_start::text as streak_start, streak_end::text as streak_end
         from streaks
        where min_rn = 1 and streak_len >= $3
        order by streak_len desc, streak_end desc`,
      [scope?.classIds ?? null, scope?.stages ?? null, minDays]
    );
    return rows.map((r) => ({
      studentId: r.student_id,
      studentName: r.student_name,
      className: r.class_name,
      sectionName: r.section_name,
      stage: r.stage,
      streakLength: Number(r.streak_len),
      streakStart: r.streak_start,
      streakEnd: r.streak_end,
    }));
  });
}

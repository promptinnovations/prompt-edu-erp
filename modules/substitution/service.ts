/**
 * PROMPT EDU ERP — Substitution module ("Substitution is sub arrangement for
 * absent teachers — timetable will be uploaded, arrange free teachers for
 * the engaged classes of the absent teacher... once name of the absent
 * teacher is given, system should generate appropriate subs... editable,
 * regeneratable... a substitution record kept where confirmed sub will be
 * kept, weekly, monthly reportable").
 *
 * Two tables (migration 0031):
 * - timetable_periods: the institution's weekly grid (class+section+
 *   day_of_week+period_no -> subject+teacher) — "institutional
 *   configurations... added by their admins" — an institution's own data,
 *   editable one row at a time here or bulk-uploaded via the generic
 *   bulk-import engine (modules/bulk/service.ts's "timetable_periods"
 *   entity). No exact clock times are stored — day_of_week+period_no is all
 *   the matcher below needs.
 * - staff_substitutions: the CONFIRMED record — never the suggestion itself.
 *   generateSubstitutionSuggestions() below computes suggestions purely
 *   in-memory from timetable_periods (nothing written yet); an admin
 *   reviews/edits them in the UI, then confirmSubstitutions() UPSERTs the
 *   (possibly-edited) rows here — "editable, regeneratable" is just calling
 *   generate again and/or overriding a row before confirming; re-confirming
 *   the same date/class/section/period overwrites via ON CONFLICT, so
 *   there's never a duplicate/stale row for one slot.
 */
import { z } from "zod";
import ExcelJS from "exceljs";
import { getDbClient } from "../../services/db/client";
import type { DbClient } from "../../services/db/client";
import { recordAudit } from "../../services/audit/audit-service";
import { notifyUser } from "../../services/notification/notification-service";
import { runAfterResponse } from "../../services/runtime/background";
import { formatDateIST, todayIST } from "../../services/datetime/ist";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** JS Date.getDay() is 0=Sunday..6=Saturday; timetable_periods.day_of_week
 *  is ISO 8601 (1=Monday..7=Sunday) so a plain human "which weekday is this
 *  date" reads naturally in every query/report below. */
export function isoDayOfWeek(dateStr: string): number {
  const jsDay = new Date(`${dateStr}T00:00:00`).getDay();
  return jsDay === 0 ? 7 : jsDay;
}

export const DAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

// ---------------------------------------------------------------------------
// Timetable (institution configuration)
// ---------------------------------------------------------------------------
export interface TimetablePeriodRow {
  id: string;
  classId: string; className: string;
  sectionId: string; sectionName: string;
  dayOfWeek: number; periodNo: number;
  subjectId: string | null; subjectName: string | null;
  teacherStaffId: string | null; teacherName: string | null;
  /** A second group running in the same slot (e.g. boys in the IT lab while
   *  girls have PE): its own subject and teacher. Null for an ordinary period. */
  altSubjectId: string | null; altSubjectName: string | null;
  altTeacherStaffId: string | null; altTeacherName: string | null;
}

/** One teacher's own timetable out of a list of periods: every slot they teach,
 *  whether as the main teacher or the second group's. The row is turned around so
 *  it reads from their side — their subject first, the other group (if any) second. */
export function periodsForTeacher(rows: TimetablePeriodRow[], staffId: string): TimetablePeriodRow[] {
  return rows
    .filter((p) => p.teacherStaffId === staffId || p.altTeacherStaffId === staffId)
    .map((p) => p.teacherStaffId === staffId ? p : ({
      ...p,
      subjectId: p.altSubjectId, subjectName: p.altSubjectName,
      teacherStaffId: p.altTeacherStaffId, teacherName: p.altTeacherName,
      altSubjectId: p.subjectId, altSubjectName: p.subjectName,
      altTeacherStaffId: p.teacherStaffId, altTeacherName: p.teacherName,
    }));
}

export async function listTimetable(
  institutionId: string, authUserId: string,
  opts?: { classId?: string; sectionId?: string; dayOfWeek?: number; teacherStaffId?: string }
): Promise<TimetablePeriodRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts?.classId) { params.push(opts.classId); conditions.push(`tp.class_id = $${params.length}`); }
    if (opts?.sectionId) { params.push(opts.sectionId); conditions.push(`tp.section_id = $${params.length}`); }
    if (opts?.dayOfWeek) { params.push(opts.dayOfWeek); conditions.push(`tp.day_of_week = $${params.length}`); }
    if (opts?.teacherStaffId) { params.push(opts.teacherStaffId); conditions.push(`(tp.teacher_staff_id = $${params.length} or tp.alt_teacher_staff_id = $${params.length})`); }
    const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
    const { rows } = await scoped.query<{
      id: string; class_id: string; class_name: string; section_id: string; section_name: string;
      day_of_week: number; period_no: number; subject_id: string | null; subject_name: string | null;
      teacher_staff_id: string | null; teacher_name: string | null;
      alt_subject_id: string | null; alt_subject_name: string | null;
      alt_teacher_staff_id: string | null; alt_teacher_name: string | null;
    }>(
      `select tp.id, tp.class_id, c.name as class_name, tp.section_id, sec.name as section_name,
              tp.day_of_week, tp.period_no, tp.subject_id, sub.name as subject_name,
              tp.teacher_staff_id, u.full_name as teacher_name,
              tp.alt_subject_id, asub.name as alt_subject_name,
              tp.alt_teacher_staff_id, au.full_name as alt_teacher_name
         from timetable_periods tp
         join classes c on c.id = tp.class_id
         join sections sec on sec.id = tp.section_id
         left join subjects sub on sub.id = tp.subject_id
         left join staff st on st.id = tp.teacher_staff_id
         left join users u on u.id = st.user_id
         left join subjects asub on asub.id = tp.alt_subject_id
         left join staff ast on ast.id = tp.alt_teacher_staff_id
         left join users au on au.id = ast.user_id
         ${where}
        order by c.sort_order, sec.name, tp.day_of_week, tp.period_no`,
      params
    );
    return rows.map((r) => ({
      id: r.id, classId: r.class_id, className: r.class_name, sectionId: r.section_id, sectionName: r.section_name,
      dayOfWeek: r.day_of_week, periodNo: r.period_no, subjectId: r.subject_id, subjectName: r.subject_name,
      teacherStaffId: r.teacher_staff_id, teacherName: r.teacher_name,
      altSubjectId: r.alt_subject_id, altSubjectName: r.alt_subject_name,
      altTeacherStaffId: r.alt_teacher_staff_id, altTeacherName: r.alt_teacher_name,
    }));
  });
}

const upsertPeriodSchema = z.object({
  classId: z.string().uuid(),
  sectionId: z.string().uuid(),
  dayOfWeek: z.number().int().min(1).max(7),
  periodNo: z.number().int().min(1).max(20),
  subjectId: z.string().uuid().nullable().optional(),
  teacherStaffId: z.string().uuid().nullable().optional(),
  /** Second group in the same slot. Leave both out to keep whatever the slot already has. */
  altSubjectId: z.string().uuid().nullable().optional(),
  altTeacherStaffId: z.string().uuid().nullable().optional(),
});

export async function upsertTimetablePeriod(
  institutionId: string, authUserId: string, userId: string,
  input: z.infer<typeof upsertPeriodSchema>,
  scopedClient?: DbClient // §Q.1: passed by bulk import's confirmImport()
): Promise<string> {
  const data = upsertPeriodSchema.parse(input);
  const run = async (scoped: DbClient) => {
    const { rows } = await scoped.query<{ id: string }>(
      `insert into timetable_periods (institution_id, class_id, section_id, day_of_week, period_no, subject_id, teacher_staff_id, alt_subject_id, alt_teacher_staff_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (institution_id, class_id, section_id, day_of_week, period_no)
       do update set subject_id = excluded.subject_id, teacher_staff_id = excluded.teacher_staff_id,
                     alt_subject_id = case when $10::boolean then excluded.alt_subject_id else timetable_periods.alt_subject_id end,
                     alt_teacher_staff_id = case when $10::boolean then excluded.alt_teacher_staff_id else timetable_periods.alt_teacher_staff_id end,
                     updated_at = now()
       returning id`,
      [institutionId, data.classId, data.sectionId, data.dayOfWeek, data.periodNo, data.subjectId ?? null, data.teacherStaffId ?? null,
       data.altSubjectId ?? null, data.altTeacherStaffId ?? null,
       data.altSubjectId !== undefined || data.altTeacherStaffId !== undefined]
    );
    await recordAudit(scoped, {
      institutionId, userId, action: "upsert", module: "substitution",
      entityType: "timetable_periods", entityId: rows[0].id, after: data,
    });
    return rows[0].id;
  };
  if (scopedClient) return run(scopedClient);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, run);
}

export async function deleteTimetablePeriod(institutionId: string, authUserId: string, userId: string, periodId: string): Promise<void> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: before } = await scoped.query<{ id: string }>("select id from timetable_periods where id = $1", [periodId]);
    if (!before[0]) return;
    await scoped.query("delete from timetable_periods where id = $1", [periodId]);
    await recordAudit(scoped, {
      institutionId, userId, action: "delete", module: "substitution", entityType: "timetable_periods", entityId: periodId,
    });
  });
}

// ---------------------------------------------------------------------------
// Configured bulk-upload template ("give institution admin bulk upload
// timetable, before giving template for bulk upload they should choose
// days, number of periods... should be able configure according to their
// needs" — §356). Rather than the generic bulk-import engine's blank
// two-row template (header + one sample row), this pre-fills one row per
// class+section x chosen day x chosen period so a big institution doesn't
// have to hand-type every identifying column — they only fill in Subject/
// Teacher staff code, then upload the same file through the existing
// generic "timetable_periods" bulk-import entity (modules/bulk/service.ts)
// unmodified — same column headers, same parseRow()/insertRow() path.
// ---------------------------------------------------------------------------
export async function generateConfiguredTimetableTemplate(
  institutionId: string, authUserId: string,
  opts: { classIds: string[]; daysOfWeek: number[]; periodsPerDay: number }
): Promise<Buffer> {
  const db = await getDbClient();
  const rows = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: classSections } = await scoped.query<{ class_name: string; section_name: string }>(
      `select c.name as class_name, sec.name as section_name
         from sections sec join classes c on c.id = sec.class_id
        where sec.class_id = any($1::uuid[])
        order by c.sort_order, sec.name`,
      [opts.classIds]
    );
    return classSections;
  });

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Timetable");
  sheet.addRow(["Class name", "Section name", "Day (Monday–Sunday, or 1–7)", "Period number", "Subject", "Teacher staff code (leave blank for a free period)"]);
  for (const cs of rows) {
    for (const day of opts.daysOfWeek) {
      for (let periodNo = 1; periodNo <= opts.periodsPerDay; periodNo++) {
        sheet.addRow([cs.class_name, cs.section_name, DAY_NAMES[day], periodNo, "", ""]);
      }
    }
  }
  sheet.columns.forEach((col) => { col.width = 24; });
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ---------------------------------------------------------------------------
// Auto-substitution matching (suggestions — computed, never persisted here)
// ---------------------------------------------------------------------------
export interface SubstitutionSuggestion {
  classId: string; className: string;
  sectionId: string; sectionName: string;
  periodNo: number;
  subjectId: string | null; subjectName: string | null;
  suggestedCoveringStaffId: string | null; suggestedCoveringStaffName: string | null;
  freeStaffOptions: Array<{ id: string; name: string }>;
}

/** For every period the given teacher is engaged in on that date's weekday,
 *  suggest ONE free teacher (someone with no class of their own at that same
 *  day_of_week+period_no, excluding the absent teacher) — plus the FULL list
 *  of free options, so the review UI can offer a dropdown instead of only
 *  the top pick ("editable" — an admin isn't stuck with the auto choice).
 *  Nothing is written to the database; see confirmSubstitutions() for that. */
export async function generateSubstitutionSuggestions(
  institutionId: string, authUserId: string, absentStaffId: string, date: string
): Promise<SubstitutionSuggestion[]> {
  const dayOfWeek = isoDayOfWeek(date);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: engaged } = await scoped.query<{
      class_id: string; class_name: string; section_id: string; section_name: string;
      period_no: number; subject_id: string | null; subject_name: string | null;
    }>(
      `select tp.class_id, c.name as class_name, tp.section_id, sec.name as section_name,
              tp.period_no,
              case when tp.teacher_staff_id = $1 then tp.subject_id else tp.alt_subject_id end as subject_id,
              sub.name as subject_name
         from timetable_periods tp
         join classes c on c.id = tp.class_id
         join sections sec on sec.id = tp.section_id
         left join subjects sub on sub.id = case when tp.teacher_staff_id = $1 then tp.subject_id else tp.alt_subject_id end
        where (tp.teacher_staff_id = $1 or tp.alt_teacher_staff_id = $1) and tp.day_of_week = $2
        order by tp.period_no`,
      [absentStaffId, dayOfWeek]
    );
    if (engaged.length === 0) return [];

    const { rows: allSlots } = await scoped.query<{ period_no: number; teacher_staff_id: string | null; alt_teacher_staff_id: string | null }>(
      `select period_no, teacher_staff_id, alt_teacher_staff_id from timetable_periods where day_of_week = $1`,
      [dayOfWeek]
    );
    const busyByPeriod = new Map<number, Set<string>>();
    for (const r of allSlots) {
      for (const id of [r.teacher_staff_id, r.alt_teacher_staff_id]) {
        if (!id) continue;
        if (!busyByPeriod.has(r.period_no)) busyByPeriod.set(r.period_no, new Set());
        busyByPeriod.get(r.period_no)!.add(id);
      }
    }

    // Candidate pool: any active staff member who teaches at least one
    // period anywhere in the timetable (i.e. is a "teacher", not just any
    // staff member — a librarian or accountant shouldn't be suggested).
    const { rows: teacherRows } = await scoped.query<{ id: string; full_name: string }>(
      `select distinct s.id, u.full_name
         from staff s
         join users u on u.id = s.user_id
         join timetable_periods tp on tp.teacher_staff_id = s.id or tp.alt_teacher_staff_id = s.id
        where s.employment_status = 'active'
        order by u.full_name`
    );

    const usedThisRun = new Set<string>(); // "period:teacherId" — never suggest the same substitute for two different classes at the identical slot in one generation pass
    return engaged.map((e) => {
      const busy = busyByPeriod.get(e.period_no) ?? new Set<string>();
      const free = teacherRows.filter(
        (t) => t.id !== absentStaffId && !busy.has(t.id) && !usedThisRun.has(`${e.period_no}:${t.id}`)
      );
      const suggested = free[0] ?? null;
      if (suggested) usedThisRun.add(`${e.period_no}:${suggested.id}`);
      return {
        classId: e.class_id, className: e.class_name, sectionId: e.section_id, sectionName: e.section_name,
        periodNo: e.period_no, subjectId: e.subject_id, subjectName: e.subject_name,
        suggestedCoveringStaffId: suggested?.id ?? null, suggestedCoveringStaffName: suggested?.full_name ?? null,
        freeStaffOptions: free.map((t) => ({ id: t.id, name: t.full_name })),
      };
    });
  });
}

// ---------------------------------------------------------------------------
// Confirmed record
// ---------------------------------------------------------------------------
export interface SubstitutionRow {
  id: string;
  date: string; periodNo: number;
  classId: string; className: string;
  sectionId: string; sectionName: string;
  subjectId: string | null; subjectName: string | null;
  absentStaffId: string; absentStaffName: string;
  coveringStaffId: string | null; coveringStaffName: string | null;
  note: string | null;
  /** ISO instant (UTC) when the covering teacher tapped the period to confirm; null = not yet. */
  acknowledgedAt: string | null;
}

export async function listSubstitutions(
  institutionId: string, authUserId: string,
  opts?: { from?: string; to?: string; coveringStaffId?: string; absentStaffId?: string }
): Promise<SubstitutionRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts?.from) { params.push(opts.from); conditions.push(`ss.date >= $${params.length}`); }
    if (opts?.to) { params.push(opts.to); conditions.push(`ss.date <= $${params.length}`); }
    if (opts?.coveringStaffId) { params.push(opts.coveringStaffId); conditions.push(`ss.covering_staff_id = $${params.length}`); }
    if (opts?.absentStaffId) { params.push(opts.absentStaffId); conditions.push(`ss.absent_staff_id = $${params.length}`); }
    const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
    const { rows } = await scoped.query<{
      id: string; date: string; period_no: number;
      class_id: string; class_name: string; section_id: string; section_name: string;
      subject_id: string | null; subject_name: string | null;
      absent_staff_id: string; absent_staff_name: string;
      covering_staff_id: string | null; covering_staff_name: string | null;
      note: string | null; acknowledged_at: string | null;
    }>(
      `select ss.id, ss.date::text as date, ss.period_no,
              ss.class_id, c.name as class_name, ss.section_id, sec.name as section_name,
              ss.subject_id, sub.name as subject_name,
              ss.absent_staff_id, au.full_name as absent_staff_name,
              ss.covering_staff_id, cu.full_name as covering_staff_name,
              ss.note,
              to_char(ss.acknowledged_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as acknowledged_at
         from staff_substitutions ss
         join classes c on c.id = ss.class_id
         join sections sec on sec.id = ss.section_id
         left join subjects sub on sub.id = ss.subject_id
         join staff astf on astf.id = ss.absent_staff_id
         join users au on au.id = astf.user_id
         left join staff cstf on cstf.id = ss.covering_staff_id
         left join users cu on cu.id = cstf.user_id
         ${where}
        order by ss.date desc, ss.period_no asc`,
      params
    );
    return rows.map((r) => ({
      id: r.id, date: r.date, periodNo: r.period_no,
      classId: r.class_id, className: r.class_name, sectionId: r.section_id, sectionName: r.section_name,
      subjectId: r.subject_id, subjectName: r.subject_name,
      absentStaffId: r.absent_staff_id, absentStaffName: r.absent_staff_name,
      coveringStaffId: r.covering_staff_id, coveringStaffName: r.covering_staff_name,
      note: r.note, acknowledgedAt: r.acknowledged_at,
    }));
  });
}

const confirmRowSchema = z.object({
  classId: z.string().uuid(),
  sectionId: z.string().uuid(),
  periodNo: z.number().int().min(1),
  subjectId: z.string().uuid().nullable().optional(),
  coveringStaffId: z.string().uuid().nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});
const confirmSchema = z.object({
  date: z.string().regex(DATE_RE, "Must be YYYY-MM-DD."),
  absentStaffId: z.string().uuid(),
  rows: z.array(confirmRowSchema).min(1),
});

/** "editable, regeneratable... a substitution record kept where confirmed
 *  sub will be kept" — persists the (possibly hand-edited) rows an admin
 *  approved after generateSubstitutionSuggestions(). ON CONFLICT on
 *  (date, class, section, period_no) means re-confirming the same date
 *  after editing/regenerating overwrites cleanly — never a duplicate row
 *  for one slot. */
export async function confirmSubstitutions(
  institutionId: string, authUserId: string, userId: string,
  input: z.infer<typeof confirmSchema>
): Promise<void> {
  const data = confirmSchema.parse(input);
  const db = await getDbClient();
  // Teachers who are NEWLY given a period (not just re-confirmed with the same
  // teacher) get a phone + in-app alert once the records are saved.
  const newlyAssigned: { staffId: string; className: string; sectionName: string; periodNo: number; absentName: string }[] = [];
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    for (const row of data.rows) {
      if (row.coveringStaffId === data.absentStaffId) {
        throw new Error("The covering staff member cannot be the same as the absent staff member.");
      }
      const { rows: previous } = await scoped.query<{ covering_staff_id: string | null }>(
        "select covering_staff_id from staff_substitutions where date = $1 and class_id = $2 and section_id = $3 and period_no = $4",
        [data.date, row.classId, row.sectionId, row.periodNo]
      );
      const { rows: upserted } = await scoped.query<{ id: string }>(
        `insert into staff_substitutions (institution_id, date, period_no, class_id, section_id, subject_id, absent_staff_id, covering_staff_id, note, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (institution_id, date, class_id, section_id, period_no)
         do update set subject_id = excluded.subject_id, absent_staff_id = excluded.absent_staff_id,
                        covering_staff_id = excluded.covering_staff_id, note = excluded.note, updated_at = now(),
                        -- a different covering teacher has not seen it yet: clear the sign
                        acknowledged_at = case when staff_substitutions.covering_staff_id is not distinct from excluded.covering_staff_id then staff_substitutions.acknowledged_at else null end,
                        acknowledged_by = case when staff_substitutions.covering_staff_id is not distinct from excluded.covering_staff_id then staff_substitutions.acknowledged_by else null end
         returning id`,
        [institutionId, data.date, row.periodNo, row.classId, row.sectionId, row.subjectId ?? null, data.absentStaffId, row.coveringStaffId ?? null, row.note ?? null, userId]
      );
      await recordAudit(scoped, {
        institutionId, userId, action: "upsert", module: "substitution",
        entityType: "staff_substitutions", entityId: upserted[0].id, after: { ...row, date: data.date, absentStaffId: data.absentStaffId },
      });
      if (row.coveringStaffId && previous[0]?.covering_staff_id !== row.coveringStaffId) {
        const { rows: names } = await scoped.query<{ class_name: string; section_name: string; absent_name: string }>(
          `select c.name as class_name, sec.name as section_name, u.full_name as absent_name
             from classes c, sections sec, staff st join users u on u.id = st.user_id
            where c.id = $1 and sec.id = $2 and st.id = $3`,
          [row.classId, row.sectionId, data.absentStaffId]
        );
        newlyAssigned.push({ staffId: row.coveringStaffId, className: names[0]?.class_name ?? "", sectionName: names[0]?.section_name ?? "", periodNo: row.periodNo, absentName: names[0]?.absent_name ?? "" });
      }
    }
  });
  if (newlyAssigned.length > 0) {
    await runAfterResponse("substitution-alerts", () => notifyCoveringTeachers(institutionId, authUserId, data.date, newlyAssigned));
  }
}

/** One alert per teacher (not per period): in the bell + on their phone. */
async function notifyCoveringTeachers(
  institutionId: string, authUserId: string, date: string,
  items: { staffId: string; className: string; sectionName: string; periodNo: number; absentName: string }[]
): Promise<void> {
  const byStaff = new Map<string, typeof items>();
  for (const it of items) byStaff.set(it.staffId, [...(byStaff.get(it.staffId) ?? []), it]);
  const db = await getDbClient();
  const when = date === todayIST() ? "today" : formatDateIST(date, { weekday: "short", day: "numeric", month: "short" });
  for (const [staffId, list] of byStaff) {
    try {
      const { rows } = await db.withInstitutionContext({ institutionId, authUserId }, (scoped) =>
        scoped.query<{ user_id: string }>("select user_id from staff where id = $1", [staffId])
      );
      const userId = rows[0]?.user_id;
      if (!userId) continue;
      const periods = list.sort((a, b) => a.periodNo - b.periodNo).map((i) => `P${i.periodNo} ${i.className} ${i.sectionName}`).join(", ");
      await notifyUser(institutionId, authUserId, userId, {
        type: "substitution",
        title: list.length === 1 ? "Substitution assigned to you" : `${list.length} substitutions assigned to you`,
        body: `${when}: ${periods} (for ${[...new Set(list.map((i) => i.absentName))].join(", ")}). Open the app and tap to confirm.`,
        channels: ["in_app", "push"],
        relatedEntityType: "staff_substitutions",
        relatedEntityId: null,
        url: "/dashboard",
      });
    } catch (err) {
      console.error("[substitution-alert]", err);
    }
  }
}

export async function deleteSubstitution(institutionId: string, authUserId: string, userId: string, substitutionId: string): Promise<void> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: before } = await scoped.query<{ id: string }>("select id from staff_substitutions where id = $1", [substitutionId]);
    if (!before[0]) return;
    await scoped.query("delete from staff_substitutions where id = $1", [substitutionId]);
    await recordAudit(scoped, {
      institutionId, userId, action: "delete", module: "substitution", entityType: "staff_substitutions", entityId: substitutionId,
    });
  });
}

// ---------------------------------------------------------------------------
// Reporting — "weekly, monthly reportable, like how many subs teachers got"
// ---------------------------------------------------------------------------
export interface SubstitutionReportRow {
  staffId: string; staffName: string;
  subsGiven: number;   // times this teacher covered for someone else
  subsNeeded: number;  // times this teacher was absent and needed a substitute
}

export async function getSubstitutionReport(
  institutionId: string, authUserId: string, from: string, to: string
): Promise<SubstitutionReportRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ staff_id: string; full_name: string; subs_given: string; subs_needed: string }>(
      `select s.id as staff_id, u.full_name,
              count(*) filter (where ss.covering_staff_id = s.id) as subs_given,
              count(*) filter (where ss.absent_staff_id = s.id) as subs_needed
         from staff s
         join users u on u.id = s.user_id
         left join staff_substitutions ss
                on (ss.covering_staff_id = s.id or ss.absent_staff_id = s.id) and ss.date between $1 and $2
        where s.employment_status = 'active'
        group by s.id, u.full_name
       having count(*) filter (where ss.covering_staff_id = s.id) > 0
           or count(*) filter (where ss.absent_staff_id = s.id) > 0
        order by subs_given desc, u.full_name`,
      [from, to]
    );
    return rows.map((r) => ({
      staffId: r.staff_id, staffName: r.full_name,
      subsGiven: Number(r.subs_given), subsNeeded: Number(r.subs_needed),
    }));
  });
}

// ---------------------------------------------------------------------------
// Teacher's own timetable + "I'll take this" acknowledgement (migration 0074)
// ---------------------------------------------------------------------------

/** The staff record of the signed-in user (null when the account is not linked to one). */
export async function getMyStaffId(institutionId: string, authUserId: string, userId: string): Promise<string | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string }>("select id from staff where user_id = $1 limit 1", [userId]);
    return rows[0]?.id ?? null;
  });
}

export interface TeacherClassScope { classId: string; sectionId: string; label: string }

/** The classes a teacher has access to: every class-division they are timetabled
 *  in, plus every division they are assigned to in Staff → Assignments. */
export async function listTeacherClasses(
  institutionId: string, authUserId: string, userId: string, staffId: string | null
): Promise<TeacherClassScope[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ class_id: string; section_id: string; label: string }>(
      `select c.id as class_id, sec.id as section_id, c.name || ' ' || sec.name as label
         from classes c
         join sections sec on sec.class_id = c.id
        where exists (select 1 from timetable_periods tp
                       where tp.class_id = c.id and tp.section_id = sec.id and (tp.teacher_staff_id = $1 or tp.alt_teacher_staff_id = $1))
           or exists (select 1 from teacher_assignments ta
                       where ta.user_id = $2 and ta.class_id = c.id and (ta.section_id is null or ta.section_id = sec.id))
        order by c.sort_order, sec.name`,
      [staffId, userId]
    );
    return rows.map((r) => ({ classId: r.class_id, sectionId: r.section_id, label: r.label }));
  });
}

/** The covering teacher taps a highlighted substitution to sign that they have
 *  taken it. Only the covering teacher can sign; signing twice keeps the first time. */
export async function acknowledgeSubstitution(
  institutionId: string, authUserId: string, userId: string, substitutionId: string
): Promise<void> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string }>(
      `update staff_substitutions ss
          set acknowledged_at = coalesce(ss.acknowledged_at, now()),
              acknowledged_by = coalesce(ss.acknowledged_by, $2),
              updated_at = now()
         from staff st
        where ss.id = $1 and st.id = ss.covering_staff_id and st.user_id = $2
        returning ss.id`,
      [substitutionId, userId]
    );
    if (!rows[0]) throw new Error("Only the teacher assigned to this substitution can confirm it.");
    await recordAudit(scoped, {
      institutionId, userId, action: "acknowledge", module: "substitution",
      entityType: "staff_substitutions", entityId: substitutionId,
    });
  });
}

/**
 * PROMPT EDU ERP — Examination module service.
 * ARCHITECTURE.md §D.5, §27-31 of the master spec.
 *
 * exam_types and grade_scales/grade_bands are institution CONFIGURATION
 * (§K "never hard-code institutional scoring/thresholds") — nothing in this
 * file assumes particular exam names or grading cut-offs; those are always
 * looked up from the database for the calling institution.
 *
 * Mark workflow (superseded — see below): draft -> submitted -> verified ->
 * approved -> locked (§28). The submitMarks/verifyMarks/approveMarks/
 * lockMarks functions and their per-mark entry_status still exist and are
 * exercised by older tests, but are no longer surfaced in the UI.
 *
 * §"admin will switch mark entry Open > Closed > Published > Archived, that
 * is enough" — results are live from the moment marks are entered (no
 * approve/lock gate; see computeStudentResult()'s isProvisional, which is
 * now pure completeness). The admin instead controls ONE examination-level
 * status (examinationWorkflowStatus(), derived from marks_closed_at /
 * published_at / finalized_at):
 *   Open      — teachers (marks.enter) can enter/edit their own marks.
 *   Closed    — teachers can no longer enter marks (closeMarkEntry() /
 *               reopenMarkEntry() toggle this); an admin/principal can still
 *               correct any mark via correctMark(), closed or not.
 *   Published — reuses the pre-existing publishExamination()/
 *               unpublishExamination() portal-visibility toggle; now
 *               requires Closed first.
 *   Archived  — reuses the pre-existing finalizeExamination() one-way
 *               freeze; now requires Published first.
 * Editing a mark outside the normal draft-entry path goes through
 * correctMark(), which preserves an audit trail in mark_change_history
 * rather than silently overwriting (§28 "correction history").
 */
import { z } from "zod";
import { getDbClient, type DbClient } from "../../services/db/client";
import { recordAudit } from "../../services/audit/audit-service";
import { sortRoster, sortClasses } from "../../services/academic/roster-order";
import { resultAnalysisTag, safeRevalidateTag } from "../../services/cache/tags";
import { resolveGradeBand } from "./grading";
import { runAfterResponse, runCoalesced } from "../../services/runtime/background";

export interface ExamTypeRecord { id: string; code: string; name: string; category: string | null; periodicity: string | null; is_daily_assessment: boolean }
export interface ExaminationRecord {
  id: string; name: string; status: string; exam_type_id: string;
  academic_year_id: string; term_id: string | null; start_date: string | null; end_date: string | null;
  grade_scale_id: string | null;
  // Migration 0055 — only populated by getExamination() (every other
  // examinations select is left untouched, incl. the Daily Assessment path).
  overall_pass_pct?: string | null;
  finalized_at?: string | null;
  ce_enabled?: boolean;
  ce_mode?: "total" | "components";
  // Migration 0057 — portal-visibility gate, independent of finalized_at
  // (see publishExamination()'s doc comment). Only populated by
  // getExamination(), same convention as the other 0055/0057 columns above.
  published_at?: string | null;
  // Migration 0059 — §"admin will switch mark entry Open > Closed >
  // Published > Archived, that is enough": the examination-level mark-entry
  // status, replacing the old per-subject submit/verify/approve/lock chain.
  // Open = marks_closed_at null; Closed = set; Published = published_at
  // also set; Archived = finalized_at also set. Only populated by
  // getExamination().
  marks_closed_at?: string | null;
}
export type MarkEntryWorkflowStatus = "open" | "closed" | "published" | "archived";
/** Derives the single admin-facing status badge from the three independent
 *  timestamp columns above — never stored itself, so there's no risk of it
 *  drifting from the columns that actually gate behavior. */
export function examinationWorkflowStatus(e: Pick<ExaminationRecord, "marks_closed_at" | "published_at" | "finalized_at">): MarkEntryWorkflowStatus {
  if (e.finalized_at) return "archived";
  if (e.published_at) return "published";
  if (e.marks_closed_at) return "closed";
  return "open";
}
export interface ExamSubjectRecord { id: string; examination_id: string; subject_id: string; max_marks: string; pass_marks: string }

/** EXAMINATION_SPEC §3.4 "one resolver" for SUBJECT scope (migration 0056):
 *  true when exam_subject `es` applies to grade `classExpr`. Every read that
 *  pairs an exam_subject with a class (marks grid roster, Mark Entry Status,
 *  consolidated matrix, results denominators, subject analysis) goes
 *  through this — never a second ad-hoc rule.
 *    - exam_subject has exam_subject_classes rows -> strict: exactly the
 *      grades an admin ticked in the Section > Grade > Division planner;
 *    - no rows (legacy exams / addExamSubject()) -> the previous
 *      class_subjects gate (ungated for a grade with no class_subjects). */
export function examSubjectAppliesToClassSql(es: string, classExpr: string): string {
  return `(case when exists (select 1 from exam_subject_classes esc0 where esc0.exam_subject_id = ${es}.id)
      then exists (select 1 from exam_subject_classes esc1 where esc1.exam_subject_id = ${es}.id and esc1.class_id = ${classExpr})
      else (not exists (select 1 from class_subjects cs0 where cs0.institution_id = ${es}.institution_id and cs0.class_id = ${classExpr})
            or exists (select 1 from class_subjects cs1 where cs1.institution_id = ${es}.institution_id and cs1.class_id = ${classExpr} and cs1.subject_id = ${es}.subject_id))
    end)`;
}
/** Migration 0079 — the grade's own total / pass marks for an exam subject,
 *  falling back to the exam subject's own value when the grade has none (every
 *  exam saved before the per-grade option). `classExpr` is a SQL expression for
 *  the class id. Use in place of `es.max_marks` / `es.pass_marks` wherever the
 *  class is known. */
export function examSubjectGradeMarkSql(es: string, classExpr: string, col: "max_marks" | "pass_marks" = "max_marks"): string {
  return `coalesce((select esx.${col} from exam_subject_classes esx where esx.exam_subject_id = ${es}.id and esx.class_id = ${classExpr}), ${es}.${col})`;
}
/** Same, for a student: resolved through the student's active enrollment in
 *  the exam's own academic year. */
export function examSubjectStudentMarkSql(es: string, studentExpr: string, col: "max_marks" | "pass_marks" = "max_marks"): string {
  return `coalesce((select esy.${col} from exam_subject_classes esy
      join student_enrollments sey on sey.class_id = esy.class_id and sey.status = 'active' and sey.student_id = ${studentExpr}
       and sey.academic_year_id = (select exy.academic_year_id from examinations exy where exy.id = ${es}.examination_id)
     where esy.exam_subject_id = ${es}.id limit 1), ${es}.${col})`;
}
export interface MarkRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null;
  section_id: string | null;
  /** 'absent' | 'medical' | 'exempted' when is_absent (null = plain absent). */
  absence_kind?: string | null;
  /** Migration 0079: this student's grade's own total / pass marks for the subject. */
  grade_max?: string | null; grade_pass?: string | null;
  /** §"this (subject) should also be class wise, class should be specified
   *  on top" — when one exam_subject's scope spans multiple classes
   *  (several divisions, or several grades via the per-grade subject
   *  picker), these let the marks-entry grid group students by class and
   *  show which class each group is, instead of one undifferentiated list.
   *  Also what sortRoster() needs to actually sort cross-class — without
   *  them every row compared equal on the class portion of the roster
   *  order, so students from different classes were interleaved rather
   *  than grouped. */
  class_id: string; class_name: string | null; stage: string | null;
  mark_id: string | null; marks_obtained: string | null; is_absent: boolean; entry_status: string | null;
}
export interface GradeBandRecord {
  id: string; min_percent: string; max_percent: string; grade_label: string; grade_point: string | null; color: string | null;
  // Migration 0060 — one-line performance descriptor for this band (e.g.
  // "Outstanding" for an A+), institution-editable in Settings > Grading
  // like every other grade_bands column (§K). Never a fixed in-app legend;
  // blank until an institution fills it in. Only populated by getGradeBands()
  // / createGradeBand() / updateGradeBand() (same convention as the other
  // migration-added columns on sibling records in this file).
  description?: string | null;
}
export interface ResultRow {
  student_id: string; student_name: string; total_marks: string; max_total_marks: string;
  percentage: string; grade_label: string | null; rank: number | null;
  /** Stored §8 overall pass (computeStudentResult()) — readers must use this,
   *  never re-derive pass/fail from percentage. */
  is_pass: boolean | null;
  failed_subject_count: number; absent_subject_count: number;
  pass_threshold_pct: string | null;
  is_frozen: boolean;
  /** Live result: some subject not yet entered, or entered but not yet
   *  approved/locked. Shown immediately (marked "Provisional") — entering
   *  and saving marks is enough for a result to appear; verification,
   *  approval, locking and finalizing are later, optional steps. */
  is_provisional: boolean;
  subjects_entered: number;
  subjects_expected: number;
}

// ---------------------------------------------------------------------------
// Exam types (config)
// ---------------------------------------------------------------------------
// category is free text ("Islamic", "Academic", or anything an institution
// wants) — never a hard-coded enum (§K), just an optional grouping label an
// admin can filter/sort the Create Exam dropdown by.
const examTypeSchema = z.object({
  code: z.string().min(1).max(50), name: z.string().min(1).max(150),
  category: z.string().max(100).nullable().optional(),
  periodicity: z.string().max(100).nullable().optional(),
});

// §Create-Examination follow-up ("type of exam in create exam is not
// working"): the "Exam type" dropdown on Create Examination is fed
// directly from this list with no zero-state handling, so an institution
// with no exam_types rows gets a silently-empty required <select> that
// can never be submitted -- confirmed live: 7 of 9 production
// institutions had zero rows, because nothing ever populated exam_types
// for a real institution except manual one-off testing (createInstitution()
// and provisionSksvbDefaults() both deliberately stop short of exam_types,
// see super-admin-service.ts's own doc comment). A universal, editable
// starting point, not a permanent decision -- any institution (school,
// college, islamic_school, madrasa alike) can rename/delete/add more via
// Settings > Grading's existing exam-type CRUD (§353) immediately after.
const DEFAULT_EXAM_TYPES: Array<[code: string, name: string]> = [
  ["term1", "Term 1 Exam"],
  ["term2", "Term 2 Exam"],
  ["final", "Final Exam"],
];

/** Lazily provisions DEFAULT_EXAM_TYPES the first time an institution has
 *  zero exam_types rows -- same one-time, never-repeated pattern as
 *  modules/staff/service.ts's listObservationCriteria() (see that
 *  function's own doc comment): only runs when the list is truly empty, so
 *  an admin's own additions/edits/deletions (even down to zero deliberately
 *  chosen types, which would be unusual but is technically possible) are
 *  never silently re-seeded over. */
const EXAM_TYPES_SELECT = "select id, code, name, category, periodicity, is_daily_assessment from exam_types order by category nulls last, name";

export async function listExamTypes(institutionId: string, authUserId: string): Promise<ExamTypeRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    let { rows } = await scoped.query<ExamTypeRecord>(EXAM_TYPES_SELECT);
    if (rows.length === 0) {
      for (const [code, name] of DEFAULT_EXAM_TYPES) {
        await scoped.query(
          `insert into exam_types (institution_id, code, name) values ($1, $2, $3) on conflict (institution_id, code) do nothing`,
          [institutionId, code, name]
        );
      }
      rows = (await scoped.query<ExamTypeRecord>(EXAM_TYPES_SELECT)).rows;
    }
    // Daily Assessment self-heal (§Daily Assessment "Add Daily Assessment
    // as a new Exam Type in Exam Create") -- runs independently of the
    // zero-row seed above, because an institution created (or already
    // populated with its own exam types) before this feature shipped would
    // otherwise never gain the Daily Assessment type at all: a one-time
    // migration backfill only reaches institutions that already existed at
    // migration time (the exact gap already hit once this project, for the
    // accounts_staff role -- see migration 0045's doc comment). Self-heal-
    // on-read instead guarantees every institution, past or future, sees
    // exactly one is_daily_assessment=true row the first time this runs.
    if (!rows.some((r) => r.is_daily_assessment)) {
      await scoped.query(
        `insert into exam_types (institution_id, code, name, periodicity, is_daily_assessment)
         values ($1, 'daily_assessment', 'Daily Assessment', 'Daily', true)
         on conflict (institution_id, code) do update set is_daily_assessment = true`,
        [institutionId]
      );
      rows = (await scoped.query<ExamTypeRecord>(EXAM_TYPES_SELECT)).rows;
    }
    return rows;
  });
}

export async function createExamType(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof examTypeSchema>
): Promise<ExamTypeRecord> {
  const data = examTypeSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamTypeRecord>(
      `insert into exam_types (institution_id, code, name, category, periodicity) values ($1, $2, $3, $4, $5) returning id, code, name, category, periodicity, is_daily_assessment`,
      [institutionId, data.code, data.name, data.category ?? null, data.periodicity ?? null]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "exam_types", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

const updateExamTypeSchema = z.object({
  name: z.string().min(1).max(150).optional(),
  category: z.string().max(100).nullable().optional(),
  periodicity: z.string().max(100).nullable().optional(),
});
export async function updateExamType(
  institutionId: string, authUserId: string, userId: string, examTypeId: string, input: z.infer<typeof updateExamTypeSchema>
): Promise<ExamTypeRecord> {
  const data = updateExamTypeSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamTypeRecord>(
      `update exam_types set name = coalesce($2, name), category = $3, periodicity = $4 where id = $1 returning id, code, name, category, periodicity, is_daily_assessment`,
      [examTypeId, data.name ?? null, data.category ?? null, data.periodicity ?? null]
    );
    if (!rows[0]) throw new Error("Exam type not found.");
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "exam_types", entityId: examTypeId, after: rows[0] });
    return rows[0];
  });
}

/** Guarded like deleteAchievementCategory()/deleteGradeScale() — a real
 *  examination already created against this type (examinations.exam_type_id
 *  has no ON DELETE clause) must block deletion with a clear message
 *  instead of surfacing a raw FK error. */
export async function deleteExamType(institutionId: string, authUserId: string, userId: string, examTypeId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: used } = await scoped.query<{ count: string }>(
      "select count(*)::text as count from examinations where exam_type_id = $1", [examTypeId]
    );
    if (Number(used[0]?.count ?? 0) > 0) throw new Error("This exam type has examinations recorded against it and can't be deleted.");
    const { rows } = await scoped.query("delete from exam_types where id = $1 returning id", [examTypeId]);
    if (rows.length === 0) throw new Error("Exam type not found.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "exam_types", entityId: examTypeId });
  });
}

// ---------------------------------------------------------------------------
// Grade scales / bands (config) — §30 "never hard-code thresholds"
// ---------------------------------------------------------------------------
export async function getDefaultGradeScaleId(institutionId: string, authUserId: string): Promise<string | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string }>(
      "select id from grade_scales where is_default = true limit 1"
    );
    return rows[0]?.id ?? null;
  });
}

export async function getGradeBands(institutionId: string, authUserId: string, gradeScaleId: string): Promise<GradeBandRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<GradeBandRecord>(
      "select id, min_percent, max_percent, grade_label, grade_point, color, description from grade_bands where grade_scale_id = $1 order by min_percent desc",
      [gradeScaleId]
    );
    return rows;
  });
}

/** §137 follow-up ("sometimes configurations also will be different") —
 *  grade_scales/grade_bands existed in the schema and were readable since
 *  Phase 2, but only ever populated by seed scripts; there was no way for
 *  an institution admin to define their own grading scheme (e.g. a
 *  madrasa's Kithab pass/fail bands vs. a school's A+–F letter grades) —
 *  only listExamTypes()/createExamType() had that for exam types. This
 *  block is the same treatment for grade scales/bands, wired into a new
 *  Settings sub-page rather than in-line on /examinations, since a grading
 *  scheme is institution-wide configuration, not a per-examination choice
 *  (an examination merely PICKS one via its own gradeScaleId, unchanged). */
export interface GradeScaleRecord { id: string; name: string; is_default: boolean; curriculum: string | null }

export async function listGradeScales(institutionId: string, authUserId: string): Promise<GradeScaleRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<GradeScaleRecord>("select id, name, is_default, curriculum from grade_scales order by name");
    return rows;
  });
}

const createGradeScaleSchema = z.object({
  name: z.string().min(1).max(150), isDefault: z.boolean().optional(),
  // Free-text curriculum name shown in the scale picker (§K — never an
  // enum, so a fully custom scale can be named anything). Presets set this
  // to e.g. "Kerala State Curriculum (SCERT)"; a hand-built custom scale
  // typically leaves it null.
  curriculum: z.string().max(100).nullable().optional(),
});

export async function createGradeScale(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof createGradeScaleSchema>
): Promise<GradeScaleRecord> {
  const data = createGradeScaleSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    if (data.isDefault) {
      await scoped.query("update grade_scales set is_default = false where is_default = true");
    }
    const { rows } = await scoped.query<GradeScaleRecord>(
      `insert into grade_scales (institution_id, name, is_default, curriculum) values ($1, $2, $3, $4) returning id, name, is_default, curriculum`,
      [institutionId, data.name, data.isDefault ?? false, data.curriculum ?? null]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "grade_scales", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

const updateGradeScaleSchema = z.object({ name: z.string().min(1).max(150).optional() });

export async function updateGradeScale(
  institutionId: string, authUserId: string, userId: string, gradeScaleId: string, input: z.infer<typeof updateGradeScaleSchema>
): Promise<GradeScaleRecord> {
  const data = updateGradeScaleSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<GradeScaleRecord>(
      `update grade_scales set name = coalesce($2, name) where id = $1 returning id, name, is_default`,
      [gradeScaleId, data.name ?? null]
    );
    if (!rows[0]) throw new Error("Grade scale not found.");
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "grade_scales", entityId: gradeScaleId, after: rows[0] });
    return rows[0];
  });
}

export async function setDefaultGradeScale(institutionId: string, authUserId: string, userId: string, gradeScaleId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await scoped.query("update grade_scales set is_default = false where is_default = true");
    const { rows } = await scoped.query("update grade_scales set is_default = true where id = $1 returning id", [gradeScaleId]);
    if (rows.length === 0) throw new Error("Grade scale not found.");
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "grade_scales", entityId: gradeScaleId, after: { is_default: true } });
  });
}

/** Refuses to delete a grade scale any examination still points at (its
 *  results already reference grade_bands under this scale) — same
 *  "guard, don't hard-DELETE-and-hope" pattern updateClass()/deleteClass()
 *  established in modules/academic/service.ts. Grade bands cascade off the
 *  scale at the DB level (migration 0005's `on delete cascade`), so this
 *  check is what stands in for that on a scale that's actually in use. */
export async function deleteGradeScale(institutionId: string, authUserId: string, userId: string, gradeScaleId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: used } = await scoped.query<{ count: string }>(
      "select count(*)::text as count from examinations where grade_scale_id = $1", [gradeScaleId]
    );
    if (Number(used[0]?.count ?? 0) > 0) {
      throw new Error("This grade scale is used by one or more examinations and can't be deleted.");
    }
    const { rows } = await scoped.query("delete from grade_scales where id = $1 returning id", [gradeScaleId]);
    if (rows.length === 0) throw new Error("Grade scale not found.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "grade_scales", entityId: gradeScaleId });
  });
}

const createGradeBandSchema = z.object({
  gradeScaleId: z.string().uuid(),
  minPercent: z.number().min(0).max(100),
  maxPercent: z.number().min(0).max(100),
  gradeLabel: z.string().min(1).max(20),
  gradePoint: z.number().nullable().optional(),
  // Hex color for this band, stored on the row itself — never keyed by
  // grade_label text (§K: labels differ per curriculum, "A+" vs "9" vs "I").
  // Optional here so admins can set it later via updateGradeBand(); presets
  // (provisionGradingPreset()) always populate it up front.
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  // Migration 0060 — one-line performance descriptor ("Outstanding",
  // "Needs Improvement", ...). Free text, institution's own wording (§K).
  description: z.string().max(200).nullable().optional(),
});

export async function createGradeBand(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof createGradeBandSchema>
): Promise<GradeBandRecord> {
  const data = createGradeBandSchema.parse(input);
  if (data.minPercent > data.maxPercent) throw new Error("Minimum percent cannot exceed maximum percent.");
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<GradeBandRecord>(
      `insert into grade_bands (institution_id, grade_scale_id, min_percent, max_percent, grade_label, grade_point, color, description)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, min_percent, max_percent, grade_label, grade_point, color, description`,
      [institutionId, data.gradeScaleId, data.minPercent, data.maxPercent, data.gradeLabel, data.gradePoint ?? null, data.color ?? null, data.description ?? null]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "grade_bands", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

const updateGradeBandSchema = z.object({
  minPercent: z.number().min(0).max(100).optional(),
  maxPercent: z.number().min(0).max(100).optional(),
  gradeLabel: z.string().min(1).max(20).optional(),
  gradePoint: z.number().nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  description: z.string().max(200).nullable().optional(),
});

export async function updateGradeBand(
  institutionId: string, authUserId: string, userId: string, gradeBandId: string, input: z.infer<typeof updateGradeBandSchema>
): Promise<GradeBandRecord> {
  const data = updateGradeBandSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<GradeBandRecord>(
      `update grade_bands set
         min_percent = coalesce($2, min_percent),
         max_percent = coalesce($3, max_percent),
         grade_label = coalesce($4, grade_label),
         grade_point = case when $5 then $6 else grade_point end,
         color = case when $7 then $8 else color end,
         description = case when $9 then $10 else description end
       where id = $1 returning id, min_percent, max_percent, grade_label, grade_point, color, description`,
      [gradeBandId, data.minPercent ?? null, data.maxPercent ?? null, data.gradeLabel ?? null,
        Object.prototype.hasOwnProperty.call(data, "gradePoint"), data.gradePoint ?? null,
        Object.prototype.hasOwnProperty.call(data, "color"), data.color ?? null,
        Object.prototype.hasOwnProperty.call(data, "description"), data.description ?? null]
    );
    if (!rows[0]) throw new Error("Grade band not found.");
    if (Number(rows[0].min_percent) > Number(rows[0].max_percent)) throw new Error("Minimum percent cannot exceed maximum percent.");
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "grade_bands", entityId: gradeBandId, after: rows[0] });
    return rows[0];
  });
}

export async function deleteGradeBand(institutionId: string, authUserId: string, userId: string, gradeBandId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query("delete from grade_bands where id = $1 returning id", [gradeBandId]);
    if (rows.length === 0) throw new Error("Grade band not found.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "grade_bands", entityId: gradeBandId });
  });
}

// ---------------------------------------------------------------------------
// Grading primitives (Result Analysis & Reporting spec) — the ONLY two
// functions in this codebase allowed to contain grade/pass-fail logic.
// Every report, chart, or mark-entry screen that needs a grade label,
// band color, or pass/fail flag MUST call through these rather than
// re-deriving it inline — that is what keeps grading scale, band
// boundaries/colors, and pass percentage entirely institution-configured
// instead of hardcoded anywhere in report/chart code (§K).
// ---------------------------------------------------------------------------
export interface GradeLookupResult { id: string; label: string; color: string | null; gradePoint: string | null }

/** Resolves a percentage to its grade band under a given scale. Pure DB
 *  lookup against grade_bands — min_percent/max_percent/grade_label/color
 *  are always institution config, never literals here. Returns null if
 *  scaleId is null (examination has no grade scale attached) or no band
 *  covers this percentage (e.g. a gap left in a custom scale). */
export async function lookupGrade(scoped: DbClient, scaleId: string | null, pct: number): Promise<GradeLookupResult | null> {
  if (scaleId == null) return null;
  const { rows } = await scoped.query<{ id: string; grade_label: string; color: string | null; grade_point: string | null }>(
    `select id, grade_label, color, grade_point from grade_bands
      where grade_scale_id = $1 and $2 >= min_percent and $2 <= max_percent
      order by min_percent desc limit 1`,
    [scaleId, pct]
  );
  if (!rows[0]) return null;
  return { id: rows[0].id, label: rows[0].grade_label, color: rows[0].color, gradePoint: rows[0].grade_point };
}

/** Binary pass/fail. §K: pass/fail semantics don't vary by curriculum
 *  (unlike grade labels/colors), so this comparison is the one legitimate
 *  hardcoded rule in the whole codebase — but passPct itself always comes
 *  from institution config (institutions.pass_pct, or a per-subject
 *  exam_subjects.pass_marks override), never a literal at the call site. */
export function isPass(pct: number, passPct: number): boolean {
  return pct >= passPct;
}

/** Fixed global pass/fail color pair. Legitimate constants (unlike grade
 *  band colors) because pass/fail is a single universal binary semantic —
 *  it doesn't get relabeled or recolored per curriculum the way grade
 *  bands do. Every pass/fail donut/badge in the UI imports these two. */
export const PASS_COLOR = "#059669";
export const FAIL_COLOR = "#dc2626";

// ---------------------------------------------------------------------------
// Pure result computation (EXAMINATION_SPEC §1.1, §1.5, §8, §CE) — regular
// examinations ONLY. Daily Assessment keeps its own, unchanged math
// (getDailyAssessmentConsolidatedResult() below still calls the original
// lookupGrade() exactly as before); nothing in this block is reachable
// from any Daily Assessment function.
//
// computeStudentResult() is THE single definition of a student's overall
// outcome for an examination. computeResults() persists it; every other
// reader (pass-rate trends, Result Analysis, report cards, consolidated
// sheet) reads the stored results row (is_pass etc.) instead of
// re-deriving pass/fail, and the per-track analytics summary calls this
// same function on a subset of subjects. No DB access here — unit-testable.
// ---------------------------------------------------------------------------

/** Platform default for examinations.overall_pass_pct when unset. */
export const DEFAULT_OVERALL_PASS_PCT = 50;

// resolveGradeBand() lives in ./grading (pure, client-safe) — re-exported
// here so every existing `from "../examination/service"` import still works.
export { resolveGradeBand, subjectPercentFromUnits, type GradeBandLike, type GradeUnit } from "./grading";

/** One gradable unit of a subject: the written/main paper (a `marks` row)
 *  or one CE component (a `ce_marks` row). §CE: a CE component is just
 *  another unit — the rules below never ask which kind it is. */
export interface ResultUnitDef { key: string; maxMarks: number }
export interface ResultSubjectDef {
  id: string;
  /** Pass marks relative to maxMarks of the main paper (exam_subjects.pass_marks);
   *  applied as a percentage (passMarks / mainMax) of whatever units were sat,
   *  so it scales correctly when CE is added or a unit is absent. null = use
   *  the institution's per-subject pass_pct. */
  passMarks: number | null;
  mainMaxMarks: number;
  units: ResultUnitDef[];
}
export interface ResultUnitEntry { key: string; marksObtained: number | null; isAbsent: boolean; entryStatus: string }
export interface StudentResultInput {
  subjects: ResultSubjectDef[];
  /** Keyed by ResultUnitDef.key; a missing key = blank (not yet entered). */
  entries: Map<string, ResultUnitEntry>;
  subjectPassPct: number;
  overallPassPct: number;
}
export interface StudentResultComputation {
  total: number; maxTotal: number; percentage: number;
  failedSubjectCount: number; absentSubjectCount: number;
  subjectsEntered: number; subjectsExpected: number;
  isPass: boolean; isProvisional: boolean;
}

/** §1.1 absence: an absent unit is excluded from BOTH the obtained total
 *  and the denominator — the student is judged only on what they sat. A
 *  subject whose every entered unit is absent (and nothing sat) is an
 *  absent subject: counted in absentSubjectCount, not in failedSubjectCount.
 *  §1.2 blanks: a unit with no row stays in the denominator (the result is
 *  provisional and reads as progress toward the final total, the §CS.4
 *  live-result convention) but contributes nothing and doesn't make its
 *  subject judgeable on its own. A subject is judged pass/fail only once at
 *  least one of its units was actually sat. If nothing was sat at all the
 *  denominator is 0 → percentage 0 (no division by zero) and isPass false.
 *  §8 overall: isPass = failedSubjects == 0 AND percentage >= overallPassPct
 *  (and at least one subject sat).
 *  §"admin will switch mark entry Open > Closed > Published > Archived,
 *  that is enough" — provisional no longer depends on the old per-mark
 *  submit/verify/approve/lock pipeline (entryStatus is kept on
 *  ResultUnitEntry for history but no longer read here); a result is
 *  provisional purely on completeness — whether every unit has a row yet. */
export function computeStudentResult(input: StudentResultInput): StudentResultComputation {
  let total = 0, maxTotal = 0, failed = 0, absentSubjects = 0, entered = 0, satSubjects = 0;
  let provisional = false;
  for (const s of input.subjects) {
    let sObtained = 0, sMax = 0, sat = 0, absent = 0, rowsPresent = 0;
    for (const u of s.units) {
      const e = input.entries.get(u.key);
      // No row, or a legacy empty row (null value, not absent) = blank.
      if (!e || (!e.isAbsent && e.marksObtained == null)) { sMax += u.maxMarks; provisional = true; continue; }
      rowsPresent++;
      if (e.isAbsent) { absent++; continue; }
      sObtained += e.marksObtained!; sMax += u.maxMarks; sat++;
    }
    total += sObtained; maxTotal += sMax;
    if (rowsPresent === s.units.length) entered++;
    if (sat > 0) {
      satSubjects++;
      const subjectPct = sMax > 0 ? (sObtained / sMax) * 100 : 0;
      const threshold = s.passMarks != null && s.mainMaxMarks > 0
        ? (s.passMarks / s.mainMaxMarks) * 100
        : input.subjectPassPct;
      if (!isPass(subjectPct, threshold)) failed++;
    } else if (absent > 0) {
      absentSubjects++;
    }
  }
  // Rounded to the 2dp results.percentage is stored at, so the stored
  // percentage, its grade (resolveGradeBand) and pass/fail all agree.
  const percentage = maxTotal > 0 ? Math.round((total / maxTotal) * 10000) / 100 : 0;
  return {
    total, maxTotal, percentage,
    failedSubjectCount: failed, absentSubjectCount: absentSubjects,
    subjectsEntered: entered, subjectsExpected: input.subjects.length,
    isPass: satSubjects > 0 && failed === 0 && isPass(percentage, input.overallPassPct),
    isProvisional: provisional,
  };
}

// ---------------------------------------------------------------------------
// Examinations
// ---------------------------------------------------------------------------
const createExaminationSchema = z.object({
  examTypeId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  termId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(200),
  gradeScaleId: z.string().uuid().nullable().optional(),
  // Only meaningful for a Daily Assessment exam type: which calendar
  // month's register to find-or-create, in place of the server's own
  // current_date. Never exposed on the manual Create Examination form —
  // set only by getOrCreateDailyAssessmentSession() below, so a bulk
  // import of a BACKDATED daily assessment mark (§506 "marks shall be
  // entered late also by choosing date") resolves to that date's own
  // month's register instead of always landing in the current month's.
  forDate: z.string().optional(),
  // §8 per-exam overall pass threshold (examinations.overall_pass_pct);
  // omitted/null = DEFAULT_OVERALL_PASS_PCT. Ignored for Daily Assessment.
  overallPassPct: z.number().min(0).max(100).nullable().optional(),
});

export async function listExaminations(institutionId: string, authUserId: string): Promise<ExaminationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    // §"result is published, still status shows draft, why?" — examinations.status
    // is a legacy column only ever written by createExamination() (defaults to
    // "draft") and finalizeExamination() (-> "finalized"); publishExamination()/
    // closeMarkEntry() never touch it, so a published exam still reads "draft"
    // here forever. The list's Status column must derive the same way the detail
    // page does (examinationWorkflowStatus()), hence pulling these three columns
    // too even though `status` itself is still selected for anything else reading it.
    const { rows } = await scoped.query<ExaminationRecord>(
      `select id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id,
              finalized_at::text as finalized_at, published_at::text as published_at, marks_closed_at::text as marks_closed_at
         from examinations order by created_at desc`
    );
    return rows;
  });
}

export async function getExamination(institutionId: string, authUserId: string, examinationId: string): Promise<ExaminationRecord | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExaminationRecord>(
      `select id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id,
              overall_pass_pct, finalized_at::text as finalized_at, ce_enabled, ce_mode,
              published_at::text as published_at, marks_closed_at::text as marks_closed_at
         from examinations where id = $1`,
      [examinationId]
    );
    return rows[0] ?? null;
  });
}

export async function createExamination(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof createExaminationSchema>,
  scopedClient?: DbClient // §Q.1, see modules/academic/service.ts's createClass() for why — needed so
                           // the "Examinations" bulk import entity type (modules/bulk/service.ts) can
                           // commit every row of a batch inside one transaction.
): Promise<ExaminationRecord> {
  const data = createExaminationSchema.parse(input);
  const run = async (scoped: DbClient) => {
    let gradeScaleId = data.gradeScaleId ?? null;
    if (!gradeScaleId) {
      const { rows: def } = await scoped.query<{ id: string }>("select id from grade_scales where is_default = true limit 1");
      gradeScaleId = def[0]?.id ?? null;
    }

    // §Daily Assessment "Maintain one monthly Daily Assessment Register" --
    // reuses the same Create Examination form/action every other exam type
    // goes through (no separate creation UI), but an examination whose
    // exam_type is flagged is_daily_assessment (migration 0048) gets two
    // special behaviours instead of the plain insert below: (1) its name
    // and start_date/end_date are always derived from the current calendar
    // month server-side (current_date, never the browser's clock) rather
    // than the free-text Name field, and (2) re-submitting Create
    // Examination for the same exam type + month returns the EXISTING
    // register row instead of inserting a duplicate, so "one register per
    // month" holds even if an admin (or a re-rendered form) submits twice.
    const { rows: etRows } = await scoped.query<{ is_daily_assessment: boolean }>(
      "select is_daily_assessment from exam_types where id = $1", [data.examTypeId]
    );
    if (etRows[0]?.is_daily_assessment) {
      // forDate (only ever set by getOrCreateDailyAssessmentSession() below,
      // for a bulk-imported backdated mark) resolves month math against
      // THAT date instead of the server's current_date, so a mark for the
      // 25th of a past month lands in that month's register rather than
      // always the current one.
      const { rows: existing } = await scoped.query<ExaminationRecord>(
        `select id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id
           from examinations
          where exam_type_id = $1 and academic_year_id = $2
            and date_trunc('month', start_date) = date_trunc('month', coalesce($3::date, current_date))`,
        [data.examTypeId, data.academicYearId, data.forDate ?? null]
      );
      if (existing[0]) return existing[0];

      const { rows: created } = await scoped.query<ExaminationRecord>(
        `insert into examinations (institution_id, exam_type_id, academic_year_id, term_id, name, grade_scale_id, start_date, end_date)
         values ($1, $2, $3, $4, 'Daily Assessment — ' || to_char(coalesce($6::date, current_date), 'FMMonth YYYY'), $5,
                 date_trunc('month', coalesce($6::date, current_date))::date,
                 (date_trunc('month', coalesce($6::date, current_date)) + interval '1 month - 1 day')::date)
         returning id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id`,
        [institutionId, data.examTypeId, data.academicYearId, data.termId ?? null, gradeScaleId, data.forDate ?? null]
      );
      await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "examinations", entityId: created[0].id, after: created[0] });
      return created[0];
    }

    // §CE: a regular exam inherits the institution's CE defaults
    // (institutions.ce_enabled_default/ce_mode_default, migration 0055);
    // editable per exam afterwards via updateExamination().
    const { rows } = await scoped.query<ExaminationRecord>(
      `insert into examinations (institution_id, exam_type_id, academic_year_id, term_id, name, grade_scale_id,
                                 overall_pass_pct, ce_enabled, ce_mode)
       select $1, $2, $3, $4, $5, $6, $7, i.ce_enabled_default, i.ce_mode_default
         from institutions i where i.id = $1
       returning id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id`,
      [institutionId, data.examTypeId, data.academicYearId, data.termId ?? null, data.name, gradeScaleId, data.overallPassPct ?? null]
    );
    if (!rows[0]) throw new Error("Institution not found.");
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "examinations", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  };
  if (scopedClient) return run(scopedClient);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, run);
}

const updateExaminationSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  academicYearId: z.string().uuid().optional(),
  /** §8 — null clears back to DEFAULT_OVERALL_PASS_PCT; undefined = unchanged. */
  overallPassPct: z.number().min(0).max(100).nullable().optional(),
  /** §CE on/off + mode for this exam; undefined = unchanged. */
  ceEnabled: z.boolean().optional(),
  ceMode: z.enum(["total", "components"]).optional(),
});

/** Edit a created examination's name and/or academic year — the only two
 *  fields the Create form itself lets an admin set (exam type is left
 *  alone once created: changing it could silently flip an ordinary exam
 *  into/out of the Daily Assessment special-case createExamination()
 *  handles above, which assumes its exam_type never changes after
 *  insert). §"add edit & remove button where they are required ... a
 *  created exam" follow-up. */
export async function updateExamination(
  institutionId: string, authUserId: string, userId: string, examinationId: string, input: z.infer<typeof updateExaminationSchema>
): Promise<ExaminationRecord> {
  const data = updateExaminationSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: before } = await scoped.query<ExaminationRecord>(
      `select id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id
         from examinations where id = $1`,
      [examinationId]
    );
    if (before.length === 0) throw new Error("Examination not found.");
    const { rows } = await scoped.query<ExaminationRecord>(
      `update examinations set
         name = coalesce($1, name),
         academic_year_id = coalesce($2, academic_year_id),
         overall_pass_pct = case when $4::boolean then $5::numeric else overall_pass_pct end,
         ce_enabled = coalesce($6, ce_enabled),
         ce_mode = coalesce($7, ce_mode),
         updated_at = now()
       where id = $3
       returning id, name, status, exam_type_id, academic_year_id, term_id, start_date, end_date, grade_scale_id`,
      [data.name ?? null, data.academicYearId ?? null, examinationId,
       data.overallPassPct !== undefined, data.overallPassPct ?? null, data.ceEnabled ?? null, data.ceMode ?? null]
    );
    // Threshold/CE changes alter results — recompute live (a finalized exam
    // is skipped inside computeResults(), so its snapshot is untouched).
    if (data.overallPassPct !== undefined || data.ceEnabled !== undefined || data.ceMode !== undefined) {
      await computeResultsScoped(scoped, institutionId, examinationId);
      safeRevalidateTag(resultAnalysisTag(institutionId, examinationId));
    }
    await recordAudit(scoped, {
      institutionId, userId, action: "update", module: "examination", entityType: "examinations",
      entityId: examinationId, before: before[0], after: rows[0],
    });
    return rows[0];
  });
}

/** Deletes a whole examination (and, via ON DELETE CASCADE, its exam_classes/
 *  exam_subjects/daily_assessments scope links) — refused once real data
 *  (any mark, any daily assessment mark, or any computed result) exists
 *  underneath it, the same "remove the data first" guard removeExamSubject()
 *  already uses, so a delete can never silently destroy marks a teacher
 *  already entered. */
export async function deleteExamination(institutionId: string, authUserId: string, userId: string, examinationId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: markCount } = await scoped.query<{ count: string }>(
      `select count(*)::text as count from marks m
         join exam_subjects es on es.id = m.exam_subject_id
        where es.examination_id = $1`,
      [examinationId]
    );
    if (Number(markCount[0]?.count ?? 0) > 0) throw new Error("Marks have already been entered for this exam — remove those first.");
    const { rows: dailyMarkCount } = await scoped.query<{ count: string }>(
      `select count(*)::text as count from daily_assessment_marks dam
         join daily_assessments da on da.id = dam.daily_assessment_id
        where da.examination_id = $1`,
      [examinationId]
    );
    if (Number(dailyMarkCount[0]?.count ?? 0) > 0) throw new Error("This register already has marks entered — remove those first.");
    const { rows: resultCount } = await scoped.query<{ count: string }>(
      "select count(*)::text as count from results where examination_id = $1", [examinationId]
    );
    if (Number(resultCount[0]?.count ?? 0) > 0) throw new Error("Results have already been computed for this exam — remove those first.");
    const { rows } = await scoped.query("delete from examinations where id = $1 returning id", [examinationId]);
    if (rows.length === 0) throw new Error("Examination not found.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "examinations", entityId: examinationId });
  });
}

const addExamSubjectSchema = z.object({
  examinationId: z.string().uuid(),
  subjectId: z.string().uuid(),
  maxMarks: z.number().positive().default(100),
  passMarks: z.number().nonnegative().default(35),
});

export async function addExamSubject(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof addExamSubjectSchema>
): Promise<ExamSubjectRecord> {
  const data = addExamSubjectSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamSubjectRecord>(
      `insert into exam_subjects (institution_id, examination_id, subject_id, max_marks, pass_marks)
       values ($1, $2, $3, $4, $5)
       returning id, examination_id, subject_id, max_marks, pass_marks`,
      [institutionId, data.examinationId, data.subjectId, data.maxMarks, data.passMarks]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "exam_subjects", entityId: rows[0].id, after: rows[0] });
    return rows[0];
  });
}

/** §CS.2 "teachers should have mark entry to their respective class only"
 *  -- resolves the (examinationId, subjectId) an exam_subject row belongs
 *  to, so a caller that only has the examSubjectId (every mark-entry
 *  server action does) can check the acting teacher's class/subject scope
 *  against it. Kept minimal/read-only on purpose -- see
 *  services/scope/teacher-scope-service.ts's assertMarkEntryScope(), the
 *  only intended caller. */
export async function getExamSubjectRef(
  institutionId: string, authUserId: string, examSubjectId: string
): Promise<{ examinationId: string; subjectId: string } | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ examination_id: string; subject_id: string }>(
      "select examination_id, subject_id from exam_subjects where id = $1", [examSubjectId]
    );
    return rows[0] ? { examinationId: rows[0].examination_id, subjectId: rows[0].subject_id } : null;
  });
}

export async function listExamSubjects(institutionId: string, authUserId: string, examinationId: string): Promise<ExamSubjectRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamSubjectRecord>(
      "select id, examination_id, subject_id, max_marks, pass_marks from exam_subjects where examination_id = $1",
      [examinationId]
    );
    return rows;
  });
}

export interface ExamSubjectWithNamesRow {
  exam_subject_id: string; examination_id: string; examination_name: string;
  subject_id: string; subject_name: string; max_marks: string;
}

/** §"mark entry also should be available for bulk upload" -- lets the
 *  "Marks" bulk import entity type (modules/bulk/service.ts) resolve a
 *  row's "Examination name" + "Subject" columns straight to an
 *  exam_subject_id, the same name-based lookup spirit as
 *  listExaminations()/listSubjects() already feeding the "Examinations"
 *  entity type. Institution-wide (not scoped to one examination) since the
 *  importer doesn't otherwise know which exam a row's name resolves to
 *  until this list exists to check against. */
export async function listAllExamSubjectsWithNames(institutionId: string, authUserId: string): Promise<ExamSubjectWithNamesRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamSubjectWithNamesRow>(
      `select es.id as exam_subject_id, es.examination_id, e.name as examination_name,
              es.subject_id, sub.name as subject_name, es.max_marks
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join subjects sub on sub.id = es.subject_id`
    );
    return rows;
  });
}

/** Migration 0079 — for the bulk marks import: a student's own grade total for
 *  an exam subject, only where the grade has one (key `examSubjectId::studentId`). */
export async function listStudentGradeMaxOverrides(institutionId: string, authUserId: string): Promise<Map<string, number>> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ exam_subject_id: string; student_id: string; max_marks: string }>(
      `select esc.exam_subject_id, se.student_id, esc.max_marks
         from exam_subject_classes esc
         join exam_subjects es on es.id = esc.exam_subject_id
         join examinations e on e.id = es.examination_id
         join student_enrollments se on se.class_id = esc.class_id and se.status = 'active' and se.academic_year_id = e.academic_year_id
        where esc.max_marks is not null`
    );
    return new Map(rows.map((r) => [`${r.exam_subject_id}::${r.student_id}`, Number(r.max_marks)]));
  });
}

/** Bulk exam set-up (one line = one subject for one class): makes sure the
 *  examination covers the class, the subject exists in the examination (with
 *  its written-exam maximum and pass marks), the subject is offered to that
 *  class, and — when a CE maximum is given — switches Continuous Evaluation
 *  on in Total mode and sets the subject's single CE component. Idempotent:
 *  re-running the same line changes nothing. Runs inside the import's
 *  transaction (scoped). The same rules as the manual planner otherwise:
 *  a finalized examination is refused. */
export async function addExamSubjectLine(
  institutionId: string, userId: string,
  input: { examinationId: string; classId: string; subjectId: string; maxMarks: number; passMarks: number; ceMax: number | null },
  scoped: DbClient
): Promise<{ examSubjectId: string }> {
  const { rows: ex } = await scoped.query<{ finalized: boolean }>(
    "select finalized_at is not null as finalized from examinations where id = $1", [input.examinationId]
  );
  if (!ex[0]) throw new Error("Examination not found.");
  if (ex[0].finalized) throw new Error("This examination has been finalized — its set-up is locked.");
  await scoped.query(
    `insert into exam_classes (institution_id, examination_id, class_id, section_id)
     select $1, $2, $3, null
      where not exists (select 1 from exam_classes where examination_id = $2 and class_id = $3 and section_id is null)`,
    [institutionId, input.examinationId, input.classId]
  );
  const { rows: found } = await scoped.query<{ id: string }>(
    "select id from exam_subjects where examination_id = $1 and subject_id = $2", [input.examinationId, input.subjectId]
  );
  let examSubjectId = found[0]?.id;
  if (!examSubjectId) {
    const { rows } = await scoped.query<{ id: string }>(
      `insert into exam_subjects (institution_id, examination_id, subject_id, max_marks, pass_marks)
       values ($1, $2, $3, $4, $5) returning id`,
      [institutionId, input.examinationId, input.subjectId, input.maxMarks, input.passMarks]
    );
    examSubjectId = rows[0].id;
  }
  await scoped.query(
    `insert into exam_subject_classes (institution_id, examination_id, exam_subject_id, class_id)
     values ($1, $2, $3, $4) on conflict do nothing`,
    [institutionId, input.examinationId, examSubjectId, input.classId]
  );
  // Migration 0079: a line whose total / pass marks differ from the subject's
  // own value is stored as this grade's own value (the subject's value stays
  // as it was). Lines that match change nothing.
  const { rows: cur } = await scoped.query<{ max_marks: string; pass_marks: string; g_max: string | null; g_pass: string | null }>(
    `select es.max_marks, es.pass_marks, esc.max_marks as g_max, esc.pass_marks as g_pass
       from exam_subjects es join exam_subject_classes esc on esc.exam_subject_id = es.id and esc.class_id = $2
      where es.id = $1`, [examSubjectId, input.classId]
  );
  const effMax = cur[0] ? Number(cur[0].g_max ?? cur[0].max_marks) : input.maxMarks;
  const effPass = cur[0] ? Number(cur[0].g_pass ?? cur[0].pass_marks) : input.passMarks;
  if (cur[0] && (effMax !== input.maxMarks || effPass !== input.passMarks)) {
    const { rows: tooHigh } = await scoped.query<{ n: string }>(
      `select count(*)::text as n from marks m
         join student_enrollments se on se.student_id = m.student_id and se.class_id = $2 and se.status = 'active'
         join examinations ex on ex.id = $3 and ex.academic_year_id = se.academic_year_id
        where m.exam_subject_id = $1 and m.marks_obtained > $4`,
      [examSubjectId, input.classId, input.examinationId, input.maxMarks]
    );
    if (Number(tooHigh[0]?.n ?? 0) > 0) throw new Error("Marks above the new maximum are already entered for this subject in this class.");
    await scoped.query(
      "update exam_subject_classes set max_marks = $3, pass_marks = $4 where exam_subject_id = $1 and class_id = $2",
      [examSubjectId, input.classId, input.maxMarks, input.passMarks]
    );
  }
  if (input.ceMax != null && input.ceMax > 0) {
    await scoped.query(
      `update examinations set ce_mode = case when ce_enabled then ce_mode else 'total' end, ce_enabled = true where id = $1`,
      [input.examinationId]
    );
    const { rows: comp } = await scoped.query<{ id: string }>(
      "select id from exam_ce_components where exam_subject_id = $1 and name = $2", [examSubjectId, TOTAL_MODE_CE_COMPONENT_NAME]
    );
    if (comp[0]) {
      await scoped.query("update exam_ce_components set max_marks = $1 where id = $2", [input.ceMax, comp[0].id]);
    } else {
      await scoped.query(
        `insert into exam_ce_components (institution_id, exam_subject_id, name, max_marks, sort_order) values ($1, $2, $3, $4, 0)`,
        [institutionId, examSubjectId, TOTAL_MODE_CE_COMPONENT_NAME, input.ceMax]
      );
    }
  }
  await recordAudit(scoped, {
    institutionId, userId, action: "update", module: "examination", entityType: "exam_scope", entityId: input.examinationId,
    after: { classId: input.classId, subjectId: input.subjectId, maxMarks: input.maxMarks, passMarks: input.passMarks, ceMax: input.ceMax },
  });
  return { examSubjectId };
}

export async function addExamClass(
  institutionId: string, authUserId: string, examinationId: string, classId: string, sectionId?: string | null
): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await scoped.query(
      `insert into exam_classes (institution_id, examination_id, class_id, section_id)
       values ($1, $2, $3, $4) on conflict do nothing`,
      [institutionId, examinationId, classId, sectionId ?? null]
    );
  });
}

/** §418 "confirm scope of exam" — full rows (not just class ids, unlike
 *  getExamCoveredClassIds() below, which is a narrower helper for teacher
 *  scoping) so the exam detail page can actually list which classes/
 *  divisions are already linked instead of only offering an add form with
 *  no visible result (§418's own "make user friendly" ask — the previous
 *  UI had no way to see or undo what had already been linked). */
export interface ExamClassRow { id: string; class_id: string; section_id: string | null; class_name: string; section_name: string | null; stage: string | null }
export async function listExamClasses(institutionId: string, authUserId: string, examinationId: string): Promise<ExamClassRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExamClassRow>(
      `select ec.id, ec.class_id, ec.section_id, c.name as class_name, s.name as section_name, c.stage
         from exam_classes ec
         join classes c on c.id = ec.class_id
         left join sections s on s.id = ec.section_id
        where ec.examination_id = $1`,
      [examinationId]
    );
    // Section -> GRADE order, then division (stable sort keeps the
    // division ordering applied first) -- §users-roles follow-up.
    return sortClasses([...rows].sort((a, b) => (a.section_name ?? "").localeCompare(b.section_name ?? "")));
  });
}

export async function removeExamClass(institutionId: string, authUserId: string, userId: string, examClassId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query("delete from exam_classes where id = $1 returning id", [examClassId]);
    if (rows.length === 0) throw new Error("This class/division isn't linked to the exam.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "exam_classes", entityId: examClassId });
  });
}

// ---------------------------------------------------------------------------
// Exam scope planner (migration 0056) — Section > Grade > Division, with a
// per-grade subject picker. User's words (MMP): "when scope is added,
// workflow should be - Section (HS, UP, LP etc.) > Grades > Divisions - for
// each grade an option for choosing relevant subject for the exam ... this
// must be applicable for all tenants". Everything is read from the calling
// institution's own data: sections = classes.stage (free text per
// institution, null grouped as "No section"), grades = classes, divisions =
// sections, and the subjects offered per grade = that grade's class_subjects
// (the existing class->subject source of truth, §CS.1). A grade with no
// class_subjects configured at all offers every institution subject (and
// says so), matching the resolver's own legacy fallback.
// ---------------------------------------------------------------------------
export interface ExamScopePlanGrade {
  classId: string; className: string; stage: string | null;
  inScope: boolean;
  /** Class has no divisions: the grade itself is the single scope row. */
  hasDivisions: boolean;
  divisions: Array<{ sectionId: string; name: string; selected: boolean; hasMarks: boolean }>;
  /** Subjects offered for this grade (class_subjects, or all when unconfigured). */
  subjectOptions: Array<{ subjectId: string; name: string; taughtHere: boolean }>;
  subjectsConfigured: boolean;
  selectedSubjectIds: string[];
  /** Subjects with marks already entered for this grade — can't be unticked. */
  lockedSubjectIds: string[];
}
export interface ExamScopePlan {
  sections: Array<{ key: string; label: string; grades: ExamScopePlanGrade[] }>;
  isDailyAssessment: boolean;
  isFinalized: boolean;
}

interface PlanData {
  classes: Array<{ id: string; name: string; stage: string | null }>;
  sections: Array<{ id: string; class_id: string; name: string }>;
  subjects: Array<{ id: string; name: string }>;
  classSubjects: Map<string, Set<string>>;
  examClasses: Array<{ class_id: string; section_id: string | null }>;
  examSubjects: Array<{ id: string; subject_id: string }>;
  /** `${subjectId}|${classId}` currently effective per the resolver. */
  effectiveLinks: Set<string>;
  /** `${subjectId}|${classId}` -> marks already entered by students of that grade. */
  marksByLink: Map<string, number>;
  /** `${classId}|${sectionId}` -> marks entered (any subject) by students of that division. */
  marksByDivision: Map<string, number>;
}

async function loadPlanData(scoped: DbClient, examinationId: string): Promise<PlanData> {
  const [cls, secs, subs, cs, ecs, ess, eff, ml, md] = await Promise.all([
    scoped.query<{ id: string; name: string; stage: string | null }>("select id, name, stage from classes"),
    scoped.query<{ id: string; class_id: string; name: string }>("select id, class_id, name from sections"),
    scoped.query<{ id: string; name: string }>("select id, name from subjects order by name"),
    scoped.query<{ class_id: string; subject_id: string }>("select class_id, subject_id from class_subjects"),
    scoped.query<{ class_id: string; section_id: string | null }>(
      "select class_id, section_id from exam_classes where examination_id = $1", [examinationId]),
    scoped.query<{ id: string; subject_id: string }>(
      "select id, subject_id from exam_subjects where examination_id = $1", [examinationId]),
    scoped.query<{ subject_id: string; class_id: string }>(
      `select distinct es.subject_id, ec.class_id
         from exam_subjects es join exam_classes ec on ec.examination_id = es.examination_id
        where es.examination_id = $1 and ${examSubjectAppliesToClassSql("es", "ec.class_id")}`, [examinationId]),
    scoped.query<{ subject_id: string; class_id: string; n: string }>(
      `select es.subject_id, se.class_id, count(distinct m.id)::text as n
         from marks m
         join exam_subjects es on es.id = m.exam_subject_id
         join examinations e on e.id = es.examination_id
         join student_enrollments se on se.student_id = m.student_id and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
        where es.examination_id = $1
        group by es.subject_id, se.class_id`, [examinationId]),
    scoped.query<{ class_id: string; section_id: string | null; n: string }>(
      `select se.class_id, se.section_id, count(distinct m.id)::text as n
         from marks m
         join exam_subjects es on es.id = m.exam_subject_id
         join examinations e on e.id = es.examination_id
         join student_enrollments se on se.student_id = m.student_id and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
        where es.examination_id = $1
        group by se.class_id, se.section_id`, [examinationId]),
  ]);
  const classSubjects = new Map<string, Set<string>>();
  for (const r of cs.rows) {
    const set = classSubjects.get(r.class_id) ?? new Set<string>();
    set.add(r.subject_id);
    classSubjects.set(r.class_id, set);
  }
  return {
    classes: cls.rows, sections: secs.rows, subjects: subs.rows, classSubjects,
    examClasses: ecs.rows, examSubjects: ess.rows,
    effectiveLinks: new Set(eff.rows.map((r) => `${r.subject_id}|${r.class_id}`)),
    marksByLink: new Map(ml.rows.map((r) => [`${r.subject_id}|${r.class_id}`, Number(r.n)])),
    marksByDivision: new Map(md.rows.map((r) => [`${r.class_id}|${r.section_id ?? ""}`, Number(r.n)])),
  };
}

/** Subjects an admin may pick for one grade: that grade's class_subjects,
 *  or every subject when the grade has none configured. */
function allowedSubjectIdsForGrade(d: PlanData, classId: string): Set<string> {
  return d.classSubjects.get(classId) ?? new Set(d.subjects.map((s) => s.id));
}

export async function getExamScopePlan(institutionId: string, authUserId: string, examinationId: string): Promise<ExamScopePlan> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ finalized: boolean; is_daily_assessment: boolean }>(
      `select e.finalized_at is not null as finalized, et.is_daily_assessment
         from examinations e join exam_types et on et.id = e.exam_type_id where e.id = $1`, [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    const d = await loadPlanData(scoped, examinationId);
    const subjectName = new Map(d.subjects.map((s) => [s.id, s.name]));
    const grades: ExamScopePlanGrade[] = sortClasses(d.classes.map((c) => ({ ...c, class_name: c.name }))).map((c) => {
      const scopeRows = d.examClasses.filter((ec) => ec.class_id === c.id);
      const inScope = scopeRows.length > 0;
      const wholeClass = scopeRows.some((r) => r.section_id == null);
      const divs = d.sections.filter((s) => s.class_id === c.id).sort((a, b) => a.name.localeCompare(b.name));
      const allowed = allowedSubjectIdsForGrade(d, c.id);
      const selected = inScope
        ? [...new Set(d.examSubjects.map((es) => es.subject_id))].filter((sid) => d.effectiveLinks.has(`${sid}|${c.id}`))
        : [];
      const optionIds = new Set([...allowed, ...selected]);
      return {
        classId: c.id, className: c.name, stage: c.stage,
        inScope,
        hasDivisions: divs.length > 0,
        divisions: divs.map((s) => ({
          sectionId: s.id, name: s.name,
          selected: wholeClass || scopeRows.some((r) => r.section_id === s.id),
          hasMarks: (d.marksByDivision.get(`${c.id}|${s.id}`) ?? 0) > 0,
        })),
        subjectOptions: d.subjects.filter((s) => optionIds.has(s.id))
          .map((s) => ({ subjectId: s.id, name: subjectName.get(s.id) ?? "—", taughtHere: allowed.has(s.id) })),
        subjectsConfigured: d.classSubjects.has(c.id),
        selectedSubjectIds: selected,
        lockedSubjectIds: selected.filter((sid) => (d.marksByLink.get(`${sid}|${c.id}`) ?? 0) > 0),
      };
    });
    const sections: ExamScopePlan["sections"] = [];
    for (const g of grades) {
      const key = (g.stage ?? "").trim();
      let sec = sections.find((x) => x.key === key.toUpperCase());
      if (!sec) { sec = { key: key.toUpperCase(), label: key || "No section", grades: [] }; sections.push(sec); }
      sec.grades.push(g);
    }
    return { sections, isDailyAssessment: ex[0].is_daily_assessment, isFinalized: ex[0].finalized };
  });
}

const scopePlanSchema = z.object({
  grades: z.array(z.object({
    classId: z.string().uuid(),
    /** Selected divisions; ignored (whole class) when the grade has none. */
    sectionIds: z.array(z.string().uuid()).default([]),
    subjectIds: z.array(z.string().uuid()).default([]),
  })),
  defaultMaxMarks: z.number().positive().default(100),
  defaultPassMarks: z.number().nonnegative().default(35),
});

/** Saves the WHOLE exam scope from the planner in one transaction: exactly
 *  the grades/divisions listed become exam_classes, exactly the (subject,
 *  grade) pairs listed become exam_subject_classes (creating any missing
 *  exam_subjects with the default max/pass marks, removing exam_subjects no
 *  grade uses any more). Nothing is created for a subject a grade didn't
 *  tick — the old "every subject x every class" behaviour is gone. Refuses
 *  (whole save rolls back) rather than silently orphaning entered marks:
 *  a subject can't be unticked for a grade, a division/grade can't be
 *  dropped, and a subject can't be offered to a grade that doesn't teach it
 *  (per class_subjects) unless it already has marks there. Results are
 *  recomputed live afterwards (a finalized exam is refused outright). */
export async function saveExamScopePlan(
  institutionId: string, authUserId: string, userId: string, examinationId: string, input: z.input<typeof scopePlanSchema>
): Promise<{ grades: number; subjects: number; links: number }> {
  const data = scopePlanSchema.parse(input);
  const db = await getDbClient();
  const out = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ finalized: boolean; is_daily_assessment: boolean }>(
      `select e.finalized_at is not null as finalized, et.is_daily_assessment
         from examinations e join exam_types et on et.id = e.exam_type_id where e.id = $1`, [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (ex[0].is_daily_assessment) throw new Error("Daily Assessment registers don't use exam scope.");
    if (ex[0].finalized) throw new Error("This examination has been finalized — its scope is locked.");
    const d = await loadPlanData(scoped, examinationId);
    const classById = new Map(d.classes.map((c) => [c.id, c]));
    const subjectName = new Map(d.subjects.map((s) => [s.id, s.name]));
    const gradeLabel = (classId: string) => `Grade ${classById.get(classId)?.name ?? "?"}`;

    const desiredScope: Array<{ classId: string; sectionId: string | null }> = [];
    const desiredLinks = new Set<string>(); // subjectId|classId
    const seen = new Set<string>();
    for (const g of data.grades) {
      if (seen.has(g.classId)) continue;
      seen.add(g.classId);
      if (!classById.has(g.classId)) throw new Error("Unknown grade in scope.");
      const divs = d.sections.filter((s) => s.class_id === g.classId);
      if (divs.length === 0) {
        desiredScope.push({ classId: g.classId, sectionId: null });
      } else {
        const picked = [...new Set(g.sectionIds)];
        if (picked.length === 0) throw new Error(`${gradeLabel(g.classId)}: pick at least one division.`);
        for (const sid of picked) {
          if (!divs.some((dv) => dv.id === sid)) throw new Error(`${gradeLabel(g.classId)}: unknown division.`);
          desiredScope.push({ classId: g.classId, sectionId: sid });
        }
      }
      const subjectIds = [...new Set(g.subjectIds)];
      if (subjectIds.length === 0) throw new Error(`${gradeLabel(g.classId)}: pick at least one subject.`);
      const allowed = allowedSubjectIdsForGrade(d, g.classId);
      for (const sid of subjectIds) {
        const link = `${sid}|${g.classId}`;
        if (!subjectName.has(sid)) throw new Error("Unknown subject.");
        if (!allowed.has(sid) && !(d.marksByLink.get(link) ?? 0)) {
          throw new Error(`${gradeLabel(g.classId)}: ${subjectName.get(sid)} isn't taught at this grade (Academic Setup › class subjects).`);
        }
        desiredLinks.add(link);
      }
    }

    // Never orphan entered marks.
    const blocked: string[] = [];
    for (const link of d.effectiveLinks) {
      if (!desiredLinks.has(link) && (d.marksByLink.get(link) ?? 0) > 0) {
        const [sid, cid] = link.split("|");
        blocked.push(`${subjectName.get(sid) ?? "?"} for ${gradeLabel(cid)}`);
      }
    }
    const inDesired = (classId: string, sectionId: string | null) =>
      desiredScope.some((r) => r.classId === classId && (r.sectionId == null || r.sectionId === sectionId));
    for (const ec of d.examClasses) {
      // Division keys (class|section) this old scope row covered that the new plan no longer does.
      const dropped = ec.section_id != null
        ? (inDesired(ec.class_id, ec.section_id) ? [] : [ec.section_id])
        : d.sections.filter((sx) => sx.class_id === ec.class_id && !inDesired(ec.class_id, sx.id)).map((sx) => sx.id)
            .concat(inDesired(ec.class_id, null) || desiredScope.some((r) => r.classId === ec.class_id) ? [] : [""]);
      for (const sid of dropped) {
        if ((d.marksByDivision.get(`${ec.class_id}|${sid}`) ?? 0) > 0) {
          const secName = d.sections.find((sx) => sx.id === sid)?.name;
          blocked.push(`${gradeLabel(ec.class_id)}${secName ? ` division ${secName}` : ""} (removed from scope)`);
        }
      }
    }
    if (blocked.length > 0) {
      throw new Error(`Marks have already been entered for: ${[...new Set(blocked)].join(", ")} — remove those marks first, or keep them selected.`);
    }

    // exam_classes — replace.
    await scoped.query("delete from exam_classes where examination_id = $1", [examinationId]);
    for (const r of desiredScope) {
      await scoped.query(
        `insert into exam_classes (institution_id, examination_id, class_id, section_id) values ($1, $2, $3, $4) on conflict do nothing`,
        [institutionId, examinationId, r.classId, r.sectionId]
      );
    }

    // exam_subjects — create missing, drop unused.
    const desiredSubjectIds = new Set([...desiredLinks].map((l) => l.split("|")[0]));
    const esBySubject = new Map(d.examSubjects.map((es) => [es.subject_id, es.id]));
    for (const sid of desiredSubjectIds) {
      if (esBySubject.has(sid)) continue;
      const { rows } = await scoped.query<ExamSubjectRecord>(
        `insert into exam_subjects (institution_id, examination_id, subject_id, max_marks, pass_marks)
         values ($1, $2, $3, $4, $5) returning id, examination_id, subject_id, max_marks, pass_marks`,
        [institutionId, examinationId, sid, data.defaultMaxMarks, data.defaultPassMarks]
      );
      esBySubject.set(sid, rows[0].id);
    }
    for (const es of d.examSubjects) {
      if (desiredSubjectIds.has(es.subject_id)) continue;
      const { rows: used } = await scoped.query<{ count: string }>(
        "select count(*)::text as count from marks where exam_subject_id = $1", [es.id]
      );
      if (Number(used[0]?.count ?? 0) > 0) {
        throw new Error(`Marks have already been entered for ${subjectName.get(es.subject_id) ?? "a subject"} — remove those marks first, or keep it selected.`);
      }
      await scoped.query("delete from exam_subjects where id = $1", [es.id]);
      esBySubject.delete(es.subject_id);
    }

    // exam_subject_classes — replace; every exam_subject is now explicit.
    // Migration 0079: keep each grade's own total/pass marks across the replace.
    const { rows: keptMarks } = await scoped.query<{ exam_subject_id: string; class_id: string; max_marks: string | null; pass_marks: string | null }>(
      "select exam_subject_id, class_id, max_marks, pass_marks from exam_subject_classes where examination_id = $1 and (max_marks is not null or pass_marks is not null)",
      [examinationId]
    );
    const keptBy = new Map(keptMarks.map((k) => [`${k.exam_subject_id}|${k.class_id}`, k]));
    await scoped.query("delete from exam_subject_classes where examination_id = $1", [examinationId]);
    for (const link of desiredLinks) {
      const [sid, cid] = link.split("|");
      const esId = esBySubject.get(sid);
      const kept = keptBy.get(`${esId}|${cid}`);
      await scoped.query(
        `insert into exam_subject_classes (institution_id, examination_id, exam_subject_id, class_id, max_marks, pass_marks)
         values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
        [institutionId, examinationId, esId, cid, kept?.max_marks ?? null, kept?.pass_marks ?? null]
      );
    }

    await recordAudit(scoped, {
      institutionId, userId, action: "update", module: "examination", entityType: "exam_scope", entityId: examinationId,
      after: { scope: desiredScope, subjectGrades: [...desiredLinks] },
    });
    await computeResultsScoped(scoped, institutionId, examinationId);
    return { grades: seen.size, subjects: desiredSubjectIds.size, links: desiredLinks.size };
  });
  safeRevalidateTag(resultAnalysisTag(institutionId, examinationId));
  return out;
}

/** Grades an exam_subject applies to within its exam's scope (resolver) —
 *  used by the teacher mark-entry scope check so a teacher's grade must
 *  actually have this subject in the exam, not merely be in scope. */
export async function getExamSubjectClassIds(institutionId: string, authUserId: string, examSubjectId: string): Promise<string[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ class_id: string }>(
      `select distinct ec.class_id
         from exam_subjects es join exam_classes ec on ec.examination_id = es.examination_id
        where es.id = $1 and ${examSubjectAppliesToClassSql("es", "ec.class_id")}`,
      [examSubjectId]
    );
    return rows.map((r) => r.class_id);
  });
}

/** Per exam_subject, the grade names it's set for (for the subjects table). */
export async function listExamSubjectGrades(
  institutionId: string, authUserId: string, examinationId: string
): Promise<Record<string, string[]>> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ exam_subject_id: string; class_name: string; stage: string | null }>(
      `select distinct es.id as exam_subject_id, c.name as class_name, c.stage
         from exam_subjects es
         join exam_classes ec on ec.examination_id = es.examination_id
         join classes c on c.id = ec.class_id
        where es.examination_id = $1 and ${examSubjectAppliesToClassSql("es", "ec.class_id")}`,
      [examinationId]
    );
    const out: Record<string, string[]> = {};
    for (const r of sortClasses(rows)) (out[r.exam_subject_id] ??= []).push(r.class_name);
    return out;
  });
}

/** Migration 0079 — one row per (subject, grade) of an exam with the total /
 *  pass marks that grade actually uses (its own value, else the subject's). */
export interface ExamSubjectGradeMarkRow {
  examSubjectId: string; subjectId: string; subjectName: string;
  classId: string; className: string; stage: string | null;
  maxMarks: string; passMarks: string; hasOwnValue: boolean; marksEntered: number;
}

export async function listExamSubjectGradeMarks(
  institutionId: string, authUserId: string, examinationId: string
): Promise<ExamSubjectGradeMarkRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{
      exam_subject_id: string; subject_id: string; subject_name: string; class_id: string; class_name: string; stage: string | null;
      max_marks: string; pass_marks: string; own: boolean; entered: string;
    }>(
      `select distinct es.id as exam_subject_id, es.subject_id, sub.name as subject_name, c.id as class_id, c.name as class_name, c.stage,
              ${examSubjectGradeMarkSql("es", "c.id", "max_marks")} as max_marks,
              ${examSubjectGradeMarkSql("es", "c.id", "pass_marks")} as pass_marks,
              exists (select 1 from exam_subject_classes o where o.exam_subject_id = es.id and o.class_id = c.id
                       and (o.max_marks is not null or o.pass_marks is not null)) as own,
              (select count(*) from marks m join student_enrollments sm on sm.student_id = m.student_id and sm.class_id = c.id
                  and sm.status = 'active' and sm.academic_year_id = e.academic_year_id
                where m.exam_subject_id = es.id and (m.marks_obtained is not null or m.is_absent))::text as entered
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join subjects sub on sub.id = es.subject_id
         join exam_classes ec on ec.examination_id = es.examination_id
         join classes c on c.id = ec.class_id
        where es.examination_id = $1 and ${examSubjectAppliesToClassSql("es", "ec.class_id")}`,
      [examinationId]
    );
    return sortClasses(rows.map((r) => ({
      examSubjectId: r.exam_subject_id, subjectId: r.subject_id, subjectName: r.subject_name,
      classId: r.class_id, className: r.class_name, class_name: r.class_name, stage: r.stage,
      maxMarks: r.max_marks, passMarks: r.pass_marks, hasOwnValue: r.own, marksEntered: Number(r.entered),
    })));
  });
}

const gradeMarksSchema = z.object({
  entries: z.array(z.object({
    examSubjectId: z.string().uuid(),
    classId: z.string().uuid(),
    maxMarks: z.number().positive().max(9999),
    passMarks: z.number().nonnegative().max(9999),
  })).min(1),
});

/** Saves the total / pass marks of individual (subject, grade) pairs. Only
 *  the listed pairs change; marks, results of other grades and the subject's
 *  own default value are untouched. Refuses a total below a mark already
 *  entered for that grade. A legacy exam (subject not yet linked to grades
 *  explicitly) is first given explicit links for exactly the grades the
 *  subject already applied to, so behaviour is identical before the change. */
export async function saveExamSubjectGradeMarks(
  institutionId: string, authUserId: string, userId: string, examinationId: string, input: z.input<typeof gradeMarksSchema>
): Promise<{ saved: number }> {
  const data = gradeMarksSchema.parse(input);
  for (const e of data.entries) {
    if (e.passMarks > e.maxMarks) throw new Error("Pass marks can't be more than the total marks.");
  }
  const db = await getDbClient();
  const out = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ finalized: boolean; is_daily_assessment: boolean }>(
      `select e.finalized_at is not null as finalized, et.is_daily_assessment
         from examinations e join exam_types et on et.id = e.exam_type_id where e.id = $1`, [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (ex[0].is_daily_assessment) throw new Error("Daily Assessment registers don't use exam subjects.");
    if (ex[0].finalized) throw new Error("This examination has been finalized — its marks are locked.");

    const esIds = [...new Set(data.entries.map((e) => e.examSubjectId))];
    const { rows: owned } = await scoped.query<{ id: string }>(
      "select id from exam_subjects where examination_id = $1 and id = any($2::uuid[])", [examinationId, esIds]
    );
    if (owned.length !== esIds.length) throw new Error("Unknown subject for this examination.");

    // Make implicit (legacy) links explicit, exactly as the resolver sees them.
    for (const esId of esIds) {
      const { rows: has } = await scoped.query("select 1 from exam_subject_classes where exam_subject_id = $1 limit 1", [esId]);
      if (has.length > 0) continue;
      await scoped.query(
        `insert into exam_subject_classes (institution_id, examination_id, exam_subject_id, class_id)
         select distinct $1, es.examination_id, es.id, ec.class_id
           from exam_subjects es join exam_classes ec on ec.examination_id = es.examination_id
          where es.id = $2 and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
         on conflict do nothing`,
        [institutionId, esId]
      );
    }

    for (const e of data.entries) {
      const { rows: tooHigh } = await scoped.query<{ n: string; top: string }>(
        `select count(*)::text as n, max(m.marks_obtained)::text as top
           from marks m
           join exam_subjects es on es.id = m.exam_subject_id
           join examinations ex on ex.id = es.examination_id
           join student_enrollments se on se.student_id = m.student_id and se.class_id = $2 and se.status = 'active'
                and se.academic_year_id = ex.academic_year_id
          where m.exam_subject_id = $1 and m.marks_obtained > $3`,
        [e.examSubjectId, e.classId, e.maxMarks]
      );
      if (Number(tooHigh[0]?.n ?? 0) > 0) {
        throw new Error(`A mark of ${tooHigh[0].top} is already entered for this subject in that grade, which is above ${e.maxMarks}. Correct that mark first, or keep the higher total.`);
      }
      const { rows: upd } = await scoped.query(
        `update exam_subject_classes set max_marks = $3, pass_marks = $4
          where exam_subject_id = $1 and class_id = $2 returning id`,
        [e.examSubjectId, e.classId, e.maxMarks, e.passMarks]
      );
      if (upd.length === 0) throw new Error("That subject isn't set for that grade in this exam.");
    }

    await recordAudit(scoped, {
      institutionId, userId, action: "update", module: "examination", entityType: "exam_subject_grade_marks", entityId: examinationId,
      after: { entries: data.entries },
    });
    await computeResultsScoped(scoped, institutionId, examinationId);
    return { saved: data.entries.length };
  });
  safeRevalidateTag(resultAnalysisTag(institutionId, examinationId));
  return out;
}

/** Guarded like deleteExamType() — a subject with marks already entered
 *  against it can't be silently unlinked (that would orphan real mark
 *  data); the admin must be told to remove the marks first instead. */
export async function removeExamSubject(institutionId: string, authUserId: string, userId: string, examSubjectId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: used } = await scoped.query<{ count: string }>(
      "select count(*)::text as count from marks where exam_subject_id = $1", [examSubjectId]
    );
    if (Number(used[0]?.count ?? 0) > 0) throw new Error("Marks have already been entered for this subject — remove those first.");
    const { rows } = await scoped.query("delete from exam_subjects where id = $1 returning id", [examSubjectId]);
    if (rows.length === 0) throw new Error("This subject isn't linked to the exam.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "exam_subjects", entityId: examSubjectId });
  });
}

/** "Teachers can give access only to their respective classes" follow-up —
 *  the set of class ids one examination applies to (from exam_classes),
 *  used by the marks entry page to check whether a scoped teacher (one
 *  without marks.approve) is actually assigned to teach the exam_subject's
 *  subject in at least one of them before granting access to that grid. */
export async function getExamCoveredClassIds(institutionId: string, authUserId: string, examinationId: string): Promise<string[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ class_id: string }>(
      "select distinct class_id from exam_classes where examination_id = $1",
      [examinationId]
    );
    return rows.map((r) => r.class_id);
  });
}

/** Reverse of getExamCoveredClassIds() — "Exams added" on the class page
 *  (§Page-2 follow-up): every examination that covers this class, so the
 *  class page can list them and link out to each exam's own existing
 *  result/consolidated/report-card pages (deliberately not a new combined
 *  cross-exam view — each exam keeps its own page). Uses
 *  idx_exam_classes_institution_class (migration 0032). */
export async function listExaminationsForClass(
  institutionId: string, authUserId: string, classId: string
): Promise<ExaminationRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExaminationRecord>(
      `select e.id, e.name, e.status, e.exam_type_id, e.academic_year_id, e.term_id, e.start_date, e.end_date, e.grade_scale_id
         from examinations e
        where exists (select 1 from exam_classes ec where ec.examination_id = e.id and ec.class_id = $1)
        order by e.start_date desc nulls last, e.created_at desc`,
      [classId]
    );
    return rows;
  });
}

/** "Examination > Mark entry status" follow-up — for one examination, how
 *  far along mark entry is per subject: how many students are expected to
 *  have a mark (enrolled in a class/section that exam covers) vs how many
 *  actually have one yet. Lets an admin see at a glance which subjects
 *  still need marks entered instead of opening each subject's grid one by
 *  one. `entry_status` on `marks` isn't used here — a row existing in
 *  `marks` at all (regardless of its own status) counts as "entered",
 *  since even a draft/unverified entry means someone has started. */
/** §CS.2 "mark entry status also should be shown class wise" -- one row
 *  per (subject, class) instead of collapsing every class an exam_subject
 *  covers into a single subject-wide count. Grouped by class_id (not
 *  section_id) even when an exam_classes row is section-specific, since
 *  "class wise" here means the class (e.g. "Class 5"), not each division --
 *  the page below groups these rows into a subject list per class.
 */
export interface MarkEntryStatusRow {
  exam_subject_id: string; subject_id: string; subject_name: string; max_marks: string; pass_marks: string;
  class_id: string; class_name: string; stage: string | null;
  expected: number; entered: number;
}

export async function getMarkEntryStatus(institutionId: string, authUserId: string, examinationId: string): Promise<MarkEntryStatusRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<MarkEntryStatusRow>(
      `select es.id as exam_subject_id, es.subject_id, sub.name as subject_name,
              min(${examSubjectGradeMarkSql("es", "ec.class_id", "max_marks")}) as max_marks,
              min(${examSubjectGradeMarkSql("es", "ec.class_id", "pass_marks")}) as pass_marks,
              ec.class_id, cl.name as class_name, cl.stage,
              count(distinct se.student_id) as expected,
              count(distinct m.student_id) as entered
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join subjects sub on sub.id = es.subject_id
         join exam_classes ec on ec.examination_id = es.examination_id
         join classes cl on cl.id = ec.class_id
         -- §1.4 roster: the exam's OWN academic year only (a promoted
         -- student keeps last year's enrollment row active as history) and
         -- never a withdrawn (deleted) student.
         join student_enrollments se on se.class_id = ec.class_id
              and (ec.section_id is null or se.section_id = ec.section_id) and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
         join students st on st.id = se.student_id and st.status <> 'withdrawn'
         left join marks m on m.exam_subject_id = es.id and m.student_id = se.student_id
        where es.examination_id = $1
          -- A grade only counts toward a subject's expected roster if the
          -- subject is set for that grade in this exam (migration 0056
          -- resolver; legacy exams fall back to the class_subjects gate).
          and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
        group by es.id, es.subject_id, sub.name, es.max_marks, es.pass_marks, ec.class_id, cl.name, cl.stage
        order by sub.name`,
      [examinationId]
    );
    return sortClasses(rows.map((r) => ({ ...r, expected: Number(r.expected), entered: Number(r.entered) })));
  });
}

export interface OpenMarkEntryRow {
  examinationId: string; examinationName: string;
  classId: string; className: string;
  /** The division this line is for (null = children with no division). */
  sectionId: string | null; sectionName: string | null;
  subjectId: string; subjectName: string;
  examSubjectId: string;
  status: "not_started" | "in_progress";
}

/** §"an exam of which the mark entry is open should be available in the
 *  dashboard of every teacher, but only classes/subjects concerned" --
 *  teacher-facing counterpart to getMarkEntryStatus() above (which is
 *  institution-wide and marks.approve-gated, see dashboard/page.tsx's own
 *  §CS.3 restriction -- this one is deliberately NOT gated on that, every
 *  teacher holding marks.enter sees it). Scoped to classes/subjects this
 *  teacher is actually assigned to via getTeacherClassScope() -- imported
 *  dynamically to avoid a module cycle (teacher-scope-service.ts itself
 *  imports getExamSubjectRef/getExamSubjectClassIds from this file), the
 *  same pattern recomputeExaminationResults() below already uses for
 *  analytics/service. Daily Assessment exam types are excluded entirely
 *  (et.is_daily_assessment = false) -- that feature has its own monthly-
 *  register UI, not this per-exam_subject marks grid.
 *
 *  "Open for entry" is a MARKS-level notion, not examinations.status: a
 *  (exam_subject, class) pair with zero marks rows yet is "not_started"
 *  (nothing entered, still enterable); some rows but not every roster
 *  student locked is "in_progress"; every roster student's mark locked is
 *  dropped from the result entirely (no longer "open").
 *
 *  One query across every exam this teacher could possibly touch --
 *  classIds is bounded by their own teacher_assignments, and the per-
 *  subject scope check runs in memory afterwards -- so this never turns
 *  into an N+1 loop over exam_subjects the way the admin-vs-teacher check
 *  on the single-exam page (examinations/[id]/page.tsx) can get away with
 *  but a dashboard widget spanning every open exam should not. */
export async function getOpenMarkEntryForTeacher(
  institutionId: string, authUserId: string, teacherUserId: string
): Promise<OpenMarkEntryRow[]> {
  const { getTeacherClassScope, scopeIncludesSubjectInClass, allowedSectionsForSubjectInClass } = await import("../../services/scope/teacher-scope-service");
  const scope = await getTeacherClassScope(institutionId, authUserId, teacherUserId);
  if (scope.classIds.size === 0) return [];

  const db = await getDbClient();
  const rows = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{
      exam_subject_id: string; examination_id: string; examination_name: string;
      subject_id: string; subject_name: string; class_id: string; class_name: string;
      section_id: string | null; section_name: string | null;
      roster_count: string; marks_count: string; locked_count: string;
    }>(
      `select es.id as exam_subject_id, es.examination_id, e.name as examination_name,
              es.subject_id, sub.name as subject_name, ec.class_id, cl.name as class_name,
              se.section_id, sec.name as section_name,
              count(distinct se.student_id) as roster_count,
              count(distinct m.student_id) as marks_count,
              count(distinct m.student_id) filter (where m.entry_status = 'locked') as locked_count
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join exam_types et on et.id = e.exam_type_id and et.is_daily_assessment = false
         join subjects sub on sub.id = es.subject_id
         join exam_classes ec on ec.examination_id = es.examination_id
         join classes cl on cl.id = ec.class_id
         join student_enrollments se on se.class_id = ec.class_id
              and (ec.section_id is null or se.section_id = ec.section_id) and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
         join students st on st.id = se.student_id and st.status <> 'withdrawn'
         left join sections sec on sec.id = se.section_id
         left join marks m on m.exam_subject_id = es.id and m.student_id = se.student_id
        where ec.class_id = any($1::uuid[])
          and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
        group by es.id, es.examination_id, e.name, es.subject_id, sub.name, ec.class_id, cl.name, se.section_id, sec.name
        order by cl.name, sec.name, sub.name`,
      [Array.from(scope.classIds)]
    );
    return rows;
  });

  const out: OpenMarkEntryRow[] = [];
  for (const r of rows) {
    if (!scopeIncludesSubjectInClass(scope, r.class_id, r.subject_id)) continue;
    // Only the divisions this teacher is assigned for this subject (one line per division).
    const allowed = allowedSectionsForSubjectInClass(scope, r.class_id, r.subject_id);
    if (!allowed.all && !(r.section_id && allowed.sectionIds.has(r.section_id))) continue;
    const rosterCount = Number(r.roster_count);
    if (rosterCount === 0) continue;
    const marksCount = Number(r.marks_count);
    const lockedCount = Number(r.locked_count);
    if (marksCount > 0 && lockedCount >= rosterCount) continue; // fully locked -- no longer "open"
    out.push({
      examinationId: r.examination_id, examinationName: r.examination_name,
      classId: r.class_id, className: r.class_name,
      sectionId: r.section_id, sectionName: r.section_name,
      subjectId: r.subject_id, subjectName: r.subject_name,
      examSubjectId: r.exam_subject_id,
      status: marksCount === 0 ? "not_started" : "in_progress",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mark entry grid (§28)
// ---------------------------------------------------------------------------
export async function getMarksGrid(institutionId: string, authUserId: string, examSubjectId: string): Promise<MarkRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    // Students enrolled in any of the classes/sections this examination applies to,
    // left-joined with any existing mark for this exam_subject (draft grid).
    const { rows } = await scoped.query<MarkRow>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number,
              se.roll_number, s.gender, sec.name as section_name, se.section_id,
              c.id as class_id, c.name as class_name, c.stage,
              m.id as mark_id, m.marks_obtained, coalesce(m.is_absent, false) as is_absent, m.absence_kind, m.entry_status,
              min(${examSubjectGradeMarkSql("es", "ec.class_id", "max_marks")})::text as grade_max,
              min(${examSubjectGradeMarkSql("es", "ec.class_id", "pass_marks")})::text as grade_pass
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join exam_classes ec on ec.examination_id = es.examination_id
         -- §1.4 roster: exam's own academic year, active enrollment, not withdrawn.
         join student_enrollments se on se.class_id = ec.class_id
              and (ec.section_id is null or se.section_id = ec.section_id) and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
         join students s on s.id = se.student_id and s.status <> 'withdrawn'
         join classes c on c.id = ec.class_id
         left join sections sec on sec.id = se.section_id
         left join marks m on m.exam_subject_id = es.id and m.student_id = s.id
        where es.id = $1
          -- Only students of grades this subject is set for in this exam
          -- (migration 0056 resolver, same as getMarkEntryStatus()).
          and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
        group by s.id, s.full_name, s.admission_number, se.roll_number, s.gender, sec.name, se.section_id,
                 c.id, c.name, c.stage, m.id, m.marks_obtained, m.is_absent, m.absence_kind, m.entry_status`,
      [examSubjectId]
    );
    // Division -> roll number order (§users-roles follow-up) -- exam_classes
    // can cover every division of a class (ec.section_id null), so this
    // must sort ACROSS divisions too, not just within one.
    return sortRoster(rows.map((r) => ({ ...r, full_name: r.student_name })));
  });
}

const markEntrySchema = z.array(
  z.object({
    studentId: z.string().uuid(),
    marksObtained: z.number().nullable(),
    isAbsent: z.boolean().default(false),
    /** Which kind of "not counted" when isAbsent (blank = plain Absent). */
    absenceKind: z.enum(["absent", "medical", "exempted"]).nullish(),
  })
);

/** §1.6 — once an examination is finalized its results are an immutable
 *  snapshot; refuse ordinary mark writes against it so the marks grid can't
 *  drift from the frozen report card. (computeResults() independently
 *  refuses to touch a finalized exam, so even a write that bypasses this —
 *  a direct SQL fix, a bulk import — can't change the snapshot.) */
async function assertExamSubjectNotFinalized(scoped: DbClient, examSubjectId: string): Promise<void> {
  const { rows } = await scoped.query<{ finalized: boolean }>(
    `select e.finalized_at is not null as finalized
       from exam_subjects es join examinations e on e.id = es.examination_id where es.id = $1`,
    [examSubjectId]
  );
  if (rows[0]?.finalized) throw new Error("This examination has been finalized — its results are locked.");
}

/** §"admin will switch mark entry Open > Closed > Published > Archived ...
 *  2 for teachers" — a teacher (marks.enter) can no longer write marks once
 *  the admin has closed entry; they must wait for the admin to reopen it.
 *  Deliberately NOT used by correctMark() — "1 for admin": an admin/
 *  principal keeps correcting marks while Closed (only Archived blocks
 *  them, via assertExamSubjectNotFinalized above). */
async function assertMarkEntryOpenForTeachers(scoped: DbClient, examSubjectId: string): Promise<void> {
  const { rows } = await scoped.query<{ closed: boolean }>(
    `select e.marks_closed_at is not null as closed
       from exam_subjects es join examinations e on e.id = es.examination_id where es.id = $1`,
    [examSubjectId]
  );
  if (rows[0]?.closed) throw new Error("Mark entry is closed for this examination — ask an admin to reopen it.");
}

/** Bulk mark entry (the marks grid, and the bulk "Marks" import).
 *
 *  §Mark-edit fix ("there is a bug in mark edit, can't be done
 *  correctly"): this used to touch only 'draft' marks and SILENTLY skip
 *  any mark still carrying an old 'submitted'/'verified'/'approved'/
 *  'locked' status from the retired approval workflow — the grid said
 *  "saved" and the old value came back. Since migration 0054 marks are
 *  live from entry and the only gates are the examination's own state
 *  (Closed → teachers stop; Archived/finalized → everyone stops), so every
 *  mark is now written. Changing the value of a mark that carries a legacy
 *  non-draft status is recorded in mark_change_history, keeping the
 *  correction trail those marks had. Values are range-checked against the
 *  subject's maximum (CE already was).
 *
 *  `opts.allowWhenClosed` — the admin/principal composite ("1 for admin")
 *  may keep entering while mark entry is Closed for teachers, same as
 *  correctMark(); the caller decides who that is.
 *
 *  scopedClient (§"mark entry also should be available for bulk upload") --
 *  same optional trailing param as createExamination()'s own scopedClient,
 *  so the "Marks" bulk import entity type (modules/bulk/service.ts) can
 *  call this SAME function -- the one and only save-marks code path --
 *  from inside confirmImport()'s already-open transaction instead of
 *  duplicating its draft/locked/blank-cell logic against the `marks` table
 *  directly. */
export async function enterMarks(
  institutionId: string, authUserId: string, userId: string, examSubjectId: string, entries: z.infer<typeof markEntrySchema>,
  scopedClient?: DbClient, opts: { allowWhenClosed?: boolean } = {}
): Promise<{ updated: number; skippedLocked: number }> {
  // One entry per student (the last one wins, as when rows were saved one by one).
  const data = [...new Map(markEntrySchema.parse(entries).map((e) => [e.studentId, e])).values()];
  const run = async (scoped: DbClient) => {
    await assertExamSubjectNotFinalized(scoped, examSubjectId);
    if (!opts.allowWhenClosed) await assertMarkEntryOpenForTeachers(scoped, examSubjectId);
    const { rows: subj } = await scoped.query<{ max_marks: string }>("select max_marks from exam_subjects where id = $1", [examSubjectId]);
    const subjectMax = subj[0] ? Number(subj[0].max_marks) : null;
    // Migration 0079: a grade may have its own total — look it up per student.
    const { rows: gradeMax } = await scoped.query<{ student_id: string; max_marks: string }>(
      `select se.student_id, esc.max_marks
         from exam_subjects es
         join examinations ex on ex.id = es.examination_id
         join student_enrollments se on se.status = 'active' and se.academic_year_id = ex.academic_year_id and se.student_id = any($2::uuid[])
         join exam_subject_classes esc on esc.exam_subject_id = es.id and esc.class_id = se.class_id and esc.max_marks is not null
        where es.id = $1`,
      [examSubjectId, data.map((e) => e.studentId)]
    );
    const maxByStudent = new Map(gradeMax.map((g) => [g.student_id, Number(g.max_marks)]));
    for (const e of data) {
      const max = maxByStudent.get(e.studentId) ?? subjectMax;
      if (!e.isAbsent && e.marksObtained != null && (!Number.isFinite(e.marksObtained) || e.marksObtained < 0 || (max != null && e.marksObtained > max))) {
        throw new Error(`Marks must be between 0 and ${max ?? "the subject maximum"}.`);
      }
    }
    // §Speed: read every existing mark of these students in one query and
    // write the changes in at most three statements (was 2–3 round trips per
    // student). Same rules as before, decided per student below.
    const { rows: existingRows } = await scoped.query<{ id: string; student_id: string; entry_status: string; marks_obtained: string | null; is_absent: boolean; absence_kind: string | null }>(
      "select id, student_id, entry_status, marks_obtained, is_absent, absence_kind from marks where exam_subject_id = $1 and student_id = any($2::uuid[])",
      [examSubjectId, data.map((e) => e.studentId)]
    );
    const prevBy = new Map(existingRows.map((r) => [r.student_id, r]));
    const deleteIds: string[] = [];
    const up: { student: string[]; value: (number | null)[]; absent: boolean[]; kind: (string | null)[] } = { student: [], value: [], absent: [], kind: [] };
    const hist: { markId: string[]; old: (number | null)[]; value: (number | null)[]; reason: string[] } = { markId: [], old: [], value: [], reason: [] };
    let updated = 0;
    for (const e of data) {
      const prev = prevBy.get(e.studentId) ?? null;
      // §1.2: a blank, Present cell is "not entered yet" — never a row.
      // Blanking a previously saved draft value clears it (row removed), so
      // Mark Entry Status and the live result both see it as not entered.
      // A legacy approved mark is never erased by a blank cell (bulk import
      // relies on "blank = don't touch"); it can still be changed or marked
      // Absent.
      if (!e.isAbsent && e.marksObtained == null) {
        if (prev && prev.entry_status === "draft") { deleteIds.push(prev.id); updated++; }
        continue;
      }
      const newValue = e.isAbsent ? null : e.marksObtained ?? null;
      const oldValue = prev?.marks_obtained == null ? null : Number(prev.marks_obtained);
      const newKind = e.isAbsent ? (e.absenceKind ?? null) : null;
      if (prev && oldValue === newValue && prev.is_absent === e.isAbsent && (!e.isAbsent || (e.absenceKind ?? prev.absence_kind ?? null) === (prev.absence_kind ?? null))) continue; // unchanged
      up.student.push(e.studentId); up.value.push(newValue); up.absent.push(e.isAbsent); up.kind.push(newKind);
      if (prev && prev.entry_status !== "draft") {
        hist.markId.push(prev.id); hist.old.push(oldValue); hist.value.push(newValue);
        hist.reason.push(e.isAbsent ? "Edited in mark entry (marked absent)" : "Edited in mark entry");
      }
      updated++;
    }
    if (deleteIds.length) await scoped.query("delete from marks where id = any($1::uuid[])", [deleteIds]);
    if (up.student.length) {
      await scoped.query(
        `insert into marks (institution_id, exam_subject_id, student_id, marks_obtained, is_absent, absence_kind, entry_status, entered_by)
         select $1, $2, x.student_id, x.marks, x.absent, x.kind, 'draft', $3
           from unnest($4::uuid[], $5::numeric[], $6::boolean[], $7::text[]) as x(student_id, marks, absent, kind)
         on conflict (institution_id, exam_subject_id, student_id)
         do update set marks_obtained = excluded.marks_obtained, is_absent = excluded.is_absent,
                        absence_kind = case when excluded.is_absent then coalesce(excluded.absence_kind, marks.absence_kind, 'absent') else null end,
                        entered_by = excluded.entered_by, updated_at = now()`,
        [institutionId, examSubjectId, userId, up.student, up.value, up.absent, up.kind]
      );
    }
    if (hist.markId.length) {
      await scoped.query(
        `insert into mark_change_history (institution_id, mark_id, old_value, new_value, changed_by, reason)
         select $1, x.mark_id, x.old_value, x.new_value, $2, x.reason
           from unnest($3::uuid[], $4::numeric[], $5::numeric[], $6::text[]) as x(mark_id, old_value, new_value, reason)`,
        [institutionId, userId, hist.markId, hist.old, hist.value, hist.reason]
      );
    }
    return { updated, skippedLocked: 0 };
  };
  if (scopedClient) return run(scopedClient);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, run);
}

/** §CS.4 "as mark is started entering, it should start see in result
 *  analysis" -- enterMarks() itself runs inside withInstitutionContext()
 *  above and returns before this call, so recomputeExaminationResults()
 *  (which opens its own scoped connection) runs after that transaction has
 *  committed. Wrapped in try/catch so a recompute hiccup never turns a
 *  successful mark save into a user-facing error -- the marks row is the
 *  source of truth and is already saved; Result Analysis will catch up on
 *  the next successful recompute (e.g. the next save). */
export async function enterMarksAndRecompute(
  institutionId: string, authUserId: string, userId: string, examSubjectId: string, entries: z.infer<typeof markEntrySchema>,
  opts: { allowWhenClosed?: boolean } = {}
): Promise<{ updated: number; skippedLocked: number }> {
  const result = await enterMarks(institutionId, authUserId, userId, examSubjectId, entries, undefined, opts);
  if (result.updated > 0) {
    try {
      await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
    } catch {
      // best-effort live recompute, see doc comment above
    }
  }
  return result;
}

/** Removes one student's mark entry entirely (as opposed to correctMark(),
 *  which changes its value but keeps it as a row + history) — only while
 *  it's still 'draft', the same boundary enterMarks() itself enforces, so
 *  a submitted/verified/approved/locked mark can't be silently erased
 *  outside the correction-history path. §"add edit & remove button ...
 *  student added mark entered" follow-up. */
export async function deleteMark(institutionId: string, authUserId: string, userId: string, markId: string): Promise<void> {
  await deleteMarkAndReturnSubject(institutionId, authUserId, userId, markId);
}

async function deleteMarkAndReturnSubject(institutionId: string, authUserId: string, userId: string, markId: string): Promise<string> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; entry_status: string; exam_subject_id: string }>(
      "select id, entry_status, exam_subject_id from marks where id = $1", [markId]
    );
    if (rows.length === 0) throw new Error("Mark not found.");
    // A mark that went through the old approval workflow is an official
    // record with correction history — it can be corrected, not erased.
    if (rows[0].entry_status !== "draft") throw new Error("This mark was approved earlier — use Correct instead of Remove.");
    await assertExamSubjectNotFinalized(scoped, rows[0].exam_subject_id);
    await scoped.query("delete from marks where id = $1", [markId]);
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "marks", entityId: markId });
    return rows[0].exam_subject_id;
  });
}

/** §CS.4 -- same live-recompute rationale as enterMarksAndRecompute() above,
 *  for the "Remove" action. */
/** Which student a saved mark belongs to (used to check a delete is within the teacher's own list). */
export async function getMarkStudentId(institutionId: string, authUserId: string, markId: string): Promise<string | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ student_id: string }>("select student_id from marks where id = $1", [markId]);
    return rows[0]?.student_id ?? null;
  });
}

export async function deleteMarkAndRecompute(institutionId: string, authUserId: string, userId: string, markId: string): Promise<void> {
  const examSubjectId = await deleteMarkAndReturnSubject(institutionId, authUserId, userId, markId);
  try {
    await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
  } catch {
    // best-effort live recompute, see doc comment above
  }
}

async function transitionMarks(
  institutionId: string, authUserId: string, examSubjectId: string,
  from: string, to: string, actorColumn: "verified_by" | "approved_by" | null, userId: string
): Promise<number> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const setActor = actorColumn ? `, ${actorColumn} = $4` : "";
    const params = actorColumn ? [to, examSubjectId, from, userId] : [to, examSubjectId, from];
    const { rows } = await scoped.query(
      `update marks set entry_status = $1${setActor}, updated_at = now()
         where exam_subject_id = $2 and entry_status = $3
         returning id`,
      params
    );
    // §CE: a subject's CE component marks move through the SAME workflow
    // as its written marks (one Submit/Verify/Approve/Lock per subject).
    const { rows: ceRows } = await scoped.query(
      `update ce_marks set entry_status = $1, updated_at = now()
         where entry_status = $3
           and ce_component_id in (select id from exam_ce_components where exam_subject_id = $2)
         returning id`,
      [to, examSubjectId, from]
    );
    return rows.length + ceRows.length;
  });
}

export const submitMarks = (institutionId: string, authUserId: string, examSubjectId: string, userId: string) =>
  transitionMarks(institutionId, authUserId, examSubjectId, "draft", "submitted", null, userId);

export const verifyMarks = (institutionId: string, authUserId: string, examSubjectId: string, userId: string) =>
  transitionMarks(institutionId, authUserId, examSubjectId, "submitted", "verified", "verified_by", userId);

/** Approving/locking a subject's marks is exactly the point at which a
 *  student's result CAN newly become complete (§28 "once marks are
 *  approved, they feed the analytics engine") — so both transitions
 *  auto-recompute results for the whole examination afterward via
 *  recomputeExaminationResults(), satisfying the Result Analysis spec's
 *  "live recompute on save, no separate publish/compute step" requirement.
 *  No-op (harmlessly) if this subject's transition didn't actually move
 *  any rows. */
export async function approveMarks(institutionId: string, authUserId: string, examSubjectId: string, userId: string): Promise<number> {
  const count = await transitionMarks(institutionId, authUserId, examSubjectId, "verified", "approved", "approved_by", userId);
  if (count > 0) await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
  return count;
}

export async function lockMarks(institutionId: string, authUserId: string, examSubjectId: string, userId: string): Promise<number> {
  const count = await transitionMarks(institutionId, authUserId, examSubjectId, "approved", "locked", null, userId);
  if (count > 0) await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
  return count;
}

/** Looks up the examination an exam_subject belongs to and re-runs
 *  computeResults() + refreshAnalyticsViews() for it — the shared tail end
 *  of both approveMarks() and lockMarks() (and safe to call after
 *  correctMark() too, for the same "no manual publish step" reason). Swallows
 *  refreshAnalyticsViews() failures rather than letting a matview hiccup
 *  block the mark-approval transition itself; computeResults() (the live
 *  `results` table) is the part that must not silently fail. */
async function recomputeExaminationResults(institutionId: string, authUserId: string, examSubjectId: string): Promise<void> {
  const db = await getDbClient();
  const examinationId = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ examination_id: string }>(
      "select examination_id from exam_subjects where id = $1", [examSubjectId]
    );
    return rows[0]?.examination_id ?? null;
  });
  if (!examinationId) return;
  // §Perf: after the response, and coalesced per examination (see
  // services/runtime/background.ts) — the teacher no longer waits for the
  // recompute, and a burst of saves costs at most two recomputes.
  await runAfterResponse("recompute-results", () =>
    runCoalesced(`results:${examinationId}`, async () => {
      await computeResults(institutionId, authUserId, examinationId);
      try {
        const { refreshAnalyticsViews } = await import("../analytics/service");
        await refreshAnalyticsViews();
      } catch {
        // Matview refresh is best-effort here; results table (the live source
        // of truth for School/Section/Grade/Class-wise reports) is already
        // correct regardless.
      }
    })
  );
}

/** Corrects a mark of any status, preserving history (§28 "correction history").
 *  Caller (server action) must check the admin/principal permission composite before
 *  invoking this — it deliberately bypasses the normal draft-only edit path in
 *  enterMarks(). Intentionally NOT gated on marks_closed_at ("1 for admin": an
 *  admin/principal can still correct marks while mark entry is Closed) — only
 *  assertExamSubjectNotFinalized (i.e. Archived) blocks it. */
export async function correctMark(
  institutionId: string, authUserId: string, userId: string, markId: string, newValue: number | null, reason: string,
  isAbsent = false
): Promise<void> {
  const db = await getDbClient();
  const examSubjectId = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ marks_obtained: string | null; exam_subject_id: string; max_marks: string }>(
      `select m.marks_obtained, m.exam_subject_id, ${examSubjectStudentMarkSql("es", "m.student_id", "max_marks")} as max_marks
         from marks m join exam_subjects es on es.id = m.exam_subject_id where m.id = $1`, [markId]
    );
    if (rows.length === 0) throw new Error("Mark not found");
    await assertExamSubjectNotFinalized(scoped, rows[0].exam_subject_id);
    const oldValue = rows[0].marks_obtained === null ? null : Number(rows[0].marks_obtained);
    // §Mark-edit fix: a correction used to change only marks_obtained, so a
    // student who had been marked Absent stayed absent (the result ignored
    // the corrected mark), and any value — even above the maximum — was
    // accepted. Now: a value is range-checked and clears Absent; no value
    // means Absent (when asked) or "not entered".
    if (isAbsent) newValue = null;
    if (newValue == null && !isAbsent) throw new Error("Enter the corrected mark, or tick Absent.");
    const max = Number(rows[0].max_marks);
    if (newValue != null && (!Number.isFinite(newValue) || newValue < 0 || newValue > max)) {
      throw new Error(`Marks must be between 0 and ${max}.`);
    }

    await scoped.query("update marks set marks_obtained = $1, is_absent = $2, updated_at = now() where id = $3", [newValue, isAbsent, markId]);
    await scoped.query(
      `insert into mark_change_history (institution_id, mark_id, old_value, new_value, changed_by, reason)
       values ($1, $2, $3, $4, $5, $6)`,
      [institutionId, markId, oldValue, newValue, userId, reason]
    );
    await recordAudit(scoped, {
      institutionId, userId, action: "correct", module: "examination", entityType: "marks", entityId: markId,
      before: { marks_obtained: oldValue }, after: { marks_obtained: newValue, reason },
    });
    return rows[0].exam_subject_id;
  });
  // A correction to an already-approved/locked mark should reflect
  // immediately in results/reports too (§28, Result Analysis spec "live
  // recompute, no publish step") — same tail-end as approveMarks/lockMarks.
  await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
}

// ---------------------------------------------------------------------------
// Continuous Evaluation (EXAMINATION_SPEC §2 / §CE) — regular exams only,
// entirely separate from Daily Assessment (no shared tables or functions).
// Schema: migration 0055 (exam_ce_components + ce_marks; see its header for
// why CE doesn't live in `marks`). Config: examinations.ce_enabled/ce_mode,
// defaulted from institutions.ce_enabled_default/ce_mode_default.
//   TOTAL mode      — one component named "CE" per exam_subject; its
//                     max_marks IS the subject's CE max.
//   COMPONENTS mode — several named components; CE max = their sum.
// CE marks feed computeResults() as ordinary units of their subject (same
// absent/blank/denominator rules as the written paper).
// ---------------------------------------------------------------------------
export interface CeComponentRecord { id: string; exam_subject_id: string; name: string; max_marks: string; sort_order: number }
export interface CeMarkRecord { student_id: string; ce_component_id: string; marks_obtained: string | null; is_absent: boolean; entry_status: string }

export const TOTAL_MODE_CE_COMPONENT_NAME = "CE";

/** Institution-level CE defaults (copied onto each new regular exam). */
export async function setInstitutionCeDefaults(
  institutionId: string, authUserId: string, userId: string, input: { enabled: boolean; mode: "total" | "components" }
): Promise<void> {
  const data = z.object({ enabled: z.boolean(), mode: z.enum(["total", "components"]) }).parse(input);
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await scoped.query(
      "update institutions set ce_enabled_default = $1, ce_mode_default = $2 where id = $3",
      [data.enabled, data.mode, institutionId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "institutions", entityId: institutionId, after: { ce_enabled_default: data.enabled, ce_mode_default: data.mode } });
  });
}

export async function getInstitutionCeDefaults(institutionId: string, authUserId: string): Promise<{ enabled: boolean; mode: "total" | "components" }> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ ce_enabled_default: boolean; ce_mode_default: "total" | "components" }>(
      "select ce_enabled_default, ce_mode_default from institutions where id = $1", [institutionId]
    );
    return { enabled: rows[0]?.ce_enabled_default ?? false, mode: rows[0]?.ce_mode_default ?? "total" };
  });
}

/** Every CE component of every subject of one examination. */
export async function listCeComponents(institutionId: string, authUserId: string, examinationId: string): Promise<CeComponentRecord[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<CeComponentRecord>(
      `select c.id, c.exam_subject_id, c.name, c.max_marks, c.sort_order
         from exam_ce_components c join exam_subjects es on es.id = c.exam_subject_id
        where es.examination_id = $1 order by c.sort_order, c.name`,
      [examinationId]
    );
    return rows;
  });
}

const ceComponentsSchema = z.array(z.object({ name: z.string().trim().min(1).max(100), maxMarks: z.number().positive() })).min(1);

/** Replaces one exam_subject's CE components. TOTAL mode accepts exactly
 *  one component (always stored under the name "CE"); COMPONENTS mode
 *  accepts one or more uniquely-named ones. A component that already has
 *  CE marks can't be dropped (remove the marks first — same guard
 *  removeExamSubject() uses); an existing one is updated in place by name. */
export async function setCeComponents(
  institutionId: string, authUserId: string, userId: string, examSubjectId: string,
  components: Array<{ name: string; maxMarks: number }>
): Promise<CeComponentRecord[]> {
  const parsed = ceComponentsSchema.parse(components);
  const db = await getDbClient();
  const result = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await assertExamSubjectNotFinalized(scoped, examSubjectId);
    const { rows: ex } = await scoped.query<{ examination_id: string; ce_enabled: boolean; ce_mode: "total" | "components" }>(
      `select e.id as examination_id, e.ce_enabled, e.ce_mode
         from exam_subjects es join examinations e on e.id = es.examination_id where es.id = $1`,
      [examSubjectId]
    );
    if (!ex[0]) throw new Error("Exam subject not found.");
    if (!ex[0].ce_enabled) throw new Error("Continuous Evaluation is not enabled for this examination.");
    let wanted = parsed;
    if (ex[0].ce_mode === "total") {
      if (parsed.length !== 1) throw new Error("CE is in Total mode — give exactly one CE maximum.");
      wanted = [{ name: TOTAL_MODE_CE_COMPONENT_NAME, maxMarks: parsed[0].maxMarks }];
    }
    const names = wanted.map((c) => c.name.toLowerCase());
    if (new Set(names).size !== names.length) throw new Error("CE component names must be unique.");

    const { rows: existing } = await scoped.query<{ id: string; name: string; used: boolean }>(
      `select c.id, c.name, exists (select 1 from ce_marks m where m.ce_component_id = c.id) as used
         from exam_ce_components c where c.exam_subject_id = $1`,
      [examSubjectId]
    );
    for (const e of existing) {
      if (!names.includes(e.name.toLowerCase())) {
        if (e.used) throw new Error(`CE marks have already been entered for "${e.name}" — remove those first.`);
        await scoped.query("delete from exam_ce_components where id = $1", [e.id]);
      }
    }
    for (const [i, c] of wanted.entries()) {
      const match = existing.find((e) => e.name.toLowerCase() === c.name.toLowerCase());
      if (match) {
        await scoped.query("update exam_ce_components set max_marks = $1, sort_order = $2 where id = $3", [c.maxMarks, i, match.id]);
      } else {
        await scoped.query(
          `insert into exam_ce_components (institution_id, exam_subject_id, name, max_marks, sort_order)
           values ($1, $2, $3, $4, $5)`,
          [institutionId, examSubjectId, c.name, c.maxMarks, i]
        );
      }
    }
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "exam_ce_components", entityId: examSubjectId, after: { components: wanted } });
    const { rows } = await scoped.query<CeComponentRecord>(
      "select id, exam_subject_id, name, max_marks, sort_order from exam_ce_components where exam_subject_id = $1 order by sort_order, name",
      [examSubjectId]
    );
    return rows;
  });
  await recomputeExaminationResults(institutionId, authUserId, examSubjectId);
  return result;
}

/** One exam_subject's CE components + every CE mark entered against them. */
export async function getCeMarksGrid(
  institutionId: string, authUserId: string, examSubjectId: string
): Promise<{ components: CeComponentRecord[]; marks: CeMarkRecord[] }> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ ce_enabled: boolean }>(
      "select e.ce_enabled from exam_subjects es join examinations e on e.id = es.examination_id where es.id = $1", [examSubjectId]
    );
    if (!ex[0]?.ce_enabled) return { components: [], marks: [] };
    const { rows: components } = await scoped.query<CeComponentRecord>(
      "select id, exam_subject_id, name, max_marks, sort_order from exam_ce_components where exam_subject_id = $1 order by sort_order, name",
      [examSubjectId]
    );
    if (components.length === 0) return { components, marks: [] };
    const { rows: marks } = await scoped.query<CeMarkRecord>(
      "select student_id, ce_component_id, marks_obtained, is_absent, entry_status from ce_marks where ce_component_id = any($1::uuid[])",
      [components.map((c) => c.id)]
    );
    return { components, marks };
  });
}

const ceMarkEntrySchema = z.array(z.object({
  studentId: z.string().uuid(),
  componentId: z.string().uuid(),
  marksObtained: z.number().nullable(),
  isAbsent: z.boolean().default(false),
}));

/** Bulk CE mark entry — same rules as enterMarks(): every CE mark is
 *  written (§Mark-edit fix: no longer silently skips legacy non-draft
 *  rows), a blank Present cell is never a row (and clears a saved one),
 *  absent stores no value; range-checked against the component's max.
 *  Teachers are stopped once mark entry is Closed; the admin composite
 *  (opts.allowWhenClosed) is not. */
export async function enterCeMarks(
  institutionId: string, authUserId: string, userId: string, examSubjectId: string, entries: z.infer<typeof ceMarkEntrySchema>,
  opts: { allowWhenClosed?: boolean } = {},
  scopedClient?: DbClient // bulk "CE marks" import: lets every row of a batch commit inside one transaction
): Promise<{ updated: number; skippedLocked: number }> {
  const data = ceMarkEntrySchema.parse(entries);
  const run = async (scoped: DbClient) => {
    await assertExamSubjectNotFinalized(scoped, examSubjectId);
    if (!opts.allowWhenClosed) await assertMarkEntryOpenForTeachers(scoped, examSubjectId);
    const { rows: comps } = await scoped.query<{ id: string; max_marks: string }>(
      "select id, max_marks from exam_ce_components where exam_subject_id = $1", [examSubjectId]
    );
    const maxById = new Map(comps.map((c) => [c.id, Number(c.max_marks)]));
    let updated = 0, skippedLocked = 0;
    for (const e of data) {
      const max = maxById.get(e.componentId);
      if (max == null) throw new Error("CE component does not belong to this subject.");
      if (!e.isAbsent && e.marksObtained != null && (e.marksObtained < 0 || e.marksObtained > max)) {
        throw new Error(`CE mark must be between 0 and ${max}.`);
      }
      const { rows: existing } = await scoped.query<{ id: string; entry_status: string }>(
        "select id, entry_status from ce_marks where ce_component_id = $1 and student_id = $2", [e.componentId, e.studentId]
      );
      if (!e.isAbsent && e.marksObtained == null) {
        if (existing.length > 0 && existing[0].entry_status === "draft") {
          await scoped.query("delete from ce_marks where id = $1", [existing[0].id]);
          updated++;
        }
        continue;
      }
      await scoped.query(
        `insert into ce_marks (institution_id, ce_component_id, student_id, marks_obtained, is_absent, entry_status, entered_by)
         values ($1, $2, $3, $4, $5, 'draft', $6)
         on conflict (institution_id, ce_component_id, student_id)
         do update set marks_obtained = excluded.marks_obtained, is_absent = excluded.is_absent,
                        entered_by = excluded.entered_by, updated_at = now()`,
        [institutionId, e.componentId, e.studentId, e.isAbsent ? null : e.marksObtained, e.isAbsent, userId]
      );
      updated++;
    }
    return { updated, skippedLocked };
  };
  if (scopedClient) return run(scopedClient);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, run);
}

/** enterCeMarks() + the same best-effort live recompute enterMarksAndRecompute() does. */
export async function enterCeMarksAndRecompute(
  institutionId: string, authUserId: string, userId: string, examSubjectId: string, entries: z.infer<typeof ceMarkEntrySchema>,
  opts: { allowWhenClosed?: boolean } = {}
): Promise<{ updated: number; skippedLocked: number }> {
  const result = await enterCeMarks(institutionId, authUserId, userId, examSubjectId, entries, opts);
  if (result.updated > 0) {
    try { await recomputeExaminationResults(institutionId, authUserId, examSubjectId); } catch { /* best-effort, see enterMarksAndRecompute() */ }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Results (§28 "once marks are approved, they feed the analytics engine")
// ---------------------------------------------------------------------------
/** Computes total/percentage/grade + pass-fail for every student who has
 *  AT LEAST ONE unit (written mark or CE component mark) entered for this
 *  examination — §CS.4 live results: a student gets a `results` row the
 *  moment their FIRST mark is saved, draft or otherwise, and that row keeps
 *  updating live as more subjects/statuses come in. `subjects_entered`/
 *  `subjects_expected`/`is_provisional` (migration 0054) let a reader tell
 *  a still-filling-in result apart from a complete one.
 *
 *  The math itself is computeStudentResult() above (the ONE pure definition,
 *  EXAMINATION_SPEC §1.5) — this function only loads inputs and persists:
 *   - §1.1 absent units are excluded from total AND denominator;
 *   - §1.2 blank (not-yet-entered) units stay in the denominator;
 *   - §8 overall pass = no failed subject AND percentage >=
 *     examinations.overall_pass_pct (DEFAULT_OVERALL_PASS_PCT if unset);
 *   - §8 grade via resolveGradeBand() (half-open bands, no boundary gaps);
 *   - §CE components are just more units of their subject.
 *  §1.6 freeze: a finalized examination is skipped entirely, and the upsert
 *  itself refuses to overwrite any row with is_frozen = true.
 *
 *  Called automatically after every mark save/delete as well as every
 *  submit/verify/approve/lock/correct transition, and safely re-runnable. */
export async function computeResults(institutionId: string, authUserId: string, examinationId: string): Promise<{ computed: number; skippedIncomplete: number }> {
  const db = await getDbClient();
  const out = await db.withInstitutionContext({ institutionId, authUserId }, (scoped) =>
    computeResultsScoped(scoped, institutionId, examinationId)
  );
  // Result Analysis reads (modules/analytics/service.ts) are cached
  // indefinitely until this exact tag is revalidated — this is that "until
  // there's a change" moment.
  safeRevalidateTag(resultAnalysisTag(institutionId, examinationId));
  return out;
}

/** Loads one examination's subjects (+ CE components when CE is enabled)
 *  as ResultSubjectDefs — shared by computeResultsScoped() and the
 *  per-track analytics summary so both see identical unit definitions. */
export async function loadResultSubjectDefs(
  scoped: DbClient, examinationId: string
): Promise<{ subjects: Array<ResultSubjectDef & { ceComponentIds: string[] }>; ceEnabled: boolean }> {
  const { rows: examRow } = await scoped.query<{ ce_enabled: boolean }>(
    "select ce_enabled from examinations where id = $1", [examinationId]
  );
  const ceEnabled = examRow[0]?.ce_enabled ?? false;
  const { rows: examSubjects } = await scoped.query<{ id: string; max_marks: string; pass_marks: string | null }>(
    "select id, max_marks, pass_marks from exam_subjects where examination_id = $1", [examinationId]
  );
  const { rows: comps } = ceEnabled && examSubjects.length > 0
    ? await scoped.query<{ id: string; exam_subject_id: string; max_marks: string }>(
        `select id, exam_subject_id, max_marks from exam_ce_components
          where exam_subject_id = any($1) order by sort_order, name`,
        [examSubjects.map((s) => s.id)]
      )
    : { rows: [] as Array<{ id: string; exam_subject_id: string; max_marks: string }> };
  const subjects = examSubjects.map((s) => {
    const mine = comps.filter((c) => c.exam_subject_id === s.id);
    return {
      id: s.id,
      passMarks: s.pass_marks == null ? null : Number(s.pass_marks),
      mainMaxMarks: Number(s.max_marks),
      units: [
        { key: `m:${s.id}`, maxMarks: Number(s.max_marks) },
        ...mine.map((c) => ({ key: `ce:${c.id}`, maxMarks: Number(c.max_marks) })),
      ],
      ceComponentIds: mine.map((c) => c.id),
    };
  });
  return { subjects, ceEnabled };
}

/** Migration 0056: for every rostered student of an examination (§1.4
 *  roster — exam's academic year, active enrollment, not withdrawn), the set
 *  of exam_subject ids that actually apply to that student's grade, via
 *  examSubjectAppliesToClassSql(). A student's result is computed over THIS
 *  set only — never every subject of the exam — so a subject not set for
 *  their grade neither inflates the denominator nor keeps them provisional.
 *  A student with marks but no roster row (e.g. enrollment since moved) is
 *  absent from the map; callers fall back to every subject for them. */
export async function loadStudentApplicableSubjects(
  scoped: DbClient, examinationId: string
): Promise<Map<string, Set<string>>> {
  const { rows } = await scoped.query<{ student_id: string; exam_subject_id: string }>(
    `select distinct se.student_id, es.id as exam_subject_id
       from exam_subjects es
       join examinations e on e.id = es.examination_id
       join exam_classes ec on ec.examination_id = es.examination_id
       join student_enrollments se on se.class_id = ec.class_id
            and (ec.section_id is null or se.section_id = ec.section_id) and se.status = 'active'
            and se.academic_year_id = e.academic_year_id
       join students st on st.id = se.student_id and st.status <> 'withdrawn'
      where es.examination_id = $1
        and ${examSubjectAppliesToClassSql("es", "ec.class_id")}`,
    [examinationId]
  );
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = out.get(r.student_id) ?? new Set<string>();
    set.add(r.exam_subject_id);
    out.set(r.student_id, set);
  }
  return out;
}

/** Migration 0079: per-student overrides of an exam subject's total / pass
 *  marks (the student's grade has its own value). Empty for every exam that
 *  never set one — callers then behave exactly as before. */
export async function loadStudentGradeMarkOverrides(
  scoped: DbClient, examinationId: string
): Promise<Map<string, Map<string, { max: number | null; pass: number | null }>>> {
  const { rows } = await scoped.query<{ student_id: string; exam_subject_id: string; max_marks: string | null; pass_marks: string | null }>(
    `select distinct se.student_id, es.id as exam_subject_id, esc.max_marks, esc.pass_marks
       from exam_subjects es
       join examinations e on e.id = es.examination_id
       join exam_subject_classes esc on esc.exam_subject_id = es.id and (esc.max_marks is not null or esc.pass_marks is not null)
       join student_enrollments se on se.class_id = esc.class_id and se.status = 'active' and se.academic_year_id = e.academic_year_id
      where es.examination_id = $1`,
    [examinationId]
  );
  const out = new Map<string, Map<string, { max: number | null; pass: number | null }>>();
  for (const r of rows) {
    const m = out.get(r.student_id) ?? new Map<string, { max: number | null; pass: number | null }>();
    m.set(r.exam_subject_id, { max: r.max_marks == null ? null : Number(r.max_marks), pass: r.pass_marks == null ? null : Number(r.pass_marks) });
    out.set(r.student_id, m);
  }
  return out;
}

async function computeResultsScoped(
  scoped: DbClient, institutionId: string, examinationId: string
): Promise<{ computed: number; skippedIncomplete: number }> {
  const { rows: examRow } = await scoped.query<{ grade_scale_id: string | null; overall_pass_pct: string | null; finalized: boolean }>(
    "select grade_scale_id, overall_pass_pct, finalized_at is not null as finalized from examinations where id = $1", [examinationId]
  );
  if (!examRow[0] || examRow[0].finalized) return { computed: 0, skippedIncomplete: 0 };
  const gradeScaleId = examRow[0].grade_scale_id;
  const overallPassPct = examRow[0].overall_pass_pct == null ? DEFAULT_OVERALL_PASS_PCT : Number(examRow[0].overall_pass_pct);

  const { subjects } = await loadResultSubjectDefs(scoped, examinationId);
  if (subjects.length === 0) return { computed: 0, skippedIncomplete: 0 };

  const { rows: instRow } = await scoped.query<{ pass_pct: string }>(
    "select pass_pct from institutions where id = $1", [institutionId]
  );
  const subjectPassPct = Number(instRow[0]?.pass_pct ?? 35);

  const { rows: bands } = gradeScaleId
    ? await scoped.query<{ id: string; min_percent: string; max_percent: string; grade_label: string; color: string | null }>(
        "select id, min_percent, max_percent, grade_label, color from grade_bands where grade_scale_id = $1", [gradeScaleId]
      )
    : { rows: [] as Array<{ id: string; min_percent: string; max_percent: string; grade_label: string; color: string | null }> };

  // Every unit row that has a value or is explicitly absent, any status.
  const { rows: markRows } = await scoped.query<{ student_id: string; unit_key: string; marks_obtained: string | null; is_absent: boolean; entry_status: string }>(
    `select student_id, 'm:' || exam_subject_id as unit_key, marks_obtained, is_absent, entry_status
       from marks
      where exam_subject_id = any($1) and (marks_obtained is not null or is_absent = true)
     union all
     select student_id, 'ce:' || ce_component_id as unit_key, marks_obtained, is_absent, entry_status
       from ce_marks
      where ce_component_id = any($2::uuid[]) and (marks_obtained is not null or is_absent = true)`,
    [subjects.map((s) => s.id), subjects.flatMap((s) => s.ceComponentIds)]
  );

  const byStudent = new Map<string, Map<string, ResultUnitEntry>>();
  for (const m of markRows) {
    if (!byStudent.has(m.student_id)) byStudent.set(m.student_id, new Map());
    byStudent.get(m.student_id)!.set(m.unit_key, {
      key: m.unit_key, marksObtained: m.marks_obtained == null ? null : Number(m.marks_obtained),
      isAbsent: m.is_absent, entryStatus: m.entry_status,
    });
  }

  const applicable = await loadStudentApplicableSubjects(scoped, examinationId);
  const gradeOverrides = await loadStudentGradeMarkOverrides(scoped, examinationId);

  // §Speed: compute every student first, then write all results in ONE
  // statement (was one round trip per student).
  const cols = {
    student: [] as string[], total: [] as number[], max: [] as number[], pct: [] as number[], band: [] as (string | null)[],
    label: [] as (string | null)[], color: [] as (string | null)[], pass: [] as (boolean | null)[], failed: [] as number[],
    absent: [] as number[], entered: [] as number[], expected: [] as number[], provisional: [] as boolean[],
  };
  for (const [studentId, entries] of byStudent) {
    const mine = applicable.get(studentId);
    const baseSubjects = mine ? subjects.filter((s) => mine.has(s.id)) : subjects;
    if (baseSubjects.length === 0) continue;
    // Migration 0079: this student's grade may have its own total/pass marks.
    const ov = gradeOverrides.get(studentId);
    const studentSubjects = ov
      ? baseSubjects.map((s) => {
          const o = ov.get(s.id);
          if (!o) return s;
          const mainMax = o.max ?? s.mainMaxMarks;
          return {
            ...s,
            passMarks: o.pass ?? s.passMarks,
            mainMaxMarks: mainMax,
            units: s.units.map((u) => (u.key === `m:${s.id}` ? { ...u, maxMarks: mainMax } : u)),
          };
        })
      : baseSubjects;
    const r = computeStudentResult({ subjects: studentSubjects, entries, subjectPassPct, overallPassPct });
    // No sat subject at all (e.g. absent everywhere) => no percentage to grade.
    const band = r.maxTotal > 0 ? resolveGradeBand(bands, r.percentage) : null;
    cols.student.push(studentId); cols.total.push(r.total); cols.max.push(r.maxTotal); cols.pct.push(r.percentage);
    cols.band.push(band?.id ?? null); cols.label.push(band?.grade_label ?? null); cols.color.push(band?.color ?? null);
    cols.pass.push(r.isPass); cols.failed.push(r.failedSubjectCount); cols.absent.push(r.absentSubjectCount);
    cols.entered.push(r.subjectsEntered); cols.expected.push(r.subjectsExpected); cols.provisional.push(r.isProvisional);
  }
  if (cols.student.length) {
    await scoped.query(
      `insert into results (institution_id, examination_id, student_id, total_marks, max_total_marks, percentage, grade_band_id,
                            grade_label, grade_color, is_pass, failed_subject_count, absent_subject_count, pass_threshold_pct,
                            subjects_entered, subjects_expected, is_provisional, computed_at)
       select $1, $2, x.student_id, x.total, x.max_total, x.pct, x.band, x.label, x.color, x.pass, x.failed, x.absent, $3,
              x.entered, x.expected, x.provisional, now()
         from unnest($4::uuid[], $5::numeric[], $6::numeric[], $7::numeric[], $8::uuid[], $9::text[], $10::text[], $11::boolean[],
                     $12::int[], $13::int[], $14::int[], $15::int[], $16::boolean[])
           as x(student_id, total, max_total, pct, band, label, color, pass, failed, absent, entered, expected, provisional)
       on conflict (institution_id, examination_id, student_id)
       do update set total_marks = excluded.total_marks, max_total_marks = excluded.max_total_marks,
                      percentage = excluded.percentage, grade_band_id = excluded.grade_band_id,
                      grade_label = excluded.grade_label, grade_color = excluded.grade_color,
                      is_pass = excluded.is_pass, failed_subject_count = excluded.failed_subject_count,
                      absent_subject_count = excluded.absent_subject_count, pass_threshold_pct = excluded.pass_threshold_pct,
                      subjects_entered = excluded.subjects_entered, subjects_expected = excluded.subjects_expected,
                      is_provisional = excluded.is_provisional, computed_at = now()
       where results.is_frozen = false`,
      [institutionId, examinationId, overallPassPct, cols.student, cols.total, cols.max, cols.pct, cols.band, cols.label, cols.color,
       cols.pass, cols.failed, cols.absent, cols.entered, cols.expected, cols.provisional]
    );
  }
  const computed = cols.student.length;

  // §Consolidated-marks follow-up ("compute rank and give") — `results.rank`
  // (migration 0005) existed but was never written, so every Rank cell read
  // "—". Ranked WITHIN THE STUDENT'S CLASS, not across the whole
  // examination: an exam routinely spans several grades whose papers differ,
  // so a cross-grade ordering would be meaningless, and a class teacher's
  // consolidated sheet is exactly where rank is read. Standard competition
  // ranking (1, 2, 2, 4) on percentage descending. Provisional results
  // (some subject not entered yet) are deliberately left unranked — their
  // percentage is computed over fewer subjects, so ranking them against
  // complete ones would be wrong, and they re-rank automatically on the
  // next compute once entry finishes. Frozen rows are left alone, matching
  // the `where results.is_frozen = false` guard on the upsert above.
  await scoped.query(
    `with ranked as (
       select r.id,
              rank() over (
                partition by coalesce(se.class_id, '00000000-0000-0000-0000-000000000000'::uuid)
                order by r.percentage desc
              ) as computed_rank
         from results r
         join examinations e on e.id = r.examination_id
         left join student_enrollments se on se.student_id = r.student_id
              and se.status = 'active' and se.academic_year_id = e.academic_year_id
        where r.examination_id = $1 and r.is_provisional = false and r.is_frozen = false
     )
     update results set rank = ranked.computed_rank
       from ranked where results.id = ranked.id`,
    [examinationId]
  );
  // Anything still provisional keeps no rank rather than a stale one from a
  // previous compute.
  await scoped.query(
    "update results set rank = null where examination_id = $1 and is_provisional = true and is_frozen = false",
    [examinationId]
  );

  return { computed, skippedIncomplete: 0 };
}

/** §"admin will switch mark entry Open > Closed > Published > Archived" —
 *  stops teachers (marks.enter) from writing any more marks for this
 *  examination (assertMarkEntryOpenForTeachers() in enterMarks()); an
 *  admin/principal can still correct existing marks via correctMark(),
 *  closed or not. Required before publishExamination() per the sequence.
 *  §"how we will publish daily assessment result" — a Daily Assessment
 *  register shares this same Close/Publish pair with every other exam type
 *  (it only opts OUT of the final Archive step, in finalizeExamination()
 *  below, since it has no `results` rows to freeze). */
export async function closeMarkEntry(
  institutionId: string, authUserId: string, userId: string, examinationId: string
): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ closed: boolean }>(
      `select e.marks_closed_at is not null as closed from examinations e where e.id = $1`,
      [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (ex[0].closed) throw new Error("Mark entry is already closed.");
    await scoped.query(
      "update examinations set marks_closed_at = now(), marks_closed_by = $2, updated_at = now() where id = $1",
      [examinationId, userId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "close_mark_entry", module: "examination", entityType: "examinations", entityId: examinationId });
  });
}

/** Reverses closeMarkEntry() — teachers can enter marks again. Refuses while
 *  Published (unpublish first): reopening mark entry on a result that's
 *  live in the student/parent portal would silently let it drift out from
 *  under them. */
export async function reopenMarkEntry(
  institutionId: string, authUserId: string, userId: string, examinationId: string
): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ closed: boolean; published: boolean }>(
      `select marks_closed_at is not null as closed, published_at is not null as published
         from examinations where id = $1`,
      [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (!ex[0].closed) throw new Error("Mark entry isn't closed.");
    if (ex[0].published) throw new Error("Unpublish results before reopening mark entry.");
    await scoped.query(
      "update examinations set marks_closed_at = null, marks_closed_by = null, updated_at = now() where id = $1",
      [examinationId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "reopen_mark_entry", module: "examination", entityType: "examinations", entityId: examinationId });
  });
}

/** §1.6 grade freeze — the explicit "Finalize results" action ("Archive" in
 *  the Open/Closed/Published/Archived admin status). Distinct
 *  from ordinary live/provisional/published state: until this runs,
 *  results keep live-recomputing on every mark change (§CS.4); after it,
 *  every results row of the exam is an immutable snapshot
 *  (results.is_frozen, examinations.finalized_at) that computeResults()
 *  will never touch again — not on a grade-band edit, a threshold change,
 *  or a re-entered mark. Refuses Daily Assessment registers (they have no
 *  `results` rows and keep their own live math), an already-finalized exam,
 *  an exam with no results, and any exam that still has a provisional
 *  (incomplete or not-yet-approved) result. Irreversible by design. */
export async function finalizeExamination(
  institutionId: string, authUserId: string, userId: string, examinationId: string
): Promise<{ frozen: number }> {
  const db = await getDbClient();
  const out = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ finalized: boolean; is_daily_assessment: boolean; published: boolean }>(
      `select e.finalized_at is not null as finalized, et.is_daily_assessment, e.published_at is not null as published
         from examinations e join exam_types et on et.id = e.exam_type_id where e.id = $1`,
      [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (ex[0].is_daily_assessment) throw new Error("Daily Assessment registers can't be finalized.");
    if (ex[0].finalized) throw new Error("This examination is already finalized.");
    if (!ex[0].published) throw new Error("Publish results before archiving.");
    // One last live recompute so the snapshot reflects current marks/bands.
    await computeResultsScoped(scoped, institutionId, examinationId);
    const { rows: counts } = await scoped.query<{ total: string; provisional: string }>(
      `select count(*)::text as total, count(*) filter (where is_provisional)::text as provisional
         from results where examination_id = $1`,
      [examinationId]
    );
    if (Number(counts[0]?.total ?? 0) === 0) throw new Error("No results to finalize yet.");
    if (Number(counts[0]?.provisional ?? 0) > 0) {
      throw new Error(`${counts[0].provisional} result(s) are still provisional — every subject must be entered before archiving.`);
    }
    const { rows: frozen } = await scoped.query(
      "update results set is_frozen = true, frozen_at = now() where examination_id = $1 and is_frozen = false returning id",
      [examinationId]
    );
    await scoped.query(
      "update examinations set finalized_at = now(), finalized_by = $2, status = 'finalized', updated_at = now() where id = $1",
      [examinationId, userId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "finalize", module: "examination", entityType: "examinations", entityId: examinationId, after: { frozen: frozen.length } });
    return { frozen: frozen.length };
  });
  safeRevalidateTag(resultAnalysisTag(institutionId, examinationId));
  return out;
}

/** §"the admin/principal should publish result of an exam for viewing it
 *  in student/parent portal" — the ONLY thing that gates the student/parent
 *  portal's result views (getStudent360()'s latestResult in
 *  modules/portfolio/service.ts, listStudentResultHistory() below). Staff
 *  views (this examination's own detail page, Consolidated Marks, Report
 *  Cards, Result Analysis) are unaffected — they already show live results
 *  regardless of this flag, same as before this migration existed.
 *
 *  Deliberately NOT the same thing as finalizeExamination(): publishing
 *  touches examinations.published_at only, never results/marks, and can be
 *  toggled back with unpublishExamination() any number of times (e.g. to
 *  pull a result back for correction) — finalize is a one-way freeze of
 *  the computed numbers themselves. An exam can be published while still
 *  provisional (some students' marks not yet entered) — that is an
 *  intentional choice left to the admin/principal, not enforced here.
 *  §"Open > Closed > Published > Archived" — DOES require mark entry be
 *  Closed first (reopenMarkEntry() requires unpublishing first, so the two
 *  checks keep Closed<->Published a clean two-way door). */
export async function publishExamination(
  institutionId: string, authUserId: string, userId: string, examinationId: string
): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ex } = await scoped.query<{ closed: boolean }>(
      `select e.marks_closed_at is not null as closed from examinations e where e.id = $1`,
      [examinationId]
    );
    if (!ex[0]) throw new Error("Examination not found.");
    if (!ex[0].closed) throw new Error("Close mark entry before publishing.");
    await scoped.query(
      "update examinations set published_at = now(), published_by = $2, updated_at = now() where id = $1",
      [examinationId, userId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "publish", module: "examination", entityType: "examinations", entityId: examinationId });
  });
}

/** Reverses publishExamination() — pulls the exam's results back out of the
 *  student/parent portal without touching results/marks at all. */
export async function unpublishExamination(
  institutionId: string, authUserId: string, userId: string, examinationId: string
): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    await scoped.query(
      "update examinations set published_at = null, published_by = null, updated_at = now() where id = $1",
      [examinationId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "unpublish", module: "examination", entityType: "examinations", entityId: examinationId });
  });
}

/** "Result > Consolidated marks / Report Cards" follow-up — one flat row
 *  per (student, exam_subject) covering EVERY subject of the examination,
 *  base on the students actually enrolled in the classes/sections this
 *  examination covers (exam_classes) rather than only students who already
 *  have a mark, so a not-yet-entered subject still shows as a blank cell
 *  instead of silently disappearing. Both the Consolidated Marks grid
 *  (pivots this into a student x subject matrix) and the per-student
 *  Report Card page (filters to one student_id) are built on this same
 *  query — one source of truth for "every mark this exam has", matching
 *  §P.1's "one query, many renderings" philosophy. */
export interface ExaminationMarksMatrixRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null;
  class_name: string | null;
  exam_subject_id: string; subject_name: string; max_marks: string; pass_marks: string;
  marks_obtained: string | null; is_absent: boolean;
  /** §CE breakdown for this cell — empty when CE is off for the exam or the
   *  subject has no CE components. Written mark stays in marks_obtained. */
  ce_components: MatrixCeCell[];
}
export interface MatrixCeCell { id: string; name: string; max_marks: string; marks_obtained: string | null; is_absent: boolean }

/** `classId` (§Page-6 follow-up "Consolidated Marks — select exam, class
 *  from dropdown") narrows to one of the exam's covered classes; omitted or
 *  empty means "every class this exam covers", the original behaviour. */
export async function getExaminationMarksMatrix(
  institutionId: string, authUserId: string, examinationId: string, classId?: string | null
): Promise<ExaminationMarksMatrixRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<Omit<ExaminationMarksMatrixRow, "ce_components">>(
      `select distinct se.student_id, s.full_name as student_name, s.admission_number,
              se.roll_number, s.gender, sec.name as section_name, c.name as class_name,
              es.id as exam_subject_id, sub.name as subject_name,
              ${examSubjectGradeMarkSql("es", "se.class_id", "max_marks")} as max_marks,
              ${examSubjectGradeMarkSql("es", "se.class_id", "pass_marks")} as pass_marks,
              m.marks_obtained, coalesce(m.is_absent, false) as is_absent
         from exam_subjects es
         join examinations e on e.id = es.examination_id
         join subjects sub on sub.id = es.subject_id
         join exam_classes ec on ec.examination_id = es.examination_id
         -- §1.4 roster: exam's own academic year, active enrollment, not withdrawn.
         join student_enrollments se on se.class_id = ec.class_id
              and (ec.section_id is null or se.section_id = ec.section_id) and se.status = 'active'
              and se.academic_year_id = e.academic_year_id
         join students s on s.id = se.student_id and s.status <> 'withdrawn'
         left join sections sec on sec.id = se.section_id
         left join classes c on c.id = se.class_id
         left join marks m on m.exam_subject_id = es.id and m.student_id = se.student_id
        where es.examination_id = $1 and ($2::uuid is null or se.class_id = $2)
          -- migration 0056: only subjects set for this student's grade.
          and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
        order by sub.name`,
      [examinationId, classId || null]
    );
    // §CE: attach each (student, subject) cell's CE breakdown so the
    // existing Consolidated/Report Card renderers show CE alongside the
    // written mark — same matrix, no parallel CE-only query path.
    const ceByCell = await loadCeMatrixCells(scoped, examinationId);
    const withCe = rows.map((r) => ({
      ...r,
      ce_components: ceByCell?.components.get(r.exam_subject_id)?.map((c) => {
        const m = ceByCell.marks.get(`${r.student_id}:${c.id}`);
        return { id: c.id, name: c.name, max_marks: c.max_marks, marks_obtained: m?.marks_obtained ?? null, is_absent: m?.is_absent ?? false };
      }) ?? [],
    }));
    // Roster order within each subject block (stable sort keeps subject
    // grouping, then reorders students inside it) -- §users-roles follow-up.
    return sortRoster(withCe.map((r) => ({ ...r, full_name: r.student_name })))
      .sort((a, b) => a.subject_name.localeCompare(b.subject_name));
  });
}

async function loadCeMatrixCells(scoped: DbClient, examinationId: string): Promise<{
  components: Map<string, Array<{ id: string; name: string; max_marks: string }>>;
  marks: Map<string, { marks_obtained: string | null; is_absent: boolean }>;
} | null> {
  const { rows: ex } = await scoped.query<{ ce_enabled: boolean }>("select ce_enabled from examinations where id = $1", [examinationId]);
  if (!ex[0]?.ce_enabled) return null;
  const { rows: comps } = await scoped.query<{ id: string; exam_subject_id: string; name: string; max_marks: string }>(
    `select c.id, c.exam_subject_id, c.name, c.max_marks from exam_ce_components c
       join exam_subjects es on es.id = c.exam_subject_id
      where es.examination_id = $1 order by c.sort_order, c.name`,
    [examinationId]
  );
  const components = new Map<string, Array<{ id: string; name: string; max_marks: string }>>();
  for (const c of comps) {
    const list = components.get(c.exam_subject_id) ?? [];
    list.push({ id: c.id, name: c.name, max_marks: c.max_marks });
    components.set(c.exam_subject_id, list);
  }
  const { rows: cm } = comps.length > 0
    ? await scoped.query<{ student_id: string; ce_component_id: string; marks_obtained: string | null; is_absent: boolean }>(
        "select student_id, ce_component_id, marks_obtained, is_absent from ce_marks where ce_component_id = any($1::uuid[])",
        [comps.map((c) => c.id)]
      )
    : { rows: [] as Array<{ student_id: string; ce_component_id: string; marks_obtained: string | null; is_absent: boolean }> };
  const marks = new Map(cm.map((m) => [`${m.student_id}:${m.ce_component_id}`, { marks_obtained: m.marks_obtained, is_absent: m.is_absent }]));
  return { components, marks };
}

/** The distinct classes an examination actually covers (§Page-6 follow-up)
 *  — powers the Consolidated Marks page's class dropdown, so it only ever
 *  offers classes this exam is relevant to, not every class in the school. */
export interface ExaminationClassOption { id: string; name: string }
export async function listClassesForExamination(
  institutionId: string, authUserId: string, examinationId: string
): Promise<ExaminationClassOption[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ExaminationClassOption & { stage: string | null }>(
      `select distinct c.id, c.name, c.stage
         from exam_classes ec
         join classes c on c.id = ec.class_id
        where ec.examination_id = $1`,
      [examinationId]
    );
    return sortClasses(rows.map((r) => ({ ...r, class_name: r.name })));
  });
}

/** §1.6: a finalized (frozen) result shows the grade label snapshotted at
 *  finalization, immune to later band renames; a live row shows the band's
 *  current label. Expects `results r` and `left join grade_bands gb`. */
const RESULT_GRADE_LABEL_SQL = "case when r.is_frozen then coalesce(r.grade_label, gb.grade_label) else coalesce(gb.grade_label, r.grade_label) end";

/** §CS.4 + MMP follow-up ("once entered and saved (submitted), dont wait
 *  for locking, directly show in results - verification, editing, locking
 *  can be done later"): every live result row is returned, including
 *  provisional ones (flagged is_provisional so the UI can label them).
 *  Approval/locking and finalizeExamination() remain separate, later
 *  actions — they are never a precondition for a result to be listed. */
/** `allowedClassIds` — §Teacher-access follow-up: the exam detail page's
 *  Results table showed every student's result to any signed-in viewer,
 *  teacher included, with no class scoping at all (the subjects list above
 *  it had the same gap, fixed alongside this). Optional and additive: every
 *  existing caller (report cards, consolidated marks, admin/management
 *  exam detail) omits it and gets the old unfiltered behaviour; the exam
 *  detail page passes the teacher's own `getTeacherClassScope().classIds`
 *  when the viewer isn't settings.manage. Matched via the student's ACTIVE
 *  enrollment in the exam's own academic year — same join shape
 *  `computeResultsScoped()`'s roster query already uses. */
export async function getResults(
  institutionId: string, authUserId: string, examinationId: string, allowedClassIds?: string[] | null
): Promise<ResultRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    // Distinguish "omitted -> no filter" (every existing caller) from "an
    // explicit, possibly EMPTY array -> filter to exactly these classes"
    // (the teacher-scoped caller) -- a teacher with zero current-year
    // assignments must see zero results, not every student, so an empty
    // array must NOT be coerced to null here.
    const classFilter = allowedClassIds === undefined || allowedClassIds === null ? null : allowedClassIds;
    const { rows } = await scoped.query<ResultRow>(
      `select r.student_id, s.full_name as student_name, r.total_marks, r.max_total_marks,
              r.percentage, ${RESULT_GRADE_LABEL_SQL} as grade_label, r.rank,
              r.is_pass, r.failed_subject_count, r.absent_subject_count, r.pass_threshold_pct, r.is_frozen,
              r.is_provisional, r.subjects_entered, r.subjects_expected
         from results r
         join students s on s.id = r.student_id
         join examinations e on e.id = r.examination_id
         left join grade_bands gb on gb.id = r.grade_band_id
        where r.examination_id = $1
          and ($2::uuid[] is null or exists (
                select 1 from student_enrollments se
                 where se.student_id = r.student_id and se.status = 'active'
                   and se.academic_year_id = e.academic_year_id and se.class_id = any($2::uuid[])
              ))
        order by r.percentage desc`,
      [examinationId, classFilter]
    );
    return rows;
  });
}

export interface StudentResultHistoryRow {
  examination_id: string;
  examination_name: string;
  percentage: string;
  grade_label: string | null;
  computed_at: string;
}

/** Every computed result for one student across ALL examinations, newest
 *  first — the parent/student portal "Results" detail view behind
 *  getStudent360()'s latestResult (portfolio/service.ts), which only ever
 *  returns the single most recent one. Same results/examinations/
 *  grade_bands join, just not narrowed to the latest row. */
/** Portal-only (its one and only caller is the parent portal's Results
 *  page) — so the `e.published_at is not null` gate lives directly in this
 *  query rather than behind an optional parameter: every reader of this
 *  function is a portal reader, by construction, unlike getStudent360()
 *  below which is shared with staff-facing pages and needs the flag to be
 *  opt-in per caller. */
export async function listStudentResultHistory(
  institutionId: string, authUserId: string, studentId: string
): Promise<StudentResultHistoryRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<StudentResultHistoryRow>(
      `select e.id as examination_id, e.name as examination_name, r.percentage, ${RESULT_GRADE_LABEL_SQL} as grade_label, r.computed_at
         from results r
         join examinations e on e.id = r.examination_id
         left join grade_bands gb on gb.id = r.grade_band_id
        where r.student_id = $1 and r.is_provisional = false and e.published_at is not null
        order by r.computed_at desc`,
      [studentId]
    );
    return rows;
  });
}

// ---------------------------------------------------------------------------
// §491 Print Center follow-up ("Consolidated Mark Sheet ... cumulative") --
// one row per student, one column per examination held in an academic
// year, so an institution can see a student's trajectory across Term 1 /
// Term 2 / Final etc. at a glance instead of opening each exam's own
// Consolidated Marks separately. Built on the same results/grade_bands
// join as getResults()/listStudentResultHistory() above -- one source of
// truth for "this student's computed outcome for this exam" -- just
// pivoted across examinations instead of across students. A student's
// CURRENT class/division (student_enrollments where status = 'active') is
// used for the class filter and roll-number ordering, same convention as
// getExaminationMarksMatrix() above -- a student who has since moved
// class still shows their historical exam scores, just filtered/sorted by
// where they are today.
// ---------------------------------------------------------------------------
export interface CumulativeExamScore {
  examination_id: string;
  examination_name: string;
  percentage: string | null;
  grade_label: string | null;
}
export interface CumulativeMarksheetRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null; class_name: string | null;
  exams: CumulativeExamScore[];
  /** Simple mean of this student's available per-examination percentages
   *  -- null when the student has no computed result for any examination
   *  in the year yet. Deliberately NOT a re-weighted "grand total" (exams
   *  can have different max marks/subject counts), matching how a plain
   *  cumulative average is described everywhere else the word is used in
   *  this codebase (Daily Assessment's own cumulative_marks_obtained is
   *  the one exception, and that's a same-max-marks running sum, a
   *  different shape of "cumulative" entirely -- see that section's own
   *  doc comment). */
  average_percentage: number | null;
  /** §Cumulative-track follow-up ("instead of result use Grade there") —
   *  the grade the AVERAGE percentage falls into, resolved against the
   *  institution's default grade scale (an average spans many exams, so no
   *  single exam's own scale can own it). Null when there's no average, or
   *  when the institution has no default scale configured (§K — never a
   *  hardcoded cutoff). */
  average_grade_label: string | null;
}
export interface CumulativeMarksheetResult {
  /** Column headers, in chronological order (undated examinations last). */
  examinations: Array<{ id: string; name: string }>;
  rows: CumulativeMarksheetRow[];
}

/** §Cumulative-track follow-up ("cumulative must be separate for academic &
 *  islamic subjects, give a toggle or button to switch").
 *
 *  `results` rows are whole-examination totals across every subject, so a
 *  track-split sheet can't read them — it has to recompute each exam from
 *  the marks of that track's subjects only. That's exactly what
 *  modules/analytics' getTrackWiseSummary() already does for ONE exam, with
 *  the same primitives (loadResultSubjectDefs / loadStudentApplicableSubjects
 *  / computeStudentResult), so a track-filtered cumulative sheet never
 *  disagrees with the Result Analysis track cards. One pass per examination
 *  — a year holds a handful of exams, so the extra queries are acceptable
 *  for a report that is read, not polled.
 *
 *  Only ever called for `education_mode = 'both'` institutions (the toggle
 *  is hidden otherwise); subjects with a null track simply belong to
 *  neither side and drop out of both columns. */
async function getCumulativeMarksheetByTrack(
  scoped: DbClient, institutionId: string, academicYearId: string, classId: string | null,
  track: "academic" | "islamic"
): Promise<CumulativeMarksheetResult> {
  const { rows: instRow } = await scoped.query<{ pass_pct: string }>(
    "select pass_pct from institutions where id = $1", [institutionId]
  );
  const subjectPassPct = Number(instRow[0]?.pass_pct ?? 35);

  const { rows: exams } = await scoped.query<{ id: string; name: string; overall_pass_pct: string | null }>(
    `select e.id, e.name, e.overall_pass_pct
       from examinations e
       join exam_types et on et.id = e.exam_type_id and et.is_daily_assessment = false
      where e.academic_year_id = $1
      order by e.start_date nulls last, e.created_at`,
    [academicYearId]
  );

  const { rows: roster } = await scoped.query<{
    student_id: string; student_name: string; admission_number: string;
    roll_number: number | null; gender: string | null; section_name: string | null; class_name: string | null;
  }>(
    `select s.id as student_id, s.full_name as student_name, s.admission_number,
            se.roll_number, s.gender, sec.name as section_name, c.name as class_name
       from student_enrollments se
       join students s on s.id = se.student_id and s.status <> 'withdrawn'
       left join sections sec on sec.id = se.section_id
       left join classes c on c.id = se.class_id
      where se.academic_year_id = $1 and se.status = 'active'
        and ($2::uuid is null or se.class_id = $2)`,
    [academicYearId, classId || null]
  );
  const byStudentId = new Map<string, CumulativeMarksheetRow>();
  for (const r of roster) {
    byStudentId.set(r.student_id, {
      student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number,
      roll_number: r.roll_number, gender: r.gender, section_name: r.section_name, class_name: r.class_name,
      exams: [], average_percentage: null, average_grade_label: null,
    });
  }

  const examOrder: Array<{ id: string; name: string }> = [];
  for (const exam of exams) {
    const { rows: tracked } = await scoped.query<{ id: string }>(
      `select es.id from exam_subjects es join subjects sub on sub.id = es.subject_id
        where es.examination_id = $1 and sub.track = $2`,
      [exam.id, track]
    );
    if (tracked.length === 0) continue;
    const trackIds = new Set(tracked.map((t) => t.id));

    const { subjects: allDefs } = await loadResultSubjectDefs(scoped, exam.id);
    const trackDefs = allDefs.filter((d) => trackIds.has(d.id));
    if (trackDefs.length === 0) continue;

    const { rows: unitRows } = await scoped.query<{ student_id: string; unit_key: string; marks_obtained: string | null; is_absent: boolean; entry_status: string }>(
      `select student_id, 'm:' || exam_subject_id as unit_key, marks_obtained, is_absent, entry_status
         from marks where exam_subject_id = any($1::uuid[])
       union all
       select student_id, 'ce:' || ce_component_id as unit_key, marks_obtained, is_absent, entry_status
         from ce_marks where ce_component_id = any($2::uuid[])`,
      [trackDefs.map((d) => d.id), trackDefs.flatMap((d) => d.ceComponentIds)]
    );
    const entriesByStudent = new Map<string, Map<string, ResultUnitEntry>>();
    for (const m of unitRows) {
      if (!entriesByStudent.has(m.student_id)) entriesByStudent.set(m.student_id, new Map());
      entriesByStudent.get(m.student_id)!.set(m.unit_key, {
        key: m.unit_key, marksObtained: m.marks_obtained == null ? null : Number(m.marks_obtained),
        isAbsent: m.is_absent, entryStatus: m.entry_status,
      });
    }
    const applicable = await loadStudentApplicableSubjects(scoped, exam.id);
    const bands = await loadGradeBandsForExamination(scoped, exam.id);
    const overallPassPct = exam.overall_pass_pct == null ? DEFAULT_OVERALL_PASS_PCT : Number(exam.overall_pass_pct);

    let anyScore = false;
    for (const [studentId, entries] of entriesByStudent) {
      const row = byStudentId.get(studentId);
      if (!row) continue; // not in the selected class / not currently enrolled
      const mine = applicable.get(studentId);
      const subjects = mine ? trackDefs.filter((d) => mine.has(d.id)) : trackDefs;
      if (subjects.length === 0) continue;
      const r = computeStudentResult({ subjects, entries, subjectPassPct, overallPassPct });
      if (r.subjectsEntered === 0 || r.maxTotal <= 0) continue;
      const band = resolveGradeBand(bands, r.percentage);
      row.exams.push({
        examination_id: exam.id, examination_name: exam.name,
        percentage: String(r.percentage), grade_label: band?.grade_label ?? null,
      });
      anyScore = true;
    }
    if (anyScore) examOrder.push({ id: exam.id, name: exam.name });
  }

  const defaultBands = await loadDefaultGradeBands(scoped);
  const rows: CumulativeMarksheetRow[] = [];
  for (const row of byStudentId.values()) {
    if (row.exams.length === 0) continue;
    const pcts = row.exams.map((e) => Number(e.percentage)).filter((x) => Number.isFinite(x));
    row.average_percentage = pcts.length > 0
      ? Math.round((pcts.reduce((a, b) => a + b, 0) / pcts.length) * 100) / 100
      : null;
    row.average_grade_label = row.average_percentage != null
      ? resolveGradeBand(defaultBands, row.average_percentage)?.grade_label ?? null
      : null;
    rows.push(row);
  }
  return {
    examinations: examOrder,
    rows: sortRoster(rows.map((r) => ({ ...r, full_name: r.student_name }))),
  };
}

/** The bands of an examination's OWN grade scale (grade_scale_id) — empty
 *  when the exam has none configured, which leaves that exam's per-track
 *  grade blank rather than inventing a cutoff (§K). */
async function loadGradeBandsForExamination(scoped: DbClient, examinationId: string): Promise<GradeBandRecord[]> {
  const { rows: ex } = await scoped.query<{ grade_scale_id: string | null }>(
    "select grade_scale_id from examinations where id = $1", [examinationId]
  );
  const scaleId = ex[0]?.grade_scale_id ?? null;
  if (!scaleId) return [];
  const { rows } = await scoped.query<GradeBandRecord>(
    `select id, grade_label, min_percent, max_percent, grade_point, color, description
       from grade_bands where grade_scale_id = $1 order by min_percent desc`,
    [scaleId]
  );
  return rows;
}

/** The institution's default grade scale's bands — the only scale that can
 *  sensibly grade a figure spanning many examinations (each exam's own
 *  grade_scale_id governs only that exam). Empty when none is configured,
 *  which simply leaves the Grade column blank (§K: never a fallback
 *  cutoff invented in code). */
async function loadDefaultGradeBands(scoped: DbClient): Promise<GradeBandRecord[]> {
  const { rows: scale } = await scoped.query<{ id: string }>(
    "select id from grade_scales where is_default = true limit 1"
  );
  if (!scale[0]) return [];
  const { rows } = await scoped.query<GradeBandRecord>(
    `select id, grade_label, min_percent, max_percent, grade_point, color, description
       from grade_bands where grade_scale_id = $1 order by min_percent desc`,
    [scale[0].id]
  );
  return rows;
}

export async function getCumulativeMarksheet(
  institutionId: string, authUserId: string, academicYearId: string, classId?: string | null,
  /** §Cumulative-track follow-up — null/omitted keeps the all-subjects
   *  sheet read straight from `results`; "academic"/"islamic" recomputes
   *  each exam from that track's subjects only (see
   *  getCumulativeMarksheetByTrack). */
  track?: "academic" | "islamic" | null
): Promise<CumulativeMarksheetResult> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    if (track) return getCumulativeMarksheetByTrack(scoped, institutionId, academicYearId, classId || null, track);
    const { rows } = await scoped.query<{
      student_id: string; student_name: string; admission_number: string;
      roll_number: number | null; gender: string | null; section_name: string | null; class_name: string | null;
      examination_id: string; examination_name: string; start_date: string | null;
      percentage: string; grade_label: string | null;
    }>(
      `select r.student_id, s.full_name as student_name, s.admission_number,
              se.roll_number, s.gender, sec.name as section_name, c.name as class_name,
              e.id as examination_id, e.name as examination_name, e.start_date,
              r.percentage, ${RESULT_GRADE_LABEL_SQL} as grade_label
         from results r
         join examinations e on e.id = r.examination_id
         join students s on s.id = r.student_id
         left join grade_bands gb on gb.id = r.grade_band_id
         left join student_enrollments se on se.student_id = r.student_id and se.status = 'active'
         left join sections sec on sec.id = se.section_id
         left join classes c on c.id = se.class_id
        where e.academic_year_id = $1 and ($2::uuid is null or se.class_id = $2) and r.is_provisional = false
        order by e.start_date nulls last, e.created_at`,
      [academicYearId, classId || null]
    );

    const examOrder: Array<{ id: string; name: string }> = [];
    const examSeen = new Set<string>();
    const studentMap = new Map<string, CumulativeMarksheetRow>();

    for (const r of rows) {
      if (!examSeen.has(r.examination_id)) {
        examSeen.add(r.examination_id);
        examOrder.push({ id: r.examination_id, name: r.examination_name });
      }
      let student = studentMap.get(r.student_id);
      if (!student) {
        student = {
          student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number,
          roll_number: r.roll_number, gender: r.gender, section_name: r.section_name, class_name: r.class_name,
          exams: [], average_percentage: null, average_grade_label: null,
        };
        studentMap.set(r.student_id, student);
      }
      student.exams.push({
        examination_id: r.examination_id, examination_name: r.examination_name,
        percentage: r.percentage, grade_label: r.grade_label,
      });
    }

    const defaultBands = await loadDefaultGradeBands(scoped);
    for (const student of studentMap.values()) {
      const pcts = student.exams.map((e) => Number(e.percentage)).filter((n) => Number.isFinite(n));
      student.average_percentage = pcts.length > 0
        ? Math.round((pcts.reduce((a, b) => a + b, 0) / pcts.length) * 100) / 100
        : null;
      student.average_grade_label = student.average_percentage != null
        ? resolveGradeBand(defaultBands, student.average_percentage)?.grade_label ?? null
        : null;
    }

    return {
      examinations: examOrder,
      rows: sortRoster(Array.from(studentMap.values()).map((s) => ({ ...s, full_name: s.student_name }))),
    };
  });
}

// ---------------------------------------------------------------------------
// §Student Profile feature ("Academics" tab / exam-report pie chart) — the
// one per-student-per-SUBJECT marks getter this module was missing;
// getMarksGrid() above is per-subject-all-students, getResults() is
// per-examination-all-students' TOTALS — neither breaks one student's marks
// down by subject, which is exactly what the reference screenshot's pie
// chart needs.
// ---------------------------------------------------------------------------
export interface StudentSubjectMarkRow {
  subject_id: string;
  subject_name: string;
  marks_obtained: string | null; // numeric(6,2) — comes back as a string, same convention as MarkRow.marks_obtained above
  max_marks: string;
  is_absent: boolean;
  // Education Type follow-up (migration 0041) — which curriculum track
  // this subject belongs to; null unless the institution is in 'both'
  // mode. Lets the Student Portfolio's Academics tab split this report
  // into two sections instead of one flat list.
  track: "academic" | "islamic" | null;
}

export interface StudentExamReport {
  examination_id: string;
  examination_name: string;
  subjects: StudentSubjectMarkRow[];
}

/** Defaults to this student's most recent examination with any
 *  approved/locked mark on record (pass an explicit examinationId to look at
 *  a specific one instead — e.g. a dropdown on the Academics tab). Returns
 *  null when the student has no marks anywhere yet, so the caller can show
 *  an empty state instead of a misleading all-zero chart. */
/** Roster rows placing student $2 in exam_subject `es`'s examination scope. */
const STUDENT_EXAM_ROSTER_SQL = `select 1 from student_enrollments se
     join examinations e2 on e2.id = es.examination_id
     join exam_classes ec on ec.examination_id = es.examination_id and ec.class_id = se.class_id
          and (ec.section_id is null or ec.section_id = se.section_id)
    where se.student_id = $2 and se.status = 'active' and se.academic_year_id = e2.academic_year_id`;

export async function getStudentExamReport(
  institutionId: string, authUserId: string, studentId: string, examinationId?: string
): Promise<StudentExamReport | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    let examId = examinationId ?? null;
    if (!examId) {
      const { rows } = await scoped.query<{ id: string }>(
        `select distinct e.id, coalesce(e.start_date, e.created_at::date) as sort_date
           from examinations e
           join exam_subjects es on es.examination_id = e.id
           join marks m on m.exam_subject_id = es.id
          where m.student_id = $1 and m.entry_status in ('approved','locked')
          order by sort_date desc limit 1`,
        [studentId]
      );
      examId = rows[0]?.id ?? null;
    }
    if (!examId) return null;

    const { rows: examRows } = await scoped.query<{ name: string }>(
      "select name from examinations where id = $1", [examId]
    );
    if (examRows.length === 0) return null;

    const { rows: subjectRows } = await scoped.query<StudentSubjectMarkRow>(
      `select sub.id as subject_id, sub.name as subject_name, m.marks_obtained, ${examSubjectStudentMarkSql("es", "$2::uuid", "max_marks")} as max_marks,
              coalesce(m.is_absent, false) as is_absent, sub.track
         from exam_subjects es
         join subjects sub on sub.id = es.subject_id
         left join marks m
           on m.exam_subject_id = es.id and m.student_id = $2 and m.entry_status in ('approved','locked')
        where es.examination_id = $1
          -- migration 0056: only subjects set for this student's grade (a
          -- student with no roster row for this exam keeps the full list).
          and (
            not exists (${STUDENT_EXAM_ROSTER_SQL})
            or exists (${STUDENT_EXAM_ROSTER_SQL} and ${examSubjectAppliesToClassSql("es", "se.class_id")})
          )
        order by sub.name`,
      [examId, studentId]
    );
    return { examination_id: examId, examination_name: examRows[0].name, subjects: subjectRows };
  });
}

// ---------------------------------------------------------------------------
// Portfolio dashboard — "Academic Performance" table (Subject x each of the
// academic year's Terms x Final Grade).
// ---------------------------------------------------------------------------
export interface AcademicPerformanceCell { percent: number; gradeLabel: string | null }
export interface AcademicPerformanceColumn { key: string; label: string }
export interface AcademicPerformanceRow {
  subjectId: string; subjectName: string;
  /** Keyed by column key ("final" for the Final column, else the term id). */
  cells: Record<string, AcademicPerformanceCell | undefined>;
}
export interface StudentAcademicPerformanceByTerm {
  columns: AcademicPerformanceColumn[]; // term columns only, in start_date order
  rows: AcademicPerformanceRow[];
}

/** Portfolio dashboard's "Academic Performance" table: one row per subject,
 *  one column per term in the academic year (reference layout: "Term 1",
 *  "Term 2", "Term 3", "Final Grade"). The app has no existing concept of
 *  "the one exam that represents a term" (an institution can run several
 *  exams with the same term_id, e.g. periodic tests alongside the actual
 *  term exam), so this picks, per term, the LATEST-by-start_date
 *  examination in that term that has at least one of this student's marks
 *  entered — a pragmatic, documented choice, not a fixed workflow concept.
 *  "Final" is this subject's grade resolved from the simple average of
 *  whichever term percentages are actually available (schools' common
 *  "average the terms" convention), using the most recent available term
 *  exam's own grade_scale_id (§K — never a hard-coded scale) to resolve
 *  the band; null when no term has data for that subject yet. */
export async function getStudentAcademicPerformanceByTerm(
  institutionId: string, authUserId: string, studentId: string, academicYearId: string
): Promise<StudentAcademicPerformanceByTerm> {
  const db = await getDbClient();
  // Raw rows only in this scoped block — grade-band lookups below each open
  // their own withInstitutionContext (getGradeBands), and nesting one inside
  // another breaks under the single-connection PGlite test adapter (no
  // nested `begin`), even though it happens to work against a real pg Pool.
  // Same reason getStudent360() calls getStudent()/getCurrentEnrollment()
  // BEFORE opening its own scoped block rather than from inside it.
  const { termRows, examRows, markRows } = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: termRows } = await scoped.query<{ id: string; name: string }>(
      `select id, name from terms where academic_year_id = $1 order by start_date`,
      [academicYearId]
    );
    if (termRows.length === 0) return { termRows, examRows: [], markRows: [] };

    // One representative examination per term — the latest (by start_date)
    // among this academic year's term-linked examinations that has any of
    // this student's marks entered. No entry_status filter — marks are live
    // from the moment they're entered (this file's header comment, "Open >
    // Closed > Published > Archived"); getExaminationMarksMatrix() (the
    // same function the report card/consolidated marks already render
    // from) likewise reads `marks` with no entry_status condition, so this
    // mirrors that rather than the older entry_status in ('approved',
    // 'locked') filter still in getStudentExamReport() above, which
    // predates the live-recompute workflow and would show nothing for
    // today's mark entry.
    const { rows: examRows } = await scoped.query<{ id: string; term_id: string; grade_scale_id: string | null }>(
      `select distinct e.id, e.term_id, e.grade_scale_id, e.start_date
         from examinations e
        where e.academic_year_id = $1 and e.term_id is not null
          and exists (
            select 1 from exam_subjects es join marks m on m.exam_subject_id = es.id
             where es.examination_id = e.id and m.student_id = $2
          )
        order by e.start_date desc nulls last`,
      [academicYearId, studentId]
    );
    const examByTerm = new Map<string, { id: string; grade_scale_id: string | null }>();
    for (const e of examRows) {
      if (!examByTerm.has(e.term_id)) examByTerm.set(e.term_id, { id: e.id, grade_scale_id: e.grade_scale_id });
    }
    const selectedExamIds = [...examByTerm.values()].map((e) => e.id);
    if (selectedExamIds.length === 0) return { termRows, examRows, markRows: [] };

    const { rows: markRows } = await scoped.query<{
      examination_id: string; subject_id: string; subject_name: string;
      marks_obtained: string | null; max_marks: string; is_absent: boolean;
    }>(
      `select es.examination_id, sub.id as subject_id, sub.name as subject_name,
              m.marks_obtained, ${examSubjectStudentMarkSql("es", "$2::uuid", "max_marks")} as max_marks, coalesce(m.is_absent, false) as is_absent
         from exam_subjects es
         join subjects sub on sub.id = es.subject_id
         join marks m on m.exam_subject_id = es.id and m.student_id = $2
        where es.examination_id = any($1)
        order by sub.name`,
      [selectedExamIds, studentId]
    );
    return { termRows, examRows, markRows };
  });

  if (termRows.length === 0) return { columns: [], rows: [] };
  const columns = termRows.map((t) => ({ key: t.id, label: t.name }));
  if (markRows.length === 0) return { columns, rows: [] };

  const examByTerm = new Map<string, { id: string; grade_scale_id: string | null }>();
  for (const e of examRows) {
    if (!examByTerm.has(e.term_id)) examByTerm.set(e.term_id, { id: e.id, grade_scale_id: e.grade_scale_id });
  }

  // Pre-load grade bands for every distinct grade_scale_id actually in
  // play (usually 1-3 scales across the selected term exams) — each its
  // own top-level call, sequenced here rather than nested in the scoped
  // block above.
  const scaleIds = [...new Set([...examByTerm.values()].map((e) => e.grade_scale_id).filter((id): id is string => !!id))];
  const bandsByScale = new Map<string, GradeBandRecord[]>();
  for (const scaleId of scaleIds) {
    bandsByScale.set(scaleId, await getGradeBands(institutionId, authUserId, scaleId));
  }
  const examIdToTermId = new Map<string, string>();
  for (const [termId, e] of examByTerm) examIdToTermId.set(e.id, termId);

  const rowsBySubject = new Map<string, AcademicPerformanceRow>();
  for (const m of markRows) {
      const termId = examIdToTermId.get(m.examination_id);
      if (!termId) continue;
      if (m.is_absent || m.marks_obtained == null) continue; // absent -> no cell, same convention as the report card
      const max = Number(m.max_marks);
      if (max <= 0) continue;
      const percent = (Number(m.marks_obtained) / max) * 100;
      const scaleId = examByTerm.get(termId)?.grade_scale_id ?? null;
      const bands = scaleId ? bandsByScale.get(scaleId) ?? [] : [];
      const gradeLabel = bands.length > 0 ? resolveGradeBand(bands, percent)?.grade_label ?? null : null;

      let row = rowsBySubject.get(m.subject_id);
      if (!row) {
        row = { subjectId: m.subject_id, subjectName: m.subject_name, cells: {} };
        rowsBySubject.set(m.subject_id, row);
      }
      row.cells[termId] = { percent, gradeLabel };
    }

    // "Final" = average of whichever term percentages this subject actually
    // has, graded against the most recent available term's own scale.
    // examRows is already ordered start_date desc, so its first entry is
    // the overall most recent selected term exam.
    const mostRecentTermId = examRows[0]?.term_id ?? null;
    for (const row of rowsBySubject.values()) {
      const available = termRows.map((t) => row.cells[t.id]).filter((c): c is AcademicPerformanceCell => !!c);
      if (available.length === 0) continue;
      const avgPercent = available.reduce((sum, c) => sum + c.percent, 0) / available.length;
      // Most recent term (by the already-desc-ordered examRows) that has a
      // cell for this subject, so "Final" grades against a scale the
      // subject actually used.
      const latestTermWithData = examRows.find((e) => row.cells[e.term_id])?.term_id ?? mostRecentTermId;
      const scaleId = latestTermWithData ? examByTerm.get(latestTermWithData)?.grade_scale_id ?? null : null;
      const bands = scaleId ? bandsByScale.get(scaleId) ?? [] : [];
      const gradeLabel = bands.length > 0 ? resolveGradeBand(bands, avgPercent)?.grade_label ?? null : null;
      row.cells.final = { percent: avgPercent, gradeLabel };
    }

  return {
    columns,
    rows: [...rowsBySubject.values()].sort((a, b) => a.subjectName.localeCompare(b.subjectName)),
  };
}

// ---------------------------------------------------------------------------
// Home page widgets ("Institution-wide Pass rate trend (across exams in %)"
// and "Marks entry status of recent exam")
// ---------------------------------------------------------------------------
export interface RecentExaminationSummary { id: string; name: string }

/** The examination most likely to be "the recent exam" a Home page widget
 *  means — same "most recently created" ordering listExaminations() already
 *  uses, just narrowed to one row. */
export async function getMostRecentExamination(institutionId: string, authUserId: string): Promise<RecentExaminationSummary | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<RecentExaminationSummary>(
      `select id, name from examinations order by created_at desc limit 1`
    );
    return rows[0] ?? null;
  });
}

export interface PassRateTrendPoint { examinationId: string; examinationName: string; percentage: number }

/** "Institution-wide Pass rate trend (across exams in %)" — share of each
 *  examination's students whose STORED overall result is a pass
 *  (results.is_pass, written only by computeResults() via
 *  computeStudentResult()). EXAMINATION_SPEC §1.5: this used to re-derive
 *  "passed" independently (every approved mark >= pass_marks, ignoring the
 *  overall-percentage threshold and absence), so the Home chart could
 *  disagree with Result Analysis / report cards; it now reads the same
 *  stored value getInstitutionPassRateTrendByStage() already used. Only
 *  examinations with at least one computed result are included. Ordered
 *  oldest-to-newest, most recent `limit` examinations. */
export async function getInstitutionPassRateTrend(institutionId: string, authUserId: string, limit = 5): Promise<PassRateTrendPoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; name: string; total: string; passed: string }>(
      `select e.id, e.name,
              count(distinct r.student_id) as total,
              count(distinct r.student_id) filter (where r.is_pass) as passed
         from examinations e
         join results r on r.examination_id = e.id
        group by e.id, e.name, e.start_date, e.created_at
       having count(distinct r.student_id) > 0
        order by coalesce(e.start_date, e.created_at::date) desc, e.created_at desc
        limit $1`,
      [limit]
    );
    return rows
      .map((r) => ({
        examinationId: r.id, examinationName: r.name,
        percentage: Number(r.total) > 0 ? Math.round((Number(r.passed) / Number(r.total)) * 10000) / 100 : 0,
      }))
      .reverse();
  });
}

export interface PassRateTrendByStagePoint {
  examinationId: string; examinationName: string; stage: string; percentage: number; totalStudents: number;
}

/** §Dashboard follow-up ("do the same of attendance trend for [pass rate]
 * as well — Y axis 0-100%, X-axis each exams — different section different
 * colour"): the same institution-wide pass-rate trend as
 * getInstitutionPassRateTrend() above, broken out per school STAGE
 * (classes.stage) instead of collapsed into one bar per exam — same
 * "one line per stage" shape as getInstitutionAttendanceTrendByStage() in
 * modules/attendance/service.ts, just X-axis = exam name instead of date.
 * A student's stage is resolved via their ACTIVE enrollment for the exam's
 * own academic year (matches getResultsByStage()'s convention in
 * modules/analytics/service.ts, so a student promoted since the exam still
 * counts under the stage they actually sat it in); classes with no stage
 * set are grouped under 'Unspecified' rather than dropped. Only
 * examinations that already have at least one computed result are
 * included, same as the non-stage version. */
export async function getInstitutionPassRateTrendByStage(institutionId: string, authUserId: string, limit = 5): Promise<PassRateTrendByStagePoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: exams } = await scoped.query<{ id: string; name: string }>(
      `select e.id, e.name
         from examinations e
         join results r on r.examination_id = e.id
        group by e.id, e.name, e.start_date, e.created_at
       having count(distinct r.student_id) > 0
        order by coalesce(e.start_date, e.created_at::date) desc, e.created_at desc
        limit $1`,
      [limit]
    );
    if (exams.length === 0) return [];
    const examIds = exams.map((e) => e.id);

    const { rows } = await scoped.query<{ examination_id: string; stage: string; total: string; passed: string }>(
      `select r.examination_id, coalesce(c.stage, 'Unspecified') as stage,
              count(r.id) as total, count(*) filter (where r.is_pass) as passed
         from results r
         join examinations e2 on e2.id = r.examination_id
         join student_enrollments se on se.student_id = r.student_id and se.academic_year_id = e2.academic_year_id and se.status = 'active'
         join classes c on c.id = se.class_id
        where r.examination_id = any($1::uuid[])
        group by r.examination_id, coalesce(c.stage, 'Unspecified')`,
      [examIds]
    );

    const nameById = new Map(exams.map((e) => [e.id, e.name]));
    // Oldest-to-newest (left-to-right on a trend chart), matching
    // getInstitutionPassRateTrend()'s own .reverse() of its DESC query.
    const orderedIds = [...examIds].reverse();
    return orderedIds.flatMap((examId) =>
      rows
        .filter((r) => r.examination_id === examId)
        .map((r) => {
          const total = Number(r.total);
          const passed = Number(r.passed);
          return {
            examinationId: examId,
            examinationName: nameById.get(examId)!,
            stage: r.stage,
            percentage: total > 0 ? Math.round((passed / total) * 10000) / 100 : 0,
            totalStudents: total,
          };
        })
    );
  });
}

// ---------------------------------------------------------------------------
// Daily Assessment (§Daily Assessment — a new Exam Type, migration 0048)
//
// The monthly "register" is just an `examinations` row whose exam_type is
// flagged is_daily_assessment (see createExamination()'s special case
// above) — every function below operates within one such examination_id.
// Each row of `daily_assessments` is one (date, class, subject) session;
// `daily_assessment_marks` holds the per-student marks for that session.
// Nothing here is cached/materialized: the consolidated result, student
// history, and analysis functions all read live off these two tables, so
// "automatically update... as marks are entered" is just what a fresh
// query returns on the next page load, not a separate recompute step.
// ---------------------------------------------------------------------------

export interface DailyAssessmentRow {
  id: string; examination_id: string; class_id: string; class_name: string;
  subject_id: string; subject_name: string; assessment_date: string;
  portion: string; max_marks: string; status: string;
}

const createDailyAssessmentSchema = z.object({
  examinationId: z.string().uuid(),
  classId: z.string().uuid(),
  subjectId: z.string().uuid(),
  assessmentDate: z.string().min(1),
  portion: z.string().min(1).max(500),
  maxMarks: z.number().positive().default(20),
});

/** Creates one day's assessment session for a class/subject — "Date,
 *  Class, Subject, Portion, Maximum Mark" from the spec, plus Status
 *  (always 'pending' at creation; enterDailyAssessmentMarks() flips it).
 *  No uniqueness constraint on (class, subject, date): the spec explicitly
 *  calls for "the same subject can be assessed on consecutive days" — nor
 *  does this block a SECOND session for the same subject on the SAME day
 *  (e.g. a make-up session), since nothing in the request forbids that
 *  either. */
export async function createDailyAssessment(
  institutionId: string, authUserId: string, userId: string, input: z.infer<typeof createDailyAssessmentSchema>,
  scopedClient?: DbClient // §Q.1 — lets getOrCreateDailyAssessmentSession() (the "Daily Assessment
                           // Marks" bulk import entity type, modules/bulk/service.ts) commit a whole
                           // batch's session-creates + mark-upserts inside one transaction.
): Promise<DailyAssessmentRow> {
  const data = createDailyAssessmentSchema.parse(input);
  const run = async (scoped: DbClient) => {
    const { rows } = await scoped.query<{ id: string; examination_id: string; class_id: string; subject_id: string; assessment_date: string; portion: string; max_marks: string; status: string }>(
      `insert into daily_assessments (institution_id, examination_id, class_id, subject_id, assessment_date, portion, max_marks, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning id, examination_id, class_id, subject_id, assessment_date::text, portion, max_marks, status`,
      [institutionId, data.examinationId, data.classId, data.subjectId, data.assessmentDate, data.portion, data.maxMarks, userId]
    );
    const { rows: names } = await scoped.query<{ class_name: string; subject_name: string }>(
      `select (select name from classes where id = $1) as class_name, (select name from subjects where id = $2) as subject_name`,
      [data.classId, data.subjectId]
    );
    await recordAudit(scoped, { institutionId, userId, action: "create", module: "examination", entityType: "daily_assessments", entityId: rows[0].id, after: rows[0] });
    return { ...rows[0], class_name: names[0]?.class_name ?? "—", subject_name: names[0]?.subject_name ?? "—" };
  };
  if (scopedClient) return run(scopedClient);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, run);
}

const updateDailyAssessmentSchema = z.object({
  classId: z.string().uuid().optional(),
  subjectId: z.string().uuid().optional(),
  assessmentDate: z.string().min(1).optional(),
  portion: z.string().min(1).max(500).optional(),
  maxMarks: z.number().positive().optional(),
});

/** §505 "entered daily assessment should be editable and removable" — same
 *  inline-edit shape as updateExamination()/ExaminationsTable above, and
 *  intentionally unrestricted by status: a typo in the portion text (or the
 *  wrong max mark) is just as likely to be noticed AFTER marks have already
 *  been entered for the day as before, and nothing about correcting those
 *  fields invalidates marks already saved against this row (they're keyed
 *  on daily_assessment_id, not on the values being corrected). */
export async function updateDailyAssessment(
  institutionId: string, authUserId: string, userId: string, dailyAssessmentId: string, input: z.infer<typeof updateDailyAssessmentSchema>
): Promise<DailyAssessmentRow> {
  const data = updateDailyAssessmentSchema.parse(input);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: before } = await scoped.query<{ id: string; class_id: string; subject_id: string; assessment_date: string; portion: string; max_marks: string }>(
      "select id, class_id, subject_id, assessment_date::text, portion, max_marks from daily_assessments where id = $1", [dailyAssessmentId]
    );
    if (!before[0]) throw new Error("Daily assessment entry not found.");
    const { rows } = await scoped.query<{ id: string; examination_id: string; class_id: string; subject_id: string; assessment_date: string; portion: string; max_marks: string; status: string }>(
      `update daily_assessments set
         class_id = coalesce($1, class_id),
         subject_id = coalesce($2, subject_id),
         assessment_date = coalesce($3, assessment_date),
         portion = coalesce($4, portion),
         max_marks = coalesce($5, max_marks),
         updated_at = now()
       where id = $6
       returning id, examination_id, class_id, subject_id, assessment_date::text, portion, max_marks, status`,
      [data.classId ?? null, data.subjectId ?? null, data.assessmentDate ?? null, data.portion ?? null, data.maxMarks ?? null, dailyAssessmentId]
    );
    const { rows: names } = await scoped.query<{ class_name: string; subject_name: string }>(
      `select (select name from classes where id = $1) as class_name, (select name from subjects where id = $2) as subject_name`,
      [rows[0].class_id, rows[0].subject_id]
    );
    await recordAudit(scoped, { institutionId, userId, action: "update", module: "examination", entityType: "daily_assessments", entityId: dailyAssessmentId, before: before[0], after: rows[0] });
    return { ...rows[0], class_name: names[0]?.class_name ?? "—", subject_name: names[0]?.subject_name ?? "—" };
  });
}

/** §505 "removable" — a plain delete; ON DELETE CASCADE (migration 0048)
 *  takes any daily_assessment_marks already saved under it with it. Unlike
 *  deleteExamination() (which refuses once real marks exist, because a
 *  whole exam register represents a lot of entered work), one daily
 *  session's marks are cheap to re-enter if this was truly a mistake, and
 *  the explicit ask here is specifically to fix bad rows — including ones
 *  that already have marks against them — not to protect them from that. */
export async function deleteDailyAssessment(institutionId: string, authUserId: string, userId: string, dailyAssessmentId: string): Promise<void> {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query("delete from daily_assessments where id = $1 returning id", [dailyAssessmentId]);
    if (rows.length === 0) throw new Error("Daily assessment entry not found.");
    await recordAudit(scoped, { institutionId, userId, action: "delete", module: "examination", entityType: "daily_assessments", entityId: dailyAssessmentId });
  });
}

export async function listDailyAssessments(
  institutionId: string, authUserId: string, examinationId: string, classId?: string
): Promise<DailyAssessmentRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<DailyAssessmentRow>(
      `select da.id, da.examination_id, da.class_id, c.name as class_name, da.subject_id, sub.name as subject_name,
              da.assessment_date::text, da.portion, da.max_marks, da.status
         from daily_assessments da
         join classes c on c.id = da.class_id
         join subjects sub on sub.id = da.subject_id
        where da.examination_id = $1 ${classId ? "and da.class_id = $2" : ""}
        order by da.assessment_date desc, c.name, sub.name`,
      classId ? [examinationId, classId] : [examinationId]
    );
    return rows;
  });
}

export async function getDailyAssessment(institutionId: string, authUserId: string, id: string): Promise<DailyAssessmentRow | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<DailyAssessmentRow>(
      `select da.id, da.examination_id, da.class_id, c.name as class_name, da.subject_id, sub.name as subject_name,
              da.assessment_date::text, da.portion, da.max_marks, da.status
         from daily_assessments da
         join classes c on c.id = da.class_id
         join subjects sub on sub.id = da.subject_id
        where da.id = $1`,
      [id]
    );
    return rows[0] ?? null;
  });
}

export interface DailyAssessmentMarkRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null;
  mark_id: string | null; marks_obtained: string | null; is_absent: boolean;
}

/** Roster for one daily assessment session = every actively-enrolled
 *  student in its class, left-joined with any mark already saved for this
 *  session — same shape as the standard exam module's getMarksGrid(). */
export async function getDailyAssessmentMarksGrid(institutionId: string, authUserId: string, dailyAssessmentId: string): Promise<DailyAssessmentMarkRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<DailyAssessmentMarkRow>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number,
              se.roll_number, s.gender, sec.name as section_name,
              dam.id as mark_id, dam.marks_obtained, coalesce(dam.is_absent, false) as is_absent
         from daily_assessments da
         join student_enrollments se on se.class_id = da.class_id and se.status = 'active'
         join students s on s.id = se.student_id
         left join sections sec on sec.id = se.section_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id and dam.student_id = s.id
        where da.id = $1`,
      [dailyAssessmentId]
    );
    return sortRoster(rows.map((r) => ({ ...r, full_name: r.student_name })));
  });
}

const dailyMarkEntrySchema = z.array(
  z.object({
    studentId: z.string().uuid(),
    marksObtained: z.number().nullable(),
    isAbsent: z.boolean().default(false),
  })
);

/** §506 follow-up ("Daily assessment marks shall be entered late also by
 *  choosing date — should be accepted"): this used to throw for any
 *  assessment_date other than current_date, a firm same-day rule from the
 *  original spec. That's been dropped — marks for any Daily Assessment
 *  session, however long ago it was conducted, can now be entered or
 *  re-entered at any time, the same as every other exam type's mark entry
 *  already works. Single-student upsert factored out as
 *  upsertDailyAssessmentMark() below so the bulk import entity type
 *  (§504, modules/bulk/service.ts) can save one row at a time against the
 *  same transaction confirmImport() is already running, without going
 *  through this array-shaped, one-dailyAssessmentId-at-a-time function. */
export async function enterDailyAssessmentMarks(
  institutionId: string, authUserId: string, userId: string, dailyAssessmentId: string, entries: z.infer<typeof dailyMarkEntrySchema>
): Promise<{ updated: number }> {
  const data = dailyMarkEntrySchema.parse(entries);
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: daRows } = await scoped.query("select id from daily_assessments where id = $1", [dailyAssessmentId]);
    if (!daRows[0]) throw new Error("Daily assessment entry not found.");

    for (const e of data) {
      await upsertDailyAssessmentMark(institutionId, userId, dailyAssessmentId, e.studentId, e.isAbsent ? null : e.marksObtained, e.isAbsent, scoped);
    }
    await recordAudit(scoped, { institutionId, userId, action: "enter_marks", module: "examination", entityType: "daily_assessments", entityId: dailyAssessmentId, after: { count: data.length } });
    return { updated: data.length };
  });
}

export async function upsertDailyAssessmentMark(
  institutionId: string, userId: string, dailyAssessmentId: string, studentId: string,
  marksObtained: number | null, isAbsent: boolean, scoped: DbClient
): Promise<void> {
  await scoped.query(
    `insert into daily_assessment_marks (institution_id, daily_assessment_id, student_id, marks_obtained, is_absent, entered_by)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (institution_id, daily_assessment_id, student_id)
     do update set marks_obtained = excluded.marks_obtained, is_absent = excluded.is_absent,
                    entered_by = excluded.entered_by, updated_at = now()`,
    [institutionId, dailyAssessmentId, studentId, isAbsent ? null : marksObtained, isAbsent, userId]
  );
  await scoped.query("update daily_assessments set status = 'completed', updated_at = now() where id = $1", [dailyAssessmentId]);
}

/** §504 "Add mark entry in bulk import/export" for Daily Assessment —
 *  resolves (and creates if needed) the specific session a bulk-imported
 *  mark row belongs to, so the file doesn't have to reference an
 *  examination_id the importer would have no way to know. Finds-or-creates
 *  the monthly register for the ROW'S OWN date (via createExamination's
 *  forDate override above, not current_date) under the institution's one
 *  Daily Assessment exam type, then finds-or-creates the (class, subject,
 *  date) session itself — reusing the earliest-created match if one
 *  already exists (e.g. a prior row in the same file, or a session an
 *  admin already added by hand) rather than creating a duplicate, same
 *  "reuse rather than duplicate" intent as the monthly register lookup
 *  itself. Portion/maxMarks from the row are used only when a NEW session
 *  is created; an existing session's own values are left alone. */
export async function getOrCreateDailyAssessmentSession(
  institutionId: string, authUserId: string, userId: string,
  input: { examTypeId: string; academicYearId: string; classId: string; subjectId: string; assessmentDate: string; portion: string; maxMarks: number },
  scoped: DbClient
): Promise<string> {
  const register = await createExamination(institutionId, authUserId, userId, {
    examTypeId: input.examTypeId, academicYearId: input.academicYearId, name: "Daily Assessment", forDate: input.assessmentDate,
  }, scoped);

  const { rows: existing } = await scoped.query<{ id: string }>(
    `select id from daily_assessments
      where examination_id = $1 and class_id = $2 and subject_id = $3 and assessment_date = $4
      order by created_at asc limit 1`,
    [register.id, input.classId, input.subjectId, input.assessmentDate]
  );
  if (existing[0]) return existing[0].id;

  const created = await createDailyAssessment(institutionId, authUserId, userId, {
    examinationId: register.id, classId: input.classId, subjectId: input.subjectId,
    assessmentDate: input.assessmentDate, portion: input.portion, maxMarks: input.maxMarks,
  }, scoped);
  return created.id;
}

export interface DailySeriesColumn {
  /** 1-based, counted from the class's very first daily assessment. */
  series_no: number; id: string; assessment_date: string; subject_name: string; max_marks: string;
}
export interface DailySeriesStudent {
  student_id: string; student_name: string; admission_number: string; roll_number: number | null;
  /** keyed by daily_assessments.id: a number, "AB" (absent) or absent from the map (no mark). */
  cells: Record<string, number | "AB">;
  total: number; max_total: number;
}

/** The "Roll / Name / SERIES 1..N / TOTAL" grid: one column per assessment
 *  session of the class (optionally one subject), numbered 1.. from the
 *  class's FIRST daily assessment ever (so September can start at Series 21),
 *  showing only the sessions of this month's register. Absent = "AB", and is
 *  excluded from the total, as in the consolidated result. Read-time only. */
export async function getDailyAssessmentSeriesGrid(
  institutionId: string, authUserId: string, examinationId: string, classId: string, subjectId?: string
): Promise<{ columns: DailySeriesColumn[]; students: DailySeriesStudent[] }> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const subjectFilter = subjectId ? "and da.subject_id = $2" : "";
    const params = subjectId ? [classId, subjectId] : [classId];
    const { rows: all } = await scoped.query<{ id: string; examination_id: string; assessment_date: string; subject_name: string; max_marks: string }>(
      `select da.id, da.examination_id, da.assessment_date::text, sub.name as subject_name, da.max_marks::text
         from daily_assessments da
         join subjects sub on sub.id = da.subject_id
        where da.class_id = $1 ${subjectFilter}
        order by da.assessment_date asc, da.created_at asc`,
      params
    );
    const columns: DailySeriesColumn[] = all
      .map((r, i) => ({ series_no: i + 1, id: r.id, assessment_date: r.assessment_date, subject_name: r.subject_name, max_marks: r.max_marks, examination_id: r.examination_id }))
      .filter((c) => c.examination_id === examinationId)
      .map(({ examination_id: _e, ...c }) => c);
    if (columns.length === 0) return { columns, students: [] };

    const ids = columns.map((c) => c.id);
    const maxById = new Map(columns.map((c) => [c.id, Number(c.max_marks)]));
    const { rows: roster } = await scoped.query<{ student_id: string; student_name: string; admission_number: string; roll_number: number | null; gender: string | null; section_name: string | null }>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender, sec.name as section_name
         from student_enrollments se
         join students s on s.id = se.student_id
         left join sections sec on sec.id = se.section_id
        where se.class_id = $1 and se.status = 'active'`,
      [classId]
    );
    const { rows: marks } = await scoped.query<{ daily_assessment_id: string; student_id: string; marks_obtained: string | null; is_absent: boolean }>(
      "select daily_assessment_id, student_id, marks_obtained::text, is_absent from daily_assessment_marks where daily_assessment_id = any($1::uuid[])",
      [ids]
    );
    const byStudent = new Map<string, Record<string, number | "AB">>();
    const totals = new Map<string, { t: number; m: number }>();
    for (const m of marks) {
      const cells = byStudent.get(m.student_id) ?? {};
      const tot = totals.get(m.student_id) ?? { t: 0, m: 0 };
      if (m.is_absent) cells[m.daily_assessment_id] = "AB";
      else if (m.marks_obtained !== null) {
        cells[m.daily_assessment_id] = Number(m.marks_obtained);
        tot.t += Number(m.marks_obtained);
        tot.m += maxById.get(m.daily_assessment_id) ?? 0;
      }
      byStudent.set(m.student_id, cells);
      totals.set(m.student_id, tot);
    }
    const students = sortRoster(roster.map((r) => ({ ...r, full_name: r.student_name }))).map((r): DailySeriesStudent => ({
      student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number, roll_number: r.roll_number,
      cells: byStudent.get(r.student_id) ?? {}, total: totals.get(r.student_id)?.t ?? 0, max_total: totals.get(r.student_id)?.m ?? 0,
    }));
    return { columns, students };
  });
}

export interface DailyConsolidatedRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null;
  latest_marks_obtained: string | null; latest_max_marks: string | null; latest_assessment_date: string | null;
  cumulative_marks_obtained: string; cumulative_max_marks: string;
  grade_label: string | null; grade_color: string | null;
}

/** "As each day's marks are entered, automatically update the monthly
 *  consolidated class-wise result" — student name, latest day's mark
 *  ("19/20"), cumulative mark across every completed session this month
 *  ("183/200"), and the grade the cumulative percentage falls into under
 *  the register's own grade scale (falls back to the institution default,
 *  same resolution createExamination()/getStudentExamReport() already
 *  use). Computed fresh on every call — no stored/stale column. */
export async function getDailyAssessmentConsolidatedResult(
  institutionId: string, authUserId: string, examinationId: string, classId: string, subjectId?: string
): Promise<DailyConsolidatedRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: examRows } = await scoped.query<{ grade_scale_id: string | null }>(
      "select grade_scale_id from examinations where id = $1", [examinationId]
    );
    let gradeScaleId = examRows[0]?.grade_scale_id ?? null;
    if (!gradeScaleId) {
      const { rows: def } = await scoped.query<{ id: string }>("select id from grade_scales where is_default = true limit 1");
      gradeScaleId = def[0]?.id ?? null;
    }

    const subjectFilter = subjectId ? "and da.subject_id = $3" : "";
    const params = subjectId ? [examinationId, classId, subjectId] : [examinationId, classId];

    const { rows: rawTotals } = await scoped.query<{ student_id: string; student_name: string; admission_number: string; roll_number: number | null; gender: string | null; section_name: string | null; cumulative_marks_obtained: string; cumulative_max_marks: string }>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender, sec.name as section_name,
              coalesce(sum(dam.marks_obtained) filter (where dam.id is not null and not dam.is_absent), 0)::text as cumulative_marks_obtained,
              coalesce(sum(da.max_marks) filter (where dam.id is not null and not dam.is_absent), 0)::text as cumulative_max_marks
         from daily_assessments da
         join student_enrollments se on se.class_id = da.class_id and se.status = 'active'
         join students s on s.id = se.student_id
         left join sections sec on sec.id = se.section_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id and dam.student_id = s.id
        where da.examination_id = $1 and da.class_id = $2 and da.status = 'completed' ${subjectFilter}
        group by s.id, s.full_name, s.admission_number, se.roll_number, s.gender, sec.name`,
      params
    );
    const totals = sortRoster(rawTotals.map((r) => ({ ...r, full_name: r.student_name })));

    const { rows: latest } = await scoped.query<{ student_id: string; marks_obtained: string | null; max_marks: string; assessment_date: string }>(
      `select distinct on (s.id) s.id as student_id, dam.marks_obtained, da.max_marks, da.assessment_date::text
         from daily_assessments da
         join student_enrollments se on se.class_id = da.class_id and se.status = 'active'
         join students s on s.id = se.student_id
         join daily_assessment_marks dam on dam.daily_assessment_id = da.id and dam.student_id = s.id
        where da.examination_id = $1 and da.class_id = $2 and da.status = 'completed' ${subjectFilter}
        order by s.id, da.assessment_date desc, da.created_at desc`,
      params
    );
    const latestByStudent = new Map(latest.map((r) => [r.student_id, r]));

    const out: DailyConsolidatedRow[] = [];
    for (const r of totals) {
      const maxTotal = Number(r.cumulative_max_marks);
      const pct = maxTotal > 0 ? (Number(r.cumulative_marks_obtained) / maxTotal) * 100 : 0;
      const grade = maxTotal > 0 ? await lookupGrade(scoped, gradeScaleId, pct) : null;
      const l = latestByStudent.get(r.student_id);
      out.push({
        student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number,
        roll_number: r.roll_number, gender: r.gender, section_name: r.section_name,
        latest_marks_obtained: l?.marks_obtained ?? null, latest_max_marks: l?.max_marks ?? null, latest_assessment_date: l?.assessment_date ?? null,
        cumulative_marks_obtained: r.cumulative_marks_obtained, cumulative_max_marks: r.cumulative_max_marks,
        grade_label: grade?.label ?? null, grade_color: grade?.color ?? null,
      });
    }
    return out;
  });
}

/** §"how we will publish daily assessment result" — the student/parent
 *  portal's own view of a Daily Assessment register, one row per PUBLISHED
 *  register the student's class has data in (a register with no published_at
 *  is simply absent here, same gate as every other exam type's portal view).
 *  Deliberately reuses getDailyAssessmentConsolidatedResult()'s whole-class
 *  query rather than adding a student_id filter to its SQL — it's one row
 *  per student already and this is called for a single student's own Exams
 *  page, not a hot path, so the simplicity of "compute the class, keep my
 *  row" outweighs the extra (unused) rows fetched per call. */
export interface StudentDailyAssessmentResult extends DailyConsolidatedRow {
  examination_id: string;
  examination_name: string;
}
export async function getPublishedDailyAssessmentResultsForStudent(
  institutionId: string, authUserId: string, studentId: string, classId: string
): Promise<StudentDailyAssessmentResult[]> {
  const db = await getDbClient();
  const registers = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; name: string }>(
      `select e.id, e.name from examinations e join exam_types et on et.id = e.exam_type_id
        where et.is_daily_assessment and e.published_at is not null
        order by e.start_date desc nulls last, e.created_at desc`
    );
    return rows;
  });
  const out: StudentDailyAssessmentResult[] = [];
  for (const reg of registers) {
    const rows = await getDailyAssessmentConsolidatedResult(institutionId, authUserId, reg.id, classId);
    const mine = rows.find((r) => r.student_id === studentId);
    if (mine) out.push({ ...mine, examination_id: reg.id, examination_name: reg.name });
  }
  return out;
}

export interface StudentDailyAssessmentRow {
  assessment_date: string; subject_name: string; portion: string;
  marks_obtained: string | null; max_marks: string; is_absent: boolean;
}

/** Student Profile "daily performance" — Date, Subject, Portion, Marks for
 *  every completed session this student has a mark row for, across every
 *  Daily Assessment register (not just the current month), most recent
 *  first. */
export async function getStudentDailyAssessmentHistory(institutionId: string, authUserId: string, studentId: string): Promise<StudentDailyAssessmentRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<StudentDailyAssessmentRow>(
      `select da.assessment_date::text, sub.name as subject_name, da.portion, dam.marks_obtained, da.max_marks, dam.is_absent
         from daily_assessment_marks dam
         join daily_assessments da on da.id = dam.daily_assessment_id
         join subjects sub on sub.id = da.subject_id
        where dam.student_id = $1
        order by da.assessment_date desc, da.created_at desc`,
      [studentId]
    );
    return rows;
  });
}

export interface DailyAssessmentSubjectAnalysisRow {
  subject_id: string; subject_name: string; sessions_conducted: number; portions: string[]; avg_percent: number;
}

/** Monthly subject-wise analysis — how many sessions this register ran for
 *  each subject, which portions were covered (verbatim, in the order
 *  conducted), and the class average percentage across all of them. */
export async function getDailyAssessmentSubjectAnalysis(
  institutionId: string, authUserId: string, examinationId: string, classId?: string
): Promise<DailyAssessmentSubjectAnalysisRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ subject_id: string; subject_name: string; sessions_conducted: string; portions: string[]; avg_percent: string | null }>(
      `select sub.id as subject_id, sub.name as subject_name,
              count(distinct da.id)::text as sessions_conducted,
              array_agg(distinct da.portion order by da.portion) filter (where da.portion is not null) as portions,
              avg(case when dam.id is not null and not dam.is_absent and da.max_marks > 0 then dam.marks_obtained / da.max_marks * 100 end) as avg_percent
         from daily_assessments da
         join subjects sub on sub.id = da.subject_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id
        where da.examination_id = $1 and da.status = 'completed' ${classId ? "and da.class_id = $2" : ""}
        group by sub.id, sub.name
        order by sub.name`,
      classId ? [examinationId, classId] : [examinationId]
    );
    return rows.map((r) => ({
      subject_id: r.subject_id, subject_name: r.subject_name,
      sessions_conducted: Number(r.sessions_conducted), portions: r.portions ?? [],
      avg_percent: r.avg_percent !== null ? Math.round(Number(r.avg_percent) * 10) / 10 : 0,
    }));
  });
}

export interface DailyAssessmentClassAnalysisRow {
  class_id: string; class_name: string; sessions_conducted: number; avg_percent: number;
}

/** Monthly class-wise analysis — sessions conducted and average
 *  performance for every class this register has entries for. */
export async function getDailyAssessmentClassAnalysis(institutionId: string, authUserId: string, examinationId: string): Promise<DailyAssessmentClassAnalysisRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ class_id: string; class_name: string; stage: string | null; sessions_conducted: string; avg_percent: string | null }>(
      `select c.id as class_id, c.name as class_name, c.stage,
              count(distinct da.id)::text as sessions_conducted,
              avg(case when dam.id is not null and not dam.is_absent and da.max_marks > 0 then dam.marks_obtained / da.max_marks * 100 end) as avg_percent
         from daily_assessments da
         join classes c on c.id = da.class_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id
        where da.examination_id = $1 and da.status = 'completed'
        group by c.id, c.name, c.stage`,
      [examinationId]
    );
    return sortClasses(rows).map((r) => ({
      class_id: r.class_id, class_name: r.class_name, sessions_conducted: Number(r.sessions_conducted),
      avg_percent: r.avg_percent !== null ? Math.round(Number(r.avg_percent) * 10) / 10 : 0,
    }));
  });
}

export interface DailyAssessmentStudentAnalysisRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; section_name: string | null;
  sessions_taken: number; cumulative_marks_obtained: string; cumulative_max_marks: string; avg_percent: number;
}

/** Monthly student-wise analysis for one class — every session taken,
 *  cumulative marks, and average percentage across all subjects (not
 *  filtered to one), for whichever class is selected. */
export async function getDailyAssessmentStudentAnalysis(
  institutionId: string, authUserId: string, examinationId: string, classId: string
): Promise<DailyAssessmentStudentAnalysisRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: rawRows } = await scoped.query<{ student_id: string; student_name: string; admission_number: string; roll_number: number | null; gender: string | null; section_name: string | null; sessions_taken: string; cumulative_marks_obtained: string; cumulative_max_marks: string }>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender, sec.name as section_name,
              count(dam.id) filter (where dam.id is not null and not dam.is_absent)::text as sessions_taken,
              coalesce(sum(dam.marks_obtained) filter (where dam.id is not null and not dam.is_absent), 0)::text as cumulative_marks_obtained,
              coalesce(sum(da.max_marks) filter (where dam.id is not null and not dam.is_absent), 0)::text as cumulative_max_marks
         from daily_assessments da
         join student_enrollments se on se.class_id = da.class_id and se.status = 'active'
         join students s on s.id = se.student_id
         left join sections sec on sec.id = se.section_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id and dam.student_id = s.id
        where da.examination_id = $1 and da.class_id = $2 and da.status = 'completed'
        group by s.id, s.full_name, s.admission_number, se.roll_number, s.gender, sec.name`,
      [examinationId, classId]
    );
    const rows = sortRoster(rawRows.map((r) => ({ ...r, full_name: r.student_name })));
    return rows.map((r) => {
      const maxTotal = Number(r.cumulative_max_marks);
      return {
        student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number,
        roll_number: r.roll_number, gender: r.gender, section_name: r.section_name,
        sessions_taken: Number(r.sessions_taken),
        cumulative_marks_obtained: r.cumulative_marks_obtained, cumulative_max_marks: r.cumulative_max_marks,
        avg_percent: maxTotal > 0 ? Math.round((Number(r.cumulative_marks_obtained) / maxTotal) * 1000) / 10 : 0,
      };
    });
  });
}

/** §Daily-assessment-report-card ("for daily assessments report card must be
 *  cumulative report card of that child of that month — subjects, TE, Total
 *  TE, grade, Descriptor").
 *
 *  A Daily Assessment register writes to daily_assessments /
 *  daily_assessment_marks, never to exam_subjects / marks / results, so the
 *  ordinary report card (built on getExaminationMarksMatrix + results) is
 *  structurally empty for one. This is its equivalent: one row per subject
 *  for ONE student in ONE monthly register, with TE = the marks they
 *  actually earned across every completed session of that subject and
 *  Total TE = the matching maximum. Absent sessions drop out of BOTH sides,
 *  exactly as getDailyAssessmentConsolidatedResult() already treats them,
 *  so the report card and the register's consolidated view always agree. */
export interface DailyAssessmentSubjectTotalRow {
  subject_id: string; subject_name: string;
  sessions: number; obtained: number; max: number;
}
export async function getDailyAssessmentStudentSubjectTotals(
  institutionId: string, authUserId: string, examinationId: string, studentId: string
): Promise<DailyAssessmentSubjectTotalRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ subject_id: string; subject_name: string; sessions: string; obtained: string; max: string }>(
      `select sub.id as subject_id, sub.name as subject_name,
              count(dam.id) filter (where not dam.is_absent and dam.marks_obtained is not null)::text as sessions,
              coalesce(sum(dam.marks_obtained) filter (where not dam.is_absent), 0)::text as obtained,
              coalesce(sum(da.max_marks) filter (where not dam.is_absent and dam.marks_obtained is not null), 0)::text as max
         from daily_assessments da
         join subjects sub on sub.id = da.subject_id
         join daily_assessment_marks dam on dam.daily_assessment_id = da.id and dam.student_id = $2
        where da.examination_id = $1 and da.status = 'completed'
        group by sub.id, sub.name
        having count(dam.id) filter (where not dam.is_absent and dam.marks_obtained is not null) > 0
        order by sub.name`,
      [examinationId, studentId]
    );
    return rows.map((r) => ({
      subject_id: r.subject_id, subject_name: r.subject_name,
      sessions: Number(r.sessions), obtained: Number(r.obtained), max: Number(r.max),
    }));
  });
}

/** Every student who has at least one mark in a Daily Assessment register —
 *  the roster the register's Report Cards list page iterates (getResults()
 *  returns nothing for a DA register, see above). Ordered by the house
 *  roster order, with each student's cumulative total so the list can show
 *  the same Total/% columns the ordinary report-card list shows. */
export interface DailyAssessmentReportCardRow {
  student_id: string; student_name: string; admission_number: string;
  roll_number: number | null; gender: string | null; class_name: string | null; section_name: string | null;
  obtained: number; max: number; percentage: number | null;
}
export async function listDailyAssessmentReportCardRows(
  institutionId: string, authUserId: string, examinationId: string, allowedClassIds?: string[] | null
): Promise<DailyAssessmentReportCardRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{
      student_id: string; student_name: string; admission_number: string; roll_number: number | null;
      gender: string | null; class_name: string | null; section_name: string | null; obtained: string; max: string;
    }>(
      `select s.id as student_id, s.full_name as student_name, s.admission_number, se.roll_number, s.gender,
              c.name as class_name, sec.name as section_name,
              coalesce(sum(dam.marks_obtained) filter (where not dam.is_absent), 0)::text as obtained,
              coalesce(sum(da.max_marks) filter (where not dam.is_absent and dam.marks_obtained is not null), 0)::text as max
         from daily_assessments da
         join daily_assessment_marks dam on dam.daily_assessment_id = da.id
         join students s on s.id = dam.student_id and s.status <> 'withdrawn'
         left join student_enrollments se on se.student_id = s.id and se.status = 'active'
         left join classes c on c.id = se.class_id
         left join sections sec on sec.id = se.section_id
        where da.examination_id = $1 and da.status = 'completed'
          and ($2::uuid[] is null or da.class_id = any($2::uuid[]))
        group by s.id, s.full_name, s.admission_number, se.roll_number, s.gender, c.name, sec.name`,
      [examinationId, allowedClassIds ?? null]
    );
    const ordered = sortRoster(rows.map((r) => ({ ...r, full_name: r.student_name })));
    return ordered.map((r) => {
      const max = Number(r.max);
      return {
        student_id: r.student_id, student_name: r.student_name, admission_number: r.admission_number,
        roll_number: r.roll_number, gender: r.gender, class_name: r.class_name, section_name: r.section_name,
        obtained: Number(r.obtained), max,
        percentage: max > 0 ? Math.round((Number(r.obtained) / max) * 1000) / 10 : null,
      };
    });
  });
}

/** Is this examination a Daily Assessment monthly register? One cheap
 *  lookup the report-card routes branch on, rather than threading the flag
 *  through getExamination()'s shared row shape. */
export async function isDailyAssessmentExamination(
  institutionId: string, authUserId: string, examinationId: string
): Promise<boolean> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ is_daily_assessment: boolean }>(
      `select et.is_daily_assessment from examinations e
         join exam_types et on et.id = e.exam_type_id where e.id = $1`,
      [examinationId]
    );
    return rows[0]?.is_daily_assessment ?? false;
  });
}

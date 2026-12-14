/**
 * PROMPT EDU ERP — Analytics module service.
 * ARCHITECTURE.md §N (Analytics Architecture), Phase 5 (§AA.2).
 *
 * Layering per §N.1: raw module data -> materialized views (aggregation
 * layer, see database/migrations/0007_analytics.sql) -> this service
 * (typed query functions) -> UI.
 *
 * RLS NOTE (see the migration file for the full explanation): the two
 * materialized views this service reads from have NO row-level security —
 * Postgres does not support RLS on matviews. Every exported function here
 * takes an explicit institutionId and hard-filters every query on it. This
 * file is the ONLY sanctioned way to read mv_exam_subject_stats /
 * mv_attendance_monthly — never query them directly from anywhere else.
 *
 * classification_rules is institution CONFIGURATION (§N.4/§30) — no
 * threshold is ever a literal in this file; every call looks the
 * institution's rule up from the database.
 */
import { z } from "zod";
import { unstable_cache } from "next/cache";
import { getDbClient } from "../../services/db/client";
import type { AttendanceScope } from "../attendance/service";
import { isPass, PASS_COLOR, FAIL_COLOR, resolveGradeBand, computeStudentResult, loadResultSubjectDefs, loadStudentApplicableSubjects, examSubjectAppliesToClassSql, examSubjectGradeMarkSql, DEFAULT_OVERALL_PASS_PCT, type ResultUnitEntry } from "../examination/service";
import { resultAnalysisTag, classificationTag, ANALYTICS_VIEWS_TAG, safeRevalidateTag } from "../../services/cache/tags";
import { runCoalesced } from "../../services/runtime/background";

/**
 * Result Analysis caching (per Muhsin's cost-minimization rule — Vercel/
 * Supabase egress must stay minimal): every report below is wrapped in
 * Next's Data Cache, cached indefinitely (revalidate: false) and reused
 * until one of its tags (services/cache/tags.ts) is explicitly revalidated
 * — never on a timer. A tab click, filter change, or page reload that
 * doesn't touch a write path (mark approval/lock/correction, a
 * classification threshold edit, or a matview refresh) now reuses the
 * cached rows instead of re-querying Supabase.
 */
function cached<R>(keyParts: (string | number)[], tags: string[], compute: () => Promise<R>): Promise<R> {
  // Outside a Next.js request/render scope — a Vitest integration test
  // calling a service function directly, or any other script that imports
  // this module — there's no incremental Data Cache to read/write, and
  // unstable_cache() throws a synchronous "incrementalCache missing"
  // invariant rather than degrading gracefully. Every real production
  // caller (Server Components/Actions) always has that cache available, so
  // this fallback only ever fires outside Next's runtime; when it does, we
  // just run the query directly (uncached) rather than fail the request.
  try {
    return Promise.resolve(unstable_cache(compute, keyParts.map(String), { tags, revalidate: false })())
      .catch(() => compute());
  } catch {
    return compute();
  }
}

export interface SubjectStatRow {
  subject_id: string; subject_name: string; class_id: string; section_id: string | null;
  marked_count: number; avg_marks: number | null; pass_count: number; pass_percentage: number | null; spread: number | null;
}
export interface AttendanceTrendRow {
  month: string; present_days: number; late_days: number; total_days: number; present_percent: number;
}
export interface ClassificationRuleRecord {
  id: string; based_on: string; high_threshold: number; low_threshold: number;
}
export type AchieverBand = "high_achiever" | "middle_achiever" | "low_achiever";

/** Refreshes both materialized views. Non-concurrent (no unique index / job
 *  runner exist yet at this phase — see the migration file) so this briefly
 *  locks readers; acceptable at this phase's scale. Institution-agnostic —
 *  the views span every institution, so this is a whole-database maintenance
 *  action, not a per-tenant one. */
export async function refreshAnalyticsViews(): Promise<void> {
  // §Perf: whole-database refresh, so coalesced process-wide — saves from
  // several schools at once share one refresh instead of queueing one
  // each. Migration 0066 also makes the refresh CONCURRENTLY, so readers
  // are never locked out while it runs.
  await runCoalesced("analytics-matviews", async () => {
    const db = await getDbClient();
    await db.execRaw("select refresh_analytics_views();");
  });
  safeRevalidateTag(ANALYTICS_VIEWS_TAG);
}

// ---------------------------------------------------------------------------
// Examination analytics (§N.3 mv_exam_subject_stats)
// ---------------------------------------------------------------------------
async function getExamSubjectStatsImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<SubjectStatRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<SubjectStatRow>(
      `select v.subject_id, sub.name as subject_name, v.class_id, v.section_id,
              coalesce(v.marked_count, 0) as marked_count,
              v.avg_marks,
              coalesce(v.pass_count, 0) as pass_count,
              case when coalesce(v.marked_count, 0) > 0
                   then round((v.pass_count::numeric / v.marked_count) * 100, 2)
                   else null end as pass_percentage,
              v.spread
         from mv_exam_subject_stats v
         join subjects sub on sub.id = v.subject_id
        where v.institution_id = $1 and v.examination_id = $2
        order by sub.name`,
      [institutionId, examinationId]
    );
    return rows;
  });
}

export async function getExamSubjectStats(institutionId: string, authUserId: string, examinationId: string): Promise<SubjectStatRow[]> {
  return cached(
    ["exam-subject-stats", institutionId, examinationId],
    [ANALYTICS_VIEWS_TAG],
    () => getExamSubjectStatsImpl(institutionId, authUserId, examinationId),
  );
}

/** Subject comparison across an examination — the same rows as
 *  getExamSubjectStats(), aggregated across sections per subject (§N.1
 *  getSubjectComparison()). */
async function getSubjectComparisonImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<SubjectStatRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<SubjectStatRow>(
      `select v.subject_id, sub.name as subject_name, null::uuid as class_id, null::uuid as section_id,
              sum(coalesce(v.marked_count, 0))::int as marked_count,
              case when sum(coalesce(v.marked_count, 0)) > 0
                   then round(sum(v.avg_marks * v.marked_count) / sum(v.marked_count), 2)
                   else null end as avg_marks,
              sum(coalesce(v.pass_count, 0))::int as pass_count,
              case when sum(coalesce(v.marked_count, 0)) > 0
                   then round((sum(coalesce(v.pass_count, 0))::numeric / sum(v.marked_count)) * 100, 2)
                   else null end as pass_percentage,
              null::numeric as spread
         from mv_exam_subject_stats v
         join subjects sub on sub.id = v.subject_id
        where v.institution_id = $1 and v.examination_id = $2
        group by v.subject_id, sub.name
        order by sub.name`,
      [institutionId, examinationId]
    );
    return rows;
  });
}

export async function getSubjectComparison(institutionId: string, authUserId: string, examinationId: string): Promise<SubjectStatRow[]> {
  return cached(
    ["subject-comparison", institutionId, examinationId],
    [ANALYTICS_VIEWS_TAG],
    () => getSubjectComparisonImpl(institutionId, authUserId, examinationId),
  );
}

// ---------------------------------------------------------------------------
// Attendance analytics (§N.3 mv_attendance_monthly)
// ---------------------------------------------------------------------------
export async function getStudentAttendanceTrend(
  institutionId: string, authUserId: string, studentId: string, fromMonth: string, toMonth: string
): Promise<AttendanceTrendRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ month: string; present_days: string; late_days: string; total_days: string }>(
      `select month::text as month, present_days, late_days, total_days
         from mv_attendance_monthly
        where institution_id = $1 and student_id = $2 and month between $3::date and $4::date
        order by month`,
      [institutionId, studentId, `${fromMonth}-01`, `${toMonth}-01`]
    );
    return rows.map((r) => {
      const total = Number(r.total_days);
      const present = Number(r.present_days);
      return {
        month: r.month,
        present_days: present,
        late_days: Number(r.late_days),
        total_days: total,
        present_percent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
      };
    });
  });
}

/** §Attendance-trend-redesign follow-up ("all classes should be buttons —
 *  selected, details come") — `sectionId` is now nullable: null aggregates
 *  across every division of the class (the page's new "All divisions" pill),
 *  same convention as getInstitutionAttendanceTrendMonthly's classIds/stages
 *  nullable-array filters just below. */
export async function getClassAttendanceTrend(
  institutionId: string, authUserId: string, classId: string, sectionId: string | null, fromMonth: string, toMonth: string
): Promise<AttendanceTrendRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ month: string; present_days: string; late_days: string; total_days: string }>(
      `select month::text as month, sum(present_days) as present_days, sum(late_days) as late_days, sum(total_days) as total_days
         from mv_attendance_monthly
        where institution_id = $1 and class_id = $2 and ($3::uuid is null or section_id = $3) and month between $4::date and $5::date
        group by month
        order by month`,
      [institutionId, classId, sectionId, `${fromMonth}-01`, `${toMonth}-01`]
    );
    return rows.map((r) => {
      const total = Number(r.total_days);
      const present = Number(r.present_days);
      return {
        month: r.month,
        present_days: present,
        late_days: Number(r.late_days),
        total_days: total,
        present_percent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
      };
    });
  });
}

/** §Attendance-follow-up-3 "can be a curve last 30 days, monthly also
 *  should be available" — the institution-wide (or role-scoped, same
 *  AttendanceScope shape getInstitutionAttendanceTrend() and
 *  getDailyAttendanceOverview() use) MONTHLY companion to that function's
 *  daily curve. Reads mv_attendance_monthly (§N.3, periodically refreshed —
 *  "Refresh analytics" applies here, unlike the always-live daily curve
 *  which reads attendance_records directly) rather than re-aggregating raw
 *  attendance_records across a potentially long date range on every page
 *  load. */
export async function getInstitutionAttendanceTrendMonthly(
  institutionId: string, authUserId: string, fromMonth: string, toMonth: string, scope?: AttendanceScope
): Promise<AttendanceTrendRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ month: string; present_days: string; late_days: string; total_days: string }>(
      `select m.month::text as month, sum(m.present_days) as present_days, sum(m.late_days) as late_days, sum(m.total_days) as total_days
         from mv_attendance_monthly m
         left join classes c on c.id = m.class_id
        where m.institution_id = $1 and m.month between $2::date and $3::date
          and ($4::uuid[] is null or m.class_id = any($4))
          and ($5::text[] is null or c.stage = any($5))
        group by m.month
        order by m.month`,
      [institutionId, `${fromMonth}-01`, `${toMonth}-01`, scope?.classIds ?? null, scope?.stages ?? null]
    );
    return rows.map((r) => {
      const total = Number(r.total_days);
      const present = Number(r.present_days);
      return {
        month: r.month,
        present_days: present,
        late_days: Number(r.late_days),
        total_days: total,
        present_percent: total > 0 ? Math.round((present / total) * 10000) / 100 : 0,
      };
    });
  });
}

// ---------------------------------------------------------------------------
// High/Middle/Low achiever classification (§N.4, §30)
// ---------------------------------------------------------------------------
export async function getClassificationRule(
  institutionId: string, authUserId: string, basedOn = "percentage"
): Promise<ClassificationRuleRecord | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; based_on: string; high_threshold: string; low_threshold: string }>(
      "select id, based_on, high_threshold, low_threshold from classification_rules where based_on = $1",
      [basedOn]
    );
    if (rows.length === 0) return null;
    return { id: rows[0].id, based_on: rows[0].based_on, high_threshold: Number(rows[0].high_threshold), low_threshold: Number(rows[0].low_threshold) };
  });
}

const setClassificationRuleSchema = z.object({
  basedOn: z.enum(["percentage", "average", "grade", "consolidated_score"]),
  highThreshold: z.number(),
  lowThreshold: z.number(),
});

export async function upsertClassificationRule(
  institutionId: string, authUserId: string, input: z.infer<typeof setClassificationRuleSchema>
): Promise<ClassificationRuleRecord> {
  const data = setClassificationRuleSchema.parse(input);
  if (data.highThreshold < data.lowThreshold) throw new Error("High threshold must be >= low threshold.");
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; based_on: string; high_threshold: string; low_threshold: string }>(
      `insert into classification_rules (institution_id, based_on, high_threshold, low_threshold)
       values ($1, $2, $3, $4)
       on conflict (institution_id, based_on)
       do update set high_threshold = excluded.high_threshold, low_threshold = excluded.low_threshold
       returning id, based_on, high_threshold, low_threshold`,
      [institutionId, data.basedOn, data.highThreshold, data.lowThreshold]
    );
    return { id: rows[0].id, based_on: rows[0].based_on, high_threshold: Number(rows[0].high_threshold), low_threshold: Number(rows[0].low_threshold) };
  }).then((rule) => {
    safeRevalidateTag(classificationTag(institutionId));
    return rule;
  });
}

/** Classifies a student's result for one examination against the
 *  institution's 'percentage' classification rule (§N.4). Falls back to
 *  "middle_achiever" if no rule is configured, rather than guessing a
 *  threshold. */
export async function classifyStudentResult(
  institutionId: string, authUserId: string, studentId: string, examinationId: string
): Promise<{ band: AchieverBand | null; percentage: number | null }> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ percentage: string }>(
      "select percentage from results where student_id = $1 and examination_id = $2",
      [studentId, examinationId]
    );
    if (rows.length === 0) return { band: null, percentage: null };
    const percentage = Number(rows[0].percentage);

    const { rows: ruleRows } = await scoped.query<{ high_threshold: string; low_threshold: string }>(
      "select high_threshold, low_threshold from classification_rules where based_on = 'percentage'"
    );
    if (ruleRows.length === 0) return { band: "middle_achiever", percentage };

    const high = Number(ruleRows[0].high_threshold);
    const low = Number(ruleRows[0].low_threshold);
    const band: AchieverBand = percentage >= high ? "high_achiever" : percentage < low ? "low_achiever" : "middle_achiever";
    return { band, percentage };
  });
}

export interface StudentClassificationRow {
  student_id: string; student_name: string; percentage: number; band: AchieverBand;
}

/** Bulk version of classifyStudentResult() for an entire examination — one
 *  query instead of one-per-student (§N.4). Falls back to "middle_achiever"
 *  for every student if no 'percentage' rule is configured yet. */
async function getExaminationClassificationImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<StudentClassificationRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: ruleRows } = await scoped.query<{ high_threshold: string; low_threshold: string }>(
      "select high_threshold, low_threshold from classification_rules where based_on = 'percentage'"
    );
    const high = ruleRows[0] ? Number(ruleRows[0].high_threshold) : null;
    const low = ruleRows[0] ? Number(ruleRows[0].low_threshold) : null;

    const { rows } = await scoped.query<{ student_id: string; student_name: string; percentage: string }>(
      `select r.student_id, s.full_name as student_name, r.percentage
         from results r
         join students s on s.id = r.student_id
        where r.examination_id = $1
        order by r.percentage desc`,
      [examinationId]
    );
    return rows.map((r) => {
      const percentage = Number(r.percentage);
      const band: AchieverBand =
        high === null || low === null ? "middle_achiever"
        : percentage >= high ? "high_achiever"
        : percentage < low ? "low_achiever"
        : "middle_achiever";
      return { student_id: r.student_id, student_name: r.student_name, percentage, band };
    });
  });
}

export async function getExaminationClassification(institutionId: string, authUserId: string, examinationId: string): Promise<StudentClassificationRow[]> {
  return cached(
    ["result-classification", institutionId, examinationId],
    [resultAnalysisTag(institutionId, examinationId), classificationTag(institutionId)],
    () => getExaminationClassificationImpl(institutionId, authUserId, examinationId),
  );
}

// ---------------------------------------------------------------------------
// Teacher-associated indicators — neutral framing (§N.5, §29/§62)
// ---------------------------------------------------------------------------
export interface SubjectPerformanceIndicator {
  subject_id: string; subject_name: string; class_id: string; section_id: string | null;
  average_performance: number | null; pass_percentage: number | null; disclaimer_key: string;
}

/**
 * Returns class/subject-level performance indicators framed as neutral
 * signals (§N.5 "never a scored verdict"), NOT attributed to an individual
 * teacher — this platform does not yet have a subject-teacher assignment
 * table (that lands with the staff module, Phase 10 per §AA.2), so per-
 * teacher attribution is intentionally deferred rather than guessed at. Once
 * that mapping exists, wiring a teacher_id filter onto this same shape is a
 * small addition, not a redesign — the disclaimer_key/neutral-shape contract
 * from §N.5 is already in place.
 */
export async function getSubjectPerformanceIndicators(
  institutionId: string, authUserId: string, examinationId: string
): Promise<SubjectPerformanceIndicator[]> {
  const stats = await getExamSubjectStats(institutionId, authUserId, examinationId);
  return stats.map((s) => ({
    subject_id: s.subject_id,
    subject_name: s.subject_name,
    class_id: s.class_id,
    section_id: s.section_id,
    average_performance: s.avg_marks,
    pass_percentage: s.pass_percentage,
    disclaimer_key: "performance_indicator_requires_management_interpretation",
  }));
}

// ---------------------------------------------------------------------------
// Result Analysis (§Page-6 follow-up: "Result Analysis (of selected exam) —
// School-wide, Section wise, Grade wise, Class wise, Subject wise, Teacher
// wise"). School/section/class/grade-wise below all read `results`
// directly (computeResults() writes it synchronously, so these are always
// live — no "Refresh analytics" needed). Subject-wise/teacher-wise reuse
// the existing mv_exam_subject_stats rollup (same staleness/refresh
// contract as the pre-existing Subject Comparison table above). Every
// breakdown is ranked purely by sort order in the returned array (average
// % descending) — no "best/worst" label is attached server-side, keeping
// §N.5's "neutral signal, requires management interpretation" framing; the
// UI attaches a plain rank number.
// ---------------------------------------------------------------------------
export interface GradeDistributionRow {
  grade_band_id: string; grade_label: string; min_percent: number; max_percent: number; student_count: number;
  // Resolved straight from grade_bands.color (§K) — null only for a band an
  // admin created before ever setting a color; never re-derived from the
  // label here.
  color: string | null;
}

export interface ResultSchoolSummary {
  total_students: number; average_percent: number | null; grade_distribution: GradeDistributionRow[];
  pass_count: number; fail_count: number; pass_percent: number | null;
}

async function getGradeDistribution(
  institutionId: string, authUserId: string, examinationId: string
): Promise<GradeDistributionRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ grade_band_id: string; grade_label: string; min_percent: string; max_percent: string; student_count: string; color: string | null }>(
      `select gb.id as grade_band_id, gb.grade_label, gb.min_percent, gb.max_percent, gb.color,
              count(r.id)::int as student_count
         from examinations e
         join grade_bands gb on gb.grade_scale_id = e.grade_scale_id
         left join results r on r.grade_band_id = gb.id and r.examination_id = e.id
        where e.id = $1
        group by gb.id, gb.grade_label, gb.min_percent, gb.max_percent, gb.color
        order by gb.min_percent desc`,
      [examinationId]
    );
    return rows.map((r) => ({
      grade_band_id: r.grade_band_id, grade_label: r.grade_label,
      min_percent: Number(r.min_percent), max_percent: Number(r.max_percent),
      student_count: Number(r.student_count), color: r.color,
    }));
  });
}

/** School-wide summary — every student with a computed result for this
 *  examination, regardless of class/section. Pass/fail counts read
 *  results.is_pass directly (computeResults() already resolved it via
 *  isPass()) — never re-derived from percentage here. */
async function getResultSchoolSummaryImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<ResultSchoolSummary> {
  const db = await getDbClient();
  const [summary, gradeDistribution] = await Promise.all([
    db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
      const { rows } = await scoped.query<{ total_students: string; average_percent: string | null; pass_count: string; fail_count: string }>(
        `select count(*)::int as total_students, round(avg(percentage), 2) as average_percent,
                count(*) filter (where is_pass = true)::int as pass_count,
                count(*) filter (where is_pass = false)::int as fail_count
           from results where examination_id = $1`,
        [examinationId]
      );
      return rows[0];
    }),
    getGradeDistribution(institutionId, authUserId, examinationId),
  ]);
  const totalStudents = Number(summary?.total_students ?? 0);
  const passCount = Number(summary?.pass_count ?? 0);
  const failCount = Number(summary?.fail_count ?? 0);
  return {
    total_students: totalStudents,
    average_percent: summary?.average_percent !== null && summary?.average_percent !== undefined ? Number(summary.average_percent) : null,
    grade_distribution: gradeDistribution,
    pass_count: passCount, fail_count: failCount,
    pass_percent: totalStudents > 0 ? Math.round((passCount / totalStudents) * 10000) / 100 : null,
  };
}

export async function getResultSchoolSummary(institutionId: string, authUserId: string, examinationId: string): Promise<ResultSchoolSummary> {
  return cached(
    ["result-school-summary", institutionId, examinationId],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getResultSchoolSummaryImpl(institutionId, authUserId, examinationId),
  );
}

export interface TrackResultSummary {
  track: "academic" | "islamic";
  // Only students with a saved mark (any status — live, §CS.4) for every
  // one of this track's exam_subjects set for their grade — same "complete
  // entry" rule computeResults() itself uses, just computed ad hoc per
  // track instead of persisted (§ education-track follow-up: a 'both'
  // institution's overall results.percentage row mixes both tracks'
  // subjects together, so it can't answer "how did this student do on
  // just their Islamic subjects" — this can).
  total_students: number;
  average_percent: number | null;
  pass_count: number;
  fail_count: number;
  pass_percent: number | null;
}

/** Track-separated school summary (§ education-track follow-up, verbatim
 *  ask: "they should be analyzed seperately"). Returns one summary per
 *  track that actually has at least one exam_subject in this examination
 *  — empty array for any institution/examination with no tracked subjects
 *  at all (i.e. every 'academic'-only or 'islamic'-only institution, and
 *  any 'both' institution before its subjects are tagged), so callers can
 *  just check `.length > 0` to decide whether to show this section.
 *  Deliberately does NOT touch the `results` table or computeResults() —
 *  this is a separate, additive per-track total computed straight from
 *  marks/exam_subjects/subjects, using the same pass-mark/pass-pct rules
 *  computeResults() itself uses (§366 isPass()). */
async function getTrackWiseSummaryImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<TrackResultSummary[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: instRow } = await scoped.query<{ pass_pct: string }>(
      "select pass_pct from institutions where id = $1", [institutionId]
    );
    const subjectPassPct = Number(instRow[0]?.pass_pct ?? 35);
    const { rows: examRow } = await scoped.query<{ overall_pass_pct: string | null }>(
      "select overall_pass_pct from examinations where id = $1", [examinationId]
    );
    const overallPassPct = examRow[0]?.overall_pass_pct == null ? DEFAULT_OVERALL_PASS_PCT : Number(examRow[0].overall_pass_pct);

    const { rows: tracked } = await scoped.query<{ id: string; track: "academic" | "islamic" }>(
      `select es.id, sub.track
         from exam_subjects es join subjects sub on sub.id = es.subject_id
        where es.examination_id = $1 and sub.track is not null`,
      [examinationId]
    );
    const tracks = Array.from(new Set(tracked.map((s) => s.track)));
    if (tracks.length === 0) return [];

    // EXAMINATION_SPEC §1.5: same unit definitions + the same pure
    // computeStudentResult() computeResults() persists with — only the
    // subject subset (one track, per student grade) differs.
    const { subjects: allDefs } = await loadResultSubjectDefs(scoped, examinationId);
    const { rows: unitRows } = await scoped.query<{ student_id: string; unit_key: string; marks_obtained: string | null; is_absent: boolean; entry_status: string }>(
      `select student_id, 'm:' || exam_subject_id as unit_key, marks_obtained, is_absent, entry_status
         from marks where exam_subject_id = any($1)
       union all
       select student_id, 'ce:' || ce_component_id as unit_key, marks_obtained, is_absent, entry_status
         from ce_marks where ce_component_id = any($2::uuid[])`,
      [allDefs.map((d) => d.id), allDefs.flatMap((d) => d.ceComponentIds)]
    );
    const byStudent = new Map<string, Map<string, ResultUnitEntry>>();
    for (const m of unitRows) {
      if (!byStudent.has(m.student_id)) byStudent.set(m.student_id, new Map());
      byStudent.get(m.student_id)!.set(m.unit_key, {
        key: m.unit_key, marksObtained: m.marks_obtained == null ? null : Number(m.marks_obtained),
        isAbsent: m.is_absent, entryStatus: m.entry_status,
      });
    }

    // Migration 0056: each student is judged only on the subjects set for their grade.
    const applicable = await loadStudentApplicableSubjects(scoped, examinationId);

    const summaries: TrackResultSummary[] = [];
    for (const track of tracks) {
      const trackIds = new Set(tracked.filter((t) => t.track === track).map((t) => t.id));
      const trackDefs = allDefs.filter((d) => trackIds.has(d.id));
      let totalStudents = 0, passCount = 0, failCount = 0, percentSum = 0;
      for (const [studentId, entries] of byStudent) {
        const mine = applicable.get(studentId);
        const subjects = mine ? trackDefs.filter((d) => mine.has(d.id)) : trackDefs;
        if (subjects.length === 0) continue;
        const r = computeStudentResult({ subjects, entries, subjectPassPct, overallPassPct });
        // Complete-for-this-track only (every unit of every track subject
        // for this student's grade entered). Live: saved marks count without
        // waiting for approval/locking (MMP follow-up).
        if (r.subjectsEntered !== subjects.length) continue;
        totalStudents++;
        percentSum += r.percentage;
        if (r.isPass) passCount++; else failCount++;
      }
      summaries.push({
        track,
        total_students: totalStudents,
        average_percent: totalStudents > 0 ? Math.round((percentSum / totalStudents) * 100) / 100 : null,
        pass_count: passCount, fail_count: failCount,
        pass_percent: totalStudents > 0 ? Math.round((passCount / totalStudents) * 10000) / 100 : null,
      });
    }
    return summaries;
  });
}

export async function getTrackWiseSummary(institutionId: string, authUserId: string, examinationId: string): Promise<TrackResultSummary[]> {
  return cached(
    ["result-track-summary", institutionId, examinationId],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getTrackWiseSummaryImpl(institutionId, authUserId, examinationId),
  );
}

export interface ResultGroupRow {
  id: string; name: string; parent_name: string | null;
  // The underlying classes.id this row's students belong to — same value
  // as `id` for groupBy "class", null for groupBy "stage" (a stage spans
  // many classes, so there's no single class_id to scope by), and the
  // owning class for groupBy "section" (a Division). Lets callers apply
  // getTeacherClassScope()'s classIds restriction to Class-wise/Grade-wise
  // rows without a second query (§ Result Analysis "Teacher defaults to
  // own classes/subjects").
  class_id: string | null;
  student_count: number; average_percent: number | null; grade_counts: Record<string, number>;
  pass_count: number; fail_count: number; pass_percent: number | null;
}

/** Shared shape for section-wise/class-wise/stage-wise breakdowns — each
 *  student's class/section/stage is resolved via their ACTIVE enrollment
 *  for the exam's own academic year (not their current-today enrollment),
 *  since a student promoted since this exam took place must still be
 *  attributed to the class/section they were actually in when they sat it.
 *  Every academic year's enrollment row is kept as permanent history
 *  (§Page-2/3 follow-up's promoteClass() never deletes/rewrites a past
 *  year's row), so this join is safe and stable no matter how many
 *  promotions happened after the fact.
 *
 *  groupBy "stage" is classes.stage (§K "Section" in the Result Analysis
 *  spec — the broader Primary/Middle/High grouping, distinct from the A/B/C
 *  "Division" the rest of this codebase calls a section) — a nullable free
 *  text column, grouped here under the literal label "Unassigned" for
 *  classes an admin hasn't tagged with a stage yet, so those students still
 *  show up somewhere rather than silently vanishing from the report. */
async function getResultGroupsImpl(
  institutionId: string, authUserId: string, examinationId: string, groupBy: "section" | "class" | "stage"
): Promise<ResultGroupRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const groupCols = groupBy === "section"
      ? "se.section_id as id, sec.name as name, c.name as parent_name, c.id as class_id"
      : groupBy === "class"
      ? "c.id as id, c.name as name, null::text as parent_name, c.id as class_id"
      : "coalesce(c.stage, 'Unassigned') as id, coalesce(c.stage, 'Unassigned') as name, null::text as parent_name, null::uuid as class_id";
    const groupByCols = groupBy === "section" ? "se.section_id, sec.name, c.name, c.id" : groupBy === "class" ? "c.id, c.name" : "coalesce(c.stage, 'Unassigned')";

    const { rows: base } = await scoped.query<{ id: string; name: string; parent_name: string | null; class_id: string | null; student_count: string; average_percent: string | null; pass_count: string; fail_count: string }>(
      `select ${groupCols},
              count(r.id)::int as student_count, round(avg(r.percentage), 2) as average_percent,
              count(*) filter (where r.is_pass = true)::int as pass_count,
              count(*) filter (where r.is_pass = false)::int as fail_count
         from results r
         join examinations e on e.id = r.examination_id
         join student_enrollments se on se.student_id = r.student_id and se.academic_year_id = e.academic_year_id and se.status = 'active'
         join sections sec on sec.id = se.section_id
         join classes c on c.id = se.class_id
        where r.examination_id = $1
        group by ${groupByCols}
        order by ${groupBy === "class" ? "max(c.sort_order), name" : "name"}`,
      [examinationId]
    );

    const gradeGroupCol = groupBy === "section" ? "se.section_id" : groupBy === "class" ? "c.id" : "coalesce(c.stage, 'Unassigned')";
    const { rows: gradeRows } = await scoped.query<{ group_id: string; grade_label: string; student_count: string }>(
      `select ${gradeGroupCol} as group_id, gb.grade_label, count(r.id)::int as student_count
         from results r
         join examinations e on e.id = r.examination_id
         join student_enrollments se on se.student_id = r.student_id and se.academic_year_id = e.academic_year_id and se.status = 'active'
         join classes c on c.id = se.class_id
         left join grade_bands gb on gb.id = r.grade_band_id
        where r.examination_id = $1 and r.grade_band_id is not null
        group by ${gradeGroupCol}, gb.grade_label`,
      [examinationId]
    );
    const gradesByGroup = new Map<string, Record<string, number>>();
    for (const g of gradeRows) {
      if (!gradesByGroup.has(g.group_id)) gradesByGroup.set(g.group_id, {});
      gradesByGroup.get(g.group_id)![g.grade_label] = Number(g.student_count);
    }

    return base
      .map((r) => {
        const studentCount = Number(r.student_count);
        const passCount = Number(r.pass_count);
        return {
          id: r.id, name: r.name, parent_name: r.parent_name, class_id: r.class_id,
          student_count: studentCount,
          average_percent: r.average_percent !== null ? Number(r.average_percent) : null,
          grade_counts: gradesByGroup.get(r.id) ?? {},
          pass_count: passCount, fail_count: Number(r.fail_count),
          pass_percent: studentCount > 0 ? Math.round((passCount / studentCount) * 10000) / 100 : null,
        };
      })
      .sort((a, b) => (b.average_percent ?? -1) - (a.average_percent ?? -1));
  });
}

async function getResultGroups(institutionId: string, authUserId: string, examinationId: string, groupBy: "section" | "class" | "stage"): Promise<ResultGroupRow[]> {
  return cached(
    ["result-groups", institutionId, examinationId, groupBy],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getResultGroupsImpl(institutionId, authUserId, examinationId, groupBy),
  );
}

export async function getResultsBySection(institutionId: string, authUserId: string, examinationId: string): Promise<ResultGroupRow[]> {
  return getResultGroups(institutionId, authUserId, examinationId, "section");
}

export async function getResultsByClass(institutionId: string, authUserId: string, examinationId: string): Promise<ResultGroupRow[]> {
  return getResultGroups(institutionId, authUserId, examinationId, "class");
}

/** True "Section-wise" per the Result Analysis spec (Primary/Middle/High —
 *  classes.stage), distinct from getResultsBySection() above which is
 *  actually the A/B/C Division level (kept under its original name to
 *  avoid breaking existing call sites — see this file's header comment on
 *  the naming collision). */
export async function getResultsByStage(institutionId: string, authUserId: string, examinationId: string): Promise<ResultGroupRow[]> {
  return getResultGroups(institutionId, authUserId, examinationId, "stage");
}

export interface GradeTopStudentRow { student_id: string; student_name: string; percentage: number }
export interface GradeWiseGroup {
  grade_band_id: string; grade_label: string; min_percent: number; max_percent: number;
  student_count: number; top_students: GradeTopStudentRow[];
}

/** "Grade wise" analysis — the letter-grade distribution (reusing
 *  getGradeDistribution()) plus, per the user's own spec ("Top 5 each
 *  grade"), the top 5 students within each band by percentage. Empty
 *  (rather than throwing) when the examination has no grade_scale_id
 *  configured, matching this codebase's existing "no rule configured"
 *  convention elsewhere. */
export async function getResultsByGrade(
  institutionId: string, authUserId: string, examinationId: string
): Promise<GradeWiseGroup[]> {
  const db = await getDbClient();
  const [distribution, topRows] = await Promise.all([
    getGradeDistribution(institutionId, authUserId, examinationId),
    db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
      const { rows } = await scoped.query<{ grade_band_id: string; student_id: string; student_name: string; percentage: string }>(
        `select grade_band_id, student_id, student_name, percentage from (
           select gb.id as grade_band_id, r.student_id, s.full_name as student_name, r.percentage,
                  row_number() over (partition by gb.id order by r.percentage desc) as rn
             from results r
             join grade_bands gb on gb.id = r.grade_band_id
             join students s on s.id = r.student_id
            where r.examination_id = $1
         ) ranked
         where rn <= 5
         order by percentage desc`,
        [examinationId]
      );
      return rows;
    }),
  ]);

  const topByBand = new Map<string, GradeTopStudentRow[]>();
  for (const r of topRows) {
    if (!topByBand.has(r.grade_band_id)) topByBand.set(r.grade_band_id, []);
    topByBand.get(r.grade_band_id)!.push({ student_id: r.student_id, student_name: r.student_name, percentage: Number(r.percentage) });
  }

  return distribution.map((d) => ({
    ...d,
    top_students: topByBand.get(d.grade_band_id) ?? [],
  }));
}

export interface TeacherResultRow {
  teacher_user_id: string; teacher_name: string; subject_id: string; subject_name: string;
  max_marks: number;
  marked_count: number; average_marks: number | null; pass_percentage: number | null;
  // Result Analysis spec "Teacher-wise" tab — max/avg/median/highest/lowest/
  // pass%, full-marks count, fail count, plus a per-band breakdown so the UI
  // can surface "top band(s)" counts without this function ever hardcoding
  // which label counts as "top" (§K) — grade_counts is keyed by whatever
  // grade_label the tenant's own scale uses.
  highest_marks: number | null; lowest_marks: number | null; median_marks: number | null;
  full_marks_count: number; fail_count: number;
  grade_counts: Record<string, number>;
}

/** "Teacher wise" analysis — attributes every approved/locked mark to
 *  whichever teacher_assignments row covers that (subject, class, section)
 *  for the exam's own academic year, via role_type = 'subject_teacher' (the
 *  same mapping Staff > Teacher Assignments already collects — no new data
 *  entry). Reads raw `marks` rather than mv_exam_subject_stats (unlike the
 *  original version of this function) so median/highest/lowest/full-marks-
 *  count/grade-band counts can be computed — the materialized view only
 *  ever stored avg/pass_count, not the per-student values these need.
 *  Still institution-agnostic: a teacher teaching the same subject across
 *  multiple classes/sections gets ONE aggregated row, not one per class.
 *  Pass/fail always goes through isPass() against this subject's own
 *  pass_marks (never a literal comparison here); grade bands always
 *  through the exam's own grade_scale_id lookup. Institutions that haven't
 *  set up teacher assignments simply get an empty list — not an error. */
async function getResultsByTeacherImpl(
  institutionId: string, authUserId: string, examinationId: string
): Promise<TeacherResultRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: examRow } = await scoped.query<{ academic_year_id: string; grade_scale_id: string | null }>(
      "select academic_year_id, grade_scale_id from examinations where id = $1", [examinationId]
    );
    if (examRow.length === 0) return [];
    const { academic_year_id: academicYearId, grade_scale_id: gradeScaleId } = examRow[0];

    const { rows: bandRows } = gradeScaleId
      ? await scoped.query<{ min_percent: string; max_percent: string; grade_label: string }>(
          "select min_percent, max_percent, grade_label from grade_bands where grade_scale_id = $1 order by min_percent desc",
          [gradeScaleId]
        )
      : { rows: [] as { min_percent: string; max_percent: string; grade_label: string }[] };
    const bands = bandRows.map((b) => ({ min: Number(b.min_percent), max: Number(b.max_percent), label: b.grade_label }));
    // §8 half-open band resolution — same resolver computeResults() uses.
    const bandFor = (pct: number) => resolveGradeBand(bands.map((b) => ({ ...b, min_percent: b.min, max_percent: b.max })), pct)?.label ?? null;

    const { rows } = await scoped.query<{
      teacher_user_id: string; teacher_name: string; subject_id: string; subject_name: string;
      max_marks: string; pass_marks: string; marks_obtained: string;
    }>(
      `select ta.user_id as teacher_user_id, u.full_name as teacher_name,
              es.subject_id, sub.name as subject_name,
              ${examSubjectGradeMarkSql("es", "se.class_id", "max_marks")} as max_marks,
              ${examSubjectGradeMarkSql("es", "se.class_id", "pass_marks")} as pass_marks, m.marks_obtained
         from marks m
         join exam_subjects es on es.id = m.exam_subject_id
         join subjects sub on sub.id = es.subject_id
         join student_enrollments se on se.student_id = m.student_id and se.academic_year_id = $3 and se.status = 'active'
         join teacher_assignments ta on ta.subject_id = es.subject_id and ta.class_id = se.class_id
              and (ta.section_id is null or ta.section_id = se.section_id)
              and ta.role_type = 'subject_teacher' and ta.academic_year_id = $3
         join users u on u.id = ta.user_id
        where es.examination_id = $2 and m.institution_id = $1
              and m.is_absent = false and m.marks_obtained is not null`,
      [institutionId, examinationId, academicYearId]
    );

    // One row per teacher + subject. Grades may have different totals
    // (migration 0079), so each mark keeps its own grade's total / pass marks;
    // when they differ, the row's marks are shown on the largest total
    // (scaled by percentage). With a single total — every exam before the
    // per-grade option — nothing is scaled and the numbers are unchanged.
    interface Entry { v: number; max: number; pass: number }
    interface Bucket { teacher_user_id: string; teacher_name: string; subject_id: string; subject_name: string; entries: Entry[] }
    const buckets = new Map<string, Bucket>();
    for (const r of rows) {
      const key = `${r.teacher_user_id}::${r.subject_id}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          teacher_user_id: r.teacher_user_id, teacher_name: r.teacher_name,
          subject_id: r.subject_id, subject_name: r.subject_name, entries: [],
        });
      }
      buckets.get(key)!.entries.push({ v: Number(r.marks_obtained), max: Number(r.max_marks), pass: Number(r.pass_marks) });
    }

    return Array.from(buckets.values())
      .map((b): TeacherResultRow => {
        const refMax = Math.max(...b.entries.map((e) => e.max));
        const scale = (e: Entry) => (e.max > 0 && e.max !== refMax ? (e.v * refMax) / e.max : e.v);
        const mixed = b.entries.some((e) => e.max !== refMax);
        const tidy = (v: number) => (mixed ? Math.round(v * 100) / 100 : v);
        const marks = b.entries.map(scale);
        const sorted = [...marks].sort((x, y) => x - y);
        const n = sorted.length;
        const median = n === 0 ? null
          : n % 2 === 1 ? sorted[(n - 1) / 2]
          : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
        const sum = sorted.reduce((s, v) => s + v, 0);
        const gradeCounts: Record<string, number> = {};
        let failCount = 0;
        let fullMarksCount = 0;
        for (const e of b.entries) {
          const pct = e.max > 0 ? (e.v / e.max) * 100 : 0;
          const label = bandFor(pct);
          if (label) gradeCounts[label] = (gradeCounts[label] ?? 0) + 1;
          const passPct = e.max > 0 ? (e.pass / e.max) * 100 : 0;
          if (!isPass(pct, passPct)) failCount++;
          if (e.v >= e.max) fullMarksCount++;
        }
        return {
          teacher_user_id: b.teacher_user_id, teacher_name: b.teacher_name,
          subject_id: b.subject_id, subject_name: b.subject_name,
          max_marks: refMax,
          marked_count: n,
          average_marks: n > 0 ? Math.round((sum / n) * 100) / 100 : null,
          pass_percentage: n > 0 ? Math.round(((n - failCount) / n) * 10000) / 100 : null,
          highest_marks: n > 0 ? tidy(sorted[n - 1]) : null,
          lowest_marks: n > 0 ? tidy(sorted[0]) : null,
          median_marks: median == null ? null : tidy(median),
          full_marks_count: fullMarksCount, fail_count: failCount,
          grade_counts: gradeCounts,
        };
      })
      .sort((a, b) => (b.average_marks ?? -1) - (a.average_marks ?? -1));
  });
}

export async function getResultsByTeacher(institutionId: string, authUserId: string, examinationId: string): Promise<TeacherResultRow[]> {
  return cached(
    ["result-by-teacher", institutionId, examinationId],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getResultsByTeacherImpl(institutionId, authUserId, examinationId),
  );
}

// ---------------------------------------------------------------------------
// §Teacher-Profile feature ("their exam results of each exam with analysis
// ... similar to image 1" — a Class/Subject/Students/Average/Pass%/Full
// Marks/A+/A/Failed breakdown table, plus a growth/fall trend curve).
// getResultsByTeacher() above rolls a teacher up to ONE row per (subject,
// examination) across every class they teach it in — not fine-grained
// enough for a per-class/division table. Grade-band counts have no
// materialized source at subject granularity (mv_exam_subject_stats has
// none; only whole-exam `results` does, via computeResults()) so they're
// computed here on the fly against the institution's own grade scale, the
// same min_percent/max_percent range-match computeResults() itself uses
// (modules/examination/service.ts) — no new grading logic invented.
// ---------------------------------------------------------------------------
export interface TeacherClassSubjectReportRow {
  class_id: string; class_name: string;
  section_id: string | null; section_name: string | null;
  subject_id: string; subject_name: string;
  students: number;
  average_marks: number | null;
  full_marks: number;
  pass_percentage: number | null;
  grade_counts: Record<string, number>;
  failed_count: number;
}

export interface TeacherExamReport {
  examination_id: string;
  examination_name: string;
  overall_percentage: number | null;
  overall_pass_percentage: number | null;
  rows: TeacherClassSubjectReportRow[];
}

/** One row per (class, division, subject) this teacher is the
 *  subject_teacher for, within the given examination, restricted to
 *  students actually enrolled (student_enrollments, status='active') in
 *  that exact class/division — so "Students" reflects the real roster size
 *  (matches image 1's "33" column), not just how many happen to have a
 *  mark entered yet. Returns null if the examination doesn't exist; an
 *  empty `rows` array (not null) if the teacher has no subject_teacher
 *  assignments covering this exam's subjects — not an error, just nothing
 *  to show yet. */
export async function getTeacherExamReport(
  institutionId: string, authUserId: string, teacherUserId: string, examinationId: string
): Promise<TeacherExamReport | null> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: examRows } = await scoped.query<{ name: string; academic_year_id: string; grade_scale_id: string | null }>(
      "select name, academic_year_id, grade_scale_id from examinations where id = $1",
      [examinationId]
    );
    if (examRows.length === 0) return null;
    const { name: examinationName, academic_year_id: academicYearId, grade_scale_id: gradeScaleId } = examRows[0];

    const { rows: bandRows } = gradeScaleId
      ? await scoped.query<{ min_percent: string; max_percent: string; grade_label: string }>(
          "select min_percent, max_percent, grade_label from grade_bands where grade_scale_id = $1 order by min_percent desc",
          [gradeScaleId]
        )
      : { rows: [] as { min_percent: string; max_percent: string; grade_label: string }[] };
    const bands = bandRows.map((b) => ({ min: Number(b.min_percent), max: Number(b.max_percent), label: b.grade_label }));
    // §8 half-open band resolution — same resolver computeResults() uses.
    const bandFor = (pct: number) => resolveGradeBand(bands.map((b) => ({ ...b, min_percent: b.min, max_percent: b.max })), pct)?.label ?? null;

    const { rows: assignments } = await scoped.query<{
      class_id: string; class_name: string; section_id: string | null; section_name: string | null;
      subject_id: string; subject_name: string;
    }>(
      `select distinct ta.class_id, c.name as class_name, ta.section_id, sec.name as section_name,
              ta.subject_id, sub.name as subject_name
         from teacher_assignments ta
         join classes c on c.id = ta.class_id
         left join sections sec on sec.id = ta.section_id
         join subjects sub on sub.id = ta.subject_id
        where ta.user_id = $1 and ta.role_type = 'subject_teacher' and ta.academic_year_id = $2
              and exists (select 1 from exam_subjects es where es.examination_id = $3 and es.subject_id = ta.subject_id)
        order by c.name, sec.name, sub.name`,
      [teacherUserId, academicYearId, examinationId]
    );

    const rows: TeacherClassSubjectReportRow[] = [];
    let sumMarks = 0, sumMax = 0, sumPassed = 0, sumMarked = 0;

    for (const a of assignments) {
      const { rows: examSubjectRows } = await scoped.query<{ id: string; max_marks: string; pass_marks: string }>(
        `select es.id, ${examSubjectGradeMarkSql("es", "$3::uuid", "max_marks")} as max_marks,
                ${examSubjectGradeMarkSql("es", "$3::uuid", "pass_marks")} as pass_marks
           from exam_subjects es where es.examination_id = $1 and es.subject_id = $2`,
        [examinationId, a.subject_id, a.class_id]
      );
      if (examSubjectRows.length === 0) continue;
      const examSubjectId = examSubjectRows[0].id;
      const maxMarks = Number(examSubjectRows[0].max_marks);
      const passMarks = Number(examSubjectRows[0].pass_marks);

      // §Analytics-live-marks bugfix (sibling of migration 0062's
      // mv_exam_subject_stats fix): no entry_status filter here either —
      // a mark is "marked" once it has marks_obtained recorded, same as
      // everywhere else post-0054. The old `entry_status in ('approved',
      // 'locked')` filter meant this teacher-wise report always saw zero
      // marks, since that workflow's later states are no longer reachable
      // from the UI (see modules/examination/service.ts's own "Mark
      // workflow (superseded)" comment).
      const { rows: studentRows } = await scoped.query<{ marks_obtained: string | null; is_absent: boolean }>(
        `select m.marks_obtained, coalesce(m.is_absent, false) as is_absent
           from student_enrollments se
           left join marks m on m.exam_subject_id = $1 and m.student_id = se.student_id
          where se.status = 'active' and se.academic_year_id = $2 and se.class_id = $3
                and ($4::uuid is null or se.section_id = $4)`,
        [examSubjectId, academicYearId, a.class_id, a.section_id]
      );

      const total = studentRows.length;
      const marked = studentRows.filter((r) => r.marks_obtained !== null && !r.is_absent);
      const markedCount = marked.length;
      const sumObtained = marked.reduce((s, r) => s + Number(r.marks_obtained), 0);
      const avg = markedCount > 0 ? sumObtained / markedCount : null;
      const passedCount = marked.filter((r) => Number(r.marks_obtained) >= passMarks).length;
      const passPct = markedCount > 0 ? Math.round((passedCount / markedCount) * 10000) / 100 : null;
      const failedCount = markedCount - passedCount;

      const gradeCounts: Record<string, number> = {};
      for (const r of marked) {
        const pct = (Number(r.marks_obtained) / maxMarks) * 100;
        const label = bandFor(pct);
        if (label) gradeCounts[label] = (gradeCounts[label] ?? 0) + 1;
      }

      rows.push({
        class_id: a.class_id, class_name: a.class_name, section_id: a.section_id, section_name: a.section_name,
        subject_id: a.subject_id, subject_name: a.subject_name,
        students: total,
        average_marks: avg !== null ? Math.round(avg * 100) / 100 : null,
        full_marks: maxMarks, pass_percentage: passPct, grade_counts: gradeCounts, failed_count: failedCount,
      });

      if (markedCount > 0) {
        sumMarks += sumObtained; sumMax += markedCount * maxMarks;
        sumPassed += passedCount; sumMarked += markedCount;
      }
    }

    return {
      examination_id: examinationId, examination_name: examinationName,
      overall_percentage: sumMax > 0 ? Math.round((sumMarks / sumMax) * 10000) / 100 : null,
      overall_pass_percentage: sumMarked > 0 ? Math.round((sumPassed / sumMarked) * 10000) / 100 : null,
      rows,
    };
  });
}

export interface TeacherPerformanceTrendPoint {
  examinationId: string; examinationName: string; percentage: number; date: string | null;
}

/** "a curve that shows growth and fall" (§Teacher-Profile) — this teacher's
 *  own weighted-average percentage (sum of marks obtained / sum of max
 *  marks, across every student-subject entry in their own subject_teacher
 *  assignments — same weighting convention getResultsByTeacher() uses)
 *  collapsed to ONE point per examination, oldest-to-newest, for a single
 *  trend line. Marks are attributed via student_enrollments matching each
 *  assignment's own class/division (not just subject+year) so a teacher who
 *  teaches the same subject in two different classes is correctly summed
 *  once per student, not double-counted. Only examinations with at least
 *  one of this teacher's own marks recorded appear. */
export async function getTeacherPerformanceTrend(
  institutionId: string, authUserId: string, teacherUserId: string, limit = 10
): Promise<TeacherPerformanceTrendPoint[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; name: string; date: string | null; sum_marks: string | null; sum_max: string | null }>(
      `select e.id, e.name, coalesce(e.start_date::text, e.created_at::text) as date,
              sum(m.marks_obtained) as sum_marks,
              sum(${examSubjectGradeMarkSql("es", "se.class_id", "max_marks")}) as sum_max
         from examinations e
         join exam_subjects es on es.examination_id = e.id
         join teacher_assignments ta on ta.subject_id = es.subject_id and ta.role_type = 'subject_teacher'
              and ta.academic_year_id = e.academic_year_id and ta.user_id = $1
         join student_enrollments se on se.class_id = ta.class_id
              and (ta.section_id is null or se.section_id = ta.section_id)
              and se.academic_year_id = e.academic_year_id and se.status = 'active'
         join marks m on m.exam_subject_id = es.id and m.student_id = se.student_id
              -- §Analytics-live-marks bugfix — see getResultsByTeacher's
              -- comment above; same stale entry_status filter removed here.
              and m.is_absent = false
        where e.institution_id = $2
        group by e.id, e.name, date
        having sum(m.marks_obtained) is not null
        order by date desc nulls last
        limit $3`,
      [teacherUserId, institutionId, limit]
    );
    return rows
      .map((r) => ({
        examinationId: r.id, examinationName: r.name, date: r.date,
        percentage: r.sum_max && Number(r.sum_max) > 0 ? Math.round((Number(r.sum_marks) / Number(r.sum_max)) * 10000) / 100 : 0,
      }))
      .reverse(); // oldest -> newest, left-to-right on a trend chart
  });
}

// ---------------------------------------------------------------------------
// Result Analysis — Subject-wise (grouped by Grade/class, never merged
// across grades — a "Std 6 Maths" score distribution is not comparable to
// a "Std 10 Maths" one) and the Class-wise marks-distribution histogram.
// Both added for the Result Analysis & Reporting spec's remaining two
// report levels; everything above this point in the file already covered
// School/Section/Grade("class")/Stage("section")/Teacher-wise.
// ---------------------------------------------------------------------------
export interface SubjectBelowThresholdRow { student_id: string; student_name: string; marks_obtained: number; percentage: number }
export interface SubjectGradeGroupRow {
  class_id: string; class_name: string;
  subject_id: string; subject_name: string;
  // Education Type follow-up — which curriculum track this subject
  // belongs to; null unless the institution is in 'both' mode.
  track: "academic" | "islamic" | null;
  max_marks: number;
  count: number; average_percent: number | null; max_obtained: number | null; min_obtained: number | null;
  pass_count: number; fail_count: number; pass_percentage: number | null;
  // Top 2-3 bands by rank (min_percent desc) that actually have at least
  // one student in them for this subject — never hardcoded label names
  // (§K); the caller decides how many of these to show.
  top_band_counts: { grade_label: string; color: string | null; count: number }[];
  // Weakest-first (ascending percentage) — capped so a large class doesn't
  // return its entire roster.
  below_threshold: SubjectBelowThresholdRow[];
}

/** "Subject wise" analysis, grouped by Grade (class) per the Result
 *  Analysis spec — a subject's stats are only ever meaningful within one
 *  grade level, so this never merges "Std 6 Maths" and "Std 10 Maths" into
 *  one row the way a naive subject-only group-by would. Restricted to
 *  students actually enrolled (student_enrollments, status='active') in
 *  the exact class/division this exam_classes row covers, matching
 *  getTeacherExamReport()'s own "Students" roster-size convention. Pass/
 *  fail always goes through isPass() against this subject's own
 *  pass_marks; grade bands always through the exam's own grade_scale_id —
 *  never a literal threshold or label here. */
async function getSubjectWiseByGradeImpl(
  institutionId: string, authUserId: string, examinationId: string, belowThresholdLimit = 15
): Promise<SubjectGradeGroupRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: examRow } = await scoped.query<{ academic_year_id: string; grade_scale_id: string | null }>(
      "select academic_year_id, grade_scale_id from examinations where id = $1", [examinationId]
    );
    if (examRow.length === 0) return [];
    const { academic_year_id: academicYearId, grade_scale_id: gradeScaleId } = examRow[0];

    const { rows: bandRows } = gradeScaleId
      ? await scoped.query<{ min_percent: string; max_percent: string; grade_label: string; color: string | null }>(
          "select min_percent, max_percent, grade_label, color from grade_bands where grade_scale_id = $1 order by min_percent desc",
          [gradeScaleId]
        )
      : { rows: [] as { min_percent: string; max_percent: string; grade_label: string; color: string | null }[] };
    const bands = bandRows.map((b) => ({ min: Number(b.min_percent), max: Number(b.max_percent), label: b.grade_label, color: b.color }));
    // §8 half-open band resolution — same resolver computeResults() uses.
    const bandFor = (pct: number) => resolveGradeBand(bands.map((b) => ({ ...b, min_percent: b.min, max_percent: b.max })), pct);

    const { rows } = await scoped.query<{
      class_id: string; class_name: string; sort_order: number;
      subject_id: string; subject_name: string; max_marks: string; pass_marks: string; track: "academic" | "islamic" | null;
      student_id: string; student_name: string; marks_obtained: string | null; is_absent: boolean;
    }>(
      `select distinct c.id as class_id, c.name as class_name, c.sort_order,
              es.subject_id, sub.name as subject_name,
              ${examSubjectGradeMarkSql("es", "ec.class_id", "max_marks")} as max_marks,
              ${examSubjectGradeMarkSql("es", "ec.class_id", "pass_marks")} as pass_marks, sub.track,
              se.student_id, s.full_name as student_name, m.marks_obtained, coalesce(m.is_absent, false) as is_absent
         from exam_classes ec
         join classes c on c.id = ec.class_id
         join exam_subjects es on es.examination_id = ec.examination_id
         join subjects sub on sub.id = es.subject_id
         join student_enrollments se on se.class_id = ec.class_id and se.academic_year_id = $2 and se.status = 'active'
              and (ec.section_id is null or se.section_id = ec.section_id)
         join students s on s.id = se.student_id
         -- Live (§CS.4 / MMP follow-up): any saved mark counts — approval and
         -- locking are later, optional steps, never a gate on analysis.
         left join marks m on m.exam_subject_id = es.id and m.student_id = se.student_id
        where ec.examination_id = $1
          -- migration 0056: only subjects set for this grade.
          and ${examSubjectAppliesToClassSql("es", "ec.class_id")}
        order by c.sort_order, sub.name, s.full_name`,
      [examinationId, academicYearId]
    );

    interface Bucket {
      class_id: string; class_name: string; subject_id: string; subject_name: string; track: "academic" | "islamic" | null;
      max_marks: number; pass_marks: number;
      entries: { student_id: string; student_name: string; marks_obtained: number | null; is_absent: boolean }[];
    }
    const buckets = new Map<string, Bucket>();
    for (const r of rows) {
      const key = `${r.class_id}::${r.subject_id}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          class_id: r.class_id, class_name: r.class_name, subject_id: r.subject_id, subject_name: r.subject_name,
          track: r.track, max_marks: Number(r.max_marks), pass_marks: Number(r.pass_marks), entries: [],
        });
      }
      buckets.get(key)!.entries.push({
        student_id: r.student_id, student_name: r.student_name,
        marks_obtained: r.marks_obtained !== null ? Number(r.marks_obtained) : null, is_absent: r.is_absent,
      });
    }

    return Array.from(buckets.values()).map((b): SubjectGradeGroupRow => {
      const passPct = b.max_marks > 0 ? (b.pass_marks / b.max_marks) * 100 : 0;
      const marked = b.entries.filter((e) => e.marks_obtained !== null && !e.is_absent);
      const pctOf = (v: number) => (b.max_marks > 0 ? (v / b.max_marks) * 100 : 0);

      const bandCounts = new Map<string, number>();
      const belowThreshold: SubjectBelowThresholdRow[] = [];
      let passCount = 0;
      let sum = 0, max = -Infinity, min = Infinity;
      for (const e of marked) {
        const v = e.marks_obtained!;
        sum += v; max = Math.max(max, v); min = Math.min(min, v);
        const pct = pctOf(v);
        const band = bandFor(pct);
        if (band) bandCounts.set(band.label, (bandCounts.get(band.label) ?? 0) + 1);
        if (isPass(pct, passPct)) {
          passCount++;
        } else {
          belowThreshold.push({ student_id: e.student_id, student_name: e.student_name, marks_obtained: v, percentage: Math.round(pct * 100) / 100 });
        }
      }
      belowThreshold.sort((a, b2) => a.percentage - b2.percentage);

      const topBandCounts = bands
        .filter((band) => bandCounts.has(band.label))
        .slice(0, 3)
        .map((band) => ({ grade_label: band.label, color: band.color, count: bandCounts.get(band.label)! }));

      return {
        class_id: b.class_id, class_name: b.class_name, subject_id: b.subject_id, subject_name: b.subject_name,
        track: b.track,
        max_marks: b.max_marks,
        count: marked.length,
        average_percent: marked.length > 0 ? Math.round((sum / marked.length / b.max_marks) * 10000) / 100 : null,
        max_obtained: marked.length > 0 ? max : null, min_obtained: marked.length > 0 ? min : null,
        pass_count: passCount, fail_count: marked.length - passCount,
        pass_percentage: marked.length > 0 ? Math.round((passCount / marked.length) * 10000) / 100 : null,
        top_band_counts: topBandCounts,
        below_threshold: belowThreshold.slice(0, belowThresholdLimit),
      };
    }).sort((a, b) => a.class_name.localeCompare(b.class_name) || a.subject_name.localeCompare(b.subject_name));
  });
}

export async function getSubjectWiseByGrade(institutionId: string, authUserId: string, examinationId: string, belowThresholdLimit = 15): Promise<SubjectGradeGroupRow[]> {
  return cached(
    ["subject-wise-by-grade", institutionId, examinationId, belowThresholdLimit],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getSubjectWiseByGradeImpl(institutionId, authUserId, examinationId, belowThresholdLimit),
  );
}

// ---------------------------------------------------------------------------
// Class-wise marks-distribution histogram — bucket edges built dynamically
// from the tenant's own GradeBand rows (never hardcoded cutoffs), plus a
// final synthetic "Below PassPct" bucket per the spec.
// ---------------------------------------------------------------------------
export interface HistogramBucket { label: string; count: number; color: string }

async function getClassMarksHistogramImpl(
  institutionId: string, authUserId: string, examinationId: string, classId: string
): Promise<HistogramBucket[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: examRow } = await scoped.query<{ academic_year_id: string; grade_scale_id: string | null }>(
      "select academic_year_id, grade_scale_id from examinations where id = $1", [examinationId]
    );
    if (examRow.length === 0) return [];
    const { grade_scale_id: gradeScaleId } = examRow[0];

    const { rows: bandRows } = gradeScaleId
      ? await scoped.query<{ grade_label: string; color: string | null; min_percent: string }>(
          "select grade_label, color, min_percent from grade_bands where grade_scale_id = $1 order by min_percent desc",
          [gradeScaleId]
        )
      : { rows: [] as { grade_label: string; color: string | null; min_percent: string }[] };

    const { rows: countRows } = await scoped.query<{ grade_band_id: string | null; count: string }>(
      `select r.grade_band_id, count(*)::int as count
         from results r
         join student_enrollments se on se.student_id = r.student_id and se.academic_year_id = (select academic_year_id from examinations where id = r.examination_id) and se.status = 'active'
        where r.examination_id = $1 and se.class_id = $2
        group by r.grade_band_id`,
      [examinationId, classId]
    );
    const { rows: bandIdRows } = gradeScaleId
      ? await scoped.query<{ id: string; grade_label: string }>("select id, grade_label from grade_bands where grade_scale_id = $1", [gradeScaleId])
      : { rows: [] as { id: string; grade_label: string }[] };
    const labelById = new Map(bandIdRows.map((b) => [b.id, b.grade_label]));
    const countByLabel = new Map<string, number>();
    for (const c of countRows) {
      const label = c.grade_band_id ? labelById.get(c.grade_band_id) : null;
      if (label) countByLabel.set(label, (countByLabel.get(label) ?? 0) + Number(c.count));
    }

    const buckets: HistogramBucket[] = bandRows.map((b) => ({
      label: b.grade_label, count: countByLabel.get(b.grade_label) ?? 0, color: b.color ?? PASS_COLOR,
    }));

    const { rows: instRow } = await scoped.query<{ pass_pct: string }>("select pass_pct from institutions where id = $1", [institutionId]);
    const passPct = Number(instRow[0]?.pass_pct ?? 35);
    const { rows: belowRow } = await scoped.query<{ count: string }>(
      `select count(*)::int as count from results r
        join student_enrollments se on se.student_id = r.student_id and se.academic_year_id = (select academic_year_id from examinations where id = r.examination_id) and se.status = 'active'
        where r.examination_id = $1 and se.class_id = $2 and r.percentage < $3`,
      [examinationId, classId, passPct]
    );
    buckets.push({ label: `Below ${passPct}% (PassPct)`, count: Number(belowRow[0]?.count ?? 0), color: FAIL_COLOR });

    return buckets;
  });
}

export async function getClassMarksHistogram(institutionId: string, authUserId: string, examinationId: string, classId: string): Promise<HistogramBucket[]> {
  return cached(
    ["result-marks-histogram", institutionId, examinationId, classId],
    [resultAnalysisTag(institutionId, examinationId)],
    () => getClassMarksHistogramImpl(institutionId, authUserId, examinationId, classId),
  );
}

// ---------------------------------------------------------------------------
// Daily Assessment analysis (§Daily-assessment-analytics — "daily assessments
// are not still shown in the result analytics... only a button with the title
// Daily assessments 2026-27, if clicked it will take to the page where all
// daily assessments' results are available month-wise, latest on top... a
// chart that shows growth and fall")
//
// Daily Assessment registers (migration 0048) never write to `marks` /
// `results` / mv_exam_subject_stats — their marks live in
// daily_assessment_marks, keyed per (date, class, subject) session — so every
// read on this page's Result Analysis tabs was structurally 0 for them, not
// just stale. Rather than bolt them into the exam-centric rollups, they get
// their own page fed by this one live query: one row per (monthly register,
// class, subject) with the raw sums, and the page aggregates up to month /
// class / subject in TS so teacher-scope filtering (allowedClassIds) can be
// applied at row level exactly as the main Analytics page does. No
// unstable_cache: the register's own pages already read these tables live
// ("automatically update... as marks are entered"), and this must agree with
// them to the minute.
// ---------------------------------------------------------------------------
export interface DailyAssessmentAnalysisRow {
  examination_id: string; examination_name: string; start_date: string | null;
  class_id: string; class_name: string; subject_id: string; subject_name: string;
  sessions: number;            // completed (date, class, subject) sessions
  marks_count: number;         // non-absent marks entered
  students_assessed: number;   // distinct students with ≥1 non-absent mark
  total_obtained: number;
  total_max: number;           // sum of each session's max_marks, once per non-absent mark
}

export async function getDailyAssessmentAnalysis(
  institutionId: string, authUserId: string, academicYearId: string
): Promise<DailyAssessmentAnalysisRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{
      examination_id: string; examination_name: string; start_date: string | null;
      class_id: string; class_name: string; subject_id: string; subject_name: string;
      sessions: string; marks_count: string; students_assessed: string; total_obtained: string; total_max: string;
    }>(
      `select e.id as examination_id, e.name as examination_name, e.start_date::text as start_date,
              da.class_id, c.name as class_name, da.subject_id, sub.name as subject_name,
              count(distinct da.id) as sessions,
              count(dam.id) filter (where not dam.is_absent and dam.marks_obtained is not null) as marks_count,
              count(distinct dam.student_id) filter (where not dam.is_absent and dam.marks_obtained is not null) as students_assessed,
              coalesce(sum(dam.marks_obtained) filter (where not dam.is_absent), 0) as total_obtained,
              coalesce(sum(da.max_marks) filter (where dam.id is not null and not dam.is_absent and dam.marks_obtained is not null), 0) as total_max
         from examinations e
         join exam_types et on et.id = e.exam_type_id and et.is_daily_assessment
         join daily_assessments da on da.examination_id = e.id and da.status = 'completed'
         join classes c on c.id = da.class_id
         join subjects sub on sub.id = da.subject_id
         left join daily_assessment_marks dam on dam.daily_assessment_id = da.id
        where e.institution_id = $1 and e.academic_year_id = $2
        group by e.id, e.name, e.start_date, da.class_id, c.name, da.subject_id, sub.name
        order by e.start_date desc nulls last, e.created_at desc, c.name, sub.name`,
      [institutionId, academicYearId]
    );
    return rows.map((r) => ({
      examination_id: r.examination_id, examination_name: r.examination_name, start_date: r.start_date,
      class_id: r.class_id, class_name: r.class_name, subject_id: r.subject_id, subject_name: r.subject_name,
      sessions: Number(r.sessions), marks_count: Number(r.marks_count), students_assessed: Number(r.students_assessed),
      total_obtained: Number(r.total_obtained), total_max: Number(r.total_max),
    }));
  });
}

/** The academic years that have at least one Daily Assessment register —
 *  the page's year picker only offers those, so "Daily assessments 2026-27"
 *  is never a button to an empty page. Ordered newest first, `is_current`
 *  carried so the page can default to the current year. */
export async function listDailyAssessmentYears(
  institutionId: string, authUserId: string
): Promise<Array<{ id: string; name: string; is_current: boolean; register_count: number }>> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<{ id: string; name: string; is_current: boolean; register_count: string }>(
      `select ay.id, ay.name, ay.is_current, count(e.id) as register_count
         from academic_years ay
         join examinations e on e.academic_year_id = ay.id
         join exam_types et on et.id = e.exam_type_id and et.is_daily_assessment
        where ay.institution_id = $1
        group by ay.id, ay.name, ay.is_current, ay.start_date
        order by ay.start_date desc`,
      [institutionId]
    );
    return rows.map((r) => ({ id: r.id, name: r.name, is_current: r.is_current, register_count: Number(r.register_count) }));
  });
}

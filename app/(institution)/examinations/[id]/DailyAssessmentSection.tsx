import AddDailyAssessmentForm, { type ClassOption, type SubjectOption } from "./AddDailyAssessmentForm";
import DailyAssessmentRegisterTable from "./DailyAssessmentRegisterTable";
import DailyAssessmentFilters from "./DailyAssessmentFilters";
import DailySeriesGrid from "./DailySeriesGrid";
import { BarChart, type ChartDatum } from "../../../components/charts/ResultCharts";
import { PASS_COLOR, FAIL_COLOR } from "../../../../modules/examination/service";
import type {
  DailyAssessmentRow, DailyConsolidatedRow, DailyAssessmentSubjectAnalysisRow,
  DailyAssessmentClassAnalysisRow, DailyAssessmentStudentAnalysisRow, DailySeriesColumn, DailySeriesStudent,
} from "../../../../modules/examination/service";

function fmt(n: string | number | null) {
  if (n === null) return "—";
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

/** §"let all the analysis be with suitable visual representations" — these
 *  tables have no per-row grade band handy (Daily Assessment's own grade
 *  scale isn't fetched for the subject/class/student aggregates below), so
 *  bars are colored on a simple 3-tier percentage read rather than inventing
 *  a literal hex per band: PASS_COLOR/FAIL_COLOR (the one legitimate fixed
 *  color pair, per ResultCharts.tsx's COLOR RULE) at the pass/fail ends,
 *  amber in between. The consolidated-result chart uses each row's own
 *  grade_color when available (already resolved server-side) instead. */
const AMBER = "rgb(var(--decor-2-rgb, 234, 88, 12))";
function colorForPercent(pct: number): string {
  if (pct >= 75) return PASS_COLOR;
  if (pct >= 50) return AMBER;
  return FAIL_COLOR;
}

/** The whole Daily Assessment register for one month — everything the spec
 *  asks for lives on this one page (register, consolidated result, monthly
 *  analysis) rather than spread across several new routes, matching "avoid
 *  unnecessary separate tables or modules" applied to the UI too. */
export default function DailyAssessmentSection({
  examinationId, examinationTitle, canManage, classes, subjectsByClass, allSubjects, entries,
  classParam, subjectParam, consolidated, seriesGrid, subjectAnalysis, classAnalysis, studentAnalysis,
}: {
  examinationId: string;
  examinationTitle: string;
  canManage: boolean;
  classes: ClassOption[];
  subjectsByClass: Record<string, SubjectOption[]>;
  allSubjects: SubjectOption[];
  entries: DailyAssessmentRow[];
  classParam: string;
  subjectParam: string;
  consolidated: DailyConsolidatedRow[];
  seriesGrid: { columns: DailySeriesColumn[]; students: DailySeriesStudent[] };
  subjectAnalysis: DailyAssessmentSubjectAnalysisRow[];
  classAnalysis: DailyAssessmentClassAnalysisRow[];
  studentAnalysis: DailyAssessmentStudentAnalysisRow[];
}) {
  return (
    <div className="space-y-6">
      {canManage ? (
        <section className="rounded-card border bg-white p-5">
          <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">Add today&apos;s assessment</h2>
          <p className="mb-3 text-xs text-zinc-500">
            Conducted based on the portion completed that day — the same subject can be assessed again on a later day.
          </p>
          <AddDailyAssessmentForm examinationId={examinationId} classes={classes} subjectsByClass={subjectsByClass} allSubjects={allSubjects} />
        </section>
      ) : null}

      <section className="overflow-hidden rounded-2xl border bg-white">
        <h2 className="px-5 pt-5 text-sm font-semibold text-[var(--heading)]">Register</h2>
        <div className="overflow-x-auto p-5 pt-3">
          <DailyAssessmentRegisterTable
            entries={entries} examinationId={examinationId}
            classes={classes} subjectsByClass={subjectsByClass} allSubjects={allSubjects} canManage={canManage}
          />
        </div>
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">Series-wise result</h2>
        <p className="mb-3 text-xs text-zinc-500">One column per assessment, numbered from the class&apos;s first daily assessment. AB = absent. Uses the class and subject selected below.</p>
        {classParam ? (
          <DailySeriesGrid title={examinationTitle} columns={seriesGrid.columns} students={seriesGrid.students} />
        ) : (
          <p className="text-sm text-zinc-500">Choose a class in the filter below to see the series-wise result.</p>
        )}
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">Monthly consolidated result</h2>
        <p className="mb-3 text-xs text-zinc-500">Updates automatically as each day&apos;s marks are entered.</p>
        <div className="mb-3">
          <DailyAssessmentFilters classes={classes} subjects={allSubjects} classParam={classParam} subjectParam={subjectParam} />
        </div>
        {classParam ? (
          <div className="space-y-4">
            {consolidated.length > 0 ? (
              <BarChart
                orientation="horizontal"
                maxValue={100}
                valueFormat={(v) => `${Math.round(v * 10) / 10}%`}
                data={consolidated.map((r): ChartDatum => {
                  const max = Number(r.cumulative_max_marks);
                  const pct = max > 0 ? (Number(r.cumulative_marks_obtained) / max) * 100 : 0;
                  return { label: r.student_name, value: pct, color: r.grade_color ?? colorForPercent(pct) };
                })}
              />
            ) : null}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
                <tr>
                  <th className="py-1.5 pr-4">Student</th>
                  <th className="py-1.5 pr-4">Daily mark</th>
                  <th className="py-1.5 pr-4">Cumulative mark</th>
                  <th className="py-1.5 pr-4">Grade</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {consolidated.map((r) => (
                  <tr key={r.student_id}>
                    <td className="py-1.5 pr-4 text-zinc-900">{r.student_name}</td>
                    <td className="py-1.5 pr-4">{r.latest_marks_obtained !== null ? `${fmt(r.latest_marks_obtained)}/${fmt(r.latest_max_marks)}` : "—"}</td>
                    <td className="py-1.5 pr-4">{fmt(r.cumulative_marks_obtained)}/{fmt(r.cumulative_max_marks)}</td>
                    <td className="py-1.5 pr-4">
                      {r.grade_label ? (
                        <span className="rounded-full px-2 py-0.5 text-xs font-medium text-white" style={{ backgroundColor: r.grade_color ?? "#71717a" }}>{r.grade_label}</span>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
                {consolidated.length === 0 ? (
                  <tr><td colSpan={4} className="py-4 text-center text-zinc-500">No completed sessions for this class yet.</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
          </div>
        ) : (
          <p className="text-sm text-zinc-500">Choose a class above to see its consolidated result.</p>
        )}
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-3 text-sm font-semibold text-[var(--heading)]">Monthly analysis — subject-wise</h2>
        {subjectAnalysis.length > 0 ? (
          <div className="mb-4">
            <BarChart
              orientation="horizontal"
              maxValue={100}
              valueFormat={(v) => `${Math.round(v * 10) / 10}%`}
              data={subjectAnalysis.map((s): ChartDatum => ({
                label: s.subject_name, value: s.avg_percent, color: colorForPercent(s.avg_percent),
              }))}
            />
          </div>
        ) : null}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
              <tr>
                <th className="py-1.5 pr-4">Subject</th>
                <th className="py-1.5 pr-4">Sessions</th>
                <th className="py-1.5 pr-4">Portions conducted</th>
                <th className="py-1.5 pr-4">Avg %</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {subjectAnalysis.map((s) => (
                <tr key={s.subject_id}>
                  <td className="py-1.5 pr-4 text-zinc-900">{s.subject_name}</td>
                  <td className="py-1.5 pr-4">{s.sessions_conducted}</td>
                  <td className="py-1.5 pr-4 max-w-md truncate" title={s.portions.join(", ")}>{s.portions.join(", ") || "—"}</td>
                  <td className="py-1.5 pr-4">{s.avg_percent}%</td>
                </tr>
              ))}
              {subjectAnalysis.length === 0 ? (
                <tr><td colSpan={4} className="py-4 text-center text-zinc-500">No completed sessions yet.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-3 text-sm font-semibold text-[var(--heading)]">Monthly analysis — class-wise</h2>
        {classAnalysis.length > 0 ? (
          <div className="mb-4">
            <BarChart
              orientation="horizontal"
              maxValue={100}
              valueFormat={(v) => `${Math.round(v * 10) / 10}%`}
              data={classAnalysis.map((c): ChartDatum => ({
                label: c.class_name, value: c.avg_percent, color: colorForPercent(c.avg_percent),
              }))}
            />
          </div>
        ) : null}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
              <tr>
                <th className="py-1.5 pr-4">Class</th>
                <th className="py-1.5 pr-4">Sessions</th>
                <th className="py-1.5 pr-4">Avg %</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {classAnalysis.map((c) => (
                <tr key={c.class_id}>
                  <td className="py-1.5 pr-4 text-zinc-900">{c.class_name}</td>
                  <td className="py-1.5 pr-4">{c.sessions_conducted}</td>
                  <td className="py-1.5 pr-4">{c.avg_percent}%</td>
                </tr>
              ))}
              {classAnalysis.length === 0 ? (
                <tr><td colSpan={3} className="py-4 text-center text-zinc-500">No completed sessions yet.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">Monthly analysis — student-wise</h2>
        <p className="mb-3 text-xs text-zinc-500">Uses the class selected above.</p>
        {classParam ? (
          <div className="space-y-4">
            {studentAnalysis.length > 0 ? (
              <BarChart
                orientation="horizontal"
                maxValue={100}
                valueFormat={(v) => `${Math.round(v * 10) / 10}%`}
                data={studentAnalysis.map((s): ChartDatum => ({
                  label: s.student_name, value: s.avg_percent, color: colorForPercent(s.avg_percent),
                }))}
              />
            ) : null}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
                <tr>
                  <th className="py-1.5 pr-4">Student</th>
                  <th className="py-1.5 pr-4">Sessions taken</th>
                  <th className="py-1.5 pr-4">Cumulative mark</th>
                  <th className="py-1.5 pr-4">Avg %</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {studentAnalysis.map((s) => (
                  <tr key={s.student_id}>
                    <td className="py-1.5 pr-4 text-zinc-900">{s.student_name}</td>
                    <td className="py-1.5 pr-4">{s.sessions_taken}</td>
                    <td className="py-1.5 pr-4">{fmt(s.cumulative_marks_obtained)}/{fmt(s.cumulative_max_marks)}</td>
                    <td className="py-1.5 pr-4">{s.avg_percent}%</td>
                  </tr>
                ))}
                {studentAnalysis.length === 0 ? (
                  <tr><td colSpan={4} className="py-4 text-center text-zinc-500">No completed sessions for this class yet.</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
          </div>
        ) : (
          <p className="text-sm text-zinc-500">Choose a class above to see student-wise analysis.</p>
        )}
      </section>
    </div>
  );
}

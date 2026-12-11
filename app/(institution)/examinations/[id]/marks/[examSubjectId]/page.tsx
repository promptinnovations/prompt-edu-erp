import Link from "next/link";
import { notFound } from "next/navigation";
import { requireRequestContext } from "../../../../../../services/request-context";
import { can } from "../../../../../../services/permissions/permission-service";
import { getExamination, listExamSubjects, getCeMarksGrid, getGradeBands } from "../../../../../../modules/examination/service";
import { listSubjects } from "../../../../../../modules/academic/service";
import { assertMarkEntryScope, getScopedMarksGrid } from "../../../../../../services/scope/teacher-scope-service";
import { formatMarks } from "../../../../../../services/format/marks";
import MarksGridForm from "./MarksGridForm";

export default async function MarksEntryPage({
  params,
}: {
  params: Promise<{ id: string; examSubjectId: string }>;
}) {
  const { id, examSubjectId } = await params;
  const ctx = await requireRequestContext();
  const institutionId = ctx.institutionId!;
  const authUserId = ctx.session.authUserId;

  const examination = await getExamination(institutionId, authUserId, id);
  if (!examination) notFound();

  const [examSubjects, subjects] = await Promise.all([
    listExamSubjects(institutionId, authUserId, id),
    listSubjects(institutionId, authUserId),
  ]);
  const examSubject = examSubjects.find((es) => es.id === examSubjectId);
  if (!examSubject) notFound();
  const subjectName = subjects.find((s) => s.id === examSubject.subject_id)?.name ?? "—";

  // §CS.2 "teachers should have mark entry to their respective class
  // only" -- shared with every mark-writing server action (actions.ts) so
  // the rule lives in one place; a failed check hides the page (notFound())
  // rather than throwing, same behavior as before.
  try {
    await assertMarkEntryScope(institutionId, authUserId, ctx.userId, ctx.permissions, examSubjectId);
  } catch {
    notFound();
  }

  const [grid, ce, gradeBands] = await Promise.all([
    getScopedMarksGrid(institutionId, authUserId, ctx.userId, ctx.permissions, examSubjectId),
    getCeMarksGrid(institutionId, authUserId, examSubjectId),
    examination.grade_scale_id ? getGradeBands(institutionId, authUserId, examination.grade_scale_id) : Promise.resolve([]),
  ]);
  const ceMax = ce.components.reduce((a, c) => a + Number(c.max_marks), 0);

  return (
    <div className="space-y-4">
      <Link href={`/examinations/${id}`} className="text-sm text-zinc-500 underline">
        ← Back to {examination.name}
      </Link>
      <h1 className="text-2xl font-semibold text-[var(--heading)]">
        {subjectName} — marks entry
      </h1>
      <p className="text-sm text-zinc-500">
        Max {formatMarks(examSubject.max_marks)}, pass {formatMarks(examSubject.pass_marks)}
        {ce.components.length > 0 ? ` · CE max ${formatMarks(ceMax)} (${ce.components.map((c) => `${c.name} /${formatMarks(c.max_marks)}`).join(", ")})` : ""}
        {examination.finalized_at ? " · Results archived — marks are read-only" : examination.marks_closed_at ? " · Mark entry closed" : ""}
      </p>

      <section className="rounded-card border bg-white p-5">
        <MarksGridForm
          students={grid}
          examinationId={id}
          examSubjectId={examSubjectId}
          ceComponents={ce.components.map((c) => ({ id: c.id, name: c.name, maxMarks: c.max_marks }))}
          ceMarks={ce.marks}
          maxMarks={examSubject.max_marks}
          gradeBands={gradeBands.map((b) => ({ min_percent: b.min_percent, max_percent: b.max_percent, grade_label: b.grade_label, color: b.color }))}
          canEnter={can(ctx.permissions, "marks.enter") && !examination.finalized_at}
          examinationClosed={Boolean(examination.marks_closed_at)}
          canCorrect={(ctx.isSuperAdmin || can(ctx.permissions, "marks.approve") || can(ctx.permissions, "settings.manage")) && !examination.finalized_at}
        />
      </section>
    </div>
  );
}

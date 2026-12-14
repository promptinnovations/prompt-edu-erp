/**
 * Migration 0079 — total / pass marks per subject AND grade. Report: "while
 * setting English total as 40 for grade 1, it comes the same for each class
 * even for 10th, for them it is 80".
 *
 * Covers: a subject can have a different total per grade; mark entry is
 * range-checked against the student's own grade; results use the grade's own
 * total as the denominator; other grades and the exam's own value are
 * untouched; a total below an already-entered mark is refused; saving the
 * scope plan keeps the per-grade totals; an exam that never sets a per-grade
 * value behaves exactly as before.
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
process.env.PGLITE_DATA_DIR = ":memory:";

import { getDbClient, __resetDbClientForTests } from "../../services/db/client";
import { applyMigrations } from "../../database/scripts/migrate";
import { applyPlatformSeeds, seedDemoInstitution, seedDemoUser } from "../../database/scripts/seed";
import { createClass, createSection, createSubject, assignSubjectToClass, getCurrentAcademicYear } from "../../modules/academic/service";
import { createStudent } from "../../modules/students/service";
import {
  listExamTypes, createExamination, saveExamScopePlan, listExamSubjects, listExamSubjectGradeMarks, saveExamSubjectGradeMarks,
  enterMarks, enterMarksAndRecompute, addExamSubjectLine, listStudentGradeMaxOverrides, getResults, getExaminationMarksMatrix, getMarksGrid,
} from "../../modules/examination/service";

let inst: string, adminAuth: string, adminUserId: string, yearId: string, examTypeId: string;
let c1: string, c10: string, s1: string, s10: string, english: string, maths: string;
let stu1: string, stu10: string;

async function enrol(studentId: string, classId: string, sectionId: string) {
  const db = await getDbClient();
  await db.withInstitutionContext({ institutionId: inst, authUserId: adminAuth }, (scoped) =>
    scoped.query(
      `insert into student_enrollments (institution_id, student_id, academic_year_id, class_id, section_id) values ($1, $2, $3, $4, $5)`,
      [inst, studentId, yearId, classId, sectionId]
    )
  );
}

beforeAll(async () => {
  __resetDbClientForTests();
  const db = await getDbClient();
  await applyMigrations(db);
  await applyPlatformSeeds(db);
  inst = await seedDemoInstitution(db, "gm-a");
  const admin = await seedDemoUser(db, inst, "admin@gm-a.example", "GM Admin", "institution_admin");
  adminAuth = admin.authUserId; adminUserId = admin.userId;
  yearId = (await getCurrentAcademicYear(inst, adminAuth))!.id;
  examTypeId = (await listExamTypes(inst, adminAuth)).find((t) => !t.is_daily_assessment)!.id;
  c1 = (await createClass(inst, adminAuth, adminUserId, { name: "GM 1", sortOrder: 1, stage: "LP" })).id;
  c10 = (await createClass(inst, adminAuth, adminUserId, { name: "GM 10", sortOrder: 10, stage: "HS" })).id;
  s1 = (await createSection(inst, adminAuth, adminUserId, { classId: c1, name: "A" })).id;
  s10 = (await createSection(inst, adminAuth, adminUserId, { classId: c10, name: "A" })).id;
  english = (await createSubject(inst, adminAuth, adminUserId, { name: "GM English" })).id;
  maths = (await createSubject(inst, adminAuth, adminUserId, { name: "GM Maths" })).id;
  for (const c of [c1, c10]) for (const s of [english, maths]) await assignSubjectToClass(inst, adminAuth, adminUserId, { classId: c, subjectId: s, isCore: true });
  stu1 = (await createStudent(inst, adminAuth, adminUserId, { admissionNumber: "GM1", fullName: "GM One" })).id;
  stu10 = (await createStudent(inst, adminAuth, adminUserId, { admissionNumber: "GM10", fullName: "GM Ten" })).id;
  await enrol(stu1, c1, s1);
  await enrol(stu10, c10, s10);
});

afterAll(() => { __resetDbClientForTests(); });

async function makeExam(name: string) {
  const exam = await createExamination(inst, adminAuth, adminUserId, { examTypeId, academicYearId: yearId, name });
  await saveExamScopePlan(inst, adminAuth, adminUserId, exam.id, {
    grades: [
      { classId: c1, sectionIds: [s1], subjectIds: [english, maths] },
      { classId: c10, sectionIds: [s10], subjectIds: [english, maths] },
    ],
    defaultMaxMarks: 100, defaultPassMarks: 35,
  });
  const es = await listExamSubjects(inst, adminAuth, exam.id);
  return { examId: exam.id, englishEs: es.find((e) => e.subject_id === english)!.id, mathsEs: es.find((e) => e.subject_id === maths)!.id };
}

describe("different total marks for the same subject in different grades", () => {
  it("English can be 40 for grade 1 and 80 for grade 10; other subjects stay at the exam value", async () => {
    const { examId, englishEs, mathsEs } = await makeExam("GM Term 1");
    await saveExamSubjectGradeMarks(inst, adminAuth, adminUserId, examId, {
      entries: [
        { examSubjectId: englishEs, classId: c1, maxMarks: 40, passMarks: 14 },
        { examSubjectId: englishEs, classId: c10, maxMarks: 80, passMarks: 28 },
      ],
    });
    const rows = await listExamSubjectGradeMarks(inst, adminAuth, examId);
    const get = (es: string, c: string) => rows.find((r) => r.examSubjectId === es && r.classId === c)!;
    expect(Number(get(englishEs, c1).maxMarks)).toBe(40);
    expect(Number(get(englishEs, c10).maxMarks)).toBe(80);
    expect(Number(get(englishEs, c10).passMarks)).toBe(28);
    expect(Number(get(mathsEs, c1).maxMarks)).toBe(100); // untouched
    expect(Number(get(mathsEs, c10).maxMarks)).toBe(100);
    // The exam subject's own default is unchanged.
    const es = await listExamSubjects(inst, adminAuth, examId);
    expect(Number(es.find((e) => e.id === englishEs)!.max_marks)).toBe(100);
  });

  it("mark entry is range-checked against the student's own grade, and results use that grade's total", async () => {
    const { examId, englishEs, mathsEs } = await makeExam("GM Term 2");
    await saveExamSubjectGradeMarks(inst, adminAuth, adminUserId, examId, {
      entries: [
        { examSubjectId: englishEs, classId: c1, maxMarks: 40, passMarks: 14 },
        { examSubjectId: englishEs, classId: c10, maxMarks: 80, passMarks: 28 },
      ],
    });
    // 45 is fine for grade 10 (max 80) but above grade 1's 40.
    await expect(enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu1, marksObtained: 45, isAbsent: false }])).rejects.toThrow(/between 0 and 40/);
    await enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu10, marksObtained: 45, isAbsent: false }]);
    await expect(enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu10, marksObtained: 81, isAbsent: false }])).rejects.toThrow(/between 0 and 80/);
    await enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu1, marksObtained: 30, isAbsent: false }]);
    await enterMarksAndRecompute(inst, adminAuth, adminUserId, mathsEs, [
      { studentId: stu1, marksObtained: 60, isAbsent: false }, { studentId: stu10, marksObtained: 60, isAbsent: false },
    ]);
    const res = await getResults(inst, adminAuth, examId);
    const r1 = res.find((r) => r.student_id === stu1)!;
    const r10 = res.find((r) => r.student_id === stu10)!;
    expect(Number(r1.max_total_marks)).toBe(140);  // 40 + 100
    expect(Number(r1.total_marks)).toBe(90);
    expect(Number(r10.max_total_marks)).toBe(180); // 80 + 100
    expect(Number(r10.total_marks)).toBe(105);
    // Consolidated matrix / grid carry the grade's own totals.
    const matrix = await getExaminationMarksMatrix(inst, adminAuth, examId, c1);
    expect(Number(matrix.find((m) => m.exam_subject_id === englishEs)!.max_marks)).toBe(40);
    const grid = await getMarksGrid(inst, adminAuth, englishEs);
    expect(Number(grid.find((g) => g.student_id === stu10)!.grade_max)).toBe(80);
    expect(Number(grid.find((g) => g.student_id === stu1)!.grade_max)).toBe(40);
  });

  it("refuses a total below a mark already entered in that grade, and pass above total", async () => {
    const { examId, englishEs } = await makeExam("GM Term 3");
    await enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu10, marksObtained: 70, isAbsent: false }]);
    await expect(saveExamSubjectGradeMarks(inst, adminAuth, adminUserId, examId, {
      entries: [{ examSubjectId: englishEs, classId: c10, maxMarks: 50, passMarks: 17 }],
    })).rejects.toThrow(/already entered/);
    await expect(saveExamSubjectGradeMarks(inst, adminAuth, adminUserId, examId, {
      entries: [{ examSubjectId: englishEs, classId: c1, maxMarks: 40, passMarks: 41 }],
    })).rejects.toThrow(/Pass marks can't be more/);
  });

  it("saving the scope plan again keeps the per-grade totals", async () => {
    const { examId, englishEs } = await makeExam("GM Term 4");
    await saveExamSubjectGradeMarks(inst, adminAuth, adminUserId, examId, {
      entries: [{ examSubjectId: englishEs, classId: c1, maxMarks: 40, passMarks: 14 }],
    });
    await saveExamScopePlan(inst, adminAuth, adminUserId, examId, {
      grades: [
        { classId: c1, sectionIds: [s1], subjectIds: [english, maths] },
        { classId: c10, sectionIds: [s10], subjectIds: [english, maths] },
      ],
    });
    const rows = await listExamSubjectGradeMarks(inst, adminAuth, examId);
    expect(Number(rows.find((r) => r.examSubjectId === englishEs && r.classId === c1)!.maxMarks)).toBe(40);
  });
});

describe("an exam that never sets per-grade totals behaves as before", () => {
  it("every grade uses the subject's own total", async () => {
    const { examId, englishEs } = await makeExam("GM Old style");
    const rows = await listExamSubjectGradeMarks(inst, adminAuth, examId);
    expect(rows.filter((r) => r.examSubjectId === englishEs).every((r) => Number(r.maxMarks) === 100 && !r.hasOwnValue)).toBe(true);
    await enterMarks(inst, adminAuth, adminUserId, englishEs, [
      { studentId: stu1, marksObtained: 95, isAbsent: false }, { studentId: stu10, marksObtained: 100, isAbsent: false },
    ]);
    await expect(enterMarks(inst, adminAuth, adminUserId, englishEs, [{ studentId: stu1, marksObtained: 101, isAbsent: false }])).rejects.toThrow(/between 0 and 100/);
  });
});

describe("bulk set-up / import honour per-grade totals", () => {
  it("set-up lines for the same subject with different totals per class; import limit follows the grade", async () => {
    const exam = await createExamination(inst, adminAuth, adminUserId, { examTypeId, academicYearId: yearId, name: "GM Bulk" });
    const db = await getDbClient();
    const ids = await db.withInstitutionContext({ institutionId: inst, authUserId: adminAuth }, async (scoped) => {
      const a = await addExamSubjectLine(inst, adminUserId, { examinationId: exam.id, classId: c1, subjectId: english, maxMarks: 40, passMarks: 14, ceMax: null }, scoped);
      const b = await addExamSubjectLine(inst, adminUserId, { examinationId: exam.id, classId: c10, subjectId: english, maxMarks: 80, passMarks: 28, ceMax: null }, scoped);
      return [a.examSubjectId, b.examSubjectId];
    });
    expect(ids[0]).toBe(ids[1]); // one exam subject, two grade totals
    const rows = await listExamSubjectGradeMarks(inst, adminAuth, exam.id);
    const eng = rows.filter((r) => r.subjectId === english);
    expect(Number(eng.find((r) => r.classId === c1)!.maxMarks)).toBe(40);
    expect(Number(eng.find((r) => r.classId === c10)!.maxMarks)).toBe(80);
    const overrides = await listStudentGradeMaxOverrides(inst, adminAuth);
    expect(overrides.get(`${ids[0]}::${stu10}`)).toBe(80);
    expect(overrides.get(`${ids[0]}::${stu1}`)).toBeUndefined(); // grade 1 uses the subject's own 40
  });
});

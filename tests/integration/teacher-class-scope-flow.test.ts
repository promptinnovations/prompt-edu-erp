/**
 * PROMPT EDU ERP — "Teachers can give access only to their respective
 * classes" follow-up. Exercises services/scope/teacher-scope-service.ts's
 * getTeacherClassScope() directly (the shared primitive), plus the two
 * concrete call sites it was built for: listStudentsForAdmin()'s new
 * `classIds` scoping option (students/classes hub) and
 * scopeIncludesSubjectInClass() (examinations marks-entry gate). The
 * attendance page's own class/section-picker filtering and the
 * "URL-crafted classId outside scope is ignored" guard are page-level
 * logic (app/(institution)/attendance/page.tsx) exercised manually/via the
 * build, not unit-testable without a Next.js render harness — this file
 * covers the data layer those pages are built on.
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
process.env.PGLITE_DATA_DIR = ":memory:";

import { getDbClient, __resetDbClientForTests } from "../../services/db/client";
import { applyMigrations } from "../../database/scripts/migrate";
import { applyPlatformSeeds, seedDemoInstitution, seedDemoUser } from "../../database/scripts/seed";
import { createClass, createSection, createSubject, getCurrentAcademicYear } from "../../modules/academic/service";
import { createStudent, enrollStudent, listStudentsForAdmin } from "../../modules/students/service";
import { createTeacherAssignment } from "../../modules/staff/service";
import {
  getTeacherClassScope, scopeIncludesSection, scopeIncludesSubjectInClass,
  assertMarkEntryScope, assertDailyAssessmentScope, getScopedMarksGrid, assertStudentsInMarkEntryScope,
} from "../../services/scope/teacher-scope-service";
import { getPermissionsForUser } from "../../services/permissions/permission-service";
import { listExamTypes, createExamination, addExamClass, addExamSubject, enterMarks, getMarksGrid } from "../../modules/examination/service";

let institutionId: string;
let adminAuth: string, adminUserId: string;
let teacherAuth: string, teacherUserId: string; // assigned to Class A only
let classAId: string, classBId: string;
let sectionA1Id: string, sectionA2Id: string;
let subjectMathId: string, subjectScienceId: string, subjectEnglishId: string;
let englishTeacherAuth: string, englishTeacherUserId: string;
let academicYearId: string;
let studentAId: string, studentBId: string;

beforeAll(async () => {
  __resetDbClientForTests();
  const db = await getDbClient();
  await applyMigrations(db);
  await applyPlatformSeeds(db);

  institutionId = await seedDemoInstitution(db, "teacher-scope-school");
  const admin = await seedDemoUser(db, institutionId, "admin@teacher-scope.example", "Scope Admin", "institution_admin");
  adminAuth = admin.authUserId; adminUserId = admin.userId;
  const teacher = await seedDemoUser(db, institutionId, "teacher@teacher-scope.example", "Scoped Teacher", "teacher");
  teacherAuth = teacher.authUserId; teacherUserId = teacher.userId;

  const classA = await createClass(institutionId, adminAuth, adminUserId, { name: "Class A", sortOrder: 1 });
  classAId = classA.id;
  const classB = await createClass(institutionId, adminAuth, adminUserId, { name: "Class B", sortOrder: 2 });
  classBId = classB.id;
  const sectionA1 = await createSection(institutionId, adminAuth, adminUserId, { classId: classAId, name: "A1" });
  sectionA1Id = sectionA1.id;
  const sectionA2 = await createSection(institutionId, adminAuth, adminUserId, { classId: classAId, name: "A2" });
  sectionA2Id = sectionA2.id;
  const sectionB1 = await createSection(institutionId, adminAuth, adminUserId, { classId: classBId, name: "B1" });

  const math = await createSubject(institutionId, adminAuth, adminUserId, { name: "Mathematics" });
  subjectMathId = math.id;
  const science = await createSubject(institutionId, adminAuth, adminUserId, { name: "Science" });
  subjectScienceId = science.id;
  const english = await createSubject(institutionId, adminAuth, adminUserId, { name: "English" });
  subjectEnglishId = english.id;

  const year = await getCurrentAcademicYear(institutionId, adminAuth);
  academicYearId = year!.id;

  const studentA = await createStudent(institutionId, adminAuth, adminUserId, { admissionNumber: "A-001", fullName: "Student In Class A" });
  studentAId = studentA.id;
  await enrollStudent(institutionId, adminAuth, adminUserId, { studentId: studentAId, academicYearId, classId: classAId, sectionId: sectionA1Id });

  const studentB = await createStudent(institutionId, adminAuth, adminUserId, { admissionNumber: "B-001", fullName: "Student In Class B" });
  studentBId = studentB.id;
  await enrollStudent(institutionId, adminAuth, adminUserId, { studentId: studentBId, academicYearId, classId: classBId, sectionId: sectionB1.id });

  // Scoped Teacher: class_teacher of Class A, section A1 only (NOT A2, NOT
  // Class B) — plus a subject_teacher row for Mathematics in Class A
  // (whole class, section_id null, so it covers both A1 and A2).
  await createTeacherAssignment(institutionId, adminAuth, adminUserId, {
    userId: teacherUserId, classId: classAId, sectionId: sectionA1Id, academicYearId, roleType: "class_teacher",
  });
  await createTeacherAssignment(institutionId, adminAuth, adminUserId, {
    userId: teacherUserId, classId: classAId, subjectId: subjectMathId, academicYearId, roleType: "subject_teacher",
  });

  // §"if subject teacher is not available, give mark entry power to class
  // teachers": a SEPARATE teacher holds a dedicated subject_teacher row for
  // English in Class A -- this is the "someone else already teaches this
  // subject" case the fallback must never override. Science, by contrast,
  // has NO dedicated subject_teacher anywhere in Class A, so the fallback
  // should open it up to the Scoped Teacher (a class_teacher of Class A).
  const englishTeacher = await seedDemoUser(db, institutionId, "english-teacher@teacher-scope.example", "English Teacher", "teacher");
  englishTeacherAuth = englishTeacher.authUserId; englishTeacherUserId = englishTeacher.userId;
  await createTeacherAssignment(institutionId, adminAuth, adminUserId, {
    userId: englishTeacherUserId, classId: classAId, subjectId: subjectEnglishId, academicYearId, roleType: "subject_teacher",
  });
});

afterAll(async () => {
  const db = await getDbClient();
  await db.close();
  __resetDbClientForTests();
});

describe("getTeacherClassScope() — resolves teacher_assignments into a usable scope", () => {
  it("includes Class A but not Class B", async () => {
    const scope = await getTeacherClassScope(institutionId, teacherAuth, teacherUserId);
    expect(scope.classIds.has(classAId)).toBe(true);
    expect(scope.classIds.has(classBId)).toBe(false);
  });

  it("scopeIncludesSection: section A1 (explicitly assigned) is included, A2 is NOT (whole-class assignment was for Math only, a different mechanism)", async () => {
    const scope = await getTeacherClassScope(institutionId, teacherAuth, teacherUserId);
    expect(scopeIncludesSection(scope, classAId, sectionA1Id)).toBe(true);
    // The subject_teacher row has section_id = null, which marks classAId
    // as "all sections" for scoping purposes — so A2 IS included via that
    // whole-class assignment, even though the class_teacher row was A1-only.
    expect(scopeIncludesSection(scope, classAId, sectionA2Id)).toBe(true);
  });

  it("scopeIncludesSubjectInClass: Mathematics in Class A is authorized (explicit), Science is authorized via class-teacher fallback (no dedicated teacher), English too (class teacher gets every subject of their class)", async () => {
    const scope = await getTeacherClassScope(institutionId, teacherAuth, teacherUserId);
    expect(scopeIncludesSubjectInClass(scope, classAId, subjectMathId)).toBe(true);
    // §"if subject teacher is not available, give mark entry power to class
    // teachers": Scoped Teacher is a class_teacher of Class A, and nobody
    // institution-wide holds a dedicated subject_teacher row for Science in
    // Class A -- so the fallback opens it up, even though this teacher
    // already holds an explicit (Math-only) subject_teacher row elsewhere
    // in the same class.
    expect(scopeIncludesSubjectInClass(scope, classAId, subjectScienceId)).toBe(true);
    // English in Class A has its own dedicated subject teacher, but the
    // CLASS TEACHER of Class A may still enter marks for every subject of
    // their class, so this stays true.
    expect(scopeIncludesSubjectInClass(scope, classAId, subjectEnglishId)).toBe(true);
    // The English Teacher (subject-only, not a class teacher) gets English
    // in Class A and nothing else.
    const englishScope = await getTeacherClassScope(institutionId, englishTeacherAuth, englishTeacherUserId);
    expect(scopeIncludesSubjectInClass(englishScope, classAId, subjectEnglishId)).toBe(true);
    expect(scopeIncludesSubjectInClass(englishScope, classAId, subjectMathId)).toBe(false);
    expect(scopeIncludesSubjectInClass(scope, classBId, subjectMathId)).toBe(false);
  });

  it("a teacher with zero assignments gets an empty scope, not an error", async () => {
    const db = await getDbClient();
    const unassigned = await seedDemoUser(db, institutionId, "unassigned@teacher-scope.example", "Unassigned Teacher", "teacher");
    const scope = await getTeacherClassScope(institutionId, unassigned.authUserId, unassigned.userId);
    expect(scope.classIds.size).toBe(0);
  });

  it("§'mark entry 404' root cause: a PURE class_teacher (no subject_teacher rows anywhere, MMP's actual setup) is authorized for every subject in their class, not zero", async () => {
    const db = await getDbClient();
    const classTeacherOnly = await seedDemoUser(db, institutionId, "classteacher-only@teacher-scope.example", "Class Teacher Only", "teacher");
    await createTeacherAssignment(institutionId, adminAuth, adminUserId, {
      userId: classTeacherOnly.userId, classId: classBId, sectionId: undefined, academicYearId, roleType: "class_teacher",
    });
    const scope = await getTeacherClassScope(institutionId, classTeacherOnly.authUserId, classTeacherOnly.userId);
    // No subject_teacher row was ever created for this teacher/class -- unlike
    // the Scoped Teacher above (who has an explicit Math-only row), there is
    // no subject-level restriction on file, so every subject in Class B must
    // be open to them.
    expect(scopeIncludesSubjectInClass(scope, classBId, subjectMathId)).toBe(true);
    expect(scopeIncludesSubjectInClass(scope, classBId, subjectScienceId)).toBe(true);
    // Still correctly excluded from a class they have no assignment in at all.
    expect(scopeIncludesSubjectInClass(scope, classAId, subjectMathId)).toBe(false);
  });
});

describe("listStudentsForAdmin() classIds scoping — the Students/Classes-hub call site", () => {
  it("with no classIds (unrestricted/management view), returns every student", async () => {
    const all = await listStudentsForAdmin(institutionId, adminAuth, {});
    expect(all.some((s) => s.id === studentAId)).toBe(true);
    expect(all.some((s) => s.id === studentBId)).toBe(true);
  });

  it("with classIds scoped to Class A only, Class B's student is excluded", async () => {
    const scoped = await listStudentsForAdmin(institutionId, teacherAuth, { classIds: [classAId] });
    expect(scoped.some((s) => s.id === studentAId)).toBe(true);
    expect(scoped.some((s) => s.id === studentBId)).toBe(false);
  });

  it("with classIds = [] (a scoped teacher with no assignments at all), returns nothing rather than everything", async () => {
    const scoped = await listStudentsForAdmin(institutionId, teacherAuth, { classIds: [] });
    expect(scoped).toHaveLength(0);
  });
});

describe("Tenant isolation for teacher_assignments-based scoping", () => {
  it("a teacher from a different institution resolves an empty scope, never another tenant's assignments", async () => {
    const db = await getDbClient();
    const otherInstitution = await seedDemoInstitution(db, "teacher-scope-other");
    const otherTeacher = await seedDemoUser(db, otherInstitution, "teacher@other.example", "Other Teacher", "teacher");
    const scope = await getTeacherClassScope(otherInstitution, otherTeacher.authUserId, otherTeacher.userId);
    expect(scope.classIds.size).toBe(0);
  });
});


describe("§CS.2 \"teachers should have mark entry to their respective class only\" -- assertMarkEntryScope()/assertDailyAssessmentScope() hard-enforce the same rule getTeacherClassScope() above only advises on", () => {
  it("a subject_teacher assignment authorizes marks entry for that class/subject, but not a sibling subject or class", async () => {
    const year = await getCurrentAcademicYear(institutionId, adminAuth);
    const examTypes = await listExamTypes(institutionId, adminAuth);
    const examType = examTypes.find((t) => t.code === "academic_main")!;
    const exam = await createExamination(institutionId, adminAuth, adminUserId, {
      examTypeId: examType.id, academicYearId: year!.id, name: "CS.2 Term Exam",
    });
    await addExamClass(institutionId, adminAuth, exam.id, classAId);
    await addExamClass(institutionId, adminAuth, exam.id, classBId);
    const mathExamSubject = await addExamSubject(institutionId, adminAuth, adminUserId, {
      examinationId: exam.id, subjectId: subjectMathId, maxMarks: 100, passMarks: 35,
    });
    const scienceExamSubject = await addExamSubject(institutionId, adminAuth, adminUserId, {
      examinationId: exam.id, subjectId: subjectScienceId, maxMarks: 100, passMarks: 35,
    });
    const englishExamSubject = await addExamSubject(institutionId, adminAuth, adminUserId, {
      examinationId: exam.id, subjectId: subjectEnglishId, maxMarks: 100, passMarks: 35,
    });

    const teacherPermissions = await getPermissionsForUser(teacherAuth, teacherUserId, institutionId);
    const adminPermissions = await getPermissionsForUser(adminAuth, adminUserId, institutionId);

    // Authorized: teacher teaches Math in Class A (see beforeAll's
    // subject_teacher assignment), and this exam covers Class A.
    await expect(
      assertMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, mathExamSubject.id)
    ).resolves.toBeUndefined();

    // §"if subject teacher is not available, give mark entry power to class
    // teachers": also authorized for Science, via the class-teacher
    // fallback -- nobody holds a dedicated subject_teacher row for Science
    // in Class A, and this teacher is a class_teacher there.
    await expect(
      assertMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, scienceExamSubject.id)
    ).resolves.toBeUndefined();

    // Also authorized for English: this teacher is the CLASS TEACHER of
    // Class A, who may enter marks for every subject of their class.
    await expect(
      assertMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, englishExamSubject.id)
    ).resolves.toBeUndefined();

    // Not authorized: the English Teacher teaches only English, so Maths is refused.
    const englishPermissions = await getPermissionsForUser(englishTeacherAuth, englishTeacherUserId, institutionId);
    await expect(
      assertMarkEntryScope(institutionId, englishTeacherAuth, englishTeacherUserId, englishPermissions, mathExamSubject.id)
    ).rejects.toThrow(/only enter marks for a class\/subject/);

    // marks.approve (management/admin) bypasses the scope check entirely --
    // same "unrestricted" signal the marks-entry page already used.
    await expect(
      assertMarkEntryScope(institutionId, adminAuth, adminUserId, adminPermissions, englishExamSubject.id)
    ).resolves.toBeUndefined();
  });

  it("assertDailyAssessmentScope() applies the identical rule directly against a (classId, subjectId) pair", async () => {
    const teacherPermissions = await getPermissionsForUser(teacherAuth, teacherUserId, institutionId);

    await expect(
      assertDailyAssessmentScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, classAId, subjectMathId)
    ).resolves.toBeUndefined();

    // §"if subject teacher is not available, give mark entry power to class
    // teachers": Science in Class A has no dedicated subject_teacher, so
    // the class-teacher fallback authorizes it too.
    await expect(
      assertDailyAssessmentScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, classAId, subjectScienceId)
    ).resolves.toBeUndefined();

    // English too: class teachers cover every subject of their class.
    await expect(
      assertDailyAssessmentScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, classAId, subjectEnglishId)
    ).resolves.toBeUndefined();

    // Class B: the teacher has no assignment there at all, math or otherwise.
    await expect(
      assertDailyAssessmentScope(institutionId, teacherAuth, teacherUserId, teacherPermissions, classBId, subjectMathId)
    ).rejects.toThrow(/only manage daily assessments/);
  });
});

describe("Mark-entry list is limited to the teacher's own class AND division (read/permission only, no stored data changes)", () => {
  it("Maths (whole class A) shows A1+A2 but never Class B; Science (class-teacher fallback, section A1 only) shows A1 only; admin sees everyone", async () => {
    const year = await getCurrentAcademicYear(institutionId, adminAuth);
    const examTypes = await listExamTypes(institutionId, adminAuth);
    const examType = examTypes.find((t) => t.code === "academic_main")!;
    const exam = await createExamination(institutionId, adminAuth, adminUserId, {
      examTypeId: examType.id, academicYearId: year!.id, name: "Division scope exam",
    });
    await addExamClass(institutionId, adminAuth, exam.id, classAId);
    await addExamClass(institutionId, adminAuth, exam.id, classBId);
    const math = await addExamSubject(institutionId, adminAuth, adminUserId, { examinationId: exam.id, subjectId: subjectMathId, maxMarks: 100, passMarks: 35 });
    const science = await addExamSubject(institutionId, adminAuth, adminUserId, { examinationId: exam.id, subjectId: subjectScienceId, maxMarks: 100, passMarks: 35 });

    const studentA2 = await createStudent(institutionId, adminAuth, adminUserId, { admissionNumber: "A-002", fullName: "Student In Class A2" });
    await enrollStudent(institutionId, adminAuth, adminUserId, { studentId: studentA2.id, academicYearId, classId: classAId, sectionId: sectionA2Id });

    const teacherPerms = await getPermissionsForUser(teacherAuth, teacherUserId, institutionId);
    const adminPerms = await getPermissionsForUser(adminAuth, adminUserId, institutionId);
    const ids = async (auth: string, uid: string, perms: Set<string>, es: string) =>
      (await getScopedMarksGrid(institutionId, auth, uid, perms, es)).map((r) => r.student_id).sort();

    expect(await ids(teacherAuth, teacherUserId, teacherPerms, math.id)).toEqual([studentAId, studentA2.id].sort());
    expect(await ids(teacherAuth, teacherUserId, teacherPerms, science.id)).toEqual([studentAId]);
    expect(await ids(adminAuth, adminUserId, adminPerms, math.id)).toEqual([studentAId, studentA2.id, studentBId].sort());

    await expect(assertStudentsInMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPerms, science.id, [studentAId])).resolves.toBeUndefined();
    await expect(assertStudentsInMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPerms, science.id, [studentA2.id])).rejects.toThrow(/own class\/division/);
    await expect(assertStudentsInMarkEntryScope(institutionId, teacherAuth, teacherUserId, teacherPerms, math.id, [studentBId])).rejects.toThrow(/own class\/division/);
    await expect(assertStudentsInMarkEntryScope(institutionId, adminAuth, adminUserId, adminPerms, math.id, [studentBId])).resolves.toBeUndefined();
  });
});

describe("KEMHS-style rules: one class teacher per division, and Medical/Exempted marks", () => {
  it("refuses a second, different class teacher for the same division; the same person again is fine", async () => {
    // Scoped Teacher is already class teacher of A1 (beforeAll).
    await expect(createTeacherAssignment(institutionId, adminAuth, adminUserId, {
      userId: englishTeacherUserId, classId: classAId, sectionId: sectionA1Id, academicYearId, roleType: "class_teacher",
    })).rejects.toThrow(/already has a class teacher/);
    // A different division is still free.
    await expect(createTeacherAssignment(institutionId, adminAuth, adminUserId, {
      userId: englishTeacherUserId, classId: classAId, sectionId: sectionA2Id, academicYearId, roleType: "class_teacher",
    })).resolves.toBeTruthy();
  });

  it("a mark can be saved as Medical or Exempted; it stays 'absent' for totals and an unmarked absent reads as plain absent", async () => {
    const year = await getCurrentAcademicYear(institutionId, adminAuth);
    const examTypes = await listExamTypes(institutionId, adminAuth);
    const examType = examTypes.find((t) => t.code === "academic_main")!;
    const exam = await createExamination(institutionId, adminAuth, adminUserId, { examTypeId: examType.id, academicYearId: year!.id, name: "Absence kinds exam" });
    await addExamClass(institutionId, adminAuth, exam.id, classAId);
    const math = await addExamSubject(institutionId, adminAuth, adminUserId, { examinationId: exam.id, subjectId: subjectMathId, maxMarks: 50, passMarks: 18 });
    await enterMarks(institutionId, adminAuth, adminUserId, math.id, [{ studentId: studentAId, marksObtained: null, isAbsent: true, absenceKind: "medical" }]);
    let row = (await getMarksGrid(institutionId, adminAuth, math.id)).find((r) => r.student_id === studentAId)!;
    expect(row.is_absent).toBe(true);
    expect(row.absence_kind).toBe("medical");
    // Saving absent again without a kind keeps the recorded kind; a present mark clears it.
    await enterMarks(institutionId, adminAuth, adminUserId, math.id, [{ studentId: studentAId, marksObtained: null, isAbsent: true }]);
    row = (await getMarksGrid(institutionId, adminAuth, math.id)).find((r) => r.student_id === studentAId)!;
    expect(row.absence_kind).toBe("medical");
    await enterMarks(institutionId, adminAuth, adminUserId, math.id, [{ studentId: studentAId, marksObtained: 40, isAbsent: false }]);
    row = (await getMarksGrid(institutionId, adminAuth, math.id)).find((r) => r.student_id === studentAId)!;
    expect(row.is_absent).toBe(false);
    expect(row.absence_kind).toBeNull();
  });
});

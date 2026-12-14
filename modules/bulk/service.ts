/**
 * PROMPT EDU ERP — Bulk import/export engine.
 * ARCHITECTURE.md §Q (Bulk Import/Export Architecture), Phase 14 (§AA.2).
 *
 * §Q.1 "one schema, two entry points": every EntityImportDefinition's
 * `insertRow()` calls the SAME service function (`createStudent()`,
 * `createStaffMember()`, ...) the manual-entry UI calls — the Zod schema
 * inside each of those functions is the one and only validation source of
 * truth. A bulk import never inserts unvalidated rows (§Q.1 "validation
 * always runs server-side"): stageImport() runs parseRow() (field/type/
 * referential/duplicate checks) up front, and confirmImport() re-uses
 * insertRow(), which re-validates via the same Zod schema anyway — so a
 * row can never reach the database without passing validation twice.
 *
 * §Q.1 pipeline: stageImport() (parse+validate, persist a preview to
 * import_batches) -> confirmImport() (insert every 'valid' row inside ONE
 * withInstitutionContext call, which is already one transaction per
 * migration 0001's db client design — any row-level DB failure during
 * commit rolls back the whole batch, matching the spec's "never a
 * partially corrupted import").
 */
import ExcelJS from "exceljs";
import { getDbClient } from "../../services/db/client";
import type { DbClient } from "../../services/db/client";
import { recordAudit } from "../../services/audit/audit-service";
import { createClass, createSection, createSubject, listClasses, listSections, listSubjects, listAcademicYears, getCurrentAcademicYear, listClassSubjects, assignSubjectToClass } from "../academic/service";
import { createStudent, createParent, linkParentToStudent, listStudents, enrollStudent, listActiveEnrollments } from "../students/service";
import { createStaffMember, listStaff, createTeacherAssignment, listTeacherAssignments, grantStaffRole, IMPORTABLE_STAFF_ROLES, createStaffLoginAccount } from "../staff/service";
import { createBook } from "../library/service";
import { submitAchievement, listAchievementCategories, listAchievementLevels } from "../achievements/service";
import { createStudentLoginAccount } from "../portal/service";
import {
  createExamination, listExamTypes, listExaminations, getOrCreateDailyAssessmentSession, upsertDailyAssessmentMark,
  listAllExamSubjectsWithNames, listStudentGradeMaxOverrides, enterMarks, computeResults, addExamSubjectLine, enterCeMarks,
} from "../examination/service";
import { createCalendarEvent, CALENDAR_EVENT_TYPES } from "../calendar/service";
import { upsertTimetablePeriod } from "../substitution/service";
import { listEvents, listItems, recordImportedResult } from "../events/service";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------
export interface ImportColumn {
  key: string; label: string; required: boolean;
  /** Other header spellings accepted for this column (e.g. "DOB" for
   *  "DOB (YYYY-MM-DD)") — matched case-insensitively, like the label. */
  aliases?: string[];
}
export interface ParsedRow {
  rowNumber: number;
  status: "valid" | "invalid" | "duplicate";
  data: Record<string, unknown> | null;
  raw: Record<string, string>;
  errors: string[];
}

type ParseOutcome =
  | { status: "valid"; data: Record<string, unknown>; dedupeKey: string | null }
  | { status: "invalid"; errors: string[] };

interface EntityImportDefinition {
  entityType: string;
  label: string;
  columns: ImportColumn[];
  sampleRow: Record<string, string>;
  /** Prefetched once per stageImport() call — existing rows / lookup maps
   *  each row's parseRow() needs, so validating N rows is O(1) queries,
   *  not O(N) (§Q.1 "duplicate detection... referential checks" at scale). */
  prepareContext(institutionId: string, authUserId: string): Promise<Record<string, unknown>>;
  parseRow(raw: Record<string, string>, context: Record<string, unknown>): ParseOutcome;
  /** `scoped` is the ALREADY-OPEN transactional client confirmImport() is
   *  itself running inside of — every insertRow() implementation MUST pass
   *  it straight through to the underlying create-or-submit function (as that
   *  function's optional trailing scopedClient param) rather than letting
   *  that call open its own separate transaction, or a mid-batch failure
   *  would not roll back rows already committed earlier in the same batch
   *  (§Q.1 "any row-level failure during commit rolls back that batch"). */
  insertRow(institutionId: string, authUserId: string, userId: string, data: Record<string, unknown>, scoped: DbClient): Promise<void>;
  /** Optional: side effects that must run only AFTER confirmImport()'s
   *  transaction has actually committed (e.g. a downstream recompute that
   *  opens its own connection, so it can't run mid-transaction the way
   *  insertRow() does). Given the `data` of every row actually inserted
   *  this batch. confirmImport() calls this best-effort (wrapped in
   *  try/catch) so a hiccup here never turns an already-committed import
   *  into a user-facing error -- same spirit as enterMarksAndRecompute()'s
   *  own post-save recompute in modules/examination/service.ts. */
  afterCommit?(institutionId: string, authUserId: string, insertedRows: Record<string, unknown>[]): Promise<void>;
}

/** Excel worksheet names may not contain any of : \\ / ? * [ ] and are
 *  capped at 31 characters -- several entity labels here ("Parents /
 *  guardians") and, in principle, any future report/entity name could
 *  contain one of those characters, so every addWorksheet() call in this
 *  file goes through this rather than a raw .slice(0, 31). */
function safeSheetName(name: string): string {
  return name.replace(/[:\\/?*[\]]/g, "-").slice(0, 31);
}

function normKey(s: string | undefined | null): string {
  return (s ?? "").trim().toLowerCase();
}
function req(raw: Record<string, string>, key: string, errors: string[]): string {
  const v = (raw[key] ?? "").trim();
  if (!v) errors.push(`"${key}" is required.`);
  return v;
}

// ---------------------------------------------------------------------------
// Entity import definitions (§Q.3 v1 targets — subset built this phase;
// marks/attendance import is a documented follow-up, see docs/SETUP.md,
// since both need an extra selection parameter — an exam subject, or a
// class/section/date — beyond the generic "one file, one entity type"
// shape every other entity here fits, and both already have dedicated
// grid-entry UIs covering day-to-day use)
// ---------------------------------------------------------------------------

const classesDefinition: EntityImportDefinition = {
  entityType: "classes",
  label: "Classes",
  columns: [
    { key: "name", label: "Name", required: true },
    { key: "sortOrder", label: "Sort order", required: false },
  ],
  sampleRow: { name: "Grade 6", sortOrder: "6" },
  async prepareContext(institutionId, authUserId) {
    const existing = await listClasses(institutionId, authUserId);
    return { existingNames: new Set(existing.map((c) => normKey(c.name))) };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const name = req(raw, "name", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const key = normKey(name);
    const existingNames = context.existingNames as Set<string>;
    if (existingNames.has(key)) return { status: "invalid", errors: [`Class "${name}" already exists.`] };
    const sortOrderRaw = (raw.sortOrder ?? "").trim();
    const sortOrder = sortOrderRaw ? Number(sortOrderRaw) : 0;
    if (sortOrderRaw && Number.isNaN(sortOrder)) return { status: "invalid", errors: [`"sortOrder" must be a number.`] };
    return { status: "valid", data: { name, sortOrder }, dedupeKey: key };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createClass(institutionId, authUserId, userId, { name: data.name as string, sortOrder: data.sortOrder as number }, scoped);
  },
};

const sectionsDefinition: EntityImportDefinition = {
  entityType: "sections",
  label: "Sections",
  columns: [
    { key: "className", label: "Class name", required: true },
    { key: "name", label: "Section name", required: true },
    { key: "capacity", label: "Capacity", required: false },
  ],
  sampleRow: { className: "Grade 6", name: "A", capacity: "30" },
  async prepareContext(institutionId, authUserId) {
    const [classes, sections] = await Promise.all([listClasses(institutionId, authUserId), listSections(institutionId, authUserId)]);
    return {
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      existingKeys: new Set(sections.map((s) => `${s.class_id}:${normKey(s.name)}`)),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const className = req(raw, "className", errors);
    const name = req(raw, "name", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const classesByName = context.classesByName as Map<string, string>;
    const classId = classesByName.get(normKey(className));
    if (!classId) return { status: "invalid", errors: [`Class "${className}" was not found in this institution.`] };
    const key = `${classId}:${normKey(name)}`;
    const existingKeys = context.existingKeys as Set<string>;
    if (existingKeys.has(key)) return { status: "invalid", errors: [`Section "${name}" already exists in class "${className}".`] };
    const capacityRaw = (raw.capacity ?? "").trim();
    const capacity = capacityRaw ? Number(capacityRaw) : null;
    if (capacityRaw && Number.isNaN(capacity)) return { status: "invalid", errors: [`"capacity" must be a number.`] };
    return { status: "valid", data: { classId, name, capacity }, dedupeKey: key };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createSection(institutionId, authUserId, userId, {
      classId: data.classId as string, name: data.name as string, capacity: (data.capacity as number | null) ?? null,
    }, scoped);
  },
};

const subjectsDefinition: EntityImportDefinition = {
  entityType: "subjects",
  label: "Subjects",
  columns: [
    { key: "name", label: "Name", required: true },
    { key: "code", label: "Code", required: false },
    { key: "track", label: "Track (academic/islamic)", required: false, aliases: ["Track"] },
  ],
  sampleRow: { name: "Mathematics", code: "MATH", track: "academic" },
  async prepareContext(institutionId, authUserId) {
    const existing = await listSubjects(institutionId, authUserId);
    return { existingNames: new Set(existing.map((s) => normKey(s.name))) };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const name = req(raw, "name", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const key = normKey(name);
    const existingNames = context.existingNames as Set<string>;
    if (existingNames.has(key)) return { status: "invalid", errors: [`Subject "${name}" already exists.`] };
    const code = (raw.code ?? "").trim() || null;
    const trackRaw = normKey(raw.track);
    if (trackRaw && trackRaw !== "academic" && trackRaw !== "islamic") {
      return { status: "invalid", errors: [`"Track" must be academic or islamic (or blank).`] };
    }
    const track = trackRaw ? (trackRaw as "academic" | "islamic") : null;
    return { status: "valid", data: { name, code, track }, dedupeKey: key };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createSubject(institutionId, authUserId, userId, {
      name: data.name as string, code: data.code as string | null, track: data.track as "academic" | "islamic" | null,
    }, scoped);
  },
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Std/Div/Father/Mobile No — the minimum field set an institution admin
 *  actually works from on paper (a class register), per explicit request:
 *  "student data must contain minimum these details: Std, Div, Adm No,
 *  Student Name, Father, DOB, Gender, Mobile No". Rather than stop at
 *  recording these as inert text, each does real work in insertRow():
 *  Std/Div enroll the student into that class/section for the current
 *  academic year (reusing enrollStudent(), the same function the
 *  "Enrollments" entity type below calls), and Father/Mobile No create a
 *  linked parent/guardian record (relationship="Father", phone=Mobile No)
 *  via createParent()/linkParentToStudent() — the same functions the
 *  "Parents / guardians" entity type below calls for any OTHER guardian an
 *  institution wants to add. Both of those entity types remain available
 *  unchanged for additional parents, class transfers, or importing
 *  students before classes/an academic year exist. */
const studentsDefinition: EntityImportDefinition = {
  entityType: "students",
  label: "Students",
  columns: [
    { key: "className", label: "Std", required: true },
    { key: "sectionName", label: "Div", required: true },
    { key: "admissionNumber", label: "Adm No", required: true },
    { key: "fullName", label: "Student Name", required: true },
    { key: "fatherName", label: "Father", required: true },
    { key: "dateOfBirth", label: "DOB (YYYY-MM-DD)", required: false, aliases: ["DOB", "Date of birth"] },
    { key: "gender", label: "Gender", required: false },
    { key: "mobileNo", label: "Mobile No", required: true },
  ],
  sampleRow: {
    className: "6", sectionName: "A", admissionNumber: "2026-001", fullName: "Ahmed Ali",
    fatherName: "Mohammed Ali", dateOfBirth: "2012-05-14", gender: "male", mobileNo: "9876543210",
  },
  async prepareContext(institutionId, authUserId) {
    const [existing, classes, sections, currentYear] = await Promise.all([
      listStudents(institutionId, authUserId),
      listClasses(institutionId, authUserId),
      listSections(institutionId, authUserId),
      getCurrentAcademicYear(institutionId, authUserId),
    ]);
    return {
      existingAdmissionNumbers: new Set(existing.map((s) => normKey(s.admission_number))),
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      sectionsByClassAndName: new Map(sections.map((s) => [`${s.class_id}:${normKey(s.name)}`, s.id])),
      currentAcademicYearId: currentYear?.id ?? null,
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const className = req(raw, "className", errors);
    const sectionName = req(raw, "sectionName", errors);
    const admissionNumber = req(raw, "admissionNumber", errors);
    const fullName = req(raw, "fullName", errors); // Unicode-safe — any script (§S.3)
    const fatherName = req(raw, "fatherName", errors);
    const mobileNo = req(raw, "mobileNo", errors);
    const dateOfBirth = (raw.dateOfBirth ?? "").trim() || null;
    if (dateOfBirth && !DATE_RE.test(dateOfBirth)) errors.push(`"DOB" must be YYYY-MM-DD.`);
    if (errors.length > 0) return { status: "invalid", errors };

    const key = normKey(admissionNumber);
    const existingAdmissionNumbers = context.existingAdmissionNumbers as Set<string>;
    if (existingAdmissionNumbers.has(key)) return { status: "invalid", errors: [`Admission number "${admissionNumber}" already exists.`] };

    const classesByName = context.classesByName as Map<string, string>;
    const classId = classesByName.get(normKey(className));
    if (!classId) return { status: "invalid", errors: [`Class "${className}" was not found — add it under Academic Setup or the "Classes" import first.`] };

    const sectionsByClassAndName = context.sectionsByClassAndName as Map<string, string>;
    const sectionId = sectionsByClassAndName.get(`${classId}:${normKey(sectionName)}`);
    if (!sectionId) return { status: "invalid", errors: [`Division "${sectionName}" was not found in class "${className}" — add it under Academic Setup or the "Sections" import first.`] };

    const currentAcademicYearId = context.currentAcademicYearId as string | null;
    if (!currentAcademicYearId) return { status: "invalid", errors: [`No current academic year is set for this institution — set one under Academic Setup before importing students.`] };

    const gender = (raw.gender ?? "").trim() || null;
    return {
      status: "valid", dedupeKey: key,
      data: { admissionNumber, fullName, dateOfBirth, gender, classId, sectionId, academicYearId: currentAcademicYearId, fatherName, mobileNo },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    const student = await createStudent(institutionId, authUserId, userId, {
      admissionNumber: data.admissionNumber as string, fullName: data.fullName as string,
      dateOfBirth: data.dateOfBirth as string | null, gender: data.gender as string | null,
    }, scoped);
    await enrollStudent(institutionId, authUserId, userId, {
      studentId: student.id, classId: data.classId as string,
      sectionId: data.sectionId as string, academicYearId: data.academicYearId as string,
    }, scoped);
    const father = await createParent(institutionId, authUserId, userId, {
      fullName: data.fatherName as string, phone: data.mobileNo as string, email: null, occupation: null,
    }, scoped);
    await linkParentToStudent(institutionId, authUserId, userId, {
      studentId: student.id, parentId: father.id, relationship: "Father", isPrimaryContact: true,
    }, scoped);
  },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const parentsDefinition: EntityImportDefinition = {
  entityType: "parents",
  label: "Parents / guardians",
  columns: [
    { key: "fullName", label: "Full name", required: true },
    { key: "phone", label: "Phone", required: false },
    { key: "email", label: "Email", required: false },
    { key: "occupation", label: "Occupation", required: false },
    { key: "studentAdmissionNumber", label: "Link to student (admission number)", required: false },
    { key: "relationship", label: "Relationship", required: false },
  ],
  sampleRow: { fullName: "Fathima Beevi", phone: "9876543210", email: "", occupation: "", studentAdmissionNumber: "2026-001", relationship: "Mother" },
  async prepareContext(institutionId, authUserId) {
    const students = await listStudents(institutionId, authUserId);
    return { studentsByAdmission: new Map(students.map((s) => [normKey(s.admission_number), s.id])) };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const fullName = req(raw, "fullName", errors);
    const email = (raw.email ?? "").trim() || null;
    if (email && !EMAIL_RE.test(email)) errors.push(`"email" is not a valid email address.`);
    const studentAdmissionNumber = (raw.studentAdmissionNumber ?? "").trim() || null;
    let studentId: string | null = null;
    if (studentAdmissionNumber) {
      const studentsByAdmission = context.studentsByAdmission as Map<string, string>;
      studentId = studentsByAdmission.get(normKey(studentAdmissionNumber)) ?? null;
      if (!studentId) errors.push(`Student admission number "${studentAdmissionNumber}" was not found.`);
    }
    if (errors.length > 0) return { status: "invalid", errors };
    return {
      status: "valid",
      dedupeKey: email ? normKey(email) : null,
      data: {
        fullName, phone: (raw.phone ?? "").trim() || null, email, occupation: (raw.occupation ?? "").trim() || null,
        studentId, relationship: (raw.relationship ?? "").trim() || null,
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    const parent = await createParent(institutionId, authUserId, userId, {
      fullName: data.fullName as string, phone: data.phone as string | null,
      email: data.email as string | null, occupation: data.occupation as string | null,
    }, scoped);
    if (data.studentId) {
      await linkParentToStudent(institutionId, authUserId, userId, {
        studentId: data.studentId as string, parentId: parent.id,
        relationship: data.relationship as string | null, isPrimaryContact: false,
      }, scoped);
    }
  },
};

/** §137 follow-up ("the same system should work with other institution as
 *  well, data will be different, sometimes configurations also will be
 *  different") — the class/student/parent/login workflow first built for
 *  Madrasathul Muhammadiyya was a one-off script hardcoded to that one
 *  institution (database/scripts/import-mmp-students.ts). These two entity
 *  types close the gap so ANY institution admin can enroll students into
 *  whatever class/section names THEY use (nothing here assumes numeric
 *  1–12, "Std", "Grade", or any other naming scheme — the "Classes"/
 *  "Sections" entity types above already accept arbitrary names) and
 *  provision name+password logins themselves, self-service, through this
 *  same generic stage->preview->confirm pipeline — no engineering
 *  involvement needed per institution. Both are deliberately separate,
 *  narrow steps (run after "Students" — and "Classes"/"Sections" for
 *  enrollments) rather than folded into the students import, matching this
 *  file's existing "one file, one entity type" shape (see this file's
 *  header comment on marks/attendance import for the same reasoning). */
const enrollmentsDefinition: EntityImportDefinition = {
  entityType: "enrollments",
  label: "Enrollments (assign students to a class/section)",
  columns: [
    { key: "studentAdmissionNumber", label: "Student admission number", required: true },
    { key: "className", label: "Class name", required: true },
    { key: "sectionName", label: "Section name", required: true },
    { key: "academicYear", label: "Academic year (leave blank for the current one)", required: false },
  ],
  sampleRow: { studentAdmissionNumber: "2026-001", className: "Grade 6", sectionName: "A", academicYear: "" },
  async prepareContext(institutionId, authUserId) {
    const [students, classes, sections, academicYears, currentYear, enrollments] = await Promise.all([
      listStudents(institutionId, authUserId),
      listClasses(institutionId, authUserId),
      listSections(institutionId, authUserId),
      listAcademicYears(institutionId, authUserId),
      getCurrentAcademicYear(institutionId, authUserId),
      listActiveEnrollments(institutionId, authUserId),
    ]);
    return {
      studentsByAdmission: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      sectionsByClassAndName: new Map(sections.map((s) => [`${s.class_id}:${normKey(s.name)}`, s.id])),
      academicYearsByName: new Map(academicYears.map((y) => [normKey(y.name), y.id])),
      currentAcademicYearId: currentYear?.id ?? null,
      existingEnrollmentKeys: new Set(enrollments.map((e) => `${e.student_id}:${e.academic_year_id}`)),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const studentAdmissionNumber = req(raw, "studentAdmissionNumber", errors);
    const className = req(raw, "className", errors);
    const sectionName = req(raw, "sectionName", errors);
    if (errors.length > 0) return { status: "invalid", errors };

    const studentsByAdmission = context.studentsByAdmission as Map<string, string>;
    const studentId = studentsByAdmission.get(normKey(studentAdmissionNumber));
    if (!studentId) errors.push(`Student admission number "${studentAdmissionNumber}" was not found — import "Students" first.`);

    const classesByName = context.classesByName as Map<string, string>;
    const classId = classesByName.get(normKey(className));
    if (!classId) errors.push(`Class "${className}" was not found — import "Classes" first (any name is fine, it doesn't have to be numeric).`);

    const sectionsByClassAndName = context.sectionsByClassAndName as Map<string, string>;
    const sectionId = classId ? sectionsByClassAndName.get(`${classId}:${normKey(sectionName)}`) : undefined;
    if (classId && !sectionId) errors.push(`Section "${sectionName}" was not found in class "${className}" — import "Sections" first.`);

    const academicYearRaw = (raw.academicYear ?? "").trim();
    const academicYearsByName = context.academicYearsByName as Map<string, string>;
    const currentAcademicYearId = context.currentAcademicYearId as string | null;
    let academicYearId: string | null = null;
    if (academicYearRaw) {
      academicYearId = academicYearsByName.get(normKey(academicYearRaw)) ?? null;
      if (!academicYearId) errors.push(`Academic year "${academicYearRaw}" was not found.`);
    } else {
      academicYearId = currentAcademicYearId;
      if (!academicYearId) errors.push(`No current academic year is set for this institution, and no "academicYear" was given — set one under Academic Setup, or add it to this row.`);
    }
    if (errors.length > 0) return { status: "invalid", errors };

    const key = `${studentId}:${academicYearId}`;
    const existingEnrollmentKeys = context.existingEnrollmentKeys as Set<string>;
    if (existingEnrollmentKeys.has(key)) return { status: "invalid", errors: [`This student is already enrolled for that academic year.`] };

    return { status: "valid", dedupeKey: key, data: { studentId, classId, sectionId, academicYearId } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await enrollStudent(institutionId, authUserId, userId, {
      studentId: data.studentId as string, classId: data.classId as string,
      sectionId: data.sectionId as string, academicYearId: data.academicYearId as string,
    }, scoped);
  },
};

const studentLoginsDefinition: EntityImportDefinition = {
  entityType: "student_logins",
  label: "Student logins (username = full name, password = your choice)",
  columns: [
    { key: "studentAdmissionNumber", label: "Student admission number", required: true },
    { key: "password", label: "Password (e.g. parent's phone number)", required: true },
  ],
  sampleRow: { studentAdmissionNumber: "2026-001", password: "9876543210" },
  async prepareContext(institutionId, authUserId) {
    const students = await listStudents(institutionId, authUserId);
    return {
      studentsByAdmission: new Map(students.map((s) => [normKey(s.admission_number), { id: s.id, hasLogin: Boolean(s.user_id) }])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const studentAdmissionNumber = req(raw, "studentAdmissionNumber", errors);
    const password = req(raw, "password", errors);
    if (password && (password.length < 4 || password.length > 30)) errors.push(`"password" must be 4–30 characters.`);
    if (errors.length > 0) return { status: "invalid", errors };
    const studentsByAdmission = context.studentsByAdmission as Map<string, { id: string; hasLogin: boolean }>;
    const student = studentsByAdmission.get(normKey(studentAdmissionNumber));
    if (!student) return { status: "invalid", errors: [`Student admission number "${studentAdmissionNumber}" was not found — import "Students" first.`] };
    if (student.hasLogin) return { status: "invalid", errors: [`This student already has a login. Use the student's profile page to reset their password instead.`] };
    return { status: "valid", dedupeKey: student.id, data: { studentId: student.id, password } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createStudentLoginAccount(institutionId, authUserId, userId, {
      studentId: data.studentId as string, parentPhone: data.password as string,
    }, scoped);
  },
};

const EMPLOYMENT_STATUSES = new Set(["active", "on_leave", "resigned", "terminated"]);

const staffDefinition: EntityImportDefinition = {
  entityType: "staff",
  label: "Staff",
  columns: [
    { key: "email", label: "Email", required: false },
    { key: "fullName", label: "Full name", required: true },
    { key: "staffCode", label: "Staff code", required: true },
    { key: "designation", label: "Designation", required: false },
    { key: "department", label: "Department", required: false },
    { key: "employmentStatus", label: "Employment status (active/on_leave/resigned/terminated)", required: false, aliases: ["Employment status", "Status"] },
    { key: "role", label: "Role (teacher/management/librarian/accounts staff/staff)", required: false, aliases: ["Role"] },
  ],
  sampleRow: { email: "teacher2@example.com", fullName: "Yusuf Khan", staffCode: "STF-002", designation: "Teacher", department: "Academics", employmentStatus: "active", role: "teacher" },
  async prepareContext(institutionId, authUserId) {
    const existing = await listStaff(institutionId, authUserId);
    return {
      existingEmails: new Set(existing.map((s) => normKey(s.email))),
      existingStaffCodes: new Set(existing.map((s) => normKey(s.staff_code))),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    // §ICS-staff: email is optional (a login needs one, so it can be added
    // later); spaces typed inside an address ("name 12@gmail. com") are
    // dropped and it is lower-cased.
    const email = (raw.email ?? "").replace(/\s+/g, "").toLowerCase() || null;
    const fullName = req(raw, "fullName", errors);
    const staffCode = req(raw, "staffCode", errors);
    if (email && !EMAIL_RE.test(email)) errors.push(`"email" is not a valid email address.`);
    const employmentStatusRaw = normKey(raw.employmentStatus).replace(/[^a-z_ ]/g, "").replace(/\s+/g, "_") || "active";
    if (!EMPLOYMENT_STATUSES.has(employmentStatusRaw)) errors.push(`"employmentStatus" must be one of active/on_leave/resigned/terminated.`);
    const roleRaw = normKey(raw.role) || "teacher";
    const roleCode = IMPORTABLE_STAFF_ROLES[roleRaw];
    if (!roleCode) errors.push(`"Role" must be one of teacher, management, section head, librarian, accounts staff or staff.`);
    if (errors.length > 0) return { status: "invalid", errors };
    const existingEmails = context.existingEmails as Set<string>;
    const existingStaffCodes = context.existingStaffCodes as Set<string>;
    if (email && existingEmails.has(normKey(email))) return { status: "invalid", errors: [`Staff email "${email}" already exists.`] };
    if (existingStaffCodes.has(normKey(staffCode))) return { status: "invalid", errors: [`Staff code "${staffCode}" already exists.`] };
    return {
      status: "valid", dedupeKey: `code:${normKey(staffCode)}`,
      data: {
        email, fullName, staffCode,
        designation: (raw.designation ?? "").trim() || null,
        department: (raw.department ?? "").trim() || null,
        employmentStatus: employmentStatusRaw,
        roleCode,
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createStaffMember(institutionId, authUserId, userId, {
      email: data.email as string | null, fullName: data.fullName as string, staffCode: data.staffCode as string,
      designation: data.designation as string | null, department: data.department as string | null,
      employmentStatus: data.employmentStatus as "active" | "on_leave" | "resigned" | "terminated",
      roleCode: data.roleCode as string,
    }, scoped);
  },
};

const libraryBooksDefinition: EntityImportDefinition = {
  entityType: "library_books",
  label: "Library books",
  columns: [
    { key: "title", label: "Title", required: true },
    { key: "copyCount", label: "Number of copies", required: false },
  ],
  sampleRow: { title: "Risale-i Nur", copyCount: "2" },
  // No dedupe: a real library catalogue can legitimately have more than one
  // title row (e.g. a new edition) with the same display title — see
  // docs/SETUP.md.
  async prepareContext() {
    return {};
  },
  parseRow(raw) {
    const errors: string[] = [];
    const title = req(raw, "title", errors);
    const copyCountRaw = (raw.copyCount ?? "").trim();
    const copyCount = copyCountRaw ? Number(copyCountRaw) : 1;
    if (copyCountRaw && (Number.isNaN(copyCount) || copyCount < 0)) errors.push(`"copyCount" must be a non-negative number.`);
    if (errors.length > 0) return { status: "invalid", errors };
    return { status: "valid", dedupeKey: null, data: { title, copyCount } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createBook(institutionId, authUserId, userId, { title: data.title as string, copyCount: data.copyCount as number }, scoped);
  },
};

const achievementsDefinition: EntityImportDefinition = {
  entityType: "achievements",
  label: "Achievements",
  columns: [
    { key: "studentAdmissionNumber", label: "Student admission number", required: true },
    { key: "categoryName", label: "Category", required: true },
    { key: "levelName", label: "Level", required: true },
    { key: "title", label: "Title", required: true },
    { key: "position", label: "Position", required: false },
    { key: "points", label: "Points", required: false },
    { key: "status", label: "Status (leave blank for pending review, or \"approved\" for already-verified results)", required: false },
  ],
  sampleRow: { studentAdmissionNumber: "2026-001", categoryName: "Sports", levelName: "District", title: "Football tournament runner-up", position: "2nd", points: "10", status: "" },
  async prepareContext(institutionId, authUserId) {
    const [students, categories, levels] = await Promise.all([
      listStudents(institutionId, authUserId),
      listAchievementCategories(institutionId, authUserId),
      listAchievementLevels(institutionId, authUserId),
    ]);
    return {
      studentsByAdmission: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
      categoriesByName: new Map(categories.map((c) => [normKey(c.name), c.id])),
      levelsByName: new Map(levels.map((l) => [normKey(l.name), l.id])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const studentAdmissionNumber = req(raw, "studentAdmissionNumber", errors);
    const categoryName = req(raw, "categoryName", errors);
    const levelName = req(raw, "levelName", errors);
    const title = req(raw, "title", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const studentsByAdmission = context.studentsByAdmission as Map<string, string>;
    const categoriesByName = context.categoriesByName as Map<string, string>;
    const levelsByName = context.levelsByName as Map<string, string>;
    const studentId = studentsByAdmission.get(normKey(studentAdmissionNumber));
    if (!studentId) errors.push(`Student admission number "${studentAdmissionNumber}" was not found.`);
    const categoryId = categoriesByName.get(normKey(categoryName));
    if (!categoryId) errors.push(`Achievement category "${categoryName}" was not found.`);
    const levelId = levelsByName.get(normKey(levelName));
    if (!levelId) errors.push(`Achievement level "${levelName}" was not found.`);
    if (errors.length > 0) return { status: "invalid", errors };
    const pointsRaw = (raw.points ?? "").trim();
    const points = pointsRaw ? Number(pointsRaw) : null;
    if (pointsRaw && Number.isNaN(points)) return { status: "invalid", errors: [`"points" must be a number.`] };
    return {
      status: "valid", dedupeKey: null,
      data: {
        studentId, categoryId, levelId, title, position: (raw.position ?? "").trim() || null, points,
        approved: (raw.status ?? "").trim().toLowerCase() === "approved",
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    if (data.approved) {
      // Admin-uploaded results already verified offline (e.g. festival result
      // sheets): store as approved directly, with the same portfolio timeline
      // event approveAchievement() writes, so student/parent portals show
      // them. Points (if any) are NOT fed to the scoring engine here.
      const { rows } = await scoped.query<{ id: string }>(
        `insert into achievements (institution_id, student_id, category_id, level_id, title, "position", points, status, verified_by, approved_by)
         values ($1, $2, $3, $4, $5, $6, $7, 'approved', $8, $8) returning id`,
        [institutionId, data.studentId, data.categoryId, data.levelId, data.title, data.position ?? null, data.points ?? null, userId]
      );
      await scoped.query(
        `insert into portfolio_events
           (institution_id, student_id, event_type, module, entity_type, entity_id, event_date, title, description, score, approved_by, status)
         values ($1, $2, 'achievement_approved', 'achievements', 'achievements', $3, current_date, $4, $5, $6, $7, 'approved')`,
        [institutionId, data.studentId, rows[0].id, data.title, data.position ?? null, data.points ?? null, userId]
      );
      return;
    }
    await submitAchievement(institutionId, authUserId, userId, {
      studentId: data.studentId as string, categoryId: data.categoryId as string, levelId: data.levelId as string,
      title: data.title as string, position: data.position as string | null, points: data.points as number | null,
    }, scoped);
  },
};

/** "academic calendar in an excel format will be bulk uploaded, it can be
 *  yearly, termly, monthly" follow-up — one row per event; startDate/endDate
 *  together already express any of those scales (a term-long "Summer
 *  Vacation" is one row spanning weeks, a single "PTM" day has no endDate),
 *  so no separate "granularity" column is needed. No dedupe: an institution
 *  can legitimately have two events sharing a title in different years. */
const CALENDAR_EVENT_TYPE_SET = new Set<string>(CALENDAR_EVENT_TYPES);
const CAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const calendarEventsDefinition: EntityImportDefinition = {
  entityType: "calendar_events",
  label: "Academic Calendar events (yearly/termly/monthly)",
  columns: [
    { key: "title", label: "Title", required: true },
    { key: "eventType", label: "Type (holiday/exam/meeting/ptm/other)", required: false },
    { key: "startDate", label: "Start date (YYYY-MM-DD)", required: true },
    { key: "endDate", label: "End date (YYYY-MM-DD, leave blank for a single day)", required: false },
    { key: "description", label: "Description", required: false },
    { key: "clubInCharge", label: "Club in charge (optional)", required: false },
  ],
  sampleRow: { title: "Summer Vacation", eventType: "holiday", startDate: "2026-04-01", endDate: "2026-05-31", description: "", clubInCharge: "" },
  async prepareContext() {
    return {};
  },
  parseRow(raw) {
    const errors: string[] = [];
    const title = req(raw, "title", errors);
    const startDate = req(raw, "startDate", errors);
    if (startDate && !CAL_DATE_RE.test(startDate)) errors.push(`"startDate" must be YYYY-MM-DD.`);
    const endDate = (raw.endDate ?? "").trim() || null;
    if (endDate && !CAL_DATE_RE.test(endDate)) errors.push(`"endDate" must be YYYY-MM-DD.`);
    if (endDate && startDate && CAL_DATE_RE.test(startDate) && CAL_DATE_RE.test(endDate) && endDate < startDate) {
      errors.push(`"endDate" cannot be before "startDate".`);
    }
    const eventTypeRaw = normKey(raw.eventType) || "other";
    if (!CALENDAR_EVENT_TYPE_SET.has(eventTypeRaw)) errors.push(`"eventType" must be one of holiday/exam/meeting/ptm/other.`);
    if (errors.length > 0) return { status: "invalid", errors };
    return {
      status: "valid", dedupeKey: null,
      data: {
        title, eventType: eventTypeRaw, startDate, endDate, description: (raw.description ?? "").trim() || null,
        clubInCharge: (raw.clubInCharge ?? "").trim() || null,
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createCalendarEvent(institutionId, authUserId, userId, {
      title: data.title as string,
      eventType: data.eventType as "holiday" | "exam" | "meeting" | "ptm" | "other",
      startDate: data.startDate as string,
      endDate: data.endDate as string | null,
      description: data.description as string | null,
      clubInCharge: data.clubInCharge as string | null,
    }, scoped);
  },
};

/** "timetable will be uploaded" follow-up (Substitution module) — one row
 *  per class+section+day+period; teacherName is optional (a free period has
 *  no teacher and is simply never a coverage target). Day accepts either a
 *  weekday name or an ISO 1–7 number so an admin filling this in by hand
 *  doesn't have to remember the numbering. upsertTimetablePeriod() itself
 *  is ON CONFLICT DO UPDATE, so re-uploading the same class/section/day/
 *  period safely replaces that one row instead of erroring or duplicating —
 *  the natural way to "re-upload this term's timetable" after a change. */
const DAY_NAME_TO_ISO: Record<string, number> = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
  mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7,
};

const timetablePeriodsDefinition: EntityImportDefinition = {
  entityType: "timetable_periods",
  label: "Timetable (weekly periods)",
  columns: [
    { key: "className", label: "Class name", required: true },
    { key: "sectionName", label: "Section name", required: true },
    { key: "dayOfWeek", label: "Day (Monday–Sunday, or 1–7)", required: true },
    { key: "periodNo", label: "Period number", required: true },
    { key: "subjectName", label: "Subject", required: false },
    { key: "teacherStaffCode", label: "Teacher staff code (leave blank for a free period)", required: false },
  ],
  sampleRow: { className: "Grade 6", sectionName: "A", dayOfWeek: "Monday", periodNo: "1", subjectName: "Mathematics", teacherStaffCode: "STF-002" },
  async prepareContext(institutionId, authUserId) {
    const [classes, sections, subjects, staff] = await Promise.all([
      listClasses(institutionId, authUserId),
      listSections(institutionId, authUserId),
      listSubjects(institutionId, authUserId),
      listStaff(institutionId, authUserId),
    ]);
    return {
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      sectionsByClassAndName: new Map(sections.map((s) => [`${s.class_id}:${normKey(s.name)}`, s.id])),
      subjectsByName: new Map(subjects.map((s) => [normKey(s.name), s.id])),
      staffByCode: new Map(staff.map((s) => [normKey(s.staff_code), s.id])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const className = req(raw, "className", errors);
    const sectionName = req(raw, "sectionName", errors);
    const dayRaw = req(raw, "dayOfWeek", errors);
    const periodNoRaw = req(raw, "periodNo", errors);
    if (errors.length > 0) return { status: "invalid", errors };

    const classesByName = context.classesByName as Map<string, string>;
    const classId = classesByName.get(normKey(className));
    if (!classId) errors.push(`Class "${className}" was not found.`);

    const sectionsByClassAndName = context.sectionsByClassAndName as Map<string, string>;
    const sectionId = classId ? sectionsByClassAndName.get(`${classId}:${normKey(sectionName)}`) : undefined;
    if (classId && !sectionId) errors.push(`Section "${sectionName}" was not found in class "${className}".`);

    const dayKey = normKey(dayRaw);
    const dayOfWeek = DAY_NAME_TO_ISO[dayKey] ?? (/^[1-7]$/.test(dayRaw.trim()) ? Number(dayRaw.trim()) : null);
    if (!dayOfWeek) errors.push(`"dayOfWeek" must be a weekday name (Monday–Sunday) or a number 1–7.`);

    const periodNo = Number(periodNoRaw.trim());
    if (!Number.isInteger(periodNo) || periodNo < 1) errors.push(`"periodNo" must be a positive whole number.`);

    let subjectId: string | null = null;
    const subjectNameRaw = (raw.subjectName ?? "").trim();
    if (subjectNameRaw) {
      const subjectsByName = context.subjectsByName as Map<string, string>;
      subjectId = subjectsByName.get(normKey(subjectNameRaw)) ?? null;
      if (!subjectId) errors.push(`Subject "${subjectNameRaw}" was not found.`);
    }

    let teacherStaffId: string | null = null;
    const teacherCodeRaw = (raw.teacherStaffCode ?? "").trim();
    if (teacherCodeRaw) {
      const staffByCode = context.staffByCode as Map<string, string>;
      teacherStaffId = staffByCode.get(normKey(teacherCodeRaw)) ?? null;
      if (!teacherStaffId) errors.push(`Staff code "${teacherCodeRaw}" was not found.`);
    }

    if (errors.length > 0) return { status: "invalid", errors };
    return {
      status: "valid", dedupeKey: `${classId}:${sectionId}:${dayOfWeek}:${periodNo}`,
      data: { classId, sectionId, dayOfWeek, periodNo, subjectId, teacherStaffId },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await upsertTimetablePeriod(institutionId, authUserId, userId, {
      classId: data.classId as string, sectionId: data.sectionId as string,
      dayOfWeek: data.dayOfWeek as number, periodNo: data.periodNo as number,
      subjectId: data.subjectId as string | null, teacherStaffId: data.teacherStaffId as string | null,
    }, scoped);
  },
};

const examinationsDefinition: EntityImportDefinition = {
  entityType: "examinations",
  label: "Examinations",
  columns: [
    { key: "examTypeName", label: "Exam type (must already exist under Settings → Grading)", required: true },
    { key: "name", label: "Examination name", required: true },
    { key: "academicYear", label: "Academic year (leave blank for the current one)", required: false },
  ],
  sampleRow: { examTypeName: "Term 1 Main Exam", name: "Term 1 Main Exam 2026", academicYear: "" },
  async prepareContext(institutionId, authUserId) {
    const [examTypes, academicYears, currentYear, examinations] = await Promise.all([
      listExamTypes(institutionId, authUserId),
      listAcademicYears(institutionId, authUserId),
      getCurrentAcademicYear(institutionId, authUserId),
      listExaminations(institutionId, authUserId),
    ]);
    return {
      examTypesByName: new Map(examTypes.map((t) => [normKey(t.name), t.id])),
      academicYearsByName: new Map(academicYears.map((y) => [normKey(y.name), y.id])),
      currentAcademicYearId: currentYear?.id ?? null,
      // Same-name-under-the-same-exam-type-and-year dedupe, so re-importing
      // the same file twice doesn't create duplicate examinations —
      // examinations has no unique constraint of its own to lean on the way
      // enrollments/exam_subjects do, so this has to be checked here.
      existingKeys: new Set(examinations.map((e) => `${e.exam_type_id}:${e.academic_year_id}:${normKey(e.name)}`)),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const examTypeName = req(raw, "examTypeName", errors);
    const name = req(raw, "name", errors);
    if (errors.length > 0) return { status: "invalid", errors };

    const examTypesByName = context.examTypesByName as Map<string, string>;
    const examTypeId = examTypesByName.get(normKey(examTypeName));
    if (!examTypeId) errors.push(`Exam type "${examTypeName}" was not found — add it under Settings → Grading first.`);

    const academicYearRaw = (raw.academicYear ?? "").trim();
    const academicYearsByName = context.academicYearsByName as Map<string, string>;
    const currentAcademicYearId = context.currentAcademicYearId as string | null;
    let academicYearId: string | null = null;
    if (academicYearRaw) {
      academicYearId = academicYearsByName.get(normKey(academicYearRaw)) ?? null;
      if (!academicYearId) errors.push(`Academic year "${academicYearRaw}" was not found.`);
    } else {
      academicYearId = currentAcademicYearId;
      if (!academicYearId) errors.push(`No current academic year is set for this institution, and no "academicYear" was given — set one under Academic Setup, or add it to this row.`);
    }
    if (errors.length > 0) return { status: "invalid", errors };

    const key = `${examTypeId}:${academicYearId}:${normKey(name)}`;
    const existingKeys = context.existingKeys as Set<string>;
    if (existingKeys.has(key)) return { status: "invalid", errors: [`An examination named "${name}" already exists for that exam type and academic year.`] };

    return { status: "valid", dedupeKey: key, data: { examTypeId, academicYearId, name } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createExamination(institutionId, authUserId, userId, {
      examTypeId: data.examTypeId as string, academicYearId: data.academicYearId as string, name: data.name as string,
    }, scoped);
  },
};

/** §"mark entry also should be available for bulk upload" — the regular-
 *  exam counterpart to dailyAssessmentMarksDefinition below, writing to
 *  `marks` (not daily_assessment_marks). Each row names its exam_subject by
 *  (Examination name, Subject) rather than a raw exam_subject_id an admin
 *  would have no way to know — resolved via listAllExamSubjectsWithNames()
 *  (the exam_subject must already exist: create the examination and add
 *  this subject to it first, via Examinations UI or the "Examinations"
 *  bulk entity type above — this entity type deliberately doesn't
 *  duplicate that). insertRow() calls the SAME enterMarks() the manual
 *  Marks Entry grid (MarksGridForm.tsx / saveMarksAction) calls — the
 *  draft/locked skip, the finalized-exam guard, and the "blank cell means
 *  leave this student's mark alone, not zero" rule (see enterMarks()'s own
 *  doc comment) all come from that one function, never re-implemented
 *  here against the `marks` table directly. Unlike Daily Assessment Marks
 *  (which requires a value unless Absent), a blank, non-absent cell here
 *  is valid and simply means "don't touch" — matching enterMarks()'s own
 *  semantics rather than erroring the row out.
 *
 *  Results recompute (computeResults() — the same function
 *  recomputeExaminationResults() calls after every manual save) can't run
 *  mid-transaction since it opens its own connection, so it runs once per
 *  unique examination actually touched, via afterCommit() below, after
 *  confirmImport()'s transaction has committed. */
const marksDefinition: EntityImportDefinition = {
  entityType: "marks",
  label: "Marks (exam mark entry)",
  columns: [
    { key: "examinationName", label: "Examination name", required: true },
    { key: "subjectName", label: "Subject", required: true },
    { key: "admissionNumber", label: "Student admission number", required: true },
    { key: "marksObtained", label: "Marks obtained (leave blank to leave this student's mark untouched)", required: false },
    { key: "absent", label: "Absent? (yes/no)", required: false },
  ],
  sampleRow: {
    examinationName: "Term 1 Main Exam 2026", subjectName: "Mathematics",
    admissionNumber: "2026-001", marksObtained: "78", absent: "",
  },
  async prepareContext(institutionId, authUserId) {
    const [examSubjects, students, gradeMax] = await Promise.all([
      listAllExamSubjectsWithNames(institutionId, authUserId),
      listStudents(institutionId, authUserId),
      listStudentGradeMaxOverrides(institutionId, authUserId),
    ]);
    return {
      gradeMax,
      examSubjectsByKey: new Map(examSubjects.map((es) => [
        `${normKey(es.examination_name)}::${normKey(es.subject_name)}`,
        { examSubjectId: es.exam_subject_id, examinationId: es.examination_id, maxMarks: Number(es.max_marks) },
      ])),
      studentsByAdmissionNumber: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const examinationName = req(raw, "examinationName", errors);
    const subjectName = req(raw, "subjectName", errors);
    const admissionNumber = req(raw, "admissionNumber", errors);
    if (errors.length > 0) return { status: "invalid", errors };

    const examSubjectsByKey = context.examSubjectsByKey as Map<string, { examSubjectId: string; examinationId: string; maxMarks: number }>;
    const examSubject = examSubjectsByKey.get(`${normKey(examinationName)}::${normKey(subjectName)}`);
    if (!examSubject) errors.push(`"${subjectName}" isn't set up for examination "${examinationName}" — add it under that exam's Subjects first.`);

    const studentsByAdmissionNumber = context.studentsByAdmissionNumber as Map<string, string>;
    const studentId = studentsByAdmissionNumber.get(normKey(admissionNumber));
    if (!studentId) errors.push(`Student admission number "${admissionNumber}" was not found.`);

    const absentRaw = normKey(raw.absent);
    const isAbsent = absentRaw === "yes" || absentRaw === "y" || absentRaw === "true" || absentRaw === "1";
    // §"blank cell means don't touch this row, not zero" -- passed through
    // as marksObtained: null; enterMarks() itself is what turns that into
    // "leave this student's mark alone" (or clears a draft), never treated
    // as a validation error the way Daily Assessment Marks (required
    // unless absent) does.
    const marksObtainedRaw = (raw.marksObtained ?? "").trim();
    let marksObtained: number | null = null;
    if (!isAbsent && marksObtainedRaw) {
      marksObtained = Number(marksObtainedRaw);
      if (!Number.isFinite(marksObtained)) errors.push(`"Marks obtained" must be a number.`);
      else if (marksObtained < 0) errors.push(`"Marks obtained" can't be negative.`);
      else if (examSubject) {
        // Migration 0079: the student's own grade may have its own total.
        const ownMax = studentId ? (context.gradeMax as Map<string, number> | undefined)?.get(`${examSubject.examSubjectId}::${studentId}`) : undefined;
        const limit = ownMax ?? examSubject.maxMarks;
        if (marksObtained > limit) errors.push(`"Marks obtained" (${marksObtained}) can't exceed the maximum mark (${limit}).`);
      }
    }
    if (errors.length > 0) return { status: "invalid", errors };

    return {
      status: "valid",
      dedupeKey: `${examSubject!.examSubjectId}:${studentId}`,
      data: {
        examSubjectId: examSubject!.examSubjectId, examinationId: examSubject!.examinationId,
        studentId, marksObtained, isAbsent,
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await enterMarks(institutionId, authUserId, userId, data.examSubjectId as string, [{
      studentId: data.studentId as string,
      marksObtained: data.marksObtained as number | null,
      isAbsent: data.isAbsent as boolean,
    }], scoped);
  },
  async afterCommit(institutionId, authUserId, insertedRows) {
    const examinationIds = new Set(insertedRows.map((r) => r.examinationId as string));
    for (const examinationId of examinationIds) {
      await computeResults(institutionId, authUserId, examinationId);
    }
  },
};

/** Exam set-up from a sheet: one row = one subject for one class in an
 *  existing examination (written-exam maximum, pass marks, and an optional CE
 *  maximum). Creates what the manual Exam planner would: the class in the
 *  exam's scope, the exam subject (one maximum per subject per exam, so
 *  classes that need a different maximum for the same subject belong in a
 *  separate examination), the subject-for-class link, and the CE component
 *  (Total mode). Run this BEFORE the "Marks" and "CE marks" imports. */
const examSubjectsDefinition: EntityImportDefinition = {
  entityType: "exam_subjects",
  label: "Exam set-up (subjects, maximum marks and CE, per class)",
  columns: [
    { key: "examinationName", label: "Examination name", required: true },
    { key: "className", label: "Class", required: true, aliases: ["Class name", "Std"] },
    { key: "subjectName", label: "Subject", required: true },
    { key: "maxMarks", label: "Written exam (TE) maximum marks", required: true, aliases: ["Maximum marks", "TE maximum"] },
    { key: "passMarks", label: "Pass marks (blank = 35% of the maximum)", required: false },
    { key: "ceMax", label: "CE maximum marks (blank = no CE for this subject)", required: false },
  ],
  sampleRow: { examinationName: "Term 1 Examination 2026-27", className: "5", subjectName: "Mathematics", maxMarks: "30", passMarks: "", ceMax: "10" },
  async prepareContext(institutionId, authUserId) {
    const [exams, classes, subjects, examSubjects] = await Promise.all([
      listExaminations(institutionId, authUserId), listClasses(institutionId, authUserId),
      listSubjects(institutionId, authUserId), listAllExamSubjectsWithNames(institutionId, authUserId),
    ]);
    return {
      examsByName: new Map(exams.map((e) => [normKey(e.name), e.id])),
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      subjectsByName: new Map(subjects.map((x) => [normKey(x.name), x.id])),
      existingMax: new Map(examSubjects.map((es) => [`${es.examination_id}::${es.subject_id}`, Number(es.max_marks)])),
      fileSetup: new Map<string, { max: number; ce: number | null }>(),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const examinationName = req(raw, "examinationName", errors);
    const className = req(raw, "className", errors);
    const subjectName = req(raw, "subjectName", errors);
    const maxRaw = req(raw, "maxMarks", errors);
    const passRaw = (raw.passMarks ?? "").trim();
    const ceRaw = (raw.ceMax ?? "").trim();
    if (errors.length > 0) return { status: "invalid", errors };
    const examinationId = (context.examsByName as Map<string, string>).get(normKey(examinationName));
    if (!examinationId) errors.push(`Examination "${examinationName}" was not found — create it first (Examinations import or the Examinations page).`);
    const classId = (context.classesByName as Map<string, string>).get(normKey(className));
    if (!classId) errors.push(`Class "${className}" was not found.`);
    const subjectId = (context.subjectsByName as Map<string, string>).get(normKey(subjectName));
    if (!subjectId) errors.push(`Subject "${subjectName}" was not found — add it first.`);
    const maxMarks = Number(maxRaw);
    if (!Number.isFinite(maxMarks) || maxMarks <= 0) errors.push(`"Written exam maximum" must be a number above 0.`);
    let passMarks = Number.isFinite(maxMarks) ? Math.round(maxMarks * 0.35 * 100) / 100 : 0;
    if (passRaw) {
      passMarks = Number(passRaw);
      if (!Number.isFinite(passMarks) || passMarks < 0) errors.push(`"Pass marks" must be a number, 0 or more.`);
      else if (Number.isFinite(maxMarks) && passMarks > maxMarks) errors.push(`"Pass marks" can't be more than the maximum.`);
    }
    let ceMax: number | null = null;
    if (ceRaw) {
      ceMax = Number(ceRaw);
      if (!Number.isFinite(ceMax) || ceMax < 0) errors.push(`"CE maximum" must be a number, 0 or more.`);
      else if (ceMax === 0) ceMax = null;
    }
    if (errors.length > 0) return { status: "invalid", errors };
    const subjectKey = `${examinationId}::${subjectId}`;
    const existing = (context.existingMax as Map<string, number>).get(subjectKey);
    const inFile = (context.fileSetup as Map<string, { max: number; ce: number | null }>).get(subjectKey);
    // Migration 0079: different classes may have different maximums for the
    // same subject — but one class can't have two in the same file.
    void existing;
    const classMax = ((context as { classMax?: Map<string, number> }).classMax ??= new Map<string, number>());
    const classKey = `${subjectKey}::${classId}`;
    const priorClassMax = classMax.get(classKey);
    if (priorClassMax != null && priorClassMax !== maxMarks) {
      return { status: "invalid", errors: [`"${subjectName}" already has a maximum of ${priorClassMax} for this class in this file — one class has one maximum per subject (different classes can differ).`] };
    }
    classMax.set(classKey, maxMarks);
    if (inFile && inFile.ce !== ceMax) {
      return { status: "invalid", errors: [`"${subjectName}" has a different CE maximum in another row of this examination (${inFile.ce ?? "none"}).`] };
    }
    (context.fileSetup as Map<string, { max: number; ce: number | null }>).set(subjectKey, { max: maxMarks, ce: ceMax });
    return {
      status: "valid", dedupeKey: `${examinationId}:${classId}:${subjectId}`,
      data: { examinationId, classId, subjectId, maxMarks, passMarks, ceMax },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await addExamSubjectLine(institutionId, userId, {
      examinationId: data.examinationId as string, classId: data.classId as string, subjectId: data.subjectId as string,
      maxMarks: data.maxMarks as number, passMarks: data.passMarks as number, ceMax: data.ceMax as number | null,
    }, scoped);
  },
};

/** CE (continuous evaluation) marks from a sheet — the counterpart of the
 *  "Marks" import for the CE part of a subject. The subject must already have
 *  a CE maximum (see "Exam set-up"). Same rules as the manual CE grid: a blank
 *  cell leaves the mark alone; Absent = yes records the student absent for CE. */
const ceMarksDefinition: EntityImportDefinition = {
  entityType: "ce_marks",
  label: "CE marks (continuous evaluation)",
  columns: [
    { key: "examinationName", label: "Examination name", required: true },
    { key: "subjectName", label: "Subject", required: true },
    { key: "admissionNumber", label: "Student admission number", required: true },
    { key: "marksObtained", label: "CE marks obtained (leave blank to leave this student's mark untouched)", required: false },
    { key: "absent", label: "Absent? (yes/no)", required: false },
  ],
  sampleRow: { examinationName: "Term 1 Examination 2026-27", subjectName: "Mathematics", admissionNumber: "2026-001", marksObtained: "9", absent: "" },
  async prepareContext(institutionId, authUserId) {
    const [examSubjects, students] = await Promise.all([
      listAllExamSubjectsWithNames(institutionId, authUserId), listStudents(institutionId, authUserId),
    ]);
    const db = await getDbClient();
    const comps = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
      const { rows } = await scoped.query<{ id: string; exam_subject_id: string; max_marks: string }>(
        "select id, exam_subject_id, max_marks from exam_ce_components where name = 'CE'"
      );
      return rows;
    });
    const compByExamSubject = new Map(comps.map((c) => [c.exam_subject_id, { componentId: c.id, maxMarks: Number(c.max_marks) }]));
    return {
      examSubjectsByKey: new Map(examSubjects.map((es) => [
        `${normKey(es.examination_name)}::${normKey(es.subject_name)}`,
        { examSubjectId: es.exam_subject_id, examinationId: es.examination_id, ...(compByExamSubject.get(es.exam_subject_id) ?? { componentId: null, maxMarks: 0 }) },
      ])),
      studentsByAdmissionNumber: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const examinationName = req(raw, "examinationName", errors);
    const subjectName = req(raw, "subjectName", errors);
    const admissionNumber = req(raw, "admissionNumber", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const examSubject = (context.examSubjectsByKey as Map<string, { examSubjectId: string; examinationId: string; componentId: string | null; maxMarks: number }>)
      .get(`${normKey(examinationName)}::${normKey(subjectName)}`);
    if (!examSubject) errors.push(`"${subjectName}" is not set up in examination "${examinationName}" — import "Exam set-up" first.`);
    else if (!examSubject.componentId) errors.push(`"${subjectName}" has no CE in this examination — give it a CE maximum in "Exam set-up" first.`);
    const studentId = (context.studentsByAdmissionNumber as Map<string, string>).get(normKey(admissionNumber));
    if (!studentId) errors.push(`Student admission number "${admissionNumber}" was not found.`);
    const absentRaw = normKey(raw.absent);
    const isAbsent = absentRaw === "yes" || absentRaw === "y" || absentRaw === "true" || absentRaw === "1";
    const marksRaw = (raw.marksObtained ?? "").trim();
    let marksObtained: number | null = null;
    if (!isAbsent && marksRaw) {
      marksObtained = Number(marksRaw);
      if (!Number.isFinite(marksObtained)) errors.push(`"CE marks" must be a number.`);
      else if (marksObtained < 0) errors.push(`"CE marks" can't be negative.`);
      else if (examSubject?.componentId && marksObtained > examSubject.maxMarks) errors.push(`"CE marks" (${marksObtained}) can't exceed the CE maximum (${examSubject.maxMarks}).`);
    }
    if (errors.length > 0) return { status: "invalid", errors };
    return {
      status: "valid", dedupeKey: `${examSubject!.componentId}:${studentId}`,
      data: { examSubjectId: examSubject!.examSubjectId, examinationId: examSubject!.examinationId, componentId: examSubject!.componentId, studentId, marksObtained, isAbsent },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await enterCeMarks(institutionId, authUserId, userId, data.examSubjectId as string, [{
      studentId: data.studentId as string, componentId: data.componentId as string,
      marksObtained: data.marksObtained as number | null, isAbsent: data.isAbsent as boolean,
    }], { allowWhenClosed: true }, scoped);
  },
  async afterCommit(institutionId, authUserId, insertedRows) {
    const examinationIds = new Set(insertedRows.map((r) => r.examinationId as string));
    for (const examinationId of examinationIds) {
      await computeResults(institutionId, authUserId, examinationId);
    }
  },
};

/** Results of events (Arts Fest, Sports Day ...) decided outside the app. One
 *  row per result: the event, the item (competition), the student's admission
 *  number (a team: all members' numbers separated by ";" plus a team name) and
 *  the place, grade and/or score. The entry is created if the student is not
 *  enrolled in the item yet. Publish the event afterwards to show the results
 *  in the portals and portfolios. */
const eventResultsDefinition: EntityImportDefinition = {
  entityType: "event_results",
  label: "Event results (position, grade and score per item)",
  columns: [
    { key: "eventName", label: "Event name", required: true, aliases: ["Event"] },
    { key: "itemName", label: "Item (competition)", required: true, aliases: ["Item", "Competition"] },
    { key: "admissionNumbers", label: "Student admission number(s) (team: separate with ;)", required: true, aliases: ["Admission number", "Adm No", "Admission numbers"] },
    { key: "teamName", label: "Team name (group items)", required: false, aliases: ["Team"] },
    { key: "position", label: "Position (1, 2 or 3; blank = none)", required: false, aliases: ["Place", "Rank", "Position"] },
    { key: "grade", label: "Grade (A, B or C; blank = from score)", required: false },
    { key: "scorePct", label: "Score % (optional)", required: false, aliases: ["Score", "Percentage"] },
  ],
  sampleRow: { eventName: "Arts Fest 2026-27", itemName: "Elocution (Senior)", admissionNumbers: "2026-001", teamName: "", position: "1", grade: "A", scorePct: "92" },
  async prepareContext(institutionId, authUserId) {
    const [events, students] = await Promise.all([
      listEvents(institutionId, authUserId, { allYears: true }), listStudents(institutionId, authUserId),
    ]);
    const itemsByKey = new Map<string, { id: string; participation: string }>();
    for (const ev of events) {
      for (const it of await listItems(institutionId, authUserId, ev.id)) {
        itemsByKey.set(`${ev.id}::${normKey(it.name)}`, { id: it.id, participation: it.participation });
      }
    }
    return {
      eventsByName: new Map(events.map((e) => [normKey(e.name), { id: e.id, status: e.status }])),
      itemsByKey,
      studentsByAdmission: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const eventName = req(raw, "eventName", errors);
    const itemName = req(raw, "itemName", errors);
    const admissionRaw = req(raw, "admissionNumbers", errors);
    const teamName = (raw.teamName ?? "").trim();
    const posRaw = (raw.position ?? "").trim();
    const gradeRaw = (raw.grade ?? "").trim().toUpperCase();
    const scoreRaw = (raw.scorePct ?? "").trim().replace(/%$/, "");
    if (errors.length > 0) return { status: "invalid", errors };
    const ev = (context.eventsByName as Map<string, { id: string; status: string }>).get(normKey(eventName));
    if (!ev) errors.push(`Event "${eventName}" was not found — create it under Events first.`);
    else if (ev.status === "published") errors.push(`Event "${eventName}" is already published — results can no longer change.`);
    const item = ev ? (context.itemsByKey as Map<string, { id: string; participation: string }>).get(`${ev.id}::${normKey(itemName)}`) : undefined;
    if (ev && !item) errors.push(`Item "${itemName}" was not found in "${eventName}".`);
    const students = context.studentsByAdmission as Map<string, string>;
    const studentIds: string[] = [];
    for (const adm of admissionRaw.split(/[;,]/).map((x) => x.trim()).filter(Boolean)) {
      const id = students.get(normKey(adm));
      if (!id) errors.push(`Student admission number "${adm}" was not found.`);
      else studentIds.push(id);
    }
    if (item?.participation === "individual" && studentIds.length > 1) errors.push("An individual item takes one student per row.");
    let position: number | null = null;
    if (posRaw) {
      position = Number(posRaw);
      if (!Number.isInteger(position) || position < 1 || position > 3) errors.push(`"Position" must be 1, 2 or 3.`);
    }
    let grade: string | null = null;
    if (gradeRaw) {
      if (!["A", "B", "C"].includes(gradeRaw)) errors.push(`"Grade" must be A, B or C.`);
      else grade = gradeRaw;
    }
    let scorePct: number | null = null;
    if (scoreRaw) {
      scorePct = Number(scoreRaw);
      if (!Number.isFinite(scorePct) || scorePct < 0 || scorePct > 100) errors.push(`"Score %" must be between 0 and 100.`);
    }
    if (position == null && !grade && scorePct == null) errors.push("Give a position, a grade or a score.");
    if (errors.length > 0) return { status: "invalid", errors };
    return {
      status: "valid", dedupeKey: `${item!.id}:${[...studentIds].sort().join(",")}`,
      data: { itemId: item!.id, studentIds, teamName: teamName || null, position, grade, scorePct },
    };
  },
  async insertRow(institutionId, _authUserId, userId, data, scoped) {
    await recordImportedResult(institutionId, userId, {
      itemId: data.itemId as string, studentIds: data.studentIds as string[], teamName: data.teamName as string | null,
      position: data.position as number | null, grade: data.grade as "A" | "B" | "C" | null, scorePct: data.scorePct as number | null,
    }, scoped);
  },
};

/** §504 "Add mark entry in bulk import/export" for Daily Assessment — the
 *  gap the comment at the top of this file originally flagged ("marks...
 *  import is a documented follow-up... needs an extra selection parameter
 *  ... beyond the generic one-file-one-entity-type shape"). Solved here by
 *  making the row itself carry that extra parameter (date/class/subject)
 *  instead of a separate selection step: one row = one student's mark for
 *  one session, with the session (Register examination + daily_assessments
 *  row) found-or-created on the fly via getOrCreateDailyAssessmentSession()
 *  — see that function's own comment in modules/examination/service.ts.
 *  Portion/Maximum mark only matter for a session that doesn't exist yet;
 *  re-importing rows against an already-existing session (e.g. to correct
 *  a mark, or add a late-arriving student) reuses that session as-is. No
 *  same-day restriction (§506) — a Date far in the past is exactly the
 *  "entered late" case this and the same-day removal above both exist for. */
const dailyAssessmentMarksDefinition: EntityImportDefinition = {
  entityType: "daily_assessment_marks",
  label: "Daily Assessment Marks",
  columns: [
    { key: "assessmentDate", label: "Date (YYYY-MM-DD)", required: true },
    { key: "className", label: "Class", required: true },
    { key: "subjectName", label: "Subject", required: true },
    { key: "portion", label: "Portion (only used if this session doesn't already exist)", required: true },
    { key: "maxMarks", label: "Maximum mark (only used if this session doesn't already exist)", required: true },
    { key: "admissionNumber", label: "Student admission number", required: true },
    { key: "marksObtained", label: "Marks obtained (leave blank if absent)", required: false },
    { key: "absent", label: "Absent? (yes/no)", required: false },
  ],
  sampleRow: {
    assessmentDate: "2026-09-15", className: "11", subjectName: "Botany", portion: "Cell, the unit of life",
    maxMarks: "10", admissionNumber: "2026-001", marksObtained: "8", absent: "",
  },
  async prepareContext(institutionId, authUserId) {
    const [examTypes, classes, subjects, students, currentYear, academicYears] = await Promise.all([
      listExamTypes(institutionId, authUserId),
      listClasses(institutionId, authUserId),
      listSubjects(institutionId, authUserId),
      listStudents(institutionId, authUserId),
      getCurrentAcademicYear(institutionId, authUserId),
      listAcademicYears(institutionId, authUserId),
    ]);
    return {
      dailyAssessmentExamTypeId: examTypes.find((t) => t.is_daily_assessment)?.id ?? null,
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      subjectsByName: new Map(subjects.map((s) => [normKey(s.name), s.id])),
      studentsByAdmissionNumber: new Map(students.map((s) => [normKey(s.admission_number), s.id])),
      currentAcademicYearId: currentYear?.id ?? null,
      academicYears: academicYears as { id: string; start_date: string; end_date: string }[],
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const assessmentDate = req(raw, "assessmentDate", errors);
    const className = req(raw, "className", errors);
    const subjectName = req(raw, "subjectName", errors);
    const portion = req(raw, "portion", errors);
    const maxMarksRaw = req(raw, "maxMarks", errors);
    const admissionNumber = req(raw, "admissionNumber", errors);
    if (errors.length > 0) return { status: "invalid", errors };

    if (!DATE_RE.test(assessmentDate)) errors.push(`"Date" must be YYYY-MM-DD.`);
    const maxMarks = Number(maxMarksRaw);
    if (!Number.isFinite(maxMarks) || maxMarks <= 0) errors.push(`"Maximum mark" must be a positive number.`);

    const dailyAssessmentExamTypeId = context.dailyAssessmentExamTypeId as string | null;
    if (!dailyAssessmentExamTypeId) errors.push(`This institution has no Daily Assessment exam type — open Examinations → Create Examination once to set it up.`);

    const classesByName = context.classesByName as Map<string, string>;
    const classId = classesByName.get(normKey(className));
    if (!classId) errors.push(`Class "${className}" was not found.`);

    const subjectsByName = context.subjectsByName as Map<string, string>;
    const subjectId = subjectsByName.get(normKey(subjectName));
    if (!subjectId) errors.push(`Subject "${subjectName}" was not found.`);

    const studentsByAdmissionNumber = context.studentsByAdmissionNumber as Map<string, string>;
    const studentId = studentsByAdmissionNumber.get(normKey(admissionNumber));
    if (!studentId) errors.push(`Student admission number "${admissionNumber}" was not found.`);

    const absentRaw = normKey(raw.absent);
    const isAbsent = absentRaw === "yes" || absentRaw === "y" || absentRaw === "true" || absentRaw === "1";
    const marksObtainedRaw = (raw.marksObtained ?? "").trim();
    let marksObtained: number | null = null;
    if (!isAbsent) {
      if (!marksObtainedRaw) {
        errors.push(`"Marks obtained" is required unless "Absent" is yes.`);
      } else {
        marksObtained = Number(marksObtainedRaw);
        if (!Number.isFinite(marksObtained)) errors.push(`"Marks obtained" must be a number.`);
        else if (marksObtained < 0) errors.push(`"Marks obtained" can't be negative.`);
        else if (Number.isFinite(maxMarks) && marksObtained > maxMarks) errors.push(`"Marks obtained" (${marksObtained}) can't exceed "Maximum mark" (${maxMarks}).`);
      }
    }
    if (errors.length > 0) return { status: "invalid", errors };

    const academicYears = context.academicYears as { id: string; start_date: string; end_date: string }[];
    const currentAcademicYearId = context.currentAcademicYearId as string | null;
    const matchingYear = academicYears.find((y) => assessmentDate >= y.start_date && assessmentDate <= y.end_date);
    const academicYearId = matchingYear?.id ?? currentAcademicYearId;
    if (!academicYearId) return { status: "invalid", errors: [`No academic year covers ${assessmentDate}, and no current academic year is set — set one under Academic Setup first.`] };

    return {
      status: "valid", dedupeKey: `${assessmentDate}:${classId}:${subjectId}:${studentId}`,
      data: {
        examTypeId: dailyAssessmentExamTypeId, academicYearId, classId, subjectId, assessmentDate,
        portion, maxMarks, studentId, marksObtained, isAbsent,
      },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    const dailyAssessmentId = await getOrCreateDailyAssessmentSession(institutionId, authUserId, userId, {
      examTypeId: data.examTypeId as string, academicYearId: data.academicYearId as string,
      classId: data.classId as string, subjectId: data.subjectId as string,
      assessmentDate: data.assessmentDate as string, portion: data.portion as string, maxMarks: data.maxMarks as number,
    }, scoped);
    await upsertDailyAssessmentMark(
      institutionId, userId, dailyAssessmentId, data.studentId as string,
      data.marksObtained as number | null, data.isAbsent as boolean, scoped
    );
  },
};

// ---------------------------------------------------------------------------
// §ICS-staff — bulk school setup: roles for staff already imported, which
// subjects each class studies, and who teaches what (class teacher /
// subject teacher). Before these, all three were one-at-a-time forms only.
// ---------------------------------------------------------------------------
const staffRolesDefinition: EntityImportDefinition = {
  entityType: "staff_roles",
  label: "Staff roles (give existing staff a role)",
  columns: [
    { key: "staffCode", label: "Staff code", required: true },
    { key: "role", label: "Role (teacher/management/section head/librarian/accounts staff/staff)", required: true, aliases: ["Role"] },
  ],
  sampleRow: { staffCode: "STF-002", role: "teacher" },
  async prepareContext(institutionId, authUserId) {
    const staff = await listStaff(institutionId, authUserId);
    const db = await getDbClient();
    const held = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
      const { rows } = await scoped.query<{ user_id: string; code: string }>(
        `select ur.user_id, r.code from user_roles ur join roles r on r.id = ur.role_id where ur.institution_id = $1`,
        [institutionId]
      );
      return new Set(rows.map((r) => `${r.user_id}:${r.code}`));
    });
    return { staffByCode: new Map(staff.map((s) => [normKey(s.staff_code), s.user_id])), held };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const staffCode = req(raw, "staffCode", errors);
    const roleRaw = normKey(req(raw, "role", errors));
    if (errors.length > 0) return { status: "invalid", errors };
    const roleCode = IMPORTABLE_STAFF_ROLES[roleRaw];
    if (!roleCode) return { status: "invalid", errors: [`"Role" must be one of teacher, management, section head, librarian, accounts staff or staff.`] };
    const staffUserId = (context.staffByCode as Map<string, string>).get(normKey(staffCode));
    if (!staffUserId) return { status: "invalid", errors: [`Staff code "${staffCode}" was not found — import "Staff" first.`] };
    if ((context.held as Set<string>).has(`${staffUserId}:${roleCode}`)) {
      return { status: "invalid", errors: [`This staff member already has the "${roleRaw}" role.`] };
    }
    return { status: "valid", dedupeKey: `${staffUserId}:${roleCode}`, data: { staffUserId, roleCode } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await grantStaffRole(institutionId, authUserId, userId, {
      staffUserId: data.staffUserId as string, roleCode: data.roleCode as string,
    }, scoped);
  },
};

const staffLoginsDefinition: EntityImportDefinition = {
  entityType: "staff_logins",
  label: "Staff logins (username = staff e-mail, password = your choice)",
  columns: [
    { key: "staffCode", label: "Staff code", required: true },
    { key: "password", label: "Password (e.g. the staff member's phone number)", required: true, aliases: ["Password"] },
  ],
  sampleRow: { staffCode: "STF-002", password: "9876543210" },
  async prepareContext(institutionId, authUserId) {
    const staff = await listStaff(institutionId, authUserId);
    return {
      staffByCode: new Map(staff.map((s) => [normKey(s.staff_code), { id: s.id, email: s.email, hasLogin: Boolean(s.has_login) }])),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const staffCode = req(raw, "staffCode", errors);
    const password = req(raw, "password", errors);
    if (password && (password.length < 4 || password.length > 30)) errors.push(`"password" must be 4–30 characters.`);
    if (errors.length > 0) return { status: "invalid", errors };
    const staff = (context.staffByCode as Map<string, { id: string; email: string | null; hasLogin: boolean }>).get(normKey(staffCode));
    if (!staff) return { status: "invalid", errors: [`Staff code "${staffCode}" was not found — import "Staff" first.`] };
    if (!staff.email) return { status: "invalid", errors: [`This staff member has no e-mail on file — add one first; the e-mail is their login.`] };
    if (staff.hasLogin) return { status: "invalid", errors: [`This staff member already has a login. Use "Reset password" in the staff directory instead.`] };
    return { status: "valid", dedupeKey: staff.id, data: { staffId: staff.id, password } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createStaffLoginAccount(institutionId, authUserId, userId, {
      staffId: data.staffId as string, password: data.password as string,
    }, scoped);
  },
};

const classSubjectsDefinition: EntityImportDefinition = {
  entityType: "class_subjects",
  label: "Subjects per class",
  columns: [
    { key: "className", label: "Class", required: true, aliases: ["Class name", "Std"] },
    { key: "subjectName", label: "Subject", required: true },
  ],
  sampleRow: { className: "6", subjectName: "Mathematics" },
  async prepareContext(institutionId, authUserId) {
    const [classes, subjects, links] = await Promise.all([
      listClasses(institutionId, authUserId), listSubjects(institutionId, authUserId), listClassSubjects(institutionId, authUserId),
    ]);
    return {
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      subjectsByName: new Map(subjects.map((s) => [normKey(s.name), s.id])),
      links: new Set(links.map((l) => `${l.class_id}:${l.subject_id}`)),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const className = req(raw, "className", errors);
    const subjectName = req(raw, "subjectName", errors);
    if (errors.length > 0) return { status: "invalid", errors };
    const classId = (context.classesByName as Map<string, string>).get(normKey(className));
    if (!classId) return { status: "invalid", errors: [`Class "${className}" was not found.`] };
    const subjectId = (context.subjectsByName as Map<string, string>).get(normKey(subjectName));
    if (!subjectId) return { status: "invalid", errors: [`Subject "${subjectName}" was not found — add it (or import "Subjects") first.`] };
    if ((context.links as Set<string>).has(`${classId}:${subjectId}`)) {
      return { status: "invalid", errors: [`Class "${className}" already studies "${subjectName}".`] };
    }
    return { status: "valid", dedupeKey: `${classId}:${subjectId}`, data: { classId, subjectId } };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await assignSubjectToClass(institutionId, authUserId, userId, {
      classId: data.classId as string, subjectId: data.subjectId as string, isCore: true,
    }, scoped);
  },
};

const teacherAssignmentsDefinition: EntityImportDefinition = {
  entityType: "teacher_assignments",
  label: "Teacher assignments (class teacher / subject teacher)",
  columns: [
    { key: "staffCode", label: "Staff code", required: true },
    { key: "className", label: "Class", required: true, aliases: ["Class name", "Std"] },
    { key: "sectionName", label: "Division (blank = whole class)", required: false, aliases: ["Division", "Div", "Section", "Section name"] },
    { key: "subjectName", label: "Subject (blank for class teacher)", required: false, aliases: ["Subject"] },
    { key: "role", label: "Role (class teacher/subject teacher)", required: true, aliases: ["Role"] },
  ],
  sampleRow: { staffCode: "STF-002", className: "6", sectionName: "A", subjectName: "Mathematics", role: "subject teacher" },
  async prepareContext(institutionId, authUserId) {
    const [staff, classes, sections, subjects, links, year] = await Promise.all([
      listStaff(institutionId, authUserId), listClasses(institutionId, authUserId), listSections(institutionId, authUserId),
      listSubjects(institutionId, authUserId), listClassSubjects(institutionId, authUserId), getCurrentAcademicYear(institutionId, authUserId),
    ]);
    const existing = year ? await listTeacherAssignments(institutionId, authUserId, { academicYearId: year.id }) : [];
    return {
      staffByCode: new Map(staff.map((s) => [normKey(s.staff_code), s.user_id])),
      classesByName: new Map(classes.map((c) => [normKey(c.name), c.id])),
      sectionsByClassAndName: new Map(sections.map((s) => [`${s.class_id}:${normKey(s.name)}`, s.id])),
      subjectsByName: new Map(subjects.map((s) => [normKey(s.name), s.id])),
      links: new Set(links.map((l) => `${l.class_id}:${l.subject_id}`)),
      currentAcademicYearId: year?.id ?? null,
      existing: new Set(existing.map((a) => [a.user_id, a.class_id, a.section_id ?? "", a.subject_id ?? "", a.role_type].join("|"))),
    };
  },
  parseRow(raw, context) {
    const errors: string[] = [];
    const staffCode = req(raw, "staffCode", errors);
    const className = req(raw, "className", errors);
    const roleText = normKey(req(raw, "role", errors));
    if (errors.length > 0) return { status: "invalid", errors };
    const roleType = roleText.includes("class") ? "class_teacher" : roleText.includes("subject") ? "subject_teacher" : null;
    if (!roleType) return { status: "invalid", errors: [`"Role" must be "class teacher" or "subject teacher".`] };
    const academicYearId = context.currentAcademicYearId as string | null;
    if (!academicYearId) return { status: "invalid", errors: [`No current academic year is set — set one under Academic Setup first.`] };
    const userIdForStaff = (context.staffByCode as Map<string, string>).get(normKey(staffCode));
    if (!userIdForStaff) return { status: "invalid", errors: [`Staff code "${staffCode}" was not found — import "Staff" first.`] };
    const classId = (context.classesByName as Map<string, string>).get(normKey(className));
    if (!classId) return { status: "invalid", errors: [`Class "${className}" was not found.`] };
    const sectionName = (raw.sectionName ?? "").trim();
    let sectionId: string | null = null;
    if (sectionName) {
      sectionId = (context.sectionsByClassAndName as Map<string, string>).get(`${classId}:${normKey(sectionName)}`) ?? null;
      if (!sectionId) return { status: "invalid", errors: [`Division "${sectionName}" was not found in class "${className}".`] };
    }
    const subjectName = (raw.subjectName ?? "").trim();
    let subjectId: string | null = null;
    if (subjectName) {
      if (roleType === "class_teacher") return { status: "invalid", errors: [`Leave "Subject" blank on a class teacher row.`] };
      subjectId = (context.subjectsByName as Map<string, string>).get(normKey(subjectName)) ?? null;
      if (!subjectId) return { status: "invalid", errors: [`Subject "${subjectName}" was not found.`] };
      if (!(context.links as Set<string>).has(`${classId}:${subjectId}`)) {
        return { status: "invalid", errors: [`Class "${className}" doesn't study "${subjectName}" — add it with the "Subjects per class" import first.`] };
      }
    }
    const key = [userIdForStaff, classId, sectionId ?? "", subjectId ?? "", roleType].join("|");
    if ((context.existing as Set<string>).has(key)) return { status: "invalid", errors: [`This assignment already exists.`] };
    return {
      status: "valid", dedupeKey: key,
      data: { teacherUserId: userIdForStaff, classId, sectionId, subjectId, academicYearId, roleType },
    };
  },
  async insertRow(institutionId, authUserId, userId, data, scoped) {
    await createTeacherAssignment(institutionId, authUserId, userId, {
      userId: data.teacherUserId as string, classId: data.classId as string,
      sectionId: data.sectionId as string | null, subjectId: data.subjectId as string | null,
      academicYearId: data.academicYearId as string, roleType: data.roleType as "class_teacher" | "subject_teacher",
    }, scoped);
  },
};

const registry: Record<string, EntityImportDefinition> = {
  classes: classesDefinition,
  sections: sectionsDefinition,
  subjects: subjectsDefinition,
  students: studentsDefinition,
  parents: parentsDefinition,
  enrollments: enrollmentsDefinition,
  student_logins: studentLoginsDefinition,
  staff: staffDefinition,
  staff_roles: staffRolesDefinition,
  staff_logins: staffLoginsDefinition,
  class_subjects: classSubjectsDefinition,
  teacher_assignments: teacherAssignmentsDefinition,
  library_books: libraryBooksDefinition,
  achievements: achievementsDefinition,
  calendar_events: calendarEventsDefinition,
  timetable_periods: timetablePeriodsDefinition,
  examinations: examinationsDefinition,
  marks: marksDefinition,
  exam_subjects: examSubjectsDefinition,
  ce_marks: ceMarksDefinition,
  event_results: eventResultsDefinition,
  daily_assessment_marks: dailyAssessmentMarksDefinition,
};

export function listImportEntityTypes(): { entityType: string; label: string; columns: ImportColumn[] }[] {
  return Object.values(registry).map((d) => ({ entityType: d.entityType, label: d.label, columns: d.columns }));
}

// ---------------------------------------------------------------------------
// Template generation (§Q.1 "Download Template... generated from the same
// field/validation schema used for manual entry")
// ---------------------------------------------------------------------------
export async function generateImportTemplate(entityType: string): Promise<Buffer> {
  const definition = registry[entityType];
  if (!definition) throw new Error(`Unknown import entity type "${entityType}".`);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(safeSheetName(definition.label));
  sheet.addRow(definition.columns.map((c) => c.label));
  sheet.addRow(definition.columns.map((c) => definition.sampleRow[c.key] ?? ""));
  sheet.columns.forEach((col) => { col.width = 24; });
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ---------------------------------------------------------------------------
// Parsing uploaded files (XLSX via exceljs; CSV via a small RFC4180-ish parser)
// ---------------------------------------------------------------------------
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field); field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((v) => v.trim() !== "")) rows.push(row);
  }
  return rows;
}

async function parseUploadedFile(fileBuffer: Buffer, format: "xlsx" | "csv"): Promise<string[][]> {
  if (format === "csv") {
    return parseCsv(fileBuffer.toString("utf-8"));
  }
  const workbook = new ExcelJS.Workbook();
  // exceljs's bundled Buffer type predates @types/node's newer generic
  // Buffer<TArrayBuffer> shape (maxByteLength/resizable/...), so a real
  // Node Buffer structurally fails its declared parameter type even
  // though it's exactly what the library expects at runtime.
  await workbook.xlsx.load(fileBuffer as never);
  const sheet = workbook.worksheets[0];
  const rows: string[][] = [];
  sheet.eachRow((row) => {
    const values = (row.values as unknown[]).slice(1); // exceljs row.values is 1-indexed with a leading empty slot
    rows.push(Array.from(values, (v) => cellToText(v)));
  });
  return rows;
}

/** One Excel cell -> the text a person sees. exceljs hands back real Date
 *  objects for date cells, { text, hyperlink } for e-mail/web links and
 *  { richText: [...] } for partly formatted text — String() on those gave
 *  "Thu Feb 22 2017 05:30:00 GMT…" or "[object Object]", which then failed
 *  validation (every DOB rejected, every hyperlinked staff e-mail "invalid"). */
export function cellToText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) return (o.richText as { text?: string }[]).map((t) => t.text ?? "").join("");
    if ("result" in o) return cellToText(o.result);
    if ("text" in o) return cellToText(o.text);
    if ("hyperlink" in o) return String(o.hyperlink).replace(/^mailto:/i, "");
    if ("error" in o) return "";
    return "";
  }
  return String(v);
}

// ---------------------------------------------------------------------------
// Stage (parse + validate + preview) — §Q.1
// ---------------------------------------------------------------------------
export interface StageResult {
  batchId: string; entityType: string; totalRows: number; validRows: number; invalidRows: number; duplicateRows: number;
  rows: ParsedRow[];
}

export async function stageImport(
  institutionId: string, authUserId: string, userId: string,
  input: { entityType: string; filename: string; fileBuffer: Buffer; format: "xlsx" | "csv" }
): Promise<StageResult> {
  const definition = registry[input.entityType];
  if (!definition) throw new Error(`Unknown import entity type "${input.entityType}".`);

  const table = await parseUploadedFile(input.fileBuffer, input.format);
  if (table.length === 0) throw new Error("The uploaded file has no rows.");
  const header = table[0].map((h) => h.trim());
  const dataRows = table.slice(1);

  // Map header labels (or raw keys) back to column keys, tolerant of either
  // the exact template header labels or the raw column keys.
  const labelToKey = new Map<string, string>();
  for (const col of definition.columns) {
    labelToKey.set(normKey(col.label), col.key);
    labelToKey.set(normKey(col.key), col.key);
    for (const alias of col.aliases ?? []) {
      if (!labelToKey.has(normKey(alias))) labelToKey.set(normKey(alias), col.key);
    }
  }
  const columnOrder = header.map((h) => labelToKey.get(normKey(h)) ?? null);

  const context = await definition.prepareContext(institutionId, authUserId);
  const seenKeys = new Set<string>();
  const rows: ParsedRow[] = [];
  let validCount = 0, invalidCount = 0, duplicateCount = 0;

  dataRows.forEach((rawRow, idx) => {
    const rowNumber = idx + 2; // account for header row, 1-indexed for humans
    const raw: Record<string, string> = {};
    columnOrder.forEach((key, colIdx) => {
      if (key) raw[key] = (rawRow[colIdx] ?? "").trim();
    });
    if (Object.values(raw).every((v) => v === "")) return; // skip fully blank rows

    const outcome = definition.parseRow(raw, context);
    if (outcome.status === "invalid") {
      invalidCount++;
      rows.push({ rowNumber, status: "invalid", data: null, raw, errors: outcome.errors });
      return;
    }
    if (outcome.dedupeKey && seenKeys.has(outcome.dedupeKey)) {
      duplicateCount++;
      rows.push({ rowNumber, status: "duplicate", data: null, raw, errors: [`Duplicate of another row earlier in this file.`] });
      return;
    }
    if (outcome.dedupeKey) seenKeys.add(outcome.dedupeKey);
    validCount++;
    rows.push({ rowNumber, status: "valid", data: outcome.data, raw, errors: [] });
  });

  const db = await getDbClient();
  const { rows: batchRows } = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    return scoped.query<{ id: string }>(
      `insert into import_batches (institution_id, entity_type, filename, status, total_rows, valid_rows, invalid_rows, duplicate_rows, rows_jsonb, staged_by)
       values ($1, $2, $3, 'staged', $4, $5, $6, $7, $8, $9) returning id`,
      [institutionId, input.entityType, input.filename, rows.length, validCount, invalidCount, duplicateCount, JSON.stringify(rows), userId]
    );
  });

  return { batchId: batchRows[0].id, entityType: input.entityType, totalRows: rows.length, validRows: validCount, invalidRows: invalidCount, duplicateRows: duplicateCount, rows };
}

// ---------------------------------------------------------------------------
// Confirm (commit valid rows) — §Q.1
// ---------------------------------------------------------------------------
export interface ConfirmResult { batchId: string; importedRows: number; skippedRows: number }

export async function confirmImport(institutionId: string, authUserId: string, userId: string, batchId: string): Promise<ConfirmResult> {
  const db = await getDbClient();
  // afterCommitRef captures the definition + inserted-row data from inside
  // the transaction below, so the optional afterCommit() hook (needed by
  // the "Marks" entity type's results recompute -- see its own comment)
  // can be invoked once the transaction has actually committed, outside
  // this whole withInstitutionContext() call.
  const afterCommitRef: { definition?: EntityImportDefinition; insertedRows: Record<string, unknown>[] } = { insertedRows: [] };
  const result = await db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows: batchRows } = await scoped.query<{ id: string; entity_type: string; status: string; rows_jsonb: ParsedRow[] }>(
      "select id, entity_type, status, rows_jsonb from import_batches where id = $1", [batchId]
    );
    const batch = batchRows[0];
    if (!batch) throw new Error("Import batch not found.");
    if (batch.status !== "staged") throw new Error(`This batch has already been ${batch.status}.`);

    const definition = registry[batch.entity_type];
    if (!definition) throw new Error(`Unknown import entity type "${batch.entity_type}".`);
    afterCommitRef.definition = definition;

    const validRows = batch.rows_jsonb.filter((r) => r.status === "valid" && r.data);
    let imported = 0;
    // Every insertRow() is passed `scoped` — the SAME already-open
    // transactional client this whole confirmImport() call is running
    // inside of (via the withInstitutionContext() call this function body
    // is itself the callback for) — and each underlying create*/submit*
    // function (createStudent(), createStaffMember(), ...) accepts that as
    // an optional trailing param specifically so it runs its INSERT
    // against this same connection/transaction instead of opening a new
    // one (see the scopedClient comment on e.g. createClass() in
    // modules/academic/service.ts). That makes this genuinely ONE
    // transaction for the whole batch: if any row throws, the exception
    // propagates out of this async function, the db client's own
    // try/catch (services/db/client.ts) turns that into a `rollback`, and
    // every row inserted earlier in this same loop is undone — never a
    // partially committed batch (§Q.1). Sequential (not Promise.all) so
    // rows commit/fail in file order, matching the row numbers shown in
    // the staged preview.
    for (const row of validRows) {
      await definition.insertRow(institutionId, authUserId, userId, row.data as Record<string, unknown>, scoped);
      afterCommitRef.insertedRows.push(row.data as Record<string, unknown>);
      imported++;
    }

    await scoped.query(
      `update import_batches set status = 'confirmed', imported_rows = $2, confirmed_at = now() where id = $1`,
      [batchId, imported]
    );
    await recordAudit(scoped, {
      institutionId, userId, action: "import", module: "bulk", entityType: batch.entity_type,
      entityId: batchId, after: { importedRows: imported },
    });

    return { batchId, importedRows: imported, skippedRows: batch.rows_jsonb.length - imported };
  });

  if (afterCommitRef.definition?.afterCommit) {
    try {
      await afterCommitRef.definition.afterCommit(institutionId, authUserId, afterCommitRef.insertedRows);
    } catch {
      // best-effort, see the afterCommit() doc comment on EntityImportDefinition above.
    }
  }
  return result;
}

export interface ImportBatchLogRow {
  id: string; entity_type: string; filename: string; status: string;
  total_rows: number; valid_rows: number; invalid_rows: number; duplicate_rows: number; imported_rows: number;
  staged_by: string | null; created_at: string; confirmed_at: string | null;
}

export async function listRecentImportBatches(institutionId: string, authUserId: string, limit = 20): Promise<ImportBatchLogRow[]> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId, authUserId }, async (scoped) => {
    const { rows } = await scoped.query<ImportBatchLogRow>(
      `select id, entity_type, filename, status, total_rows, valid_rows, invalid_rows, duplicate_rows, imported_rows, staged_by, created_at, confirmed_at
         from import_batches order by created_at desc limit $1`,
      [limit]
    );
    return rows;
  });
}

// ---------------------------------------------------------------------------
// Export (§Q.2) — raw CSV/XLSX dump of a list screen's current data, always
// through the same institution-scoped, permission-checked query layer as
// everywhere else; never more than the exporting user is authorized to view.
// ---------------------------------------------------------------------------
export interface ExportColumn { key: string; label: string }

export async function exportRows(
  format: "csv" | "xlsx", sheetTitle: string, columns: ExportColumn[], rows: Record<string, unknown>[]
): Promise<Buffer> {
  if (format === "csv") {
    const escape = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.map((c) => escape(c.label)).join(",")];
    for (const row of rows) lines.push(columns.map((c) => escape(row[c.key])).join(","));
    return Buffer.from(lines.join("\n"), "utf-8");
  }
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(safeSheetName(sheetTitle));
  const headerRow = sheet.addRow(columns.map((c) => c.label));
  headerRow.font = { bold: true };
  for (const row of rows) sheet.addRow(columns.map((c) => row[c.key] ?? ""));
  sheet.columns.forEach((col) => { col.width = 22; });
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

/** Entity-specific column sets for the raw export endpoints (§Q.2) — kept
 *  here (rather than in each module) since this is export-formatting
 *  concern, not core module logic. */
export const exportDefinitions: Record<string, { label: string; columns: ExportColumn[]; fetch: (institutionId: string, authUserId: string) => Promise<Record<string, unknown>[]> }> = {
  students: {
    label: "Students",
    columns: [
      { key: "admission_number", label: "Admission number" }, { key: "full_name", label: "Full name" },
      { key: "date_of_birth", label: "Date of birth" }, { key: "gender", label: "Gender" }, { key: "status", label: "Status" },
    ],
    fetch: (institutionId, authUserId) => listStudents(institutionId, authUserId) as unknown as Promise<Record<string, unknown>[]>,
  },
  classes: {
    label: "Classes",
    columns: [{ key: "name", label: "Name" }, { key: "sort_order", label: "Sort order" }],
    fetch: (institutionId, authUserId) => listClasses(institutionId, authUserId) as unknown as Promise<Record<string, unknown>[]>,
  },
  subjects: {
    label: "Subjects",
    columns: [{ key: "name", label: "Name" }, { key: "code", label: "Code" }],
    fetch: (institutionId, authUserId) => listSubjects(institutionId, authUserId) as unknown as Promise<Record<string, unknown>[]>,
  },
  staff: {
    label: "Staff",
    columns: [
      { key: "full_name", label: "Full name" }, { key: "email", label: "Email" }, { key: "staff_code", label: "Staff code" },
      { key: "designation", label: "Designation" }, { key: "department", label: "Department" }, { key: "employment_status", label: "Status" },
    ],
    fetch: (institutionId, authUserId) => listStaff(institutionId, authUserId) as unknown as Promise<Record<string, unknown>[]>,
  },
};

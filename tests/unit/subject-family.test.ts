import { describe, expect, it } from "vitest";
import { subjectNameKey, sameSubjectFamily, scopeIncludesSubjectInClass, allowedSectionsForSubjectInClass, type TeacherClassScope } from "../../services/scope/teacher-scope-service";

const k = subjectNameKey;
describe("same subject written differently", () => {
  it("matches near-identical names, not unrelated ones", () => {
    expect(sameSubjectFamily(k("QURAN & HIFZ"), k("Quran & Hifz"))).toBe(true);
    expect(sameSubjectFamily(k("MASAA-ILUL FIQH  &"), k("MASAA-ILUL FIQH & AHKAMU THAJVEED\t"))).toBe(true);
    expect(sameSubjectFamily(k("QURAN & HIFZ"), k("QURAN"))).toBe(true);
    expect(sameSubjectFamily(k("IT"), k("ITALIAN"))).toBe(false);
    expect(sameSubjectFamily(k("ARABIC"), k("ENGLISH"))).toBe(false);
  });
  it("a teacher assigned to one spelling can enter marks for the other, in their own division only", () => {
    const scope = {
      classIds: new Set(["c"]), sectionIds: new Set(["s1"]), classIdsWithAllSections: new Set(),
      subjectIdsByClass: new Map([["c", new Set(["a"])]]), classIdsAsClassTeacher: new Set(), dedicatedSubjectsByClass: new Map(),
      assignments: [{ classId: "c", sectionId: "s1", subjectId: "a", roleType: "subject_teacher" }],
      subjectKeyById: new Map([["a", k("QURAN & HIFZ")], ["b", k("Quran & Hifz")], ["x", k("PHYSICS")]]),
    } as unknown as TeacherClassScope;
    expect(scopeIncludesSubjectInClass(scope, "c", "b")).toBe(true);
    expect(scopeIncludesSubjectInClass(scope, "c", "x")).toBe(false);
    expect([...allowedSectionsForSubjectInClass(scope, "c", "b").sectionIds]).toEqual(["s1"]);
    expect(allowedSectionsForSubjectInClass(scope, "c", "x").sectionIds.size).toBe(0);
  });
});

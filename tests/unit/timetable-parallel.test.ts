import { describe, it, expect } from "vitest";
import { periodsForTeacher, type TimetablePeriodRow } from "../../modules/substitution/service";

const base: TimetablePeriodRow = {
  id: "p1", classId: "c", className: "9", sectionId: "s", sectionName: "A", dayOfWeek: 1, periodNo: 3,
  subjectId: "pe", subjectName: "PE", teacherStaffId: "shameer", teacherName: "Shameer",
  altSubjectId: "it", altSubjectName: "IT", altTeacherStaffId: "husna", altTeacherName: "Husna",
};

describe("periodsForTeacher (shared periods)", () => {
  it("shows a shared period to both teachers, each from their own side", () => {
    const mine = periodsForTeacher([base], "husna");
    expect(mine).toHaveLength(1);
    expect(mine[0].subjectName).toBe("IT");
    expect(mine[0].teacherName).toBe("Husna");
    expect(mine[0].altSubjectName).toBe("PE");
    const his = periodsForTeacher([base], "shameer");
    expect(his[0].subjectName).toBe("PE");
    expect(his[0].altSubjectName).toBe("IT");
  });
  it("leaves out slots the teacher does not teach", () => {
    expect(periodsForTeacher([base], "someone-else")).toHaveLength(0);
  });
  it("keeps an ordinary period unchanged", () => {
    const plain = { ...base, altSubjectId: null, altSubjectName: null, altTeacherStaffId: null, altTeacherName: null };
    expect(periodsForTeacher([plain], "shameer")[0]).toEqual(plain);
  });
});

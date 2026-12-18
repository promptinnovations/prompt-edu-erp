import { describe, expect, it } from "vitest";
import {
  renderAlertTemplate, toOfficialTemplateBody, formatAlertDate, toWhatsAppDigits, effectiveTemplate,
  DEFAULT_ABSENT_TEMPLATE, DEFAULT_LATE_TEMPLATE,
} from "../../modules/attendance/alert-templates";

describe("attendance WhatsApp alert templates", () => {
  it("fills every placeholder", () => {
    const text = renderAlertTemplate("{student} ({class}) late on {date} at {school}{late_by}.", {
      student: "Aisha", className: "Grade 4 A", date: "2026-12-18", school: "ICS", lateMinutes: 10,
    });
    expect(text).toBe("Aisha (Grade 4 A) late on 18 Dec 2026 at ICS by 10 minutes.");
  });

  it("leaves {late_by} empty when no minutes were entered", () => {
    expect(renderAlertTemplate("Late{late_by}.", { student: "", className: "", date: "2026-01-02", school: "", lateMinutes: null })).toBe("Late.");
  });

  it("falls back to the built-in wording when the school has none", () => {
    expect(effectiveTemplate("absent", { absent: null, late: null })).toBe(DEFAULT_ABSENT_TEMPLATE);
    expect(effectiveTemplate("late", { absent: null, late: "  " })).toBe(DEFAULT_LATE_TEMPLATE);
    expect(effectiveTemplate("late", { absent: null, late: "Own" })).toBe("Own");
  });

  it("converts to Meta's {{ name }} form and drops {late_by}", () => {
    expect(toOfficialTemplateBody(DEFAULT_LATE_TEMPLATE).body).toBe(
      "Dear Parent, {{ student }} ({{ class }}) came LATE to {{ school }} today, {{ date }}. Please help them reach on time."
    );
    expect(toOfficialTemplateBody(DEFAULT_ABSENT_TEMPLATE).error).toBeUndefined();
    expect(toOfficialTemplateBody("{student} was absent").error).toMatch(/start or end/);
    expect(toOfficialTemplateBody("Absent today: {student}").error).toMatch(/start or end/);
  });

  it("formats dates and WhatsApp numbers", () => {
    expect(formatAlertDate("2026-06-04")).toBe("4 Jun 2026");
    expect(toWhatsAppDigits("09567 794185")).toBe("919567794185");
    expect(toWhatsAppDigits("+971 50 123 4567")).toBe("971501234567");
  });
});

"use server";

import { revalidatePath } from "next/cache";
import { requireRequestContext } from "../../../services/request-context";
import { can, requirePermission } from "../../../services/permissions/permission-service";
import {
  markAttendance, applyForLeave, reviewLeaveApplication, getAttendanceAlertCandidates,
  sendAttendanceAlerts, canReviewLeaveApplication, logManualAttendanceAlert, updateAttendanceAlertTemplates,
  type AttendanceAlertCandidate, type SendAttendanceAlertsResult,
} from "../../../modules/attendance/service";
import { getTeacherClassScope, scopeIncludesSection } from "../../../services/scope/teacher-scope-service";
import { getOwnStaffId } from "../../../modules/mentoring/service";
import { markOwnStaffAttendance } from "../../../modules/staff/service";

export async function markAttendanceAction(
  _prevState: { error: string | null; marked?: number; alerts?: AttendanceAlertCandidate[] },
  formData: FormData
) {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  const classId = String(formData.get("classId") ?? "");
  const sectionId = String(formData.get("sectionId") ?? "");
  const date = String(formData.get("date") ?? "");
  try {
    requirePermission(ctx.permissions, "attendance.enter");
    await requireSectionInScope(ctx, classId, sectionId);
    const studentIds = formData.getAll("studentId").map(String);
    const entries = studentIds.map((studentId) => ({
      studentId,
      statusId: String(formData.get(`status_${studentId}`) ?? ""),
      isLate: formData.get(`late_${studentId}`) === "on",
      lateMinutes: formData.get(`lateMinutes_${studentId}`)
        ? Number(formData.get(`lateMinutes_${studentId}`))
        : null,
    })).filter((e) => e.statusId);
    const result = await markAttendance(ctx.institutionId, ctx.session.authUserId, ctx.userId, {
      classId, sectionId, date, entries,
    });
    // §D.6 follow-up: "once attendance is saved, a preview of absentee and
    // latecoming alert will be shown" — attendance is already persisted at
    // this point regardless of what happens next; this just computes what
    // the confirm-to-send preview should show.
    const alerts = await getAttendanceAlertCandidates(ctx.institutionId, ctx.session.authUserId, classId, sectionId, date);
    revalidatePath("/attendance");
    return { error: null, marked: result.marked, alerts };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to save attendance." };
  }
}

/** A teacher without the institution-wide attendance.edit permission may
 *  only work with their own assigned classes (same rule the page uses). */
async function requireSectionInScope(
  ctx: Awaited<ReturnType<typeof requireRequestContext>>, classId: string, sectionId: string
): Promise<void> {
  if (can(ctx.permissions, "attendance.edit")) return;
  const scope = await getTeacherClassScope(ctx.institutionId!, ctx.session.authUserId, ctx.userId);
  if (!scope.classIds.has(classId) || !scopeIncludesSection(scope, classId, sectionId)) {
    throw new Error("You can only send alerts for your own class.");
  }
}

/** Opens the "send WhatsApp to parents" list again for an attendance that
 *  is already saved (for example after an Edit). */
export async function loadAttendanceAlertsAction(input: { classId: string; sectionId: string; date: string }): Promise<
  { error: string | null; alerts?: AttendanceAlertCandidate[] }
> {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    requirePermission(ctx.permissions, "attendance.enter");
    await requireSectionInScope(ctx, input.classId, input.sectionId);
    const alerts = await getAttendanceAlertCandidates(ctx.institutionId, ctx.session.authUserId, input.classId, input.sectionId, input.date);
    return { error: null, alerts };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not load the alert list." };
  }
}

/** Sends the confirmed messages from the institution's WhatsApp number. */
export async function sendAttendanceAlertsAction(input: {
  classId: string; sectionId: string; date: string; alerts: Array<{ studentId: string; message: string }>;
}): Promise<{ error: string | null; results?: SendAttendanceAlertsResult[] }> {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    requirePermission(ctx.permissions, "attendance.enter");
    await requireSectionInScope(ctx, input.classId, input.sectionId);
    if (input.alerts.length === 0) return { error: "Tick at least one name to send." };
    const results = await sendAttendanceAlerts(ctx.institutionId, ctx.session.authUserId, ctx.userId, input);
    return { error: null, results };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to send WhatsApp alerts." };
  }
}

/** Notes that the teacher opened WhatsApp on their own phone for a parent. */
export async function logManualAlertAction(input: { classId: string; sectionId: string; date: string; studentId: string }): Promise<{ error: string | null }> {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    requirePermission(ctx.permissions, "attendance.enter");
    await requireSectionInScope(ctx, input.classId, input.sectionId);
    await logManualAttendanceAlert(ctx.institutionId, ctx.session.authUserId, ctx.userId, input);
    return { error: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not record the message." };
  }
}

/** Saves the Absence / Late message templates (admin and principal). */
export async function saveAlertTemplatesAction(_prev: { error: string | null; saved?: boolean }, formData: FormData) {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    requirePermission(ctx.permissions, "attendance.edit");
    await updateAttendanceAlertTemplates(ctx.institutionId, ctx.session.authUserId, ctx.userId, {
      absent: String(formData.get("absentTemplate") ?? ""),
      late: String(formData.get("lateTemplate") ?? ""),
    });
    revalidatePath("/attendance");
    return { error: null, saved: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not save the templates." };
  }
}

/** §Page-4-follow-up-2: the old staff/admin-facing "apply for a student's
 *  leave" action that used to back LeaveApplications.tsx's form has been
 *  removed — students/parents apply via their own portal, and staff apply
 *  for their OWN leave via applyForOwnLeaveAction() below. Both still call
 *  the same underlying applyForLeave() service function; only this
 *  particular "someone else fills it in for a student" entry point is gone.
 *
 *  Self-service leave application (§Page-4 follow-up "each staff...should
 *  have a portion for applying leave from their own page" — replaces the
 *  old admin-picks-a-name-from-a-dropdown form that used to live on /staff).
 *  Deliberately requires NO attendance.* permission: the caller's OWN
 *  staffId is resolved server-side via getOwnStaffId() (never a
 *  client-supplied id), so any staff member — including one who holds no
 *  attendance permission at all, e.g. a librarian — can apply for their own
 *  leave. A caller with no linked staff row (shouldn't normally reach this
 *  page, but guarded anyway) gets a clear error instead of a silent no-op. */
/** §415 "each staff mark own attendance and principal approve it" — mirrors
 *  applyForOwnLeaveAction() immediately below exactly: no attendance.*
 *  permission required, the caller's own staffId is resolved server-side
 *  via getOwnStaffId() (never a client-supplied id), and the write always
 *  lands as approval_status='pending' (markOwnStaffAttendance()'s own
 *  behavior) — the principal approves by simply Saving the staff
 *  attendance grid on /staff, which re-marks every visible row
 *  'approved'. Only today's date is accepted. */
export async function markOwnAttendanceAction(_prevState: { error: string | null }, formData: FormData) {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    const ownStaffId = await getOwnStaffId(ctx.institutionId, ctx.session.authUserId, ctx.userId);
    if (!ownStaffId) return { error: "Your account isn't linked to a staff record, so you can't mark attendance here." };
    const date = String(formData.get("date") ?? "");
    const statusId = String(formData.get("statusId") ?? "");
    await markOwnStaffAttendance(ctx.institutionId, ctx.session.authUserId, ctx.userId, { staffId: ownStaffId, date, statusId });
    revalidatePath("/attendance");
    revalidatePath("/staff");
    return { error: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to mark attendance." };
  }
}

export async function applyForOwnLeaveAction(_prevState: { error: string | null }, formData: FormData) {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  try {
    const ownStaffId = await getOwnStaffId(ctx.institutionId, ctx.session.authUserId, ctx.userId);
    if (!ownStaffId) return { error: "Your account isn't linked to a staff record, so you can't apply for leave here." };
    await applyForLeave(ctx.institutionId, ctx.session.authUserId, ctx.userId, {
      applicantType: "staff",
      applicantId: ownStaffId,
      startDate: String(formData.get("startDate") ?? ""),
      endDate: String(formData.get("endDate") ?? ""),
      reason: String(formData.get("reason") ?? "") || null,
    });
    revalidatePath("/attendance");
    return { error: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to submit leave application." };
  }
}

/** Approve/reject a leave application — unrestricted for attendance.edit
 *  holders (institution_admin/management), scoped to "my own class only"
 *  for attendance.leave.review_own_class holders (class teachers). Neither
 *  permission alone authorizes the specific leaveId; canReviewLeaveApplication()
 *  makes that call (§D.6 follow-up "class teacher can sanction it"). */
async function reviewAction(decision: "approved" | "rejected", formData: FormData) {
  const ctx = await requireRequestContext();
  if (!ctx.institutionId) return { error: "No active institution." };
  const leaveId = String(formData.get("leaveId") ?? "");
  try {
    const hasUnrestrictedEdit = can(ctx.permissions, "attendance.edit");
    if (!hasUnrestrictedEdit) requirePermission(ctx.permissions, "attendance.leave.review_own_class");
    const allowed = await canReviewLeaveApplication(
      ctx.institutionId, ctx.session.authUserId, ctx.userId, hasUnrestrictedEdit, leaveId
    );
    if (!allowed) throw new Error("Forbidden: you can only review leave applications for your own assigned class.");
    await reviewLeaveApplication(ctx.institutionId, ctx.session.authUserId, ctx.userId, leaveId, decision);
    revalidatePath("/attendance");
    return { error: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to review leave application." };
  }
}

export async function approveLeaveAction(_prevState: { error: string | null }, formData: FormData) {
  return reviewAction("approved", formData);
}
export async function rejectLeaveAction(_prevState: { error: string | null }, formData: FormData) {
  return reviewAction("rejected", formData);
}

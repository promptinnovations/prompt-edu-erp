"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireSuperAdminContext, setSuperAdminViewInstitution } from "../../../../../services/request-context";
import { setInstitutionModuleEnabled } from "../../../../../services/modules/module-service";
import {
  updateInstitutionWhatsAppConfig, updateInstitutionBoard, updateInstitutionOmnioConfig, submitInstitutionAttendanceTemplates,
} from "../../../../../services/super-admin/super-admin-service";

export async function toggleModuleAction(_prevState: { error: string | null }, formData: FormData) {
  const ctx = await requireSuperAdminContext();
  const institutionId = String(formData.get("institutionId") ?? "");
  const moduleCode = String(formData.get("moduleCode") ?? "");
  const enabled = String(formData.get("enabled") ?? "") === "true";
  try {
    await setInstitutionModuleEnabled(ctx.session.authUserId, institutionId, { moduleCode, enabled });
    revalidatePath(`/super-admin/institutions/${institutionId}`);
    return { error: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to update module." };
  }
}

export async function updateWhatsAppConfigAction(_prevState: { error: string | null; saved?: boolean }, formData: FormData) {
  const ctx = await requireSuperAdminContext();
  const institutionId = String(formData.get("institutionId") ?? "");
  try {
    await updateInstitutionWhatsAppConfig(ctx.session.authUserId, institutionId, {
      idInstance: String(formData.get("idInstance") ?? "").trim() || null,
      apiTokenInstance: String(formData.get("apiTokenInstance") ?? "").trim() || null,
    });
    revalidatePath(`/super-admin/institutions/${institutionId}`);
    return { error: null, saved: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to save WhatsApp configuration." };
  }
}

export async function updateBoardAction(_prevState: { error: string | null; saved?: boolean }, formData: FormData) {
  const ctx = await requireSuperAdminContext();
  const institutionId = String(formData.get("institutionId") ?? "");
  try {
    await updateInstitutionBoard(ctx.session.authUserId, institutionId, {
      board: String(formData.get("board") ?? "") as "sksvb" | "skimvb",
    });
    revalidatePath(`/super-admin/institutions/${institutionId}`);
    return { error: null, saved: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to update educational board." };
  }
}

/** "Open this institution's console" — sets the view-override cookie
 *  (services/request-context.ts) then sends the Super Admin straight into
 *  the same (institution) app any real admin there uses, so they can click
 *  through every enabled module for real instead of only reading source. */
export async function openInstitutionAction(formData: FormData) {
  const institutionId = String(formData.get("institutionId") ?? "");
  await setSuperAdminViewInstitution(institutionId);
  redirect("/dashboard");
}

export async function updateOmnioConfigAction(_prevState: { error: string | null; saved?: boolean }, formData: FormData) {
  const ctx = await requireSuperAdminContext();
  const institutionId = String(formData.get("institutionId") ?? "");
  try {
    await updateInstitutionOmnioConfig(ctx.session.authUserId, institutionId, {
      apiKey: String(formData.get("apiKey") ?? "").trim() || null,
      removeApiKey: formData.get("removeApiKey") === "on",
      from: String(formData.get("from") ?? "").trim() || null,
      absentTemplate: String(formData.get("absentTemplate") ?? "").trim() || null,
      lateTemplate: String(formData.get("lateTemplate") ?? "").trim() || null,
    });
    revalidatePath(`/super-admin/institutions/${institutionId}`);
    return { error: null, saved: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to save OmnioSuite settings." };
  }
}

export async function submitAttendanceTemplatesAction(
  _prevState: { error: string | null; results?: Array<{ kind: string; ok: boolean; slug?: string; status?: string; error?: string }> },
  formData: FormData
) {
  const ctx = await requireSuperAdminContext();
  const institutionId = String(formData.get("institutionId") ?? "");
  try {
    const results = await submitInstitutionAttendanceTemplates(ctx.session.authUserId, institutionId);
    revalidatePath(`/super-admin/institutions/${institutionId}`);
    return { error: null, results };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to submit the templates." };
  }
}

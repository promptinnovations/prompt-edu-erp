/**
 * PROMPT EDU ERP — SuperAdminService (ARCHITECTURE.md §B.4, §W). Every
 * function here re-verifies the caller is genuinely a platform Super Admin
 * by re-resolving their role SERVER-SIDE (resolveUserByAuthId), never by
 * trusting a boolean the caller already checked upstream (§X.2 rule 2,
 * "role claims re-derived server-side per request") — this is the one
 * place in the codebase where getting that check wrong means true
 * cross-tenant access, so it is deliberately redundant with the
 * requireSuperAdminContext() check every (super-admin) page/action also
 * performs.
 *
 * Institution creation here provisions the same generic, non-negotiable
 * bootstrapping every institution needs (system role templates, Institution
 * Admin's full grant) — §F "system role templates copied at onboarding" —
 * but deliberately does NOT seed domain/demo data (exam types, achievement
 * categories, module enablement, etc.). That configuration is an
 * Institution Admin's own job after onboarding (§23), not something Super
 * Admin dictates on their behalf; `database/scripts/seed.ts`'s
 * `seedDemoInstitution()` remains a separate, demo-only helper for local
 * dev/tests and never shares code with this function for that reason.
 */
import { z } from "zod";
import { getDbClient } from "../db/client";
import type { DbClient } from "../db/client";
import { resolveUserByAuthId } from "../tenant/tenant-service";
import { recordPlatformAudit } from "../audit/audit-service";
import { getAuthService } from "../auth/auth-service";
import { RESERVED_INSTITUTION_CODES } from "./reserved-codes";
import { PALETTE_IDS, DEFAULT_PALETTE_ID } from "../branding/palettes";
import { submitOmnioTemplate } from "../notification/omnio-whatsapp-provider";
import { effectiveTemplate, toOfficialTemplateBody, OFFICIAL_TEMPLATE_SAMPLES } from "../../modules/attendance/alert-templates";

export { RESERVED_INSTITUTION_CODES };

export interface InstitutionRecord {
  id: string;
  code: string;
  name: string;
  type: string;
  board: string | null;
  status: string;
  deployment_mode: string;
  default_locale: string;
  created_at: string;
  education_mode: "academic" | "islamic" | "both";
}

/** Education Type (migration 0041 follow-up, verbatim ask): "after type
 *  give an option for choosing 1. Academics 2. Islamic 3. Both". Offered
 *  for every institution type (not just madrasa) — a college or school can
 *  just as well teach both curricula (confirmed live: B CareExc Science, a
 *  'school' type, already does). Defaults to 'academic' so every existing
 *  institution-creation flow that doesn't pick one explicitly keeps
 *  today's behaviour unchanged. */
export const EDUCATION_MODES = ["academic", "islamic", "both"] as const;

/** Educational boards with modeled configuration (§137 follow-up, extended
 *  by the Result Analysis & Reporting spec to school-type institutions).
 *  Grouped by which institution `type` each board applies to — a madrasa
 *  can only pick a madrasa board, a school only a school board (enforced in
 *  createInstitutionSchema's superRefine below). SKIMVB is accepted (so the
 *  form can offer it and record the choice) but has no auto-provisioning
 *  yet — see provisionSksvbDefaults(), which only runs for 'sksvb'. Every
 *  school board DOES auto-provision — see provisionGradingPreset() — since
 *  a curriculum choice always implies a starting grading scale (§K "never
 *  hard-code a grading scale"), unlike SKIMVB which has no class/subject
 *  syllabus modeled yet. */
export const MADRASA_BOARDS = ["sksvb", "skimvb"] as const;
export const SCHOOL_BOARDS = ["kerala_state", "cbse", "icse"] as const;
export const EDUCATIONAL_BOARDS = [...MADRASA_BOARDS, ...SCHOOL_BOARDS] as const;

const INSTITUTION_STATUSES = ["active", "inactive", "suspended", "trial"] as const;

/** An institution's code doubles as its own real URL prefix
 *  (middleware.ts rewrites /<code>/... to the app's normal routes, §137
 *  follow-up "url should be different for each institution", extended by
 *  "I can't download different apps separately" into a real per-
 *  institution route namespace, not just a one-time deep-link redirect) —
 *  every real top-level app route (plus a few defensive extras for static
 *  assets) is reserved so a code can never shadow one. Checked at both
 *  creation (createInstitutionSchema below) and later edits
 *  (updateInstitutionCode). The actual Set now lives in ./reserved-codes.ts
 *  (no db/auth imports) so middleware.ts, which runs on the Edge runtime,
 *  can import it directly too — keep both in sync with app/'s actual
 *  top-level page.tsx/route.ts segments if new ones are ever added.
 */
const institutionCodeSchema = z
  .string()
  .min(2)
  .max(50)
  .regex(/^[a-z0-9-]+$/, "Code must be lowercase letters, numbers, and hyphens only.")
  .refine((code) => !RESERVED_INSTITUTION_CODES.has(code), {
    message: "That code is reserved by the app itself — please choose a different one.",
  });

async function withSuperAdminContext<T>(authUserId: string, fn: (scoped: DbClient, callerUserId: string) => Promise<T>): Promise<T> {
  const resolved = await resolveUserByAuthId(authUserId);
  if (!resolved || !resolved.isSuperAdmin) {
    throw new Error("Forbidden: this action requires the platform Super Admin role.");
  }
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId: null, authUserId, isSuperAdmin: true }, (scoped) => fn(scoped, resolved.userId));
}

const SYSTEM_ROLES: Array<[string, string]> = [
  ["institution_admin", "Institution Admin"],
  ["management", "Principal / Management"],
  ["teacher", "Teacher"],
  ["section_head", "Section Head"],
  ["staff", "Staff"],
  ["librarian", "Librarian"],
  ["accounts_staff", "Accounts Staff"], // Phase D §1 — "admin or account staff will update payment status"
  ["parent", "Parent"],
  ["student", "Student"],
];

/** Default permission grants for every non-institution_admin system role
 *  (§F.4). Found missing entirely for real, production-created institutions
 *  while building the §D.6 attendance-alerts follow-up: createInstitution()
 *  previously created these role ROWS but never granted them any
 *  role_permissions at all (only database/scripts/seed.ts's DEMO-only
 *  seedInstitutionDefaults() did) — every non-admin user at every
 *  institution created through this real, production path (Badrudhuja was
 *  the one exception, backfilled by hand earlier) had zero permissions and
 *  could do nothing in the app after logging in. Kept in exact sync with
 *  seed.ts's own `roleGrants` (same defaults, demo or real) — if one
 *  changes, update the other. */
const DEFAULT_ROLE_PERMISSION_GRANTS: Record<string, string[]> = {
  management: ["events.manage", "events.judge", "events.view", "homework.set", "homework.view", "timetable.view_all", "examinations.halltickets.manage", 
    "student.view_all", "marks.view", "marks.approve", "attendance.view", "attendance.edit",
    "achievements.verify", "achievements.approve", "skills.approve",
    "discipline.view", "portfolio.view_all", "reports.view", "reports.export", "audit.view",
    "staff.view", "staff.edit", "staff.portion.manage", "staff.observation.manage", "staff.assignment.manage",
    "mentoring.view_all", "data.import", "data.export", "announcements.publish", "announcements.view",
    "files.manage", "fees.view", "accounts.view", "messages.view",
    // Examinations > Seating Arrangement (migration 0049).
    "examinations.seating.manage",
  ],
  teacher: ["events.judge", "events.view", "homework.set", "homework.view", 
    "student.view", "marks.view", "marks.enter", "marks.verify",
    "attendance.view", "attendance.enter", "attendance.leave.review_own_class", "skills.review",
    "achievements.submit", "portfolio.view_own", "discipline.record",
    "staff.view", "staff.portion.manage",
    "mentoring.view_own", "mentoring.create", "announcements.view", "messages.view",
  ],
  // §Attendance-follow-up-3 "section wise for section heads" — kept in sync
  // with seed.ts's own section_head grant (see that file's comment for the
  // full rationale). Migration 0034 also self-heals this grant onto every
  // EXISTING institution's already-created section_head role, so this entry
  // only matters for institutions created after that migration ran.
  // §Teacher-Profile follow-up — kept in sync with seed.ts's own
  // section_head grant. Migration 0036 also self-heals this onto every
  // EXISTING institution's already-created section_head role, so this
  // entry only matters for institutions created after that migration ran.
  section_head: ["events.judge", "events.view", "homework.set", "homework.view", "timetable.view_all", "student.view", "attendance.view", "attendance.view_section", "staff.view", "staff.observation.manage_section", "announcements.view", "calendar.view", "messages.view"],
  librarian: ["library.view", "library.issue", "library.return", "library.manage", "student.view", "announcements.view", "messages.view"],
  parent: ["events.view", "homework.view", "student.view", "portfolio.view_own", "reports.view", "announcements.view", "attendance.leave.apply", "fees.pay_own", "messages.send_to_staff", "kudos.send"],
  student: ["events.view", "events.enrol_self", "homework.view", "student.view", "portfolio.view_own", "skills.submit", "library.view", "achievements.submit", "announcements.view", "attendance.leave.apply"],
  staff: ["events.judge", "events.view", "staff.view", "announcements.view", "messages.view"],
  // Phase D §1/§2 — "admin or account staff will update payment status".
  accounts_staff: ["fees.manage", "fees.collect", "fees.view", "accounts.manage", "accounts.view"],
};

/** Default attendance statuses (§D.6, §36 "one status per institution must
 *  be is_default=true") — found missing entirely for real, production-
 *  created institutions during the same audit that found
 *  DEFAULT_ROLE_PERMISSION_GRANTS missing: createInstitution() never seeded
 *  attendance_statuses, so the "Take attendance" status dropdown had zero
 *  options (rendered as an empty select) at every institution created
 *  through this path until an admin manually added statuses. Same 5-status
 *  set as seed.ts's demo institutions and the one Badrudhuja already had. */
const DEFAULT_ATTENDANCE_STATUSES: Array<[string, string, boolean, boolean]> = [
  ["present",   "Present",   true,  true],
  ["absent",    "Absent",    false, false],
  ["late",      "Late",      true,  false],
  ["half_day",  "Half Day",  true,  false],
  ["on_leave",  "On Leave",  false, false],
];

export async function listInstitutions(authUserId: string): Promise<InstitutionRecord[]> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<InstitutionRecord>(
      `select id, code, name, type, board, status, deployment_mode, default_locale, created_at
         from institutions order by created_at desc`
    );
    return rows;
  });
}

/** Used by services/request-context.ts to validate a Super Admin's "view
 *  this institution" override cookie before honoring it — a stale cookie
 *  pointing at a deleted institution must not silently resolve to garbage. */
export async function getInstitutionForSuperAdmin(authUserId: string, institutionId: string): Promise<InstitutionRecord | null> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<InstitutionRecord>(
      `select id, code, name, type, board, status, deployment_mode, default_locale, created_at
         from institutions where id = $1`,
      [institutionId]
    );
    return rows[0] ?? null;
  });
}

export interface InstitutionWhatsAppConfig {
  idInstance: string | null;
  apiTokenInstance: string | null;
}

/** §D.6 follow-up: "message for each institution should go from a number
 *  which is related to the institution which I will add for each
 *  institution" — one GREEN-API instance per institution (its own paired
 *  WhatsApp number), set by the platform owner here, not by the
 *  institution itself (see migration 0027's own doc comment for why this
 *  lives in Super Admin, not institution Settings). */
export async function getInstitutionWhatsAppConfig(authUserId: string, institutionId: string): Promise<InstitutionWhatsAppConfig> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<{ id_instance: string | null; token_instance: string | null }>(
      `select whatsapp_green_api_id_instance as id_instance, whatsapp_green_api_token_instance as token_instance
         from institutions where id = $1`,
      [institutionId]
    );
    return { idInstance: rows[0]?.id_instance ?? null, apiTokenInstance: rows[0]?.token_instance ?? null };
  });
}

const updateWhatsAppConfigSchema = z.object({
  idInstance: z.string().trim().max(100).nullable(),
  apiTokenInstance: z.string().trim().max(200).nullable(),
});

export async function updateInstitutionWhatsAppConfig(
  authUserId: string, institutionId: string, input: z.infer<typeof updateWhatsAppConfigSchema>
): Promise<void> {
  const data = updateWhatsAppConfigSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    await scoped.query(
      `update institutions
          set whatsapp_green_api_id_instance = $1, whatsapp_green_api_token_instance = $2, updated_at = now()
        where id = $3`,
      [data.idInstance || null, data.apiTokenInstance || null, institutionId]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "update", entityType: "institutions",
      entityId: institutionId, after: { whatsappConfigured: !!(data.idInstance && data.apiTokenInstance) },
    });
  });
}

// ---------------------------------------------------------------------------
// WhatsApp via OmnioSuite (Meta's official platform) - one OmnioSuite account
// per institution. The secret key is never sent back to the browser: the
// page only learns whether one is saved and its last 4 characters.
// ---------------------------------------------------------------------------
export interface InstitutionOmnioConfig {
  hasApiKey: boolean;
  apiKeyLast4: string | null;
  from: string | null;
  absentTemplate: string | null;
  lateTemplate: string | null;
}

export async function getInstitutionOmnioConfig(authUserId: string, institutionId: string): Promise<InstitutionOmnioConfig> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<{ api_key: string | null; from_number: string | null; absent: string | null; late: string | null }>(
      `select whatsapp_omnio_api_key as api_key, whatsapp_omnio_from as from_number,
              whatsapp_omnio_absent_template as absent, whatsapp_omnio_late_template as late
         from institutions where id = $1`,
      [institutionId]
    );
    const key = rows[0]?.api_key ?? null;
    return {
      hasApiKey: Boolean(key),
      apiKeyLast4: key ? key.slice(-4) : null,
      from: rows[0]?.from_number ?? null,
      absentTemplate: rows[0]?.absent ?? null,
      lateTemplate: rows[0]?.late ?? null,
    };
  });
}

const updateOmnioConfigSchema = z.object({
  /** null/empty = keep the saved key. */
  apiKey: z.string().trim().max(300).nullable(),
  removeApiKey: z.boolean().default(false),
  from: z.string().trim().max(64).nullable(),
  absentTemplate: z.string().trim().max(512).nullable(),
  lateTemplate: z.string().trim().max(512).nullable(),
});

export async function updateInstitutionOmnioConfig(
  authUserId: string, institutionId: string, input: z.input<typeof updateOmnioConfigSchema>
): Promise<void> {
  const data = updateOmnioConfigSchema.parse(input);
  if (data.apiKey && !/^sandesh_(live|test)_/.test(data.apiKey)) {
    throw new Error("That does not look like an OmnioSuite secret key. It starts with sandesh_live_ (or sandesh_test_ for testing).");
  }
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    await scoped.query(
      `update institutions
          set whatsapp_omnio_api_key = case when $1 then null when $2::text is not null then $2 else whatsapp_omnio_api_key end,
              whatsapp_omnio_from = $3, whatsapp_omnio_absent_template = $4, whatsapp_omnio_late_template = $5,
              updated_at = now()
        where id = $6`,
      [data.removeApiKey, data.apiKey || null, data.from || null, data.absentTemplate || null, data.lateTemplate || null, institutionId]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "update", entityType: "institutions",
      entityId: institutionId, after: { omnioKeyChanged: Boolean(data.apiKey) || data.removeApiKey, omnioFrom: data.from || null },
    });
  });
}

/** Sends this institution's Absence and Late wording (Attendance page ->
 *  message templates, or the built-in wording) to Meta for approval through
 *  OmnioSuite, and saves the slugs it answers with. Approval itself takes
 *  minutes to a day; until then sending is refused by Meta. */
export async function submitInstitutionAttendanceTemplates(
  authUserId: string, institutionId: string
): Promise<Array<{ kind: "absent" | "late"; ok: boolean; slug?: string; status?: string; error?: string }>> {
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows } = await scoped.query<{ api_key: string | null; from_number: string | null; absent: string | null; late: string | null }>(
      `select whatsapp_omnio_api_key as api_key, whatsapp_omnio_from as from_number,
              attendance_absent_template as absent, attendance_late_template as late
         from institutions where id = $1`,
      [institutionId]
    );
    const r = rows[0];
    if (!r?.api_key) throw new Error("Save the OmnioSuite API key first.");
    const credentials = { apiKey: r.api_key, from: r.from_number };
    const out: Array<{ kind: "absent" | "late"; ok: boolean; slug?: string; status?: string; error?: string }> = [];
    for (const kind of ["absent", "late"] as const) {
      const { body, error } = toOfficialTemplateBody(effectiveTemplate(kind, { absent: r.absent, late: r.late }));
      if (error) { out.push({ kind, ok: false, error }); continue; }
      const used = Object.fromEntries(Object.entries(OFFICIAL_TEMPLATE_SAMPLES).filter(([k]) => body.includes(`{{ ${k} }}`)));
      const result = await submitOmnioTemplate(credentials, { name: `attendance_${kind}_alert`, body, samples: used });
      if (result.ok && result.slug) {
        await scoped.query(
          `update institutions set ${kind === "absent" ? "whatsapp_omnio_absent_template" : "whatsapp_omnio_late_template"} = $1, updated_at = now() where id = $2`,
          [result.slug, institutionId]
        );
      }
      out.push({ kind, ...result });
    }
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "update", entityType: "institutions",
      entityId: institutionId, after: { omnioTemplatesSubmitted: out.map((o) => ({ kind: o.kind, ok: o.ok, status: o.status ?? null })) },
    });
    return out;
  });
}

const createInstitutionSchema = z.object({
  code: institutionCodeSchema,
  name: z.string().min(1).max(200),
  type: z.enum(["madrasa", "islamic_school", "school", "college", "dars", "other"]).default("other"),
  // Only meaningful (and only offered by the form) when type = 'madrasa' —
  // §137 follow-up. Rejected below via superRefine if given for any other
  // type, and required when type IS 'madrasa', since selecting a board is
  // what drives auto-provisioning (provisionSksvbDefaults()).
  board: z.enum(EDUCATIONAL_BOARDS).optional(),
  // Education Type — which curriculum track(s) this institution teaches
  // (§ follow-up). Defaults to 'academic', matching every institution
  // created before this field existed.
  educationMode: z.enum(EDUCATION_MODES).default("academic"),
  defaultLocale: z.enum(["en", "ml"]).default("en"),
  // Optional as a TRIO, not individually — either all three are given (the
  // form always sends all three together) or none are, so createInstitution()
  // never has to guess what a caller meant by providing just one.
  adminEmail: z.string().email().optional(),
  adminFullName: z.string().min(1).max(200).optional(),
  adminPassword: z.string().min(8, "Password must be at least 8 characters.").optional(),
}).superRefine((data, ctx) => {
  const given = [data.adminEmail, data.adminFullName, data.adminPassword].filter((v) => !!v);
  if (given.length > 0 && given.length < 3) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "To create the institution's first admin account, provide their email, full name, and a password (8+ characters) together — or leave all three blank to add an admin later from Users & Roles.",
    });
  }
  if (data.type === "madrasa" && !data.board) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["board"], message: "Choose an educational board (SKSVB or SKIMVB) for a madrasa." });
  }
  if (data.type === "school" && !data.board) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["board"], message: "Choose a curriculum board (Kerala State, CBSE, or ICSE) for a school." });
  }
  if (data.type === "madrasa" && data.board && !(MADRASA_BOARDS as readonly string[]).includes(data.board)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["board"], message: "That board doesn't apply to a madrasa — choose SKSVB or SKIMVB." });
  }
  if (data.type === "school" && data.board && !(SCHOOL_BOARDS as readonly string[]).includes(data.board)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["board"], message: "That board doesn't apply to a school — choose Kerala State, CBSE, or ICSE." });
  }
  if (data.type !== "madrasa" && data.type !== "school" && data.board) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["board"], message: "Educational/curriculum board only applies to madrasa or school institutions." });
  }
});

/** Creates the institution row plus the generic system-role scaffolding
 *  every institution needs to function (§F) — see file header for what is
 *  and isn't provisioned here. When adminEmail/adminFullName/adminPassword
 *  are given, also provisions a REAL, immediately-usable admin account —
 *  the one deliberate exception to this app's "nobody's password ever
 *  passes through the server" default (see AuthService.adminCreateUser's
 *  own doc comment). The whole thing is one transaction: if the admin
 *  account can't be provisioned, the institution is NOT created either
 *  (nothing worse than a form re-submission for the caller), and if the
 *  auth account was created but the follow-up DB rows then fail for some
 *  other reason, adminDeleteUser() best-effort cleans it up before the
 *  error propagates. */
export async function createInstitution(
  authUserId: string,
  input: z.infer<typeof createInstitutionSchema>
): Promise<InstitutionRecord> {
  const data = createInstitutionSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    // Fail fast, before creating anything, if the admin email is already
    // taken platform-wide — cheaper than discovering it after a real
    // Supabase Auth account has already been provisioned.
    if (data.adminEmail) {
      const { rows: existing } = await scoped.query<{ id: string }>("select id from users where email = $1", [data.adminEmail]);
      if (existing.length > 0) {
        throw new Error(`A user with email "${data.adminEmail}" already exists on the platform — reusing an existing account as a new institution's admin isn't supported yet.`);
      }
    }

    // plan_id defaults to the oldest active subscription plan (the seeded
    // "Starter" plan today) — §W.2's LimitService has nothing to check
    // against otherwise. An institution can be moved to a different plan
    // later the same way any other configuration changes (a future Super
    // Admin action, not built as its own UI yet — see docs/SETUP.md).
    const { rows } = await scoped.query<InstitutionRecord>(
      `insert into institutions (code, name, type, board, default_locale, education_mode, status, plan_id)
       values ($1, $2, $3, $4, $5, $6, 'trial', (select id from subscription_plans where is_active = true order by created_at asc limit 1))
       returning id, code, name, type, board, status, deployment_mode, default_locale, created_at, education_mode`,
      [data.code, data.name, data.type, data.board ?? null, data.defaultLocale, data.educationMode]
    );
    const institution = rows[0];

    // §137 follow-up ("all configurations, rules, subjects applicable for
    // the concerned must be applicable") — the one deliberate exception to
    // this function's usual "Super Admin creation never seeds domain
    // config" rule (see file header): a chosen board IS the domain config,
    // not an Institution Admin preference, so it's provisioned right here.
    if (data.board === "sksvb") {
      await provisionSksvbDefaults(scoped, institution.id);
      await provisionGradingPresetDef(scoped, institution.id, SKSVB_PRESET);
    }
    if (data.board && (SCHOOL_BOARDS as readonly string[]).includes(data.board)) {
      await provisionGradingPreset(scoped, institution.id, data.board as (typeof SCHOOL_BOARDS)[number]);
    }

    for (const [roleCode, roleName] of SYSTEM_ROLES) {
      await scoped.query(
        `insert into roles (institution_id, code, name, is_system_role) values ($1, $2, $3, true)
         on conflict (institution_id, code) do nothing`,
        [institution.id, roleCode, roleName]
      );
    }
    // Institution Admin gets every non-platform permission by default (§F.4)
    // — the same grant seedDemoInstitution() gives it, and the one
    // genuinely universal default every real institution needs on day one.
    await scoped.query(
      `insert into role_permissions (role_id, permission_id)
       select r.id, p.id from roles r, permissions p
        where r.institution_id = $1 and r.code = 'institution_admin' and p.module <> 'super_admin'
       on conflict do nothing`,
      [institution.id]
    );
    // Every other system role's default grant — see DEFAULT_ROLE_PERMISSION_GRANTS's
    // own doc comment for why this was missing entirely before.
    for (const [roleCode, permCodes] of Object.entries(DEFAULT_ROLE_PERMISSION_GRANTS)) {
      await scoped.query(
        `insert into role_permissions (role_id, permission_id)
         select r.id, p.id from roles r, permissions p
          where r.institution_id = $1 and r.code = $2 and p.code = any($3::text[])
         on conflict do nothing`,
        [institution.id, roleCode, permCodes]
      );
    }
    // Default attendance statuses — see DEFAULT_ATTENDANCE_STATUSES's own
    // doc comment for why this was missing entirely before.
    for (const [code, label, countsAsPresent, isDefault] of DEFAULT_ATTENDANCE_STATUSES) {
      await scoped.query(
        `insert into attendance_statuses (institution_id, code, label, counts_as_present, is_default)
         values ($1, $2, $3, $4, $5)
         on conflict (institution_id, code) do nothing`,
        [institution.id, code, label, countsAsPresent, isDefault]
      );
    }

    if (data.adminEmail && data.adminFullName && data.adminPassword) {
      const authService = await getAuthService();
      const authResult = await authService.adminCreateUser(data.adminEmail, data.adminPassword);
      if ("error" in authResult) {
        throw new Error(`Could not create the admin account (${authResult.error}) — the institution was not created either, since both happen together. Fix the issue and try again.`);
      }
      try {
        // Safe to RETURNING here (unlike modules/staff/service.ts's
        // createStaffMember() and services/users/user-management-
        // service.ts's createInstitutionUser(), which both explicitly
        // avoid it) — this whole function already runs with
        // app.is_super_admin='true' (withSuperAdminContext), which
        // users_select_self's RLS policy explicitly bypasses, so the
        // "row not visible yet, no membership exists" problem those two
        // functions work around never applies here.
        const { rows: userRows } = await scoped.query<{ id: string }>(
          `insert into users (auth_user_id, email, full_name, preferred_locale) values ($1, $2, $3, 'en') returning id`,
          [authResult.authUserId, data.adminEmail, data.adminFullName]
        );
        const adminUserId = userRows[0].id;

        await scoped.query(
          `insert into user_institution_memberships (user_id, institution_id, status, is_primary) values ($1, $2, 'active', true)`,
          [adminUserId, institution.id]
        );

        const { rows: roleRows } = await scoped.query<{ id: string }>(
          `select id from roles where institution_id = $1 and code = 'institution_admin'`,
          [institution.id]
        );
        await scoped.query(
          `insert into user_roles (user_id, institution_id, role_id) values ($1, $2, $3)`,
          [adminUserId, institution.id, roleRows[0].id]
        );

        await recordPlatformAudit(scoped, {
          actorUserId: callerUserId, institutionId: institution.id, action: "create", entityType: "users",
          entityId: adminUserId, after: { email: data.adminEmail, fullName: data.adminFullName, roleCode: "institution_admin" },
        });
      } catch (err) {
        await authService.adminDeleteUser(authResult.authUserId);
        throw err;
      }
    }

    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId: institution.id, action: "create", entityType: "institutions",
      entityId: institution.id, after: { code: institution.code, name: institution.name, type: institution.type, board: institution.board },
    });
    return institution;
  });
}

/** SKSVB syllabus (§137 follow-up, given verbatim by the platform owner) —
 *  classes 1–12, each with its own subject list. "Qur'an & Hifz" is the
 *  one PRACTICAL subject (present from class 2 onward): graded out of 20
 *  marks with no TE/CE split, unlike every other subject which uses
 *  TE(80)+CE(20)=100 (§137: "practical only 20, other subjects 80+20").
 *  `subjects.category` records that distinction ('practical' | null) so
 *  the examination module can tell them apart later without a schema
 *  change; `class_subjects.is_core` mirrors it (practical = not core) for
 *  any UI that already filters on that existing flag. */
const SKSVB_SYLLABUS: Record<string, string[]> = {
  "1": ["Thafheemul Qur'an", "Duroosul Islam", "Kithabath"],
  "2": ["Thajweedul Qur'an", "Kithabath", "Duroosul Islam", "Qur'an & Hifz"],
  "3": ["Duroos 1", "Duroos 2", "Fiqh", "Thajweed", "Qur'an & Hifz"],
  "4": ["Duroos 1", "Duroos 2", "Fiqh", "Thajweed", "Qur'an & Hifz"],
  "5": ["Duroos 1", "Duroos 2", "Fiqh", "Thajweed", "Qur'an & Hifz"],
  "6": ["Thareeq", "Fiqhul Islam", "Thazkiya & Thajweed", "Duroosul Aqa'id", "Qur'an & Hifz"],
  "7": ["Thareeq", "Fiqhul Islam", "Thazkiya & Thajweed", "Duroosul Aqa'id", "Qur'an & Hifz"],
  "8": ["Fiqhul Islam", "Thazkiyathul Vildan", "Duroosul Islam", "Qur'an & Hifz"],
  "9": ["Fiqhul Islam", "Thazkiyathul Vildan", "Duroosul Islam", "Qur'an & Hifz"],
  "10": ["Fiqhul Islam", "Thazkiyathul Vildan", "Duroosul Islam", "Qur'an & Hifz"],
  "11": ["Duroos 1", "Duroos 2", "Qur'an & Hifz"],
  "12": ["Duroos 1", "Duroos 2", "Qur'an & Hifz"],
};

const SKSVB_PRACTICAL_SUBJECT = "Qur'an & Hifz";

/** Runs inside createInstitution()'s own transaction (same `scoped`
 *  client) so a failure here rolls the whole institution creation back
 *  rather than leaving a half-configured institution behind.
 *
 *  Provisions: classes 1–12 (sort_order = class number so the UI's
 *  natural ordering matches §137's LP/UP/HS/HSS grouping without needing
 *  numeric class names — see app/(institution)/classes/page.tsx), every
 *  distinct subject the syllabus references, and each class's own
 *  class_subjects rows. Does NOT create exam_types/examinations/
 *  exam_subjects — those are per-academic-year instances an Institution
 *  Admin creates from Examinations (an institution has no academic year
 *  yet at creation time, see createAcademicYear() in
 *  modules/academic/service.ts). When they do, this institution's
 *  Qur'an & Hifz subjects should get a single 20-mark component and every
 *  other subject a TE(80) + CE(20) pair — documented here rather than
 *  built as a combined-result auto-computer, which the current
 *  single-examination-at-a-time results engine (computeResults() in
 *  modules/examination/service.ts) doesn't support yet. */
async function provisionSksvbDefaults(scoped: DbClient, institutionId: string): Promise<void> {
  const subjectIds = new Map<string, string>();
  const allSubjectNames = new Set<string>();
  for (const names of Object.values(SKSVB_SYLLABUS)) {
    for (const n of names) allSubjectNames.add(n);
  }
  for (const name of allSubjectNames) {
    const category = name === SKSVB_PRACTICAL_SUBJECT ? "practical" : null;
    const { rows } = await scoped.query<{ id: string }>(
      `insert into subjects (institution_id, name, category) values ($1, $2, $3)
       on conflict (institution_id, name) do update set category = excluded.category
       returning id`,
      [institutionId, name, category]
    );
    subjectIds.set(name, rows[0].id);
  }

  for (const [className, subjectNames] of Object.entries(SKSVB_SYLLABUS)) {
    const { rows: classRows } = await scoped.query<{ id: string }>(
      `insert into classes (institution_id, name, sort_order) values ($1, $2, $3)
       on conflict (institution_id, name) do update set sort_order = excluded.sort_order
       returning id`,
      [institutionId, className, Number(className)]
    );
    const classId = classRows[0].id;
    for (const subjectName of subjectNames) {
      const subjectId = subjectIds.get(subjectName)!;
      const isCore = subjectName !== SKSVB_PRACTICAL_SUBJECT;
      await scoped.query(
        `insert into class_subjects (institution_id, class_id, subject_id, is_core) values ($1, $2, $3, $4)
         on conflict (institution_id, class_id, subject_id) do update set is_core = excluded.is_core`,
        [institutionId, classId, subjectId, isCore]
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Curriculum grading presets (Result Analysis & Reporting spec) — the
// school-type counterpart of provisionSksvbDefaults() above. A curriculum
// board choice implies a starting grade_scale/grade_bands (§K "never
// hard-code a grading scale") so an admin isn't left building one from
// scratch; every band's color is resolved and stored on the row itself at
// provisioning time (never re-derived from the label later — labels differ
// per curriculum, "A+" vs "A1" vs "9"), and everything stays fully editable
// afterward through the existing grade scale/grade band CRUD
// (modules/examination/service.ts) exactly like a hand-built custom scale.
// ---------------------------------------------------------------------------
interface GradingPresetBand { label: string; min: number; max: number; gradePoint: number | null }
interface GradingPresetDef { curriculum: string; scaleName: string; passPct: number; bands: GradingPresetBand[] }

/** Auto-suggests a green -> amber -> red gradient across N bands (highest
 *  band greenest, lowest reddest) — the Result Analysis spec's "custom
 *  scales auto-suggest a gradient but store resolved hex per band,
 *  overridable" rule, reused here for presets too rather than duplicating
 *  a second color scheme. Interpolates through three anchor colors instead
 *  of a flat two-stop gradient so a middling band reads visually as
 *  "amber", not a muddy green-red blend. */
function gradientHex(index: number, total: number): string {
  const t = total <= 1 ? 0 : index / (total - 1); // 0 = best band, 1 = worst band
  const stops: [number, number, number][] = [
    [22, 163, 74],   // #16a34a green (best)
    [245, 158, 11],  // #f59e0b amber (middle)
    [220, 38, 38],   // #dc2626 red (worst)
  ];
  const seg = t * (stops.length - 1);
  const i = Math.min(Math.floor(seg), stops.length - 2);
  const localT = seg - i;
  const [r1, g1, b1] = stops[i];
  const [r2, g2, b2] = stops[i + 1];
  const r = Math.round(r1 + (r2 - r1) * localT);
  const g = Math.round(g1 + (g2 - g1) * localT);
  const b = Math.round(b1 + (b2 - b1) * localT);
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

/** Kerala State/SCERT — 9 bands A+ down to E, pass 35%. What KEMHS (a
 *  Kerala-curriculum school on this platform) uses. */
const KERALA_STATE_PRESET: GradingPresetDef = {
  curriculum: "Kerala State Curriculum (SCERT)",
  scaleName: "Kerala State (SCERT) 9-point",
  passPct: 35,
  bands: [
    { label: "A+", min: 90, max: 100, gradePoint: 9 },
    { label: "A", min: 80, max: 89.99, gradePoint: 8 },
    { label: "B+", min: 70, max: 79.99, gradePoint: 7 },
    { label: "B", min: 60, max: 69.99, gradePoint: 6 },
    { label: "C+", min: 50, max: 59.99, gradePoint: 5 },
    { label: "C", min: 40, max: 49.99, gradePoint: 4 },
    { label: "D+", min: 30, max: 39.99, gradePoint: 3 },
    { label: "D", min: 20, max: 29.99, gradePoint: 2 },
    { label: "E", min: 0, max: 19.99, gradePoint: 1 },
  ],
};

/** CBSE 9-point scale, pass ~33%. */
const CBSE_PRESET: GradingPresetDef = {
  curriculum: "CBSE 9-Point",
  scaleName: "CBSE 9-point",
  passPct: 33,
  bands: [
    { label: "A1", min: 91, max: 100, gradePoint: 10 },
    { label: "A2", min: 81, max: 90.99, gradePoint: 9 },
    { label: "B1", min: 71, max: 80.99, gradePoint: 8 },
    { label: "B2", min: 61, max: 70.99, gradePoint: 7 },
    { label: "C1", min: 51, max: 60.99, gradePoint: 6 },
    { label: "C2", min: 41, max: 50.99, gradePoint: 5 },
    { label: "D", min: 33, max: 40.99, gradePoint: 4 },
    { label: "E1", min: 21, max: 32.99, gradePoint: null },
    { label: "E2", min: 0, max: 20.99, gradePoint: null },
  ],
};

/** ICSE — same 9-band shape as CBSE (ICSE itself reports raw percentage;
 *  this is the common descriptive letter-grade overlay schools apply),
 *  pass 33%, fully editable afterward like any other scale. */
const ICSE_PRESET: GradingPresetDef = {
  curriculum: "ICSE",
  scaleName: "ICSE 9-point",
  passPct: 33,
  bands: [
    { label: "A1", min: 90, max: 100, gradePoint: 10 },
    { label: "A2", min: 80, max: 89.99, gradePoint: 9 },
    { label: "B1", min: 70, max: 79.99, gradePoint: 8 },
    { label: "B2", min: 60, max: 69.99, gradePoint: 7 },
    { label: "C1", min: 50, max: 59.99, gradePoint: 6 },
    { label: "C2", min: 40, max: 49.99, gradePoint: 5 },
    { label: "D", min: 33, max: 39.99, gradePoint: 4 },
    { label: "E1", min: 21, max: 32.99, gradePoint: null },
    { label: "E2", min: 0, max: 20.99, gradePoint: null },
  ],
};

/** SKSVB — no single published grading scale the way a school board has
 *  (§K "never hard-code a grading scale" is about display/analysis, not
 *  about leaving an institution with NO scale at all: without one, every
 *  result computed for this institution has grade_band_id/grade_label =
 *  null, and Result Analysis's Grade distribution donut renders empty for
 *  every exam — see the MMP "Half Yearly Exam" case that surfaced this).
 *  Reuses the Kerala State 9-band shape/pass-% as a sensible starting
 *  point — fully editable afterward via the existing grade scale/grade
 *  band CRUD, exactly like a hand-built custom scale, same as every other
 *  preset here. */
const SKSVB_PRESET: GradingPresetDef = {
  curriculum: "SKSVB",
  scaleName: "SKSVB 9-point (default)",
  passPct: 35,
  bands: KERALA_STATE_PRESET.bands,
};

const GRADING_PRESETS: Record<(typeof SCHOOL_BOARDS)[number], GradingPresetDef> = {
  kerala_state: KERALA_STATE_PRESET,
  cbse: CBSE_PRESET,
  icse: ICSE_PRESET,
};

/** Creates the preset grade_scale (marked default) + its grade_bands with
 *  auto-resolved gradient hex colors, and sets institutions.pass_pct to the
 *  preset's pass percentage — everything an admin would otherwise have to
 *  build by hand via the grade scale/grade band CRUD. Idempotent-ish: if
 *  this exact scale name already exists for the institution (e.g. a board
 *  is re-selected via updateInstitutionBoard()), a fresh scale is still
 *  inserted rather than silently reused, since an admin may have since
 *  edited/deleted the original — matches provisionSksvbDefaults()'s
 *  "safe to run again" spirit without pretending the two runs are the
 *  same scale. */
async function provisionGradingPresetDef(
  scoped: DbClient, institutionId: string, preset: GradingPresetDef
): Promise<void> {
  await scoped.query("update grade_scales set is_default = false where institution_id = $1 and is_default = true", [institutionId]);
  const { rows: scaleRows } = await scoped.query<{ id: string }>(
    `insert into grade_scales (institution_id, name, is_default, curriculum) values ($1, $2, true, $3) returning id`,
    [institutionId, preset.scaleName, preset.curriculum]
  );
  const scaleId = scaleRows[0].id;

  for (let i = 0; i < preset.bands.length; i++) {
    const band = preset.bands[i];
    await scoped.query(
      `insert into grade_bands (institution_id, grade_scale_id, min_percent, max_percent, grade_label, grade_point, color)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [institutionId, scaleId, band.min, band.max, band.label, band.gradePoint, gradientHex(i, preset.bands.length)]
    );
  }

  await scoped.query("update institutions set pass_pct = $1, updated_at = now() where id = $2", [preset.passPct, institutionId]);
}

/** Thin wrapper kept for the two SCHOOL_BOARDS call sites below (looks up
 *  the board's preset then delegates) — provisionGradingPresetDef() is the
 *  one both this and the SKSVB call site (which has no SCHOOL_BOARDS key to
 *  look up) actually share. */
async function provisionGradingPreset(
  scoped: DbClient, institutionId: string, board: (typeof SCHOOL_BOARDS)[number]
): Promise<void> {
  await provisionGradingPresetDef(scoped, institutionId, GRADING_PRESETS[board]);
}

const updateStatusSchema = z.object({ status: z.enum(INSTITUTION_STATUSES) });

export async function updateInstitutionStatus(
  authUserId: string,
  institutionId: string,
  input: z.infer<typeof updateStatusSchema>
): Promise<InstitutionRecord | null> {
  const data = updateStatusSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows: before } = await scoped.query<{ status: string }>("select status from institutions where id = $1", [institutionId]);
    if (before.length === 0) return null;

    const { rows } = await scoped.query<InstitutionRecord>(
      `update institutions set status = $1, updated_at = now() where id = $2
       returning id, code, name, type, board, status, deployment_mode, default_locale, created_at`,
      [data.status, institutionId]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "status_change", entityType: "institutions", entityId: institutionId,
      before: { status: before[0].status }, after: { status: data.status },
    });
    return rows[0];
  });
}

const updateCodeSchema = z.object({ code: institutionCodeSchema });

/** Changes an institution's code — and therefore its shareable deep-link
 *  URL and its own /<code>/... route prefix (middleware.ts) — after
 *  creation (§137 follow-up: "area ...
 *  should be editable"). Uniqueness is enforced by the same `institutions
 *  .code` unique constraint creation already relies on; caught here and
 *  turned into a friendly message instead of a raw Postgres error leaking
 *  to the UI. */
export async function updateInstitutionCode(
  authUserId: string,
  institutionId: string,
  input: z.infer<typeof updateCodeSchema>
): Promise<InstitutionRecord | null> {
  const data = updateCodeSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows: before } = await scoped.query<InstitutionRecord & { code: string }>(
      `select id, code, name, type, board, status, deployment_mode, default_locale, created_at from institutions where id = $1`,
      [institutionId]
    );
    if (before.length === 0) return null;
    if (before[0].code === data.code) return before[0]; // no-op, nothing to change or audit

    const { rows: clash } = await scoped.query<{ id: string }>("select id from institutions where code = $1 and id <> $2", [data.code, institutionId]);
    if (clash.length > 0) {
      throw new Error(`Code "${data.code}" is already used by another institution — pick a different one.`);
    }

    const { rows } = await scoped.query<InstitutionRecord>(
      `update institutions set code = $1, updated_at = now() where id = $2
       returning id, code, name, type, board, status, deployment_mode, default_locale, created_at`,
      [data.code, institutionId]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "code_change", entityType: "institutions", entityId: institutionId,
      before: { code: before[0].code }, after: { code: data.code },
    });
    return rows[0];
  });
}

const updateNameSchema = z.object({ name: z.string().trim().min(2).max(200) });

/** Renames an institution's display name (`institutions.name` — shown in
 *  the sidebar, Settings, report cards, etc. wherever `appName` isn't set)
 *  after creation. Until this existed, the only name-like field editable
 *  post-creation was the URL code (updateInstitutionCode above); the name
 *  itself was create-time-only, with no way to fix a typo or rename an
 *  institution (e.g. "B CareExc Science" -> "B CareExc Science Home")
 *  without a direct database edit — exactly what §K says to avoid. Mirrors
 *  updateInstitutionCode's shape (no uniqueness constraint needed here,
 *  since institutions.name isn't unique).
 *
 *  §Rename-propagation bugfix — `institutions.app_name` is a SEPARATE
 *  override column (createInstitution() never sets it — it's left null for
 *  every institution made through this console — but database/scripts/
 *  seed.ts does set it for seeded/dev institutions, "B CareExc Science"
 *  among them), and every display site in the app reads
 *  `appName || name` (§branding/app-identity.ts, the sidebar, report
 *  cards, login page, …). Renaming `name` alone therefore silently did
 *  nothing anywhere app_name was set — exactly what happened when B
 *  CareExc Science was renamed to B CareExc Science Home: the sidebar/
 *  Settings/report cards kept showing the stale "B CareExc Science"
 *  because app_name still held that string. There is no UI anywhere in
 *  the app that lets anyone set app_name to something deliberately
 *  different from the institution's name (only seed.ts does, as a
 *  dev/demo convenience) — so this function now always clears app_name to
 *  null on every call, which makes `appName || name` fall through to
 *  whatever `name` is right after. That's also how to retroactively fix an
 *  institution already stuck like B CareExc Science Home was: re-submit
 *  its current name from the Super Admin console — even unchanged, that
 *  clears the leftover app_name. */
export async function updateInstitutionName(
  authUserId: string,
  institutionId: string,
  input: z.infer<typeof updateNameSchema>
): Promise<InstitutionRecord | null> {
  const data = updateNameSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows: before } = await scoped.query<InstitutionRecord & { app_name: string | null }>(
      `select id, code, name, app_name, type, board, status, deployment_mode, default_locale, created_at from institutions where id = $1`,
      [institutionId]
    );
    if (before.length === 0) return null;
    // No-op only when the name is unchanged AND there's no stale app_name
    // left to clear — re-submitting the same name is how the Super Admin
    // console re-syncs an institution whose app_name got stuck on an old
    // value before this fix existed (see this function's own comment).
    if (before[0].name === data.name && before[0].app_name === null) return before[0];

    const { rows } = await scoped.query<InstitutionRecord>(
      `update institutions
          set name = $1,
              app_name = null,
              updated_at = now()
        where id = $2
       returning id, code, name, type, board, status, deployment_mode, default_locale, created_at`,
      [data.name, institutionId]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "name_change", entityType: "institutions", entityId: institutionId,
      before: { name: before[0].name, app_name: before[0].app_name }, after: { name: data.name },
    });
    return rows[0];
  });
}

const updateBoardSchema = z.object({ board: z.enum(EDUCATIONAL_BOARDS) });

/** Sets/changes an existing madrasa institution's educational board — the
 *  edit-time counterpart of createInstitution()'s board field (§137
 *  follow-up "Educational Board selector for madrasa institutions" only
 *  wired up creation-time provisioning; a board set or corrected on an
 *  EXISTING institution — as MMP's was, via a direct SQL update before this
 *  function existed — silently got none of provisionSksvbDefaults()'s
 *  classes/subjects/class_subjects, since that function only ever ran
 *  inside createInstitution()). Calling this for board='sksvb' (re-)runs
 *  provisionSksvbDefaults(), which is safe to repeat: subjects/classes/
 *  class_subjects are all upserted with `on conflict do update`, so an
 *  institution whose classes already happen to match the syllabus's names
 *  (as MMP's do) gets subjects attached in place rather than duplicated. */
export async function updateInstitutionBoard(
  authUserId: string,
  institutionId: string,
  input: z.infer<typeof updateBoardSchema>
): Promise<InstitutionRecord | null> {
  const data = updateBoardSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows: before } = await scoped.query<{ type: string; board: string | null }>(
      "select type, board from institutions where id = $1", [institutionId]
    );
    if (before.length === 0) return null;
    const isMadrasaBoard = (MADRASA_BOARDS as readonly string[]).includes(data.board);
    const isSchoolBoard = (SCHOOL_BOARDS as readonly string[]).includes(data.board);
    if (before[0].type === "madrasa" && !isMadrasaBoard) {
      throw new Error("This institution is a madrasa — choose SKSVB or SKIMVB.");
    }
    if (before[0].type === "school" && !isSchoolBoard) {
      throw new Error("This institution is a school — choose Kerala State, CBSE, or ICSE.");
    }
    if (before[0].type !== "madrasa" && before[0].type !== "school") {
      throw new Error("Educational/curriculum board only applies to madrasa or school institutions.");
    }

    const { rows } = await scoped.query<InstitutionRecord>(
      `update institutions set board = $1, updated_at = now() where id = $2
       returning id, code, name, type, board, status, deployment_mode, default_locale, created_at`,
      [data.board, institutionId]
    );
    if (data.board === "sksvb") {
      await provisionSksvbDefaults(scoped, institutionId);
      await provisionGradingPresetDef(scoped, institutionId, SKSVB_PRESET);
    }
    if (isSchoolBoard) {
      await provisionGradingPreset(scoped, institutionId, data.board as (typeof SCHOOL_BOARDS)[number]);
    }
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId, action: "board_change", entityType: "institutions", entityId: institutionId,
      before: { board: before[0].board }, after: { board: data.board },
    });
    return rows[0];
  });
}

export interface InstitutionUsageRow {
  institution_id: string;
  institution_name: string;
  institution_code: string;
  status: string;
  student_count: number;
  staff_count: number;
  user_count: number;
  file_count: number;
  storage_bytes: number;
}

/**
 * §W.3 Super Admin dashboard data — composed live from existing tables
 * (institutions, students, staff, files) rather than the scheduled
 * `usage_metrics` rollup job described in §W.1, which (like the
 * analytics-refresh and consolidated-score-recompute jobs documented
 * elsewhere in this build — see docs/SETUP.md) has no job runner wired up
 * yet. `usage_metrics` itself, its RLS, and its schema all already exist
 * (migration 0001) and are ready to receive that job's writes once a
 * scheduler exists; this function is the same honest, on-demand
 * substitute this codebase uses consistently for that whole class of
 * "should be a scheduled job" feature.
 */
export async function getPlatformUsageOverview(authUserId: string): Promise<InstitutionUsageRow[]> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<InstitutionUsageRow>(
      `select
         i.id as institution_id, i.name as institution_name, i.code as institution_code, i.status,
         coalesce((select count(*) from students s where s.institution_id = i.id), 0)::int as student_count,
         coalesce((select count(*) from staff st where st.institution_id = i.id), 0)::int as staff_count,
         coalesce((select count(distinct uim.user_id) from user_institution_memberships uim where uim.institution_id = i.id), 0)::int as user_count,
         coalesce((select count(*) from files f where f.institution_id = i.id), 0)::int as file_count,
         coalesce((select sum(f.size_bytes) from files f where f.institution_id = i.id), 0)::bigint as storage_bytes
       from institutions i
       order by i.created_at desc`
    );
    return rows;
  });
}

export interface PlatformAuditRow {
  id: string;
  actor_user_id: string | null;
  actor_name: string | null;
  institution_id: string | null;
  institution_name: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  created_at: string;
}

export async function listPlatformAuditLogs(authUserId: string, limit = 100): Promise<PlatformAuditRow[]> {
  return withSuperAdminContext(authUserId, async (scoped) => {
    const { rows } = await scoped.query<PlatformAuditRow>(
      `select pal.id, pal.actor_user_id, u.full_name as actor_name, pal.institution_id, i.name as institution_name,
              pal.action, pal.entity_type, pal.entity_id, pal.created_at
         from platform_audit_logs pal
         left join users u on u.id = pal.actor_user_id
         left join institutions i on i.id = pal.institution_id
        order by pal.created_at desc
        limit $1`,
      [limit]
    );
    return rows;
  });
}

/**
 * Platform-wide default colour palette (migration 0040's `platform_settings`
 * table) — the Super Admin console's own chrome, and the generic /login
 * screen reached with no institution context at all, both fall back to
 * this rather than a hardcoded palette id. Deliberately NOT gated behind
 * withSuperAdminContext (that requires a signed-in, re-verified Super
 * Admin, which the generic pre-auth /login page has no session to prove) —
 * same "narrow, deliberately-safe, isSuperAdmin: true DB-context bypass
 * for one non-sensitive read" pattern as
 * services/institution/institution-service.ts's
 * getInstitutionPublicSummaryByCode(). A colour choice is not sensitive
 * platform data; only the WRITE (setPlatformDefaultPalette below) needs a
 * real Super Admin.
 */
export async function getPlatformDefaultPalette(): Promise<string> {
  const db = await getDbClient();
  return db.withInstitutionContext({ institutionId: null, isSuperAdmin: true }, async (scoped) => {
    const { rows } = await scoped.query<{ value: string | null }>(
      "select value from platform_settings where key = 'default_theme_palette'",
      []
    );
    return rows[0]?.value || DEFAULT_PALETTE_ID;
  });
}

const setPlatformPaletteSchema = z.object({ themePalette: z.enum(PALETTE_IDS as [string, ...string[]]) });

export async function setPlatformDefaultPalette(
  authUserId: string,
  input: z.infer<typeof setPlatformPaletteSchema>
): Promise<void> {
  const data = setPlatformPaletteSchema.parse(input);
  return withSuperAdminContext(authUserId, async (scoped, callerUserId) => {
    const { rows: before } = await scoped.query<{ value: string | null }>(
      "select value from platform_settings where key = 'default_theme_palette'",
      []
    );
    await scoped.query(
      `insert into platform_settings (key, value, updated_at) values ('default_theme_palette', $1, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [data.themePalette]
    );
    await recordPlatformAudit(scoped, {
      actorUserId: callerUserId, institutionId: null, action: "update", entityType: "platform_settings", entityId: null,
      before: { themePalette: before[0]?.value ?? null }, after: { themePalette: data.themePalette },
    });
  });
}

/**
 * PROMPT EDU ERP - OmnioSuite WhatsApp sender (https://omniosuite.com/docs).
 *
 * OmnioSuite runs on Meta's official WhatsApp Business Platform. A message a
 * school starts (an absence alert) must be a Meta-approved TEMPLATE; free text
 * is only allowed inside 24 hours of the parent writing to the school. So
 * attendance alerts are sent as templates with named variables, and the
 * templates themselves are submitted for approval with submitTemplate().
 *
 * Settings are per institution (Super Admin -> institution -> WhatsApp):
 * a secret API key (sandesh_live_...), optionally which connected number to
 * send from, and the approved template slugs.
 *
 * API used:
 *   POST {base}/whatsapp/messages   { to, type: "template", template: { name, variables }, from? }
 *   POST {base}/whatsapp/templates  { name, language, category, body, samples, from? }
 *   Auth: Authorization: Bearer <secret key>
 */

const OMNIO_BASE_URL = process.env.OMNIO_API_URL || "https://omniosuite.com/api/v1";

export interface OmnioCredentials {
  apiKey: string;
  /** E.164 number or Meta phone_number_id; empty = the account's default number. */
  from?: string | null;
}

export interface OmnioResult { ok: boolean; error?: string; data?: Record<string, unknown> }

async function call(credentials: OmnioCredentials, path: string, body: Record<string, unknown>): Promise<OmnioResult> {
  try {
    const res = await fetch(`${OMNIO_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${credentials.apiKey}`,
      },
      body: JSON.stringify(credentials.from ? { ...body, from: credentials.from } : body),
    });
    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> | null = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const err = (json?.error ?? null) as { code?: string; message?: string } | null;
      const message = err?.message || (typeof json?.message === "string" ? json.message : "") || text.slice(0, 200);
      return { ok: false, error: `OmnioSuite ${res.status}${err?.code ? ` ${err.code}` : ""}: ${message}`.slice(0, 400) };
    }
    const data = (json?.data ?? null) as Record<string, unknown> | null;
    if (data && data.status === "failed") {
      return { ok: false, error: String(data.failure_reason || "Message failed.").slice(0, 400), data };
    }
    return { ok: true, data: data ?? undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not reach OmnioSuite." };
  }
}

/** "+<digits>" as OmnioSuite wants (E.164). A 10-digit number is taken as
 *  local to WHATSAPP_DEFAULT_COUNTRY_CODE (default 91, India). */
export function toE164(phone: string): string {
  const digits = phone.replace(/\D/g, "").replace(/^0+/, "");
  const countryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE ?? "91";
  return `+${digits.length === 10 ? `${countryCode}${digits}` : digits}`;
}

export function sendOmnioTemplate(
  credentials: OmnioCredentials, phone: string, templateSlug: string, variables: Record<string, string>, idempotencyKey?: string
): Promise<OmnioResult> {
  return call(credentials, "/whatsapp/messages", {
    to: toE164(phone),
    type: "template",
    template: { name: templateSlug, variables },
    ...(idempotencyKey ? { idempotency_key: idempotencyKey.slice(0, 128) } : {}),
  });
}

/** Submits (or revises - OmnioSuite is idempotent by name) a UTILITY text
 *  template for Meta approval. Returns the slug to send it by. */
export async function submitOmnioTemplate(
  credentials: OmnioCredentials, input: { name: string; body: string; samples: Record<string, string> }
): Promise<{ ok: boolean; slug?: string; status?: string; error?: string }> {
  const result = await call(credentials, "/whatsapp/templates", {
    name: input.name, language: "en", category: "UTILITY", body: input.body, samples: input.samples,
  });
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, slug: String(result.data?.slug ?? ""), status: String(result.data?.status ?? "") };
}

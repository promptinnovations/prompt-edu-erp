import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdminContext } from "../../../../../services/request-context";
import { listInstitutions, getInstitutionWhatsAppConfig, getInstitutionOmnioConfig } from "../../../../../services/super-admin/super-admin-service";
import { listInstitutionModuleStatus } from "../../../../../services/modules/module-service";
import ModuleToggleForm from "./ModuleToggleForm";
import WhatsAppConfigForm from "./WhatsAppConfigForm";
import OmnioConfigForm from "./OmnioConfigForm";
import BoardConfigForm from "./BoardConfigForm";
import { openInstitutionAction } from "./actions";

export default async function InstitutionDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireSuperAdminContext();

  const [institutions, modules, whatsappConfig, omnioConfig] = await Promise.all([
    listInstitutions(ctx.session.authUserId),
    listInstitutionModuleStatus(ctx.session.authUserId, id),
    getInstitutionWhatsAppConfig(ctx.session.authUserId, id),
    getInstitutionOmnioConfig(ctx.session.authUserId, id),
  ]);
  const institution = institutions.find((i) => i.id === id);
  if (!institution) notFound();

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <Link href="/super-admin" className="text-xs text-zinc-500 hover:text-zinc-600">
            ← All institutions
          </Link>
          <h1 className="mt-1 text-2xl font-semibold text-[var(--heading)]">{institution.name}</h1>
          <p className="text-sm text-zinc-500">
            {institution.code} · {institution.type} · status: {institution.status}
          </p>
        </div>
        <form action={openInstitutionAction}>
          <input type="hidden" name="institutionId" value={id} />
          <button
            type="submit"
            className="rounded-full bg-zinc-900 px-3 py-1.5 text-sm text-white hover:bg-zinc-800"
          >
            Open this institution&apos;s console
          </button>
        </form>
      </div>
      <p className="-mt-4 text-xs text-zinc-500">
        Opens the exact admin app any real user of this institution sees — every enabled module, fully functional
        (create, edit, approve, everything), so you can try it out or fix something. A banner while you&apos;re in
        there lets you exit back here at any time.
      </p>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">Modules</h2>
        <p className="mb-4 text-xs text-zinc-500">
          Core modules (Academic Structure, Student Management) are always on — every institution needs them to
          function. Everything else can be turned on or off here; a disabled module disappears from that
          institution&apos;s navigation and its pages become unreachable.
        </p>
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-[0.08em] text-zinc-500">
            <tr>
              <th className="py-1.5">Module</th>
              <th className="py-1.5">Category</th>
              <th className="py-1.5">Status</th>
              <th className="py-1.5"></th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {modules.map((m) => (
              <tr key={m.code}>
                <td className="py-2">
                  <div className="font-medium text-zinc-900">{m.name}</div>
                  {m.description ? <div className="text-xs text-zinc-500">{m.description}</div> : null}
                </td>
                <td className="py-2 text-zinc-500">{m.category ?? "—"}</td>
                <td className="py-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs ${
                      m.isEnabled ? "bg-green-100 text-green-700" : "bg-zinc-100 text-zinc-500"
                    }`}
                  >
                    {m.isEnabled ? "Enabled" : "Disabled"}
                  </span>
                  {m.isCore ? <span className="ml-1 text-xs text-zinc-500">(core)</span> : null}
                </td>
                <td className="py-2 text-right">
                  {m.isCore ? null : (
                    <ModuleToggleForm institutionId={id} moduleCode={m.code} isEnabled={m.isEnabled} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </section>

      {institution.type === "madrasa" || institution.type === "school" ? (
        <section className="rounded-card border bg-white p-5">
          <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">
            {institution.type === "school" ? "Board / curriculum" : "Educational board"}
          </h2>
          <p className="mb-4 text-xs text-zinc-500">
            Current: {institution.board ? institution.board.replace(/_/g, " ").toUpperCase() : "not set"}.
          </p>
          <BoardConfigForm institutionId={id} institutionType={institution.type} board={institution.board} />
        </section>
      ) : null}

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">WhatsApp (OmnioSuite)</h2>
        <p className="mb-4 text-xs text-zinc-500">
          Attendance absent / late alerts to parents, sent through this institution&apos;s own OmnioSuite account
          (Meta&apos;s official WhatsApp platform). Create a secret API key in OmnioSuite under Dashboard → Developer →
          API Keys. When a key is saved here it is used instead of GREEN-API below.
        </p>
        <OmnioConfigForm institutionId={id} {...omnioConfig} />
      </section>

      <section className="rounded-card border bg-white p-5">
        <h2 className="mb-1 text-sm font-semibold text-[var(--heading)]">WhatsApp (GREEN-API)</h2>
        <p className="mb-4 text-xs text-zinc-500">
          Each institution sends attendance alerts from its own WhatsApp number — enter the ID Instance and API
          Token Instance from this institution&apos;s own GREEN-API console. Leave both blank to disable WhatsApp
          sending for this institution (alerts still log to the console/notifications table as skipped).
        </p>
        <WhatsAppConfigForm
          institutionId={id}
          idInstance={whatsappConfig.idInstance}
          apiTokenInstance={whatsappConfig.apiTokenInstance}
        />
      </section>
    </div>
  );
}

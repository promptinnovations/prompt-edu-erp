-- =============================================================================
-- PROMPT EDU ERP - Migration 0082: WhatsApp absent / late alerts.
--
-- 1. Two message templates per institution (Absence, Late coming). Empty means
--    "use the built-in wording", so every existing institution keeps working
--    without anyone filling these in.
-- 2. A small log of every alert sent (or opened for a one-tap manual send), so
--    the teacher sees "already sent" and a parent is not messaged twice for the
--    same day after an Edit.
-- 3. OmnioSuite settings per institution (see the column comments below).
--
-- Additive only: new nullable columns and one new table. No existing row
-- is changed.
-- =============================================================================

alter table institutions
  add column if not exists attendance_absent_template text,
  add column if not exists attendance_late_template   text,
  -- OmnioSuite (Meta's official WhatsApp platform), set in Super Admin:
  -- the secret API key, which connected number to send from (empty = the
  -- account's default), and the slugs of the two approved templates.
  add column if not exists whatsapp_omnio_api_key           text,
  add column if not exists whatsapp_omnio_from              text,
  add column if not exists whatsapp_omnio_absent_template   text,
  add column if not exists whatsapp_omnio_late_template     text;

create table if not exists attendance_alert_log (
  id              uuid primary key default gen_random_uuid(),
  institution_id  uuid not null references institutions(id) on delete cascade,
  student_id      uuid not null references students(id) on delete cascade,
  date            date not null,
  kind            text not null check (kind in ('absent', 'late')),
  phone           text,
  status          text not null check (status in ('sent', 'failed', 'manual')),
  error           text,
  sent_by         uuid references users(id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists idx_attendance_alert_log_day
  on attendance_alert_log (institution_id, date, student_id);

alter table attendance_alert_log enable row level security;
create policy tenant_isolation_select on attendance_alert_log for select
  using (institution_id = nullif(current_setting('app.current_institution_id', true), '')::uuid
         or current_setting('app.is_super_admin', true) = 'true');
create policy tenant_isolation_insert on attendance_alert_log for insert
  with check (institution_id = nullif(current_setting('app.current_institution_id', true), '')::uuid
              or current_setting('app.is_super_admin', true) = 'true');
create policy tenant_isolation_update on attendance_alert_log for update
  using (institution_id = nullif(current_setting('app.current_institution_id', true), '')::uuid
         or current_setting('app.is_super_admin', true) = 'true')
  with check (institution_id = nullif(current_setting('app.current_institution_id', true), '')::uuid
              or current_setting('app.is_super_admin', true) = 'true');
create policy tenant_isolation_delete on attendance_alert_log for delete
  using (institution_id = nullif(current_setting('app.current_institution_id', true), '')::uuid
         or current_setting('app.is_super_admin', true) = 'true');

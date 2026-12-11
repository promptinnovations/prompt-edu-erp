-- Present / Absent / Medical / Exempted on a mark (KEMHS-style status).
--
-- Additive and nullable: nothing existing changes. is_absent stays the single
-- flag every total, result and report already reads (Absent, Medical and
-- Exempted are all "not counted", exactly like Absent today); absence_kind only
-- records WHICH kind it was. A NULL kind on an absent row means plain Absent.
alter table marks
  add column if not exists absence_kind text
  check (absence_kind is null or absence_kind in ('absent', 'medical', 'exempted'));

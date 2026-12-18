-- Prompt EDU ERP - Migration 0081: a second group in one timetable slot.
--
-- Some periods are shared by two teachers at once - e.g. the boys go to the IT
-- lab while the girls have PE, then the groups swap. A slot used to hold one
-- subject and one teacher. This adds an optional second subject + teacher to the
-- same slot. Additive only: every existing row keeps its meaning (both new
-- columns stay empty), no data is changed.
alter table timetable_periods
  add column if not exists alt_subject_id uuid references subjects(id) on delete set null,
  add column if not exists alt_teacher_staff_id uuid references staff(id) on delete set null;

create index if not exists idx_timetable_periods_alt_teacher_slot
  on timetable_periods (institution_id, alt_teacher_staff_id, day_of_week, period_no)
  where alt_teacher_staff_id is not null;

-- Prompt EDU ERP - Migration 0079: total / pass marks per subject AND grade.
--
-- Until now an exam subject had ONE max/pass value for every grade it was set
-- for (exam_subjects.max_marks / pass_marks), so English could not be 40 for
-- Grade 1 and 80 for Grade 10 in the same exam. These two nullable columns
-- hold an optional per-grade value. NULL (every existing row) means "use the
-- exam subject's own value", so all existing exams, marks and results are
-- unchanged. Additive and idempotent.
alter table exam_subject_classes add column if not exists max_marks numeric(6,2) check (max_marks is null or max_marks > 0);
alter table exam_subject_classes add column if not exists pass_marks numeric(6,2) check (pass_marks is null or pass_marks >= 0);

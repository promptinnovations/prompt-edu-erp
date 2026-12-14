-- Prompt EDU ERP - Migration 0080: analytics view honours per-grade pass marks.
--
-- mv_exam_subject_stats counted a student as passing when marks >= the exam
-- subject's pass_marks. Since migration 0079 a grade can have its own pass
-- marks, so the pass count now uses the grade's value (falling back to the
-- subject's, which is what every existing exam has). The view is derived data
-- only - it is rebuilt from marks and holds nothing of its own. Same shape,
-- indexes and refresh function as migration 0066.
drop materialized view if exists mv_exam_subject_stats;

create materialized view mv_exam_subject_stats as
select
  es.institution_id,
  es.examination_id,
  es.subject_id,
  ec.class_id,
  ec.section_id,
  ec.id as exam_class_id,
  count(m.id) filter (where m.marks_obtained is not null and not m.is_absent) as marked_count,
  avg(m.marks_obtained) filter (where m.marks_obtained is not null and not m.is_absent) as avg_marks,
  count(m.id) filter (where m.marks_obtained is not null and not m.is_absent
                        and m.marks_obtained >= coalesce(
                              (select esx.pass_marks from exam_subject_classes esx
                                where esx.exam_subject_id = es.id and esx.class_id = ec.class_id),
                              es.pass_marks)) as pass_count,
  stddev_pop(m.marks_obtained) filter (where m.marks_obtained is not null and not m.is_absent) as spread
from exam_subjects es
join examinations e on e.id = es.examination_id
join exam_classes ec on ec.examination_id = es.examination_id
left join marks m
  on m.exam_subject_id = es.id
 and exists (
       select 1 from student_enrollments se
        where se.student_id = m.student_id
          and se.academic_year_id = e.academic_year_id
          and se.class_id = ec.class_id
          and (ec.section_id is null or se.section_id = ec.section_id)
     )
group by es.institution_id, es.examination_id, es.subject_id, ec.class_id, ec.section_id, ec.id, es.id, es.pass_marks;

create unique index ux_mv_exam_subject_stats on mv_exam_subject_stats(examination_id, subject_id, exam_class_id);
create index idx_mv_exam_subject_stats_institution on mv_exam_subject_stats(institution_id, examination_id);

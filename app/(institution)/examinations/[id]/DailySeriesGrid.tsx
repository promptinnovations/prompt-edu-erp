import type { DailySeriesColumn, DailySeriesStudent } from "../../../../modules/examination/service";

function fmt(n: number) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** Roll / Name / SERIES 1..N / TOTAL grid, like the school's paper register.
 *  Series numbers count from the class's first daily assessment; AB = absent;
 *  an empty cell = no mark entered yet. Totals leave out absent sessions. */
export default function DailySeriesGrid({
  title, columns, students,
}: { title: string; columns: DailySeriesColumn[]; students: DailySeriesStudent[] }) {
  if (columns.length === 0) {
    return <p className="text-sm text-zinc-500">No assessments for this class in this month yet.</p>;
  }
  const cell = "border border-zinc-400 px-1.5 py-1 text-center";
  return (
    <div className="overflow-x-auto">
      <table className="border-collapse text-sm">
        <thead>
          <tr>
            <th colSpan={columns.length + 3} className={`${cell} bg-white font-bold uppercase`}>{title}</th>
          </tr>
          <tr className="bg-white align-bottom">
            <th className={`${cell} font-bold uppercase`}>Roll no.</th>
            <th className={`${cell} min-w-[12rem] text-left font-bold uppercase`}>Name</th>
            {columns.map((c) => (
              <th key={c.id} className={`${cell} h-28 w-8 p-0 font-bold uppercase`} title={`${c.subject_name} · ${c.assessment_date} · max ${fmt(Number(c.max_marks))}`}>
                <span className="inline-block whitespace-nowrap" style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}>
                  Series {c.series_no}
                </span>
              </th>
            ))}
            <th className={`${cell} bg-zinc-200 font-bold uppercase`}>
              <span className="inline-block whitespace-nowrap" style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}>Total</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {students.map((s, i) => (
            <tr key={s.student_id}>
              <td className={cell}>{s.roll_number ?? i + 1}</td>
              <td className={`${cell} text-left font-medium`}>{s.student_name}</td>
              {columns.map((c) => {
                const v = s.cells[c.id];
                return <td key={c.id} className={cell}>{v === undefined ? "" : v === "AB" ? "AB" : fmt(v)}</td>;
              })}
              <td className={`${cell} bg-zinc-200 font-bold`}>{fmt(s.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-zinc-500">Hover a series heading to see its subject, date and maximum mark.</p>
    </div>
  );
}

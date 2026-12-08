import { isoDate, semesterFor } from './student-chart.mjs';

const subjects = [
  { subject: 'Data Structures', weekdays: [1, 2, 4], missed: [12, 23, 30, 37] },
  { subject: 'Digital Logic', weekdays: [2, 4, 5], missed: [10, 18, 29, 36, 41, 44] },
  { subject: 'Engineering Mathematics', weekdays: [1, 3, 5], missed: [9, 12, 19, 23, 27, 29, 35, 38, 42] },
  { subject: 'Programming Lab', weekdays: [1, 3], missed: [8, 12, 18, 22, 25] },
];

export function sampleAttendance(today, cutoff) {
  const current = semesterFor(today);
  const previous = semesterFor(current.start - 1);
  const history = [];
  const holidays = [];
  for (const term of [current, previous]) {
    const end = Math.min(today, term.end);
    const holiday = Math.max(term.start, end - 4);
    holidays.push(isoDate(holiday));
    for (const [index, course] of subjects.entries()) {
      let held = 0;
      for (let day = Math.max(term.start, end - 109); day <= end; day++) {
        if (day === holiday) continue;
        const date = isoDate(day);
        if (!course.weekdays.includes(new Date(date).getUTCDay())) continue;
        held++;
        const status = course.missed.includes(held) ? 'absent' : held === 16 && index === 1 ? 'excused' : 'present';
        history.push({ date, subject: course.subject, status, sessionId: history.length + 1,
          period: index + 1, publishedAt: `${date}T12:00:00.000Z` });
      }
    }
  }
  history.push({ date: isoDate(today), subject: 'Digital Logic', status: 'pending', sessionId: history.length + 1,
    period: 5, publishedAt: null });
  history.sort((first, second) => second.date.localeCompare(first.date) || first.period - second.period);
  return { history, assignedSubjects: subjects.map(course => course.subject), cutoff, holidays };
}

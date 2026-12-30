import test from 'node:test';
import assert from 'node:assert/strict';
import { attendanceRequirement, attendanceSemesters, attendanceStanding, attendanceTimeline, dayNumber, isoDate, semesterFor } from '../public/student-chart.mjs';
import { sampleAttendance } from '../public/student-demo.mjs';

test('the trend groups the same subject and date and counts only effective present and absent marks through today', () => {
  const history = [
    { subject: 'Algorithms', date: '2026-01-07', status: 'absent' },
    { subject: 'Algorithms', date: '2026-01-06', status: 'present', publishedAt: '2026-01-06T20:00:00.000Z' },
    { subject: 'Algorithms', date: '2026-01-05', status: 'excused', publishedAt: '2026-01-06T22:00:00.000Z' },
    { subject: 'Algorithms', date: '2026-01-04', status: 'pending' },
    { subject: 'Algorithms', date: '2026-01-03', status: 'absent' },
    { subject: 'algorithms', date: '2026-01-03', status: 'present' },
    { subject: 'Algorithms', date: '2026-01-02', status: 'present' },
  ];
  const today = dayNumber('2026-01-06');
  const trend = attendanceTimeline(history, ['Algorithms', 'Lab'], today);
  assert.deepEqual(trend.overall, { attended: 3, held: 4 });
  assert.deepEqual(trend.subjects[0].points, [
    { date: dayNumber('2026-01-02'), percent: 100 },
    { date: dayNumber('2026-01-03'), percent: 200 / 3 },
    { date: today, percent: 75 },
  ]);
  assert.equal(trend.subjects[1].subject, 'Lab');
  assert.equal(trend.subjects[0].missedDates.get(dayNumber('2026-01-03')), 1);
  assert.equal(trend.subjects[0].publishedAt, Date.parse('2026-01-06T22:00:00.000Z'));
  assert.deepEqual(trend.subjects[1].points, []);
  assert.equal(trend.dates.get(dayNumber('2026-01-05'))[0].status, 'excused');
  assert.equal(trend.dates.get(dayNumber('2026-01-04'))[0].status, 'pending');
  assert.equal(trend.dates.has(dayNumber('2026-01-07')), false);
});

test('a lower college cutoff still warns about falling below the minimum', () => {
  const result = attendanceRequirement({ attended: 3, held: 4 }, 60);
  assert.equal(result.priority, 1);
  assert.match(result.guidance, /below 75%/);
});

test('student standing distinguishes the minimum from the college requirement', () => {
  const standing = attended => attendanceRequirement({ attended, held: 100 }, 85);
  assert.equal(standing(74).label, 'Below minimum');
  assert.equal(standing(74).guidance, 'Attend the next 4 classes to reach 75%.');
  assert.equal(standing(75).label, 'Below college requirement');
  assert.equal(standing(75).guidance, 'Attend the next 67 classes to reach 85%.');
  assert.equal(standing(85).label, 'Meets college requirement');
  assert.equal(standing(85).guidance, 'One more missed class would put you below 85%.');
  assert.equal(standing(86).label, 'Meets college requirement');
  assert.equal(standing(86).guidance, 'You can miss 1 class and stay at or above 85%.');
});

test('recovery and miss allowance handle exact boundaries, rounding, zero and impossible cutoffs', () => {
  assert.deepEqual(attendanceStanding({ attended: 27, held: 32 }, 85), { below: true, needed: 2, atRisk: false, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 16, held: 19 }, 85), { below: true, needed: 1, atRisk: false, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 17, held: 20 }, 85), { below: false, needed: 0, atRisk: true, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 17, held: 19 }, 85), { below: false, needed: 0, atRisk: false, canMiss: 1 });
  assert.deepEqual(attendanceStanding({ attended: 90, held: 100 }, 75), { below: false, needed: 0, atRisk: false, canMiss: 20 });
  assert.deepEqual(attendanceStanding({ attended: 20, held: 20 }, 100), { below: false, needed: 0, atRisk: true, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 19, held: 20 }, 100), { below: true, needed: Infinity, atRisk: false, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 0, held: 0 }, 85), { below: false, needed: 0, atRisk: false, canMiss: 0 });
  assert.deepEqual(attendanceStanding({ attended: 10, held: 10 }, 0), { below: false, needed: 0, atRisk: false, canMiss: Infinity });
  assert.equal(attendanceRequirement({ attended: 90, held: 100 }, 60).guidance, 'You can miss 20 classes and stay at or above 75%.');
  assert.equal(attendanceRequirement({ attended: 0, held: 0 }, 85).guidance, '');
});

test('semester choices include the current semester and recorded earlier semesters only', () => {
  const today = dayNumber('2026-07-01');
  const term = semesterFor(today);
  assert.equal(isoDate(term.start), '2026-07-01');
  assert.equal(isoDate(term.end), '2026-12-31');
  const selected = attendanceSemesters([
    { date: '2026-06-30' }, { date: '2026-05-02' }, { date: '2025-12-31' }, { date: '2027-01-01' },
  ], term);
  assert.deepEqual(selected.map(item => item.label), ['Jul–Dec 2026', 'Jan–Jun 2026', 'Jul–Dec 2025']);
  const demo = sampleAttendance(today, 85);
  assert.equal(demo.assignedSubjects.length, 4);
  assert.ok(demo.history.some(item => item.date < '2026-07-01' && item.status === 'absent'));
  assert.ok(demo.history.every(item => item.date <= '2026-07-01'));
});

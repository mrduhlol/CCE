import assert from 'node:assert/strict';
import test from 'node:test';
import { attendanceCalendar, attendanceComparison, attendanceReport, studentInbox } from '../public/student-tools.mjs';
import { dayNumber } from '../public/student-chart.mjs';

test('inbox reports published threshold crossings once and keeps historical alerts after an excuse', () => {
  const at = index => `2026-09-${String(index).padStart(2, '0')}T12:00:00.000Z`;
  const mark = (sessionId, status, version = 2, publishedAt = at(sessionId)) => ({
    sessionId, date: `2026-09-0${sessionId}`, period: 1, subject: 'Maths', status,
    action: 'publish', version, publishedAt,
  });
  const revisions = [mark(1, 'present'), mark(2, 'present'), mark(3, 'absent'), mark(3, 'absent', 3, at(4))];
  const messages = studentInbox({ revisions, today: dayNumber('2026-09-05'), cutoff: 85,
    excuses: [{ firstDate: '2026-09-03', lastDate: '2026-09-03', reason: 'Approved', createdAt: at(5) }],
    requests: [{ sessionId: 3, subject: 'Maths', state: 'declined', decisionReason: 'Reviewed', decidedAt: at(4) }],
  });
  assert.deepEqual(messages.map(item => item.title), ['Excused absence recorded', 'Correction declined', 'Attendance alert']);
  assert.match(messages[2].detail, /66\.67%.*85%.*75%/);
  assert.equal(messages[2].record.sessionId, 3);
});

test('month comparison measures counted marks in each month independently', () => {
  const records = [
    { subject: 'Maths', date: '2026-08-01', status: 'present' },
    { subject: 'Maths', date: '2026-08-02', status: 'excused' },
    { subject: 'MATHS', date: '2026-09-01', status: 'absent' },
    { subject: 'Maths', date: '2026-09-02', status: 'pending' },
  ];
  assert.deepEqual(attendanceComparison(records, ['Maths'], '2026-08', '2026-09'), [
    { subject: 'Maths', first: { attended: 1, held: 1 }, second: { attended: 0, held: 1 } },
  ]);
});

test('student downloads handle untrusted spreadsheet labels and calendar text', () => {
  const stamp = '2026-09-05T00:00:00.000Z';
  const count = { attended: 1, held: 2 };
  const csv = attendanceReport({ generatedAt: stamp, semester: { label: 'Jul–Dec 2026' },
    timeline: { overall: count, subjects: [{ subject: '=1+1', ...count }] } });
  assert.match(csv, /"'=1\+1","1","2","50%"/);
  const ics = attendanceCalendar([
    { sessionId: 3, subject: 'Maths, Lab; ' + 'Á'.repeat(50), date: '2026-09-05', period: 2 },
  ], ['2026-09-06', '2026-09-06'], stamp, 'cce-1');
  assert.ok(ics.includes('UID:cce-1-class-3@cce-attendance'));
  assert.ok(ics.includes('SUMMARY:Maths\\, Lab\\; '));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20260906'));
  assert.equal(ics.match(/SUMMARY:College holiday/g).length, 1);
  assert.ok(ics.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
});

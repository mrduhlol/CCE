import { attendanceTimeline, dayNumber, isoDate, minimumAttendance, percentage, semesterFor, statuses, subjectKey } from './student-chart.mjs';

const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayMs = 86_400_000;
const counter = () => ({ attended: 0, held: 0 });

function countMark(count, status, change = 1) {
  if (status === 'present') count.attended += change;
  if (status === 'present' || status === 'absent') count.held += change;
}

const percent = count => count.held ? percentage(100 * count.attended / count.held) : '—';
const ratio = count => count.held ? 100 * count.attended / count.held : null;
const attendanceLabel = { ...statuses, cancelled: 'Cancelled' };
const covers = (range, date) => range.firstDate <= date && date <= range.lastDate;
const recordOrder = (first, second) => second.date.localeCompare(first.date) ||
  String(first.period).localeCompare(String(second.period), undefined, { numeric: true });

export function studentInbox({ revisions, excuses, requests, cutoff, today }) {
  const activeExcuses = excuses.filter(item => !item.createdAt);
  const events = [...revisions.map(mark => ({ at: mark.publishedAt, mark })),
    ...excuses.filter(item => item.createdAt).map(excuse => ({ at: excuse.createdAt, excuse }))]
    .sort((first, second) => first.at.localeCompare(second.at));
  const sessions = new Map();
  const semesters = new Map();
  const messages = [];
  const thresholds = cutoff === minimumAttendance ? [[cutoff, 'college requirement and minimum']] :
    [[cutoff, 'college requirement'], [minimumAttendance, 'minimum']];

  function changeMark(mark, effective, alert = false) {
    const previous = sessions.get(mark.sessionId)?.effective;
    if (previous === effective) return;
    const start = semesterFor(dayNumber(mark.date)).start;
    if (!semesters.has(start)) semesters.set(start, { overall: counter(), subjects: new Map() });
    const { overall, subjects } = semesters.get(start);
    const key = subjectKey(mark.subject);
    if (!subjects.has(key)) subjects.set(key, counter());
    const course = subjects.get(key);
    const changed = [];
    for (const [scope, count] of [[mark.subject, course], ['Overall attendance', overall]]) {
      const before = ratio(count);
      countMark(count, previous, -1);
      countMark(count, effective);
      const after = ratio(count);
      if (!alert || before === null || after === null) continue;
      const crossed = thresholds.filter(([value]) => before >= value && after < value);
      if (crossed.length) changed.push(`${scope} fell to ${percentage(after)}, below the ${crossed
        .map(([value, label]) => `${value}% ${label}`).join(' and ')}.`);
    }
    sessions.set(mark.sessionId, { mark, effective });
    if (changed.length) messages.push({ at: mark.publishedAt, title: 'Attendance alert', detail: changed.join(' '), record: mark });
  }

  for (const { mark, excuse } of events) {
    if (excuse) {
      activeExcuses.push(excuse);
      for (const session of sessions.values()) {
        if (session.effective === 'absent' && covers(excuse, session.mark.date)) changeMark(session.mark, 'excused');
      }
    } else if (dayNumber(mark.date) <= today) {
      const effective = mark.status === 'absent' && activeExcuses.some(range => covers(range, mark.date)) ? 'excused' : mark.status;
      changeMark(mark, effective, mark.action === 'publish');
    }
  }
  for (const request of requests) {
    if (!request.decidedAt) continue;
    messages.push({ at: request.decidedAt, title: `Correction ${request.state}`, detail: request.decisionReason, record: request });
  }
  for (const excuse of excuses) {
    messages.push({ at: excuse.createdAt, title: 'Excused absence recorded',
      detail: `${excuse.firstDate} to ${excuse.lastDate}. ${excuse.reason}` });
  }
  return messages.sort((first, second) => (second.at ?? '').localeCompare(first.at ?? ''));
}

export function attendanceComparison(records, subjects, earlier, later) {
  const counts = new Map(subjects.map(subject => [subjectKey(subject), { subject, first: counter(), second: counter() }]));
  for (const record of records) {
    const entry = counts.get(subjectKey(record.subject));
    if (!entry) continue;
    if (record.date.startsWith(earlier)) countMark(entry.first, record.status);
    if (record.date.startsWith(later)) countMark(entry.second, record.status);
  }
  return [...counts.values()];
}

function csvCell(input) {
  const value = String(input);
  const safe = /^[\s]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function attendanceReport({ timeline, semester, generatedAt }) {
  const header = ['Semester', 'Generated at', 'Subject', 'Attended', 'Counted classes', 'Attendance'];
  const row = (subject, count) => [semester.label, generatedAt, subject, count.attended, count.held, percent(count)];
  return [header, row('Overall', timeline.overall), ...timeline.subjects.map(subject => row(subject.subject, subject))]
    .map(items => items.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function calendarText(value) {
  return String(value).replaceAll('\\', '\\\\').replace(/\r\n|\r|\n/g, '\\n').replaceAll(';', '\\;').replaceAll(',', '\\,');
}

function foldCalendarLine(line) {
  const encoder = new TextEncoder();
  let length = 0;
  let folded = '';
  for (const character of line) {
    const bytes = encoder.encode(character).length;
    if (length + bytes > 75) {
      folded += '\r\n ';
      length = 1;
    }
    folded += character;
    length += bytes;
  }
  return folded;
}

export function attendanceCalendar(records, holidays, stamp, calendarId = 'student') {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CCE Attendance//Student calendar//EN', 'CALSCALE:GREGORIAN'];
  const dtstamp = stamp.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  function addEvent(id, date, label) {
    lines.push('BEGIN:VEVENT', `UID:${calendarId}-${id}@cce-attendance`, `DTSTAMP:${dtstamp}`,
      `DTSTART;VALUE=DATE:${date.replaceAll('-', '')}`, `SUMMARY:${calendarText(label)}`, 'END:VEVENT');
  }
  for (const record of records) {
    addEvent(`class-${record.sessionId}`, record.date, `${record.subject} · Period ${record.period}`);
  }
  for (const date of new Set(holidays)) addEvent(`holiday-${date}`, date, 'College holiday');
  return [...lines, 'END:VCALENDAR'].map(foldCalendarLine).join('\r\n') + '\r\n';
}

function download(filename, type, content) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function weeklyRecap(h, history, subjects, semester, through) {
  const weekStart = through - (new Date(through * dayMs).getUTCDay() + 6) % 7;
  const start = Math.max(semester.start, weekStart);
  const recent = history.filter(item => dayNumber(item.date) >= start && dayNumber(item.date) <= through);
  const previous = attendanceTimeline(history, subjects, start - 1);
  const current = attendanceTimeline(history, subjects, through);
  const earlier = new Map(previous.subjects.map(subject => [subject.key, ratio(subject)]));
  let largest;
  for (const subject of current.subjects) {
    const before = earlier.get(subject.key);
    const after = ratio(subject);
    if (before == null || after === null) continue;
    const change = after - before;
    if (!largest || Math.abs(change) > Math.abs(largest.change)) largest = { subject: subject.subject, change };
  }
  const attended = recent.filter(item => item.status === 'present').length;
  const missed = recent.filter(item => item.status === 'absent').length;
  return h('section', { className: 'student-weekly-recap', 'aria-labelledby': 'student-weekly-heading' },
    h('div', {}, h('h2', { id: 'student-weekly-heading' }, 'Weekly recap'),
      h('p', { className: 'muted' }, start === through ? dateLabel.format(start * dayMs) : dateLabel.formatRange(start * dayMs, through * dayMs))),
    h('div', {}, h('p', {}, `${attended} attended · ${missed} missed`),
      h('p', { className: 'muted' }, largest && Math.abs(largest.change) >= .005 ?
        `${largest.subject} ${largest.change > 0 ? 'rose' : 'fell'} ${Number(Math.abs(largest.change).toFixed(2))} percentage points.` :
        'No change to compare with the previous week.')));
}

export function studentInboxPanel({ h, api, notify, openRecord }) {
  const unread = h('span', { className: 'badge', hidden: true });
  const messages = h('ul', { className: 'student-tool-list' });
  let readThrough;
  let latest;
  let entries = [];
  const mark = h('button', { type: 'button', disabled: true, onclick: async () => {
    if (!latest) return;
    mark.disabled = true;
    try {
      const saved = await api('/api/student/inbox', { method: 'PUT', body: { through: latest } });
      readThrough = saved.readThrough;
    } catch (error) {
      notify(error.message, 'error');
    }
    draw();
  } }, 'Mark all read');
  const panel = h('details', { className: 'student-tool student-inbox', id: 'student-inbox' },
    h('summary', {}, 'Inbox', unread), h('div', { className: 'student-tool-body' },
      h('div', { className: 'student-tool-heading' }, h('p', { className: 'muted' }, 'Attendance alerts and decisions'), mark), messages));

  function draw() {
    const isUnread = item => item.at && (!readThrough || item.at > readThrough);
    const count = entries.filter(isUnread).length;
    unread.textContent = `${count} unread`;
    unread.hidden = !count;
    mark.disabled = !count;
    messages.replaceChildren(...(entries.length ? entries.map(item => h('li', { 'data-unread': String(Boolean(isUnread(item))) },
      h('div', { className: 'student-tool-heading' }, h('strong', {}, item.title),
        item.at && h('time', { datetime: item.at, className: 'muted' }, dateLabel.format(Date.parse(item.at)))),
      item.detail && h('p', {}, item.detail),
      item.record && h('button', { type: 'button', onclick: () => openRecord(item.record) },
        `Open ${item.record.subject} · ${item.record.date} · Period ${item.record.period}`))) :
      [h('li', { className: 'muted' }, 'No attendance messages yet.')]));
  }

  return { panel, update(tools, requests, cutoff, today) {
    entries = studentInbox({ ...tools, requests, cutoff, today });
    readThrough = tools.readThrough && (!readThrough || tools.readThrough > readThrough) ? tools.readThrough : readThrough;
    latest = entries[0]?.at;
    draw();
  } };
}

function monthComparison({ h, history, subjects, semester, through }) {
  const months = Array.from({ length: 6 }, (_, index) => isoDate(semester.start).slice(0, 4) + '-' +
    String(Number(isoDate(semester.start).slice(5, 7)) + index).padStart(2, '0'))
    .filter(month => month <= isoDate(through).slice(0, 7));
  const picker = initial => h('select', { value: initial, onchange: render }, months.map(month =>
    h('option', { value: month }, monthLabel.format(Date.parse(month + '-01')))));
  const earlier = picker(months.at(-2) ?? months[0]);
  const later = picker(months.at(-1));
  const result = h('div', { className: 'student-tool-table' });
  function render() {
    const headings = ['Subject', earlier.selectedOptions[0].textContent, later.selectedOptions[0].textContent, 'Change'];
    const rows = attendanceComparison(history, subjects, earlier.value, later.value);
    result.replaceChildren(rows.length ? h('table', {},
      h('thead', {}, h('tr', {}, headings.map(label => h('th', { scope: 'col' }, label)))),
      h('tbody', {}, rows.map(({ subject, first, second }) => {
        const change = first.held && second.held ? Number((ratio(second) - ratio(first)).toFixed(2)) : null;
        return h('tr', {}, h('th', { scope: 'row' }, subject), h('td', {}, percent(first)), h('td', {}, percent(second)),
          h('td', {}, change === null ? '—' : `${change > 0 ? '+' : ''}${change} pp`));
      }))) : h('p', { className: 'muted' }, 'No subjects to compare.'));
  }
  render();
  return [h('div', { className: 'student-tool-filters' }, h('label', {}, 'Month A', earlier), h('label', {}, 'Month B', later)), result];
}

function goalEditor({ h, api, notify, tools, timeline, subjects, readOnly }) {
  if (!subjects.length) return h('p', { className: 'muted' }, 'No subjects available in this semester.');
  const saved = new Map(tools.goals.map(goal => [goal.subjectKey, goal.target]));
  const picker = h('select', { onchange: show }, subjects.map(subject => h('option', { value: subject }, subject)));
  const input = h('input', { type: 'number', min: 1, max: 100, step: 1, required: true, disabled: readOnly, placeholder: '90' });
  const progress = h('p', { className: 'muted', role: 'status' });
  const submit = h('button', { type: 'submit', disabled: readOnly }, 'Save goal');
  const remove = h('button', { type: 'button', onclick: () => save(null) }, 'Remove goal');
  let saving = false;
  function show() {
    const key = subjectKey(picker.value);
    const goal = saved.get(key);
    const count = timeline.subjects.find(subject => subject.key === key);
    input.value = goal ?? '';
    remove.disabled = saving || readOnly || goal === undefined;
    const actual = count ? ratio(count) : null;
    progress.textContent = actual === null ? 'No counted classes yet.' : `Current attendance ${percentage(actual)}.`;
    if (goal !== undefined) progress.textContent += actual !== null && actual >= goal ? ` Goal of ${goal}% reached.` : ` Goal ${goal}%.`;
  }
  async function save(target) {
    if (saving || readOnly) return;
    saving = true;
    picker.disabled = true;
    submit.disabled = true;
    remove.disabled = true;
    try {
      const stored = await api('/api/student/goal', { method: 'PUT', body: { subject: picker.value, target } });
      const index = tools.goals.findIndex(goal => goal.subjectKey === stored.subjectKey);
      if (index !== -1) tools.goals.splice(index, 1);
      if (stored.target !== null) {
        saved.set(stored.subjectKey, stored.target);
        tools.goals.push(stored);
      } else {
        saved.delete(stored.subjectKey);
      }
      notify(stored.target === null ? 'Attendance goal removed.' : 'Attendance goal saved.');
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      saving = false;
      picker.disabled = false;
      submit.disabled = false;
      show();
    }
  }
  show();
  return [h('form', { onsubmit: event => { event.preventDefault(); save(input.valueAsNumber); } },
    h('div', { className: 'student-tool-filters' }, h('label', {}, 'Subject', picker), h('label', {}, 'Goal (%)', input)),
    h('div', { className: 'student-tool-actions' }, submit, !readOnly && remove)), progress];
}

export function studentSemesterTools({ h, api, notify, data, tools, timeline, history, semester, through, readOnly, calendarId }) {
  const subjects = [...new Map([...timeline.subjects.map(item => item.subject), ...history.map(item => item.subject)]
    .map(subject => [subjectKey(subject), subject])).values()].sort((first, second) => first.localeCompare(second));
  const records = history.filter(item => dayNumber(item.date) <= through);
  const contacts = tools.contacts.filter(item => subjects.some(subject => subjectKey(subject) === subjectKey(item.subject)));
  const section = (title, ...content) => h('details', { className: 'student-tool' },
    h('summary', {}, title), h('div', { className: 'student-tool-body' }, content));
  return h('div', { className: 'student-tools-grid' },
    section('Month comparison', monthComparison({ h, history: records, subjects, semester, through })),
    section('Personal attendance goals', goalEditor({ h, api, notify, tools, timeline, subjects, readOnly })),
    section('Downloads',
      h('button', { type: 'button', onclick: () => download('attendance-report.csv', 'text/csv;charset=utf-8',
        attendanceReport({ timeline, semester, generatedAt: new Date().toISOString() })) }, 'Download attendance report'),
      h('button', { type: 'button', onclick: () => download('attendance-calendar.ics', 'text/calendar;charset=utf-8',
        attendanceCalendar(history, (data.holidays ?? []).filter(date => {
          const day = dayNumber(date);
          return day >= semester.start && day <= semester.end;
        }), new Date().toISOString(), calendarId)) }, 'Download calendar'),
      h('p', { className: 'muted' }, 'Import the calendar file into your calendar app. Classes show the period label as an all-day entry.')),
    section('Subject contacts', contacts.length ? h('ul', { className: 'student-tool-list' },
      contacts.map(item => h('li', {}, h('strong', {}, item.subject),
        item.teacher && h('p', {}, item.teacher), h('p', { className: 'muted' }, item.channel)))) :
      h('p', { className: 'muted' }, 'Contact the college office for subject contacts.')));
}

export function studentRecordSearch({ h, history, revisions, excuses, semester, correctionControl }) {
  const revisionMap = new Map();
  const entries = new Map(history.map(record => [record.sessionId, record]));
  for (const revision of revisions) {
    const day = dayNumber(revision.date);
    if (day < semester.start || day > semester.end) continue;
    if (!revisionMap.has(revision.sessionId)) revisionMap.set(revision.sessionId, []);
    const items = revisionMap.get(revision.sessionId);
    if (items.at(-1)?.status !== revision.status || revision.action === 'cancel') items.push(revision);
    const status = revision.action === 'cancel' ? 'cancelled' :
      revision.status === 'absent' && excuses.some(range => covers(range, revision.date)) ? 'excused' : revision.status;
    if (status) entries.set(revision.sessionId, { ...revision, status });
  }
  const records = [...entries.values()].sort(recordOrder);
  const naturalOrder = (first, second) => first.localeCompare(second, undefined, { numeric: true });
  const allValues = key => [...new Set(records.map(record => String(record[key])))].sort(naturalOrder);
  const subjects = new Map(records.map(record => [subjectKey(record.subject), record.subject]));
  const select = (label, values, caption = value => value) => h('select', { onchange: reset },
    h('option', { value: '' }, label), values.map(value => h('option', { value }, caption(value))));
  const subject = select('All subjects', [...subjects.values()].sort(naturalOrder));
  const period = select('All periods', allValues('period'));
  const status = select('All statuses', allValues('status'), value => attendanceLabel[value] ?? value);
  const from = h('input', { type: 'date', onchange: reset });
  const to = h('input', { type: 'date', onchange: reset });
  const list = h('ul', { className: 'student-tool-list' });
  const summary = h('p', { className: 'muted', role: 'status' });
  let limit = 15;
  let selected;
  const more = h('button', { type: 'button', onclick: () => { limit += 15; draw(); } }, 'Show more records');
  const panel = h('details', { className: 'student-tool', id: 'student-record-search' }, h('summary', {}, 'Search class records'),
    h('div', { className: 'student-tool-body' },
      h('div', { className: 'student-tool-filters' }, h('label', {}, 'From', from), h('label', {}, 'To', to),
        h('label', {}, 'Subject', subject), h('label', {}, 'Period', period), h('label', {}, 'Attendance status', status)),
      summary, list, more));

  function reset() {
    limit = 15;
    selected = undefined;
    draw();
  }

  function draw() {
    const selectedSubject = subjectKey(subject.value);
    const matching = records.filter(record => (!selectedSubject || subjectKey(record.subject) === selectedSubject) &&
      (!period.value || String(record.period) === period.value) && (!status.value || record.status === status.value) &&
      (!from.value || record.date >= from.value) && (!to.value || record.date <= to.value));
    summary.textContent = matching.length ? `${matching.length} matching ${matching.length === 1 ? 'class' : 'classes'}` : 'No classes match these filters.';
    more.hidden = matching.length <= limit;
    list.replaceChildren(...matching.slice(0, limit).map(record => {
      const trail = revisionMap.get(record.sessionId) ?? [];
      const excused = record.status === 'excused' ? excuses.find(range => covers(range, record.date)) : null;
      return h('li', {}, h('details', { open: selected === record.sessionId },
        h('summary', {}, `${record.subject} · ${record.date} · Period ${record.period} · ${attendanceLabel[record.status]}`),
        trail.length ? h('ol', { className: 'student-mark-history' }, trail.map((mark, index) => h('li', {},
          h('time', { datetime: mark.publishedAt }, new Date(mark.publishedAt).toLocaleString()),
          h('p', {}, mark.action === 'cancel' ? 'Class cancelled' :
            `${index ? 'Mark changed' : 'Published'} · ${attendanceLabel[mark.status]}`),
          mark.reason && h('p', { className: 'muted' }, mark.reason)))) :
          h('p', { className: 'muted' }, 'No publication history for this class.'),
        excused && h('p', { className: 'muted' }, `Excused by the college. ${excused.reason}`),
        correctionControl(record, true)));
    }));
  }
  draw();
  return { panel, open(sessionId) {
    const record = entries.get(sessionId);
    if (!record) return false;
    selected = sessionId;
    subject.value = subjects.get(subjectKey(record.subject));
    period.value = String(record.period);
    from.value = record.date;
    to.value = record.date;
    status.value = '';
    draw();
    panel.open = true;
    const target = list.querySelector('details[open] > summary');
    target?.focus();
    return true;
  } };
}

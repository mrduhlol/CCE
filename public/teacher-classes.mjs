const csvCell = input => {
  const value = String(input ?? '');
  const safe = /^[\s]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
};
const rollCell = value => /^0\d+$/.test(String(value ?? '')) ? "'" + value : value;
const csv = rows => rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
const metadata = (report, generatedAt) => [
  ['Subject', report.assignment?.subject ?? report.subject ?? ''],
  ['Section', report.assignment?.sectionName ?? report.sectionName ?? ''],
  ['Generated at', generatedAt ?? ''],
  ['Cutoff', report.cutoff ?? ''], ['Minimum attendance', report.minimumAttendance ?? ''], []
];
const markStatus = mark => typeof mark === 'string' ? mark : mark?.status ?? mark?.mark ?? null;
const markLabels = { present: 'P', absent: 'A', excused: 'E', P: 'P', A: 'A', E: 'E' };
const markLabel = mark => { const status = markStatus(mark); return Object.hasOwn(markLabels, status) ? markLabels[status] : '—'; };
const sessionMark = (session, studentId) => Array.isArray(session.marks)
  ? session.marks.find(mark => mark != null && typeof mark === 'object' && String(mark.studentId) === String(studentId))
  : session.marks?.[studentId];
const percentText = value => Number.isFinite(value) ? `${value}%` : '—';
const percentCell = student => student.held === 0 || !Number.isFinite(student.percent) ? '—' : student.percent;
const attentionStatus = student => [student.belowMinimum ? 'Below minimum' : '', student.belowCutoff ? 'Below cutoff' : '',
  student.consecutiveAbsences >= 2 ? 'Consecutive absences' : ''].filter(Boolean).join('; ') || 'OK';
const summaryHeader = ['Roll', 'Student', 'Present', 'Counted', 'Absent', 'Excused', 'Attendance %', 'Consecutive misses', 'Status', 'Classes to reach 75%', 'Classes to reach cutoff'];
const summaryRow = student => [rollCell(student.rollNumber), student.name, student.attended, student.held, student.absent,
  student.excused, percentCell(student), student.consecutiveAbsences, attentionStatus(student), student.neededForMinimum ?? '', student.neededForCutoff ?? ''];

export function subjectMatrixCsv(report, { generatedAt } = {}) {
  const sessions = report.sessions ?? [];
  return csv([...metadata(report, generatedAt), ['Roll', 'Student', ...sessions.map(s => `${s.date} P${s.period}`), 'Present', 'Counted', 'Excused', 'Attendance %'],
    ...(report.students ?? []).map(s => [rollCell(s.rollNumber), s.name, ...sessions.map(session => markLabel(sessionMark(session, s.studentId))), s.attended, s.held, s.excused, percentCell(s)])]);
}
export function studentSummaryCsv(report, { generatedAt } = {}) {
  return csv([...metadata(report, generatedAt), summaryHeader, ...(report.students ?? []).map(summaryRow)]);
}
export function shortageListCsv(report, { generatedAt } = {}) {
  return csv([...metadata(report, generatedAt), summaryHeader, ...(report.students ?? []).filter(s => s.belowCutoff || s.belowMinimum || s.consecutiveAbsences >= 2).map(summaryRow)]);
}
export function sessionRegisterCsv(sessionDetail, { generatedAt } = {}) {
  const session = sessionDetail.session ?? sessionDetail;
  const roster = sessionDetail.roster ?? sessionDetail.students ?? session.roster ?? [];
  return csv([...metadata(sessionDetail, generatedAt), ['Date', session.date ?? ''], ['Period', session.period ?? ''], [], ['Roll', 'Student', 'Mark'],
    ...roster.map(s => [rollCell(s.rollNumber), s.name, markLabel(sessionMark(session, s.studentId ?? s.id))])]);
}
import { isoDate, localToday } from './student-chart.mjs';

function reminderLabel(followUp, today) {
  const date = followUp?.reminderDate;
  if (!date || followUp.status === 'completed' || date > today) return '';
  return date === today ? 'Due today' : 'Overdue';
}

export function filterAttentionStudents(students, filter, today = isoDate(localToday())) {
  return (students ?? []).filter(s => {
    switch (filter) {
      case 'below_cutoff': return !!s.belowCutoff;
      case 'below_minimum': return !!s.belowMinimum;
      case 'consecutive_2': return s.consecutiveAbsences >= 2;
      case 'recent_3_of_5': return (s.recentMarks ?? []).slice(0, 5).filter(m => markLabel(m) === 'A').length >= 3;
      case 'no_records': return !s.held && !(s.attended || s.absent || s.excused);
      case 'followups_due': return Boolean(reminderLabel(s.followUp, today));
      default: return true;
    }
  });
}

export function renderMyClasses({ container, api, h, notify, openSession }) {
  let from = '', to = '', report = null, tab = 'students', sequence = 0;
  const button = (label, action, attrs = {}) => h('button', { type: 'button', ...attrs, onClick: action }, label);
  const table = (headers, rows, label) => h('div', { className: 'table-wrap', tabindex: '0', 'aria-label': label },
    h('table', {}, h('thead', {}, h('tr', {}, ...headers.map(x => h('th', { scope: 'col' }, x)))), h('tbody', {}, ...rows)));
  const query = () => { const params = new URLSearchParams(); if (from) params.set('from', from); if (to) params.set('to', to); const value = params.toString(); return value ? `?${value}` : ''; };
  const error = e => notify(e.message || 'Unable to load classes.', 'error');
  const download = (name, content) => {
    const url = URL.createObjectURL(new Blob(['\ufeff', content], { type: 'text/csv;charset=utf-8' }));
    const link = h('a', { href: url, download: name }); document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  async function overview() {
    const request = ++sequence; report = null;
    container.replaceChildren(h('p', { role: 'status' }, 'Loading classes…'));
    try {
      const data = await api(`/api/teacher/classes${query()}`); if (request !== sequence) return;
      const fromInput = h('input', { type: 'date', value: from });
      const toInput = h('input', { type: 'date', value: to });
      const filters = h('form', { className: 'filters', onSubmit: e => {
        e.preventDefault(); if (fromInput.value && toInput.value && fromInput.value > toInput.value) { notify('From must be on or before To.', 'error'); return; }
        from = fromInput.value; to = toInput.value; overview();
      } }, h('label', {}, 'From', fromInput), h('label', {}, 'To', toInput), h('button', { type: 'submit', className: 'primary' }, 'Apply'),
      button('Clear', () => { from = ''; to = ''; overview(); }));
      const rows = (data.classes ?? []).map(c => h('tr', {}, h('th', { scope: 'row' }, `${c.subject} / ${c.sectionName}`),
        ...[c.studentCount, c.publishedCount, c.pendingCount, percentText(c.percent), c.belowCutoffCount, c.belowMinimumCount].map(v => h('td', {}, v ?? '—')),
        h('td', {}, button('Open', () => loadClass(c.assignmentId), { 'aria-label': `Open ${c.subject}, ${c.sectionName}` }))));
      container.replaceChildren(h('h2', {}, 'My classes'), filters, rows.length ? table(['Subject / section', 'Students', 'Published', 'Pending', 'Attendance', 'Below cutoff', 'Below min', 'Open'], rows, 'My classes') : h('p', { className: 'empty-state' }, 'No classes found for this date range.'));
    } catch (e) { if (request === sequence) { container.replaceChildren(h('p', {}, 'Could not load classes.'), button('Retry', overview)); error(e); } }
  }
  async function loadClass(id) {
    const request = ++sequence; container.replaceChildren(h('p', { role: 'status' }, 'Loading class…'));
    try { const data = await api(`/api/teacher/classes/${encodeURIComponent(id)}${query()}`); if (request !== sequence) return; report = data; tab = 'students'; renderClass(); }
    catch (e) { if (request === sequence) { container.replaceChildren(button('Back to classes', overview), h('p', {}, 'Could not load class.'), button('Retry', () => loadClass(id))); error(e); } }
  }
  function followUp(student, today, onSaved) {
    const follow = student.followUp ?? {};
    const summary = h('summary', {});
    const updateSummary = () => {
      const label = reminderLabel(student.followUp, today);
      summary.textContent = label ? `Follow-up · ${label} · ${student.followUp.reminderDate}` : 'Follow-up';
    };
    updateSummary();
    const select = h('select', { 'aria-label': `Follow-up status for ${student.name}`, value: follow.status ?? '' },
      ...[['', 'No status'], ['needs_discussion', 'Needs discussion'], ['spoke', 'Spoke'], ['adviser', 'Adviser'], ['completed', 'Completed']].map(([value, label]) => h('option', { value }, label)));
    select.value = follow.status ?? '';
    const note = h('textarea', { rows: '2' }, follow.note ?? '');
    const reminder = h('input', { type: 'date', value: follow.reminderDate ?? '' });
    let pending = false;
    const saveButton = h('button', { type: 'submit' }, 'Save');
    const clearButton = button('Clear', () => save(true));
    const save = async clear => {
      if (pending) return;
      pending = true;
      saveButton.disabled = clearButton.disabled = true;
      const payload = { assignmentId: report.assignment.id, studentId: student.studentId, status: clear ? null : select.value || null, note: clear ? '' : note.value, reminderDate: clear ? null : reminder.value || null };
      try { await api('/api/teacher/followups', { method: 'PUT', body: payload }); student.followUp = payload; select.value = payload.status ?? ''; note.value = payload.note; reminder.value = payload.reminderDate ?? ''; updateSummary(); onSaved(); notify(clear ? 'Follow-up cleared.' : 'Follow-up saved.'); } catch (e) { error(e); }
      finally { pending = false; saveButton.disabled = clearButton.disabled = false; }
    };
    return h('details', {}, summary, h('form', { onSubmit: e => { e.preventDefault(); save(false); } },
      h('label', {}, 'Status', select), h('label', {}, 'Teacher note', note), h('label', {}, 'Reminder date', reminder),
      h('div', { className: 'actions' }, saveButton, clearButton)));
  }
  function studentsView() {
    const filter = h('select', { 'aria-label': 'Filter students' }, ...[['all', 'All'], ['followups_due', 'Follow-ups due'], ['below_cutoff', 'Below cutoff'], ['below_minimum', 'Below 75% minimum'], ['consecutive_2', '2+ consecutive absences'], ['recent_3_of_5', '3+ absent in last 5'], ['no_records', 'No records yet']].map(([v, label]) => h('option', { value: v }, label)));
    const search = h('input', { type: 'search', placeholder: 'Name or roll number' }); const result = h('div', {});
    const update = () => {
      const term = search.value.trim().toLocaleLowerCase();
      const today = isoDate(localToday());
      const students = filterAttentionStudents(report.students, filter.value, today).filter(s => `${s.name} ${s.rollNumber}`.toLocaleLowerCase().includes(term));
      const rows = students.map(s => h('tr', {}, h('th', { scope: 'row' }, s.rollNumber), h('td', {}, s.name), h('td', {}, `${s.attended}/${s.held}`), h('td', {}, percentText(s.percent)), h('td', {}, s.consecutiveAbsences ?? 0),
        h('td', {}, ...(s.recentMarks ?? []).slice(0, 5).map(m => h('span', { className: 'badge', 'aria-label': markStatus(m) ?? 'No mark' }, markLabel(m)))),
        h('td', {}, `Need ${s.neededForMinimum ?? '—'} for ${report.minimumAttendance ?? 75}% / ${s.neededForCutoff ?? '—'} for ${report.cutoff ?? 85}%`),
        h('td', {}, followUp(s, today, () => {
          if (filter.value === 'followups_due' && !reminderLabel(s.followUp, today)) {
            update();
            filter.focus?.();
          }
        }))));
      result.replaceChildren(h('p', { role: 'status', className: 'muted' }, `${students.length} students`), rows.length ? table(['Roll', 'Student', 'Present / counted', 'Attendance', 'Consecutive misses', 'Recent marks', 'Recovery guidance', 'Follow-up'], rows, 'Student attendance and follow-up') : h('p', {}, 'No students match these filters.'));
    };
    filter.addEventListener('change', update); search.addEventListener('input', update); update();
    return h('section', {}, h('div', { className: 'filters' }, h('label', {}, 'Show', filter), h('label', {}, 'Search', search)), result);
  }
  function matrixView() {
    const sessions = report.sessions ?? []; const students = report.students ?? []; const region = h('div', {}); let list = false;
    const render = () => {
      if (list) region.replaceChildren(...students.map(s => h('details', {}, h('summary', {}, `${s.rollNumber} · ${s.name} · ${s.attended}/${s.held} · ${percentText(s.percent)}`),
        h('ul', {}, ...sessions.map(session => h('li', {}, button(`${session.date} · P${session.period}`, () => openSession(session.id)), `: ${markLabel(sessionMark(session, s.studentId))}`))))));
      else region.replaceChildren(table(['Roll', 'Student', ...sessions.map(s => button(`${s.date} · P${s.period}`, () => openSession(s.id))), 'Total', '%'],
        students.map(s => h('tr', {}, h('th', { scope: 'row' }, s.rollNumber), h('td', {}, s.name), ...sessions.map(session => h('td', {}, markLabel(sessionMark(session, s.studentId)))), h('td', {}, `${s.attended}/${s.held}`), h('td', {}, h('span', { className: 'badge', 'data-state': s.belowMinimum ? 'cancelled' : s.belowCutoff ? 'in_review' : 'published' }, percentText(s.percent))))), 'Semester attendance register'));
      toggle.textContent = list ? 'Show matrix' : 'Show student list';
    };
    const toggle = button('Show student list', () => { list = !list; render(); }); render();
    return h('section', {}, toggle, region);
  }
  function exportsView() {
    const stamp = () => new Date().toISOString();
    return h('section', {}, h('h3', {}, 'Exports'), h('div', { className: 'actions' },
      button('Semester matrix CSV', () => download('semester-matrix.csv', subjectMatrixCsv(report, { generatedAt: stamp() }))),
      button('Student summary CSV', () => download('student-summary.csv', studentSummaryCsv(report, { generatedAt: stamp() }))),
      button('Shortage list CSV', () => download('shortage-list.csv', shortageListCsv(report, { generatedAt: stamp() }))),
      button('Print-friendly register', () => {
        const old = [...container.childNodes]; const printable = matrixView();
        container.replaceChildren(h('h2', {}, `${report.assignment.subject} / ${report.assignment.sectionName}`), printable);
        try { window.print(); } finally { container.replaceChildren(...old); }
      })));
  }
  function renderClass() {
    const summary = report.summary ?? {}; const cards = [['Scheduled', summary.scheduledCount], ['Published', summary.publishedCount], ['Pending', summary.pendingCount], ['Cancelled', summary.cancelledCount], ['Attendance', percentText(summary.percent)], ['Below cutoff', summary.belowCutoffCount], ['Below minimum', summary.belowMinimumCount]];
    const tabs = [['students', 'Students & shortages'], ['matrix', 'Semester register'], ['exports', 'Exports']];
    container.replaceChildren(button('Back to classes', overview), h('h2', {}, `${report.assignment.subject} / ${report.assignment.sectionName}`),
      h('dl', { className: 'teacher-mark-tally' }, ...cards.map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value ?? '—')))),
      h('nav', { className: 'teacher-queue-tabs', 'aria-label': 'Class views' }, ...tabs.map(([id, label]) => button(label, () => { tab = id; renderClass(); }, { 'aria-pressed': String(tab === id) }))),
      tab === 'students' ? studentsView() : tab === 'matrix' ? matrixView() : exportsView());
  }
  overview();
}

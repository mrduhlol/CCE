import { attendanceRequirement, attendanceSemesters, attendanceStanding, attendanceTimeline, dayNumber, localToday,
  minimumAttendance, percentage, semesterFor, statuses, studentCharts, subjectKey } from './student-chart.mjs';
import { sampleAttendance } from './student-demo.mjs';
import { studentInboxPanel, studentRecordSearch, studentSemesterTools, weeklyRecap } from './student-tools.mjs';

const dayMs = 86_400_000;
const classDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const publicationDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' });
const calendarMonthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });

function monthStart(day, offset = 0) {
  const date = new Date(day * dayMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1) / dayMs;
}

function sessionLabel(item) {
  return `${item.subject}, ${item.date}, period ${item.period}`;
}

function subjectDetails({ h, subject, timeline, semester, required, holidays, requestControl, onBack }) {
  const days = new Map();
  const counts = { present: 0, absent: 0, excused: 0, pending: 0 };
  for (const day of timeline.orderedDays) {
    const records = timeline.dates.get(day).filter(item => subjectKey(item.subject) === subject.key);
    if (!records.length) continue;
    records.sort((first, second) => String(first.period).localeCompare(String(second.period), undefined, { numeric: true }));
    for (const record of records) counts[record.status]++;
    days.set(day, records);
  }
  const { label: standing, state, guidance } = attendanceRequirement(subject, required);
  const heading = h('h2', { tabindex: '-1', id: 'subject-detail-heading' }, subject.subject);
  const calendarMonth = h('h3', { id: 'subject-calendar-month', 'aria-live': 'polite' });
  const monthlyTotals = h('p', { className: 'student-monthly-totals muted', 'aria-live': 'polite' });
  const dates = h('div', { className: 'student-calendar-grid', role: 'group', 'aria-labelledby': 'subject-calendar-month' });
  const dateHeading = h('h3', { id: 'subject-date-heading', 'aria-live': 'polite' }, 'Class records');
  const records = h('div', {});
  const minMonth = monthStart(semester.start);
  const holidayDays = new Set(holidays.map(dayNumber).filter(day => day >= semester.start && day <= semester.end));
  const maxMonth = monthStart(Math.max(timeline.today, ...holidayDays));
  const classDays = [...days.keys()];
  const calendarDays = [...new Set([...classDays, ...holidayDays])].sort((first, second) => first - second);
  const missedDays = new Set(classDays.filter(day => days.get(day).some(record => record.status === 'absent')));
  const latestMissedDay = [...missedDays].at(-1);
  let month = monthStart(classDays.at(-1) ?? timeline.today);
  let activeDay;
  let missedOnly = false;
  const missedFilter = h('button', { type: 'button', className: 'student-missed-filter', 'aria-pressed': 'false',
    onclick: () => {
      missedOnly = !missedOnly;
      missedFilter.setAttribute('aria-pressed', String(missedOnly));
      showMonth(activeDay);
    } }, 'Missed only');
  const previous = h('button', { type: 'button', 'aria-label': 'Previous month', onclick: () => changeMonth(-1) },
    h('span', { className: 'student-chevron', 'aria-hidden': 'true' }));
  const next = h('button', { type: 'button', 'aria-label': 'Next month', onclick: () => changeMonth(1) },
    h('span', { className: 'student-chevron', 'aria-hidden': 'true' }));

  function showDay(day, selected) {
    activeDay = day;
    dates.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    selected?.setAttribute('aria-pressed', 'true');
    dateHeading.textContent = day === undefined ? 'Class records' : classDate.format(day * dayMs);
    const daily = days.get(day);
    records.replaceChildren(daily ? h('ul', { className: 'student-day-list' },
      daily.map(item => h('li', { className: 'student-missed-class' },
        h('div', { className: 'student-missed-class-info' }, h('strong', {}, `Period ${item.period}`),
          h('p', { className: 'student-record-status', 'data-status': item.status }, statuses[item.status])),
        requestControl(item, true)))) :
      holidayDays.has(day) ? h('span', { className: 'student-day-holiday', 'data-status': 'holiday' }, 'Holiday') :
        h('p', { className: 'muted' }, missedOnly ? 'No missed classes this month.' : 'No classes recorded for this month.'));
  }

  function changeMonth(offset) {
    month = monthStart(month, offset);
    showMonth();
    if (offset < 0 && previous.disabled) next.focus();
    if (offset > 0 && next.disabled) previous.focus();
  }

  function showMonth(selectedDay) {
    calendarMonth.textContent = calendarMonthName.format(month * dayMs);
    previous.disabled = month <= minMonth;
    next.disabled = month >= maxMonth;
    const following = monthStart(month, 1);
    const visibleDays = calendarDays.filter(day => day >= month && day < following && (!missedOnly || missedDays.has(day)));
    const displayedDay = visibleDays.includes(selectedDay) ? selectedDay : visibleDays.at(-1);
    const monthCounts = { present: 0, absent: 0, excused: 0, pending: 0 };
    for (const day of classDays) {
      if (day < month || day >= following) continue;
      for (const record of days.get(day)) monthCounts[record.status]++;
    }
    monthlyTotals.textContent = Object.entries(monthCounts)
      .filter(([status, count]) => status !== 'pending' || count)
      .map(([status, count]) => `${count} ${status === 'pending' ? 'pending' : statuses[status].toLowerCase()}`)
      .join(' · ');
    const firstWeekday = (new Date(month * dayMs).getUTCDay() + 6) % 7;
    const cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(label =>
      h('span', { className: 'student-calendar-weekday', 'aria-hidden': 'true' }, label));
    for (let index = 0; index < firstWeekday; index++) cells.push(h('span', { 'aria-hidden': 'true' }));
    let selected;
    for (let day = month; day < following; day++) {
      const number = day - month + 1;
      const daily = days.get(day);
      if (!visibleDays.includes(day)) {
        cells.push(h('span', { className: 'student-calendar-day', 'aria-hidden': 'true' }, number));
        continue;
      }
      const state = daily ? ['absent', 'pending', 'excused', 'present'].find(status =>
        daily.some(item => item.status === status)) : 'holiday';
      const notes = daily ? daily.map(item => `Period ${item.period} ${statuses[item.status].toLowerCase()}`).join(', ') : 'Holiday';
      const label = `${fullDate.format(day * dayMs)}. ${notes}`;
      const button = h('button', { type: 'button', className: 'student-calendar-day', 'data-status': state,
        'aria-label': label, 'aria-pressed': 'false', onclick: event => showDay(day, event.currentTarget) }, number);
      if (day === displayedDay) selected = button;
      cells.push(button);
    }
    dates.replaceChildren(...cells);
    showDay(displayedDay, selected);
    return selected;
  }

  showMonth();
  return h('section', { className: 'student-subject-detail', 'aria-labelledby': 'subject-detail-heading' },
    h('button', { type: 'button', className: 'student-detail-back', onclick: onBack },
      h('span', { className: 'student-chevron', 'aria-hidden': 'true' }), 'Back to overview'),
    h('div', { className: 'student-subject-detail-summary' },
      h('div', { className: 'student-subject-detail-header' },
        h('div', {}, heading, h('p', { className: 'muted' }, semester.label),
          h('p', { className: 'muted' }, `${required}% college requirement · ${minimumAttendance}% minimum`)),
        h('p', { className: 'student-detail-standing', 'data-state': state },
          h('strong', {}, subject.held ? percentage(100 * subject.attended / subject.held) : '—'), standing)),
      h('dl', { className: 'student-detail-totals', 'aria-label': 'Subject attendance totals' },
        Object.entries(counts).map(([status, count]) => h('div', { 'data-status': status },
          h('dt', {}, status === 'pending' ? 'Pending' : statuses[status]), h('dd', {}, count)))),
      guidance && h('p', { className: 'student-recovery', 'data-state': state }, guidance)),
    h('div', { className: 'student-subject-detail-body' },
      h('section', { className: 'student-subject-calendar', 'aria-labelledby': 'subject-calendar-month' },
        h('div', { className: 'student-calendar-heading' },
          calendarMonth, h('div', { className: 'student-calendar-navigation' }, previous, next)),
        h('div', { className: 'student-calendar-options' }, monthlyTotals, missedFilter), dates,
        h('ul', { className: 'student-calendar-legend', 'aria-label': 'Attendance colors' },
          Object.entries({ ...statuses, holiday: 'Holiday' }).map(([status, label]) => h('li', { 'data-status': status }, label)))),
      h('section', { className: 'student-subject-day-records', 'aria-labelledby': 'subject-date-heading' },
        dateHeading, records,
        latestMissedDay !== undefined && h('button', { type: 'button', className: 'student-last-missed', onclick: () => {
          month = monthStart(latestMissedDay);
          showMonth(latestMissedDay)?.focus();
        } }, 'Latest missed class'))),
    subject.publishedAt !== null && h('p', { className: 'student-detail-published muted' },
      `Last published ${publicationDate.format(subject.publishedAt)}`));
}

function renderSemester({ h, api, data, tools, semester, today, current, requests, readOnly, submitting, saveCorrection, notify,
  signal, refresh, calendarId }) {
  const inSemester = item => {
    const date = dayNumber(item.date);
    return date >= semester.start && date <= semester.end;
  };
  const history = data.history.filter(inSemester);
  const missed = history.filter(item => item.status === 'absent')
    .sort((first, second) => dayNumber(second.date) - dayNumber(first.date) ||
      String(first.period).localeCompare(String(second.period), undefined, { numeric: true }));
  const pending = history.filter(item => item.status === 'pending');
  const excused = history.filter(item => item.status === 'excused');
  const required = Number(data.cutoff);
  const through = Math.min(today, semester.end);
  const timeline = attendanceTimeline(history, current ? data.assignedSubjects : [], through);
  const { overall, subjects } = timeline;
  const overallStanding = attendanceRequirement(overall, required);
  const belowCount = subjects.filter(subject => attendanceStanding(subject, required).below).length;
  const belowMinimumCount = subjects.filter(subject => attendanceStanding(subject, minimumAttendance).below).length;
  const totals = [
    ['Attended', overall.attended],
    ['Missed', missed.filter(item => dayNumber(item.date) <= through).length],
    ['Excused', excused.filter(item => dayNumber(item.date) <= through).length],
    ['Awaiting publication', pending.length],
  ];
  const filter = h('select', { id: 'record-subject' }, h('option', { value: '' }, 'All subjects'),
    subjects.map(({ key, subject }) => h('option', { value: key }, subject)));
  const requestList = h('ul', { className: 'record-list' });
  const semesterView = h('div', {});
  const dashboard = h('div', { className: 'student-view' });
  let subjectPanel;
  function openSubject(subject, trigger) {
    subjectPanel = subjectDetails({ h, subject, timeline, semester, required, holidays: data.holidays ?? [],
      requestControl, onBack: () => {
        showOverview();
        trigger.focus();
      } });
    dashboard.hidden = true;
    semesterView.append(subjectPanel);
    subjectPanel.querySelector('h2').focus();
  }

  function showOverview() {
    subjectPanel?.remove();
    subjectPanel = undefined;
    dashboard.hidden = false;
  }

  function showRequests() {
    const entries = requests.filter(inSemester);
    requestList.replaceChildren(...(entries.length ? entries.map(item => h('li', {},
      h('strong', {}, sessionLabel(item)), h('p', {}, item.state === 'pending' ? 'Pending' :
        item.state === 'approved' ? 'Approved' : 'Declined'),
      item.decisionReason ? h('p', {}, item.decisionReason) : null,
    )) : [h('li', {}, 'No correction requests.')]));
  }

  function correctionStatus(request, withReason) {
    const states = { pending: ['Pending', 'in_review'], approved: ['Approved', 'published'], declined: ['Declined', 'cancelled'] };
    const [label, badgeState] = states[request.state];
    const badge = h('span', { className: 'badge', 'data-state': badgeState }, `Correction ${label.toLowerCase()}`);
    return withReason && request.decisionReason ? h('div', { className: 'student-correction-status' }, badge,
      h('p', { className: 'muted' }, request.decisionReason)) : badge;
  }

  function requestControl(item, showDecision = false) {
    if (readOnly) return null;
    const request = requests.find(entry => entry.sessionId === item.sessionId);
    const status = request && (showDecision || request.state === 'pending') ? correctionStatus(request, showDecision) : null;
    if (item.status !== 'absent' || request?.state === 'pending') return status;
    const reason = h('textarea', { required: true, rows: 2, maxlength: 750 });
    const submit = h('button', { type: 'submit', disabled: submitting.has(item.sessionId) }, 'Send request');
    const matchingControls = `[data-correction-session="${CSS.escape(String(item.sessionId))}"]`;
    const details = h('details', {}, h('summary', {}, 'Request a correction'),
      h('form', { onsubmit: async event => {
        event.preventDefault();
        if (submitting.has(item.sessionId)) return;
        submit.disabled = true;
        try {
          await saveCorrection(item, reason.value);
          if (signal.aborted) return;
          for (const control of semesterView.querySelectorAll(matchingControls)) {
            const state = correctionStatus({ state: 'pending' }, false);
            state.tabIndex = -1;
            const focused = control.contains(document.activeElement);
            control.replaceWith(state);
            if (focused) state.focus();
          }
          showRequests();
          notify('Correction request sent.');
        } catch (error) {
          if (!signal.aborted) notify(error.message, 'error');
        } finally {
          if (signal.aborted) refresh();
          else for (const button of semesterView.querySelectorAll(`${matchingControls} button[type="submit"]`)) {
            button.disabled = false;
          }
        }
      } }, h('label', {}, 'What should the teacher check?', reason), submit));
    const control = showDecision ? h('div', { className: 'student-correction-status' }, status, details) : details;
    control.dataset.correctionSession = String(item.sessionId);
    return control;
  }

  const missedRows = new Map(missed.map(item => [item.sessionId,
    h('li', { className: 'student-missed-class', 'data-subject': item.subject, tabindex: '-1' },
      h('div', { className: 'student-missed-class-info' }, h('strong', {}, item.subject),
        h('p', { className: 'muted' }, h('time', { datetime: item.date }, classDate.format(dayNumber(item.date) * dayMs)),
          ` · Period ${item.period}`)),
      requestControl(item))]));
  const missedList = h('ul', { className: 'student-missed-list', 'data-list': 'missed' }, ...(missed.length
    ? missedRows.values() : [h('li', { className: 'muted' }, 'No missed classes this semester.')]));
  const pendingList = h('ul', { 'data-list': 'pending' }, ...(pending.length
    ? pending.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
    : [h('li', {}, 'No pending sessions.')]));
  const excusedList = h('ul', { 'data-list': 'excused' }, ...(excused.length
    ? excused.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
    : [h('li', {}, 'No excused classes.')]));

  filter.addEventListener('change', () => {
    for (const list of [missedList, pendingList, excusedList]) {
      list.querySelector('[data-filter-empty]')?.remove();
      const rows = [...list.querySelectorAll('[data-subject]')];
      for (const row of rows) row.hidden = Boolean(filter.value && subjectKey(row.dataset.subject) !== filter.value);
      if (rows.length && rows.every(row => row.hidden)) {
        list.append(h('li', { 'data-filter-empty': '', className: 'muted' },
          list === missedList ? 'No missed classes for this subject.' : 'No classes for this subject.'));
      }
    }
  });

  const { overview, cards } = studentCharts({ h, timeline, cutoff: required, semesterStart: semester.start, current, signal,
    onSubject: openSubject,
    onMissed: record => {
      const row = missedRows.get(record.sessionId);
      if (!row) return;
      filter.value = subjectKey(record.subject);
      filter.dispatchEvent(new Event('change'));
      const details = row.querySelector('details');
      if (details) details.open = true;
      (details ? details.querySelector('summary') : row).focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
    } });

  const summary = (label, value, description, state) => h('div', { className: 'student-summary-metric', 'data-state': state },
    typeof label === 'string' ? h('p', { className: 'student-summary-label' }, label) : label,
    h('p', { className: 'student-summary-number' }, value), h('p', { className: 'student-summary-note' }, description));

  const search = studentRecordSearch({ h, history, revisions: tools.revisions, excuses: tools.excuses, semester,
    correctionControl: requestControl });
  showRequests();
  dashboard.append(
    h('section', { className: 'student-overview', 'aria-labelledby': 'overall-heading' },
      h('div', { className: 'student-summary' },
        summary(h('h2', { id: 'overall-heading' }, 'Overall attendance'),
          overall.held ? percentage(100 * overall.attended / overall.held) : '—',
          overall.held ? `${overall.attended} of ${overall.held} attended · ${overallStanding.label}` :
            'No counted classes yet.'),
        summary('College requirement', `${required}%`, `${minimumAttendance}% minimum requirement`),
        summary(`Subjects below ${required}%`, String(belowCount),
          `${belowMinimumCount} below the minimum`, belowCount || belowMinimumCount ? 'below' : null))),
    overview,
    weeklyRecap(h, history, data.assignedSubjects, semester, through),
    h('section', { className: 'student-subject-section', 'aria-labelledby': 'subjects-heading' },
      h('h2', { id: 'subjects-heading' }, 'By subject'),
      subjects.length ? cards : h('p', { className: 'muted' }, 'No subjects in this semester.')),
    studentSemesterTools({ h, api, notify, data, tools, timeline, history, semester, through, readOnly, calendarId }),
    h('section', { className: 'student-records', 'aria-labelledby': 'records-heading' },
      h('h2', { id: 'records-heading' }, 'Class records'),
      h('dl', { className: 'student-counts', 'aria-label': 'Classes by attendance status' },
        totals.map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value)))),
      search.panel,
      h('label', { htmlFor: 'record-subject' }, 'Filter by subject', filter),
      h('h3', {}, 'Missed classes'), missedList,
      h('h3', {}, 'Awaiting publication'), pendingList,
      h('h3', {}, 'Excused classes'), excusedList,
      ...(readOnly ? [] : [h('h3', {}, 'Correction requests'), requestList])));
  semesterView.append(dashboard);
  return { content: semesterView, openRecord(sessionId) {
    showOverview();
    return search.open(sessionId);
  } };
}

export async function render({ root, api, h, user, notify = () => {}, signal }) {
  try {
    const { attendance: data, requests, tools } = await api('/api/student/snapshot');
    if (signal?.aborted) return;
    let today = localToday();
    let current = semesterFor(today);
    let realTerms = attendanceSemesters([...data.history, ...tools.revisions], current);
    const submitting = new Set();
    let sample;
    let sampleTools;
    let sampleTerms;
    let showingSample = false;
    let realStart;
    let sampleStart;
    let view;
    let openClass;
    let inboxSnapshot;
    let syncing = false;
    let correctionVersion = 0;
    const inbox = studentInboxPanel({ h, api, notify, openRecord: async record => {
      try {
        const latest = await api('/api/student');
        if (signal?.aborted || showingSample) return;
        Object.assign(data, latest);
        realTerms = attendanceSemesters([...data.history, ...tools.revisions], current);
        realStart = semesterFor(dayNumber(record.date)).start;
        refresh(true);
        if (!openClass(record.sessionId)) notify('This class is no longer available.', 'error');
      } catch (error) {
        if (!signal?.aborted) notify(error.message, 'error');
      }
    } });
    updateInbox();

    function updateInbox(inboxToday = localToday()) {
      const snapshot = JSON.stringify([tools.revisions, tools.excuses, tools.readThrough, requests, data.cutoff, inboxToday]);
      if (snapshot === inboxSnapshot) return;
      inboxSnapshot = snapshot;
      inbox.update(tools, requests, data.cutoff, inboxToday);
    }

    async function syncInbox(refreshRecords = false) {
      if (syncing || showingSample || document.visibilityState !== 'visible') return;
      if (refreshRecords && submitting.size) {
        notify('Wait for your correction request to finish before refreshing.', 'error');
        return;
      }
      syncing = true;
      refreshButton.disabled = true;
      const before = correctionVersion;
      try {
        if (today !== localToday()) refresh();
        const { tools: latest, requests: corrections, attendance } = refreshRecords
          ? await api('/api/student/snapshot')
          : await Promise.all([api('/api/student/tools'), api('/api/corrections')])
            .then(([tools, requests]) => ({ tools, requests }));
        if (signal?.aborted || showingSample) return;
        if (attendance && (submitting.size || before !== correctionVersion)) {
          notify('A correction request changed while refreshing. Refresh records again.', 'error');
          return;
        }
        if (!submitting.size && before === correctionVersion) requests.splice(0, requests.length, ...corrections);
        const { revisions, excuses, contacts, readThrough } = latest;
        Object.assign(tools, { revisions, excuses, contacts, readThrough });
        if (attendance) Object.assign(data, attendance);
        updateInbox();
        if (attendance) {
          realTerms = attendanceSemesters([...data.history, ...tools.revisions], current);
          refresh(true);
          notify('Attendance records refreshed.');
        }
      } catch {
        if (refreshRecords && !signal?.aborted) notify('Attendance records could not be refreshed. Try again.', 'error');
      } finally {
        syncing = false;
        refreshButton.disabled = false;
      }
    }

    async function saveCorrection(item, reason) {
      submitting.add(item.sessionId);
      correctionVersion++;
      try {
        const result = await api('/api/corrections', { method: 'POST', body: { sessionId: item.sessionId, reason } });
        if (!requests.some(request => request.id === result.id)) requests.unshift({ ...item, ...result });
      } finally {
        submitting.delete(item.sessionId);
        correctionVersion++;
      }
    }

    const selector = h('select', { id: 'student-semester', onchange: () => {
      if (showingSample) sampleStart = Number(selector.value);
      else realStart = Number(selector.value);
      notify();
      refresh();
    } });
    const refreshButton = h('button', { type: 'button', onclick: () => syncInbox(true) }, 'Refresh records');
    const demo = data.canViewDemo && h('button', { type: 'button', onclick: () => {
      showingSample = !showingSample;
      refreshButton.hidden = showingSample;
      notify();
      refresh(true);
      if (!showingSample) syncInbox();
    } }, 'View sample attendance');
    const sampleNotice = h('p', { className: 'student-sample-notice', role: 'status', hidden: true },
      'Sample · Read-only');
    const dashboard = h('div', { className: 'student-semester-content' });

    function refresh(updateOptions = false) {
      if (signal?.aborted) return;
      const nextToday = localToday();
      if (nextToday !== today) updateInbox(nextToday);
      today = nextToday;
      if (today < current.start || today > current.end) {
        current = semesterFor(today);
        realTerms = attendanceSemesters([...data.history, ...tools.revisions], current);
        sample = undefined;
        updateOptions = true;
      }
      if (showingSample && !sample) {
        sample = sampleAttendance(today, data.cutoff);
        sampleTools = { goals: [], excuses: [], contacts: [], revisions: sample.history
          .filter(item => item.publishedAt).map(item => ({ ...item, action: 'publish' })) };
        sampleTerms = attendanceSemesters(sample.history, current);
        sampleStart = today - current.start < 14 ? sampleTerms[1].start : current.start;
      }
      const terms = showingSample ? sampleTerms : realTerms;
      const start = showingSample ? sampleStart : realStart;
      const term = terms.find(item => item.start === start) ?? current;
      if (updateOptions) {
        selector.replaceChildren(...terms.map(item => h('option', { value: item.start },
          `${item.label}${item.start === current.start ? ' · Current' : ''}`)));
        if (demo) demo.textContent = showingSample ? 'Exit sample' : 'View sample attendance';
        sampleNotice.hidden = !showingSample;
        inbox.panel.hidden = showingSample;
      }
      selector.value = String(term.start);
      view?.abort();
      view = new AbortController();
      const rendered = renderSemester({ h, api, data: showingSample ? sample : data, tools: showingSample ? sampleTools : tools, semester: term,
        today, current: term.start === current.start, requests: showingSample ? [] : requests,
        readOnly: showingSample, submitting, saveCorrection, notify, signal: view.signal, refresh,
        calendarId: showingSample ? 'sample' : `cce-${user?.id ?? 'student'}` });
      dashboard.replaceChildren(rendered.content);
      openClass = rendered.openRecord;
    }

    const page = h('div', { className: 'student-dashboard' },
      h('div', { className: 'student-controls' }, h('div', { className: 'student-toolbar' },
        h('label', { htmlFor: 'student-semester' }, 'Semester', selector), refreshButton,
        demo && h('div', { className: 'student-demo-controls' }, sampleNotice, demo)), inbox.panel), dashboard);
    refresh(true);
    root.replaceChildren(page);
    const poll = setInterval(syncInbox, 60_000);
    signal?.addEventListener('abort', () => {
      clearInterval(poll);
      view?.abort();
    }, { once: true });
    return page;
  } catch (error) {
    if (signal?.aborted) return;
    notify(error?.message ?? 'Unable to load attendance.', 'error');
    const message = h('p', { role: 'alert' }, 'Attendance could not be loaded. Please try again.');
    root.replaceChildren(message);
    return message;
  }
}

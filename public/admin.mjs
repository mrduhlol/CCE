const states = {
  awaiting_upload: 'Awaiting attendance',
  in_review: 'In review',
  published: 'Published',
  cancelled: 'Cancelled',
};
const filtersByRoot = new WeakMap();

function fileContents(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('The roster file could not be read.'));
    reader.readAsDataURL(file);
  });
}

export async function render(context) {
  const { root, api, h, notify } = context;
  const [setup, sessions, requests] = await Promise.all([
    api('/api/admin/setup'), api('/api/sessions'), api('/api/corrections'),
  ]);
  const label = (text, control) => h('label', {}, text, control);
  const input = (name, attrs = {}) => h('input', { name, ...attrs });
  const optionList = (items, caption) => items.map(item => h('option', { value: item.id }, caption(item)));
  const chooser = (name, options, placeholder) => h('select', { name, required: true },
    h('option', { value: '' }, placeholder), options);
  const sectionSelect = () => chooser('sectionId', optionList(setup.sections, section => section.name), 'Choose a section');
  const pending = requests.filter(item => item.state === 'pending');
  const statusFilter = h('select', { onchange: drawSessions },
    h('option', { value: '' }, 'All statuses'),
    Object.entries(states).map(([value, text]) => h('option', { value }, text)));
  const sectionFilter = h('select', { onchange: drawSessions },
    h('option', { value: '' }, 'All sections'), optionList(setup.sections, item => item.name));
  const search = input('class-search', { type: 'search', placeholder: 'Subject, section or date', oninput: drawSessions });
  const filters = filtersByRoot.get(root);
  if (filters) {
    search.value = filters.search;
    if ([...sectionFilter.options].some(option => option.value === filters.section)) sectionFilter.value = filters.section;
    if (Object.hasOwn(states, filters.status)) statusFilter.value = filters.status;
  }
  const register = h('div', { className: 'admin-register' });
  const resultCount = h('p', { className: 'muted', role: 'status' });
  const countButtons = new Map();
  const clear = h('button', { type: 'button', hidden: true, onclick: () => {
    search.value = sectionFilter.value = statusFilter.value = '';
    drawSessions();
    search.focus();
  } }, 'Clear filters');

  function formWith(labelText, controls, submit, success) {
    const submitter = h('button', { type: 'submit', className: 'primary' }, labelText);
    return h('form', { onsubmit: async event => {
      event.preventDefault();
      submitter.disabled = true;
      try {
        const message = await submit(new FormData(event.currentTarget));
        await render(context);
        notify(message || success);
      } catch (error) {
        notify(error.message, 'error');
      } finally {
        submitter.disabled = false;
      }
    } }, controls, submitter);
  }

  function action(path, body, method = 'POST') {
    return api(path, { method, body });
  }

  function classHistory(item) {
    const content = h('div', { role: 'status' });
    const disclosure = h('details', {}, h('summary', {}, 'View history'), content);
    let loading = false;
    let loaded = false;
    async function load() {
      if (loading || loaded) return;
      loading = true;
      content.textContent = 'Loading history…';
      try {
        const events = await api(`/api/admin/sessions/${item.id}/history`);
        content.replaceChildren(events.length ? h('ol', {}, events.map(event => h('li', {},
          `${{ assign: 'Coverage assigned', revoke: 'Coverage revoked', cancel: 'Cancelled', publish: 'Published' }[event.action]}`,
          event.substituteUsername ? ` · ${event.substituteUsername}` : '',
          ` · Version ${event.version} · ${event.actorUsername ?? 'Unknown account'} · `,
          h('time', { datetime: event.createdAt }, new Date(event.createdAt).toLocaleString())))) :
          h('p', {}, 'No publication or cancellation recorded.'));
        loaded = true;
      } catch {
        content.replaceChildren(h('p', {}, 'History could not be loaded.'),
          h('button', { type: 'button', onclick: load }, 'Retry history'));
      } finally {
        loading = false;
      }
    }
    disclosure.addEventListener('toggle', () => { if (disclosure.open) void load(); });
    return disclosure;
  }

  function classCoverage(item) {
    const covered = item.coverTeacherId != null;
    const name = setup.teachers.find(teacher => teacher.id === item.coverTeacherId)?.username;
    const summary = covered ? `Substitute: ${name ?? 'Teacher'}` : 'Assign substitute';
    if (item.coverageLocked || item.state === 'published' || item.state === 'cancelled') {
      return covered ? h('p', { className: 'muted' }, summary) : null;
    }
    if (!covered && item.state !== 'awaiting_upload') return null;
    const eligible = new Set((setup.coverageEligibility ?? []).filter(record => record.active &&
      record.subjects.some(subject => subject.toLowerCase() === item.subject.toLowerCase())).map(record => record.teacherId));
    const candidates = setup.teachers.filter(teacher => eligible.has(teacher.id) && teacher.id !== item.teacherId);
    return h('details', {}, h('summary', {}, summary), !covered && !candidates.length
      ? h('p', {}, 'No other teacher is approved for this subject.')
      : formWith(covered ? 'Revoke coverage' : 'Assign coverage', covered
        ? [label('Discard any saved substitute draft', input('confirm', { type: 'checkbox', required: true }))]
        : [label('Eligible teacher', chooser('teacherId', optionList(candidates, teacher => teacher.username), 'Choose a teacher'))],
      async data => {
        await action(`/api/admin/sessions/${item.id}/coverage`, {
          version: item.version, teacherId: covered ? null : Number(data.get('teacherId')),
        }, 'PUT');
      }, covered ? 'Coverage revoked.' : 'Coverage assigned.'));
  }

  function drawSessions() {
    filtersByRoot.set(root, { search: search.value, section: sectionFilter.value, status: statusFilter.value });
    const query = search.value.trim().toLowerCase();
    const visible = sessions.filter(item => (!statusFilter.value || statusFilter.value === item.state) &&
      (!sectionFilter.value || Number(sectionFilter.value) === item.sectionId) &&
      (!query || `${item.subject} ${item.sectionName} ${item.date}`.toLowerCase().includes(query)));
    resultCount.textContent = `${visible.length} ${visible.length === 1 ? 'class' : 'classes'}`;
    clear.hidden = !query && !sectionFilter.value && !statusFilter.value;
    for (const [state, button] of countButtons) button.setAttribute('aria-pressed', String(statusFilter.value === state));
    register.replaceChildren();
    if (!visible.length) {
      register.append(h('div', { className: 'empty-state' },
        h('h3', {}, sessions.length ? 'No matching classes' : 'No classes scheduled'),
        h('p', {}, sessions.length ? 'Try a different search or filter.' : 'Schedule a class to open its attendance register.'),
        !sessions.length && setup.assignments.length ? h('button', { type: 'button', onclick: () => {
          scheduleGroup.open = true;
          scheduleGroup.querySelector('select').focus();
        } }, 'Open scheduling') : null));
      return;
    }
    register.append(h('div', { className: 'table-wrap', tabindex: '0', 'aria-label': 'Scheduled classes' },
      h('table', { role: 'table' }, h('thead', {}, h('tr', {}, ['Class', 'Date', 'Period', 'Status', 'Action'].map(text => h('th', { scope: 'col' }, text)))),
        h('tbody', { role: 'rowgroup' }, visible.map(item => h('tr', { role: 'row' },
          h('th', { scope: 'row', role: 'rowheader' }, item.subject, h('span', { className: 'table-secondary' }, item.sectionName)),
          h('td', { className: 'session-date', role: 'cell' }, item.date),
          h('td', { className: 'session-period', role: 'cell' }, item.period),
          h('td', { className: 'session-state', role: 'cell' }, h('span', { className: 'badge', 'data-state': item.state }, states[item.state])),
          h('td', { role: 'cell' }, classHistory(item), classCoverage(item), item.state === 'cancelled' ? null : h('details', {},
            h('summary', {}, 'Cancel class'),
            formWith('Confirm cancellation', [label('Reason', input('reason', { required: true, maxlength: 500 }))], async data => {
              try {
                await action(`/api/sessions/${item.id}`, {
                  version: item.version, reason: data.get('reason'),
                }, 'DELETE');
              } catch (error) {
                if (error.status === 409) {
                  await render(context);
                  throw new Error('This class changed since the list loaded. Review the updated list before cancelling.');
                }
                throw error;
              }
            }, 'Class cancelled.')))))))));
  }

  function selectStudent() {
    const section = sectionSelect();
    const student = chooser('studentId', [], 'Choose a section first');
    student.disabled = true;
    section.addEventListener('change', async () => {
      const chosen = section.value;
      student.disabled = true;
      student.replaceChildren(h('option', { value: '' }, chosen ? 'Loading roster…' : 'Choose a section first'));
      if (!chosen) return;
      try {
        const roster = await api(`/api/admin/sections/${chosen}/roster`);
        if (section.value !== chosen) return;
        student.replaceChildren(h('option', { value: '' }, roster.length ? 'Choose a student' : 'No students in this roster'),
          ...optionList(roster, item => `${item.rollNumber} ${item.name}`));
        student.disabled = false;
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    return [label('Section', section), label('Student', student)];
  }

  function setupGroup(title, form) {
    return h('details', { className: 'setup-group' }, h('summary', {}, title), form);
  }

  const sectionForm = formWith('Create section', [label('Section name', input('name', { required: true, maxlength: 100 }))],
    async data => { await action('/api/admin/sections', { name: data.get('name') }); }, 'Section created.');
  const rosterForm = formWith('Import roster', [
    label('Section', sectionSelect()),
    label('Excel or CSV file', input('file', { type: 'file', required: true, accept: '.xlsx,.csv' })),
    h('p', { className: 'muted' }, 'Use roll_number and name as the header row. Format roll numbers as text to preserve leading zeros.'),
  ], async data => {
    const file = data.get('file');
    const format = file.name.toLowerCase().split('.').at(-1);
    if (!['xlsx', 'csv'].includes(format) || file.size > 10 * 1024 * 1024) {
      throw new Error('Choose an XLSX or CSV file up to 10 MB.');
    }
    const result = await action(`/api/admin/sections/${data.get('sectionId')}/roster`,
      { format, contents: await fileContents(file) });
    return `Imported ${result.length} roster ${result.length === 1 ? 'entry' : 'entries'}.`;
  });
  const loginFields = () => [
    label('Username', input('username', { required: true, autocomplete: 'off', maxlength: 128 })),
    label('Temporary password', input('password', { required: true, type: 'password', autocomplete: 'new-password', maxlength: 256 })),
  ];
  function accountForm(role) {
    return formWith(`Create ${role} login`, [...(role === 'student' ? selectStudent() : []), ...loginFields()], async data => {
      const body = { role, username: String(data.get('username')).trim(), password: data.get('password') };
      if (role === 'student') Object.assign(body, { sectionId: Number(data.get('sectionId')), studentId: Number(data.get('studentId')) });
      await action('/api/admin/accounts', body);
    }, 'Portal login created.');
  }
  const assignmentForm = formWith('Assign teacher', [
    label('Section', sectionSelect()),
    label('Subject', input('subject', { required: true, maxlength: 100 })),
    label('Teacher', chooser('teacherId', optionList(setup.teachers, item => item.username), 'Choose a teacher')),
  ], async data => { await action('/api/admin/assignments', {
    sectionId: Number(data.get('sectionId')), teacherId: Number(data.get('teacherId')), subject: data.get('subject'),
  }); }, 'Teacher assigned.');

  function coverageForm() {
    const subjects = new Map(setup.assignments.map(({ subject }) => [subject.toLowerCase(), subject]));
    if (!setup.teachers.length || !subjects.size) {
      return h('p', {}, 'Create a teacher login and a teaching assignment to configure coverage eligibility.');
    }
    const saved = new Map((setup.coverageEligibility ?? []).map(record => [record.teacherId, record]));
    const teacher = chooser('teacherId', optionList(setup.teachers, item => item.username), 'Choose a teacher');
    const active = input('coverage-active', { type: 'checkbox' });
    const choices = [...subjects.values()].sort((a, b) => a.localeCompare(b)).map(subject => ({
      subject, checkbox: input('subject', { type: 'checkbox', value: subject }),
    }));
    const controls = h('fieldset', { disabled: true, className: 'coverage-choices' },
      label('Active for substitute coverage', active),
      h('fieldset', {}, h('legend', {}, 'Approved subjects'), choices.map(({ subject, checkbox }) => label(subject, checkbox))),
      h('button', { type: 'submit', className: 'primary' }, 'Save coverage eligibility'));
    const status = h('p', { role: 'status' });
    teacher.addEventListener('change', () => {
      const record = saved.get(Number(teacher.value));
      controls.disabled = !teacher.value;
      active.checked = record?.active ?? false;
      const approved = new Set(record?.subjects.map(subject => subject.toLowerCase()));
      for (const { subject, checkbox } of choices) checkbox.checked = approved.has(subject.toLowerCase());
      status.textContent = '';
    });
    let saving = false;
    return h('form', { onsubmit: async event => {
      event.preventDefault();
      if (saving || !teacher.value) return;
      const teacherId = Number(teacher.value);
      const value = { teacherId, active: active.checked, subjects: choices.filter(({ checkbox }) => checkbox.checked)
        .map(({ subject }) => subject), version: saved.get(teacherId)?.version ?? 0 };
      saving = teacher.disabled = controls.disabled = true;
      status.textContent = 'Saving coverage eligibility…';
      try {
        const result = await action('/api/admin/coverage-eligibility', value, 'PUT');
        saved.set(teacherId, { ...value, version: result.version });
        status.textContent = 'Coverage eligibility saved.';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        saving = teacher.disabled = controls.disabled = false;
      }
    } }, h('p', { className: 'muted' }, 'Approve subjects individually. These settings do not assign a class or grant register access.'),
    label('Teacher', teacher), controls, status);
  }
  const scheduleForm = formWith('Schedule class', [
    label('Teaching assignment', chooser('assignmentId', optionList(setup.assignments, item =>
      `${item.subject}, ${item.sectionName} (${setup.teachers.find(teacher => teacher.id === item.teacherId)?.username ?? 'teacher'})`), 'Choose an assignment')),
    label('Date', input('date', { type: 'date', required: true })),
    label('Period', input('period', { required: true, maxlength: 32 })),
  ], async data => { await action('/api/admin/schedule', {
    assignmentId: Number(data.get('assignmentId')), date: data.get('date'), period: data.get('period'),
  }); }, 'Class scheduled and roster captured.');
  const cutoffForm = formWith('Save cutoff', [
    label('Required attendance (%)', input('cutoff', { type: 'number', min: 0, max: 100, step: '0.01', value: setup.cutoff, required: true })),
  ], async data => { await action('/api/admin/cutoff', { cutoff: Number(data.get('cutoff')) }); }, 'Attendance cutoff saved.');
  const excuseForm = formWith('Approve date range', [
    ...selectStudent(),
    label('First date', input('firstDate', { type: 'date', required: true })),
    label('Last date', input('lastDate', { type: 'date', required: true })),
    label('Reason', input('reason', { required: true, maxlength: 500 })),
  ], async data => { await action('/api/admin/excuses', {
    studentId: Number(data.get('studentId')), firstDate: data.get('firstDate'),
    lastDate: data.get('lastDate'), reason: data.get('reason'),
  }); }, 'Excused date range saved.');

  const correctionRows = pending.map(item => h('details', { className: 'setup-group' },
    h('summary', {}, `${item.studentName} (roll ${item.rollNumber}), ${item.subject}, ${item.date}, period ${item.period}`),
    h('p', {}, item.reason),
    formWith('Save decision', [
      label('Decision', chooser('decision', [h('option', { value: 'approved' }, 'Approve and mark present'),
        h('option', { value: 'declined' }, 'Decline')], 'Choose a decision')),
      label('Decision reason', input('reason', { required: true, maxlength: 500 })),
    ], async data => { await action(`/api/corrections/${item.id}`, {
      decision: data.get('decision'), reason: data.get('reason'),
    }, 'PUT'); }, 'Correction request resolved.')));
  const countEntries = Object.entries(states).map(([state, title]) => {
    const button = h('button', { type: 'button', className: 'count-filter',
      'aria-label': `Filter classes by ${title}`, onclick: () => {
        statusFilter.value = statusFilter.value === state ? '' : state;
        drawSessions();
      } }, sessions.filter(item => item.state === state).length);
    countButtons.set(state, button);
    return h('div', { 'data-state': state }, h('dt', {}, title), h('dd', {}, button));
  });
  const scheduleGroup = setupGroup('Schedule a class', scheduleForm);

  root.replaceChildren(h('div', { className: 'admin-view' },
    h('section', { className: 'admin-overview' }, h('h2', {}, 'Class submissions'),
      h('dl', { className: 'submission-counts' }, countEntries),
      h('div', { className: 'filters' }, label('Search classes', search), label('Section', sectionFilter), label('Status', statusFilter), clear),
      h('div', { className: 'staff-results' }, resultCount), register),
    h('section', { className: 'admin-setup' }, h('h2', {}, 'Register setup'),
      h('p', { className: 'setup-summary' },
        `${setup.sections.length} ${setup.sections.length === 1 ? 'section' : 'sections'}, ${setup.teachers.length} ${setup.teachers.length === 1 ? 'teacher' : 'teachers'}`),
      scheduleGroup,
      setupGroup('Import a roster', rosterForm),
      setupGroup('Create a section', sectionForm),
      setupGroup('Assign a teacher', assignmentForm),
      setupGroup('Manage substitute eligibility', coverageForm()),
      setupGroup('Create a teacher login', accountForm('teacher')),
      setupGroup('Create a student login', accountForm('student')),
      setupGroup('Set the attendance cutoff', cutoffForm),
      setupGroup('Approve an excused absence', excuseForm)),
    h('section', { className: 'correction-inbox' }, h('h2', {}, 'Correction requests'),
      correctionRows.length ? correctionRows : h('p', { className: 'muted' }, 'No pending correction requests.'))));
  drawSessions();
}

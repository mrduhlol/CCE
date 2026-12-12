import { registerLayout, scanRegister } from './scan.mjs';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const { maxRows } = registerLayout(0);
const states = {
  awaiting_upload: 'Awaiting attendance',
  in_review: 'In review',
  published: 'Published',
  cancelled: 'Cancelled',
};
const markLabels = { '': 'Unmarked', present: 'Present', absent: 'Absent', excused: 'Excused' };
const cornerLabels = ['top left', 'top right', 'bottom right', 'bottom left'];

function sessionCaption(session) {
  return `${session.sectionName}, ${session.date}, period ${session.period}`;
}

function todayKey() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, '0')).join('-');
}

const classDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const unfinished = session => session.state === 'in_review' || session.state === 'awaiting_upload';
const queues = {
  due: ['Needs attendance', (session, today) => unfinished(session) && session.date <= today],
  upcoming: ['Upcoming', (session, today) => unfinished(session) && session.date > today],
  closed: ['Closed', session => !unfinished(session)],
  all: ['All classes', () => true],
};

export function teacherSessionQueue(sessions, today, { queue = 'due', search = '', section = '', subject = '', state = '' } = {}) {
  const query = search.trim().toLowerCase();
  return sessions.filter(session => queues[queue][1](session, today) &&
    (!section || session.sectionName === section) && (!subject || session.subject === subject) &&
    (!state || session.state === state) &&
    (!query || `${session.subject} ${sessionCaption(session)}`.toLowerCase().includes(query)))
    .sort((first, second) => (queue === 'upcoming' ? first.date.localeCompare(second.date) : second.date.localeCompare(first.date)) ||
      String(first.period).localeCompare(String(second.period), undefined, { numeric: true }));
}

function photoUrl(value) {
  return typeof value === 'string' && value.length <= 7_000_000 &&
    /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

async function loadImage(src) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

async function readPhoto(file) {
  const png = file.type === 'image/png';
  if ((!png && file.type !== 'image/jpeg') || file.size > MAX_PHOTO_BYTES) {
    throw new Error('Choose a JPEG or PNG photo up to 5 MB.');
  }
  const signature = png ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255];
  const bytes = new Uint8Array(await file.slice(0, signature.length).arrayBuffer());
  if (!signature.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Choose a valid JPEG or PNG photo.');
  }
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('The photo could not be read.'));
    reader.readAsDataURL(file);
  });
  return { src, image: await loadImage(src) };
}

function registerCanvas(h, session, instructions) {
  const layout = registerLayout(session.roster.length);
  const canvas = h('canvas', { width: layout.width, height: layout.height });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, layout.width, layout.height);
  ctx.fillStyle = '#000';
  ctx.font = 'bold 28px sans-serif';
  ctx.fillText('Attendance register', 46, 60);
  ctx.font = '16px sans-serif';
  ctx.fillText(`${session.subject} · ${sessionCaption(session)}`, 46, 88, 700);
  if (instructions) {
    ctx.font = '14px sans-serif';
    ctx.fillText('Fill one box per student. Record excused students in the online editor.', 46, 111, 700);
  }
  if (layout.rows.length) {
    const [present, absent] = layout.rows[0].boxes;
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Present', present.x + present.w / 2, 132);
    ctx.fillText('Absent', absent.x + absent.w / 2, 132);
    ctx.textAlign = 'start';
  }
  ctx.font = '15px sans-serif';
  ctx.lineWidth = layout.strokeWidth;
  for (const [index, { nameArea, boxes }] of layout.rows.entries()) {
    const { rollNumber, name } = session.roster[index];
    ctx.fillText(`${rollNumber}    ${name}`, nameArea.x, nameArea.y + 16, nameArea.w);
    for (const { x, y, w, h } of boxes) ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
  return canvas;
}

// Embed the complete sheet at A4 size so browser print margins cannot shift the boxes.
function registerPdf(canvas) {
  const jpeg = atob(canvas.toDataURL('image/jpeg', 0.97).split(',')[1]);
  const image = Uint8Array.from(jpeg, byte => byte.charCodeAt(0));
  const pageWidth = 595.276;
  const pageHeight = 841.89;
  const draw = `q\n${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Sheet Do\nQ\n`;
  const objects = [
    ['<< /Type /Catalog /Pages 2 0 R >>'],
    ['<< /Type /Pages /Count 1 /Kids [3 0 R] >>'],
    [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Sheet 4 0 R >> >> /Contents 5 0 R >>`],
    [`<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.length} >>\nstream\n`, image, '\nendstream'],
    [`<< /Length ${draw.length} >>\nstream\n${draw}endstream`],
  ];
  const parts = ['%PDF-1.4\n'];
  const offsets = ['0000000000 65535 f \n'];
  let length = parts[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(length).padStart(10, '0')} 00000 n \n`);
    const chunks = [`${index + 1} 0 obj\n`, ...object, '\nendobj\n'];
    parts.push(...chunks);
    length += chunks.reduce((total, chunk) => total + chunk.length, 0);
  }
  parts.push(`xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

function cropMarks(h, image, boxes) {
  const [present, absent] = boxes;
  const left = Math.floor(present.x * image.naturalWidth) - 4;
  const top = Math.floor(Math.min(present.y, absent.y) * image.naturalHeight) - 2;
  const right = Math.ceil((absent.x + absent.w) * image.naturalWidth) + 4;
  const bottom = Math.ceil(Math.max(present.y + present.h, absent.y + absent.h) * image.naturalHeight) + 2;
  const width = right - left;
  const height = bottom - top;
  const canvas = h('canvas', { width: width * 2, height: height * 2 });
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, left, top, width, height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

export async function render({ root, api, h, notify, signal }) {
  const view = h('section', { className: 'teacher-view' });
  root.replaceChildren(view);
  const button = (label, action, attrs = {}) =>
    h('button', { type: 'button', ...attrs, onclick: action }, label);
  const report = (error, fallback) => notify(error.message || fallback, 'error');
  const today = todayKey();
  const filters = { queue: 'due', search: '', section: '', subject: '', state: '' };
  let activePane = 'queue';
  let requestState = 'pending';
  let requestSearch = '';
  let returnToSession;
  let mayLeave = () => true;
  root.addEventListener('portal:leave', event => {
    if (!mayLeave()) event.preventDefault();
  }, { signal });

  async function showSessions({ focusInbox = false } = {}) {
    const loading = h('p', { role: 'status' }, 'Loading sessions…');
    const list = h('section', { className: 'teacher-sessions', id: 'teacher-register-queue' }, loading);
    const corrections = h('section', { className: 'panel correction-inbox', id: 'teacher-correction-inbox' });
    const paneButtons = new Map();
    function switchPane(pane) {
      activePane = pane;
      list.hidden = pane !== 'queue';
      corrections.hidden = pane !== 'corrections';
      for (const [key, control] of paneButtons) control.setAttribute('aria-pressed', String(key === pane));
    }
    for (const [pane, label, panel] of [['queue', 'Register queue', list], ['corrections', 'Correction inbox', corrections]]) {
      paneButtons.set(pane, button(label, () => switchPane(pane), { 'aria-controls': panel.id }));
    }
    view.replaceChildren(h('nav', { className: 'teacher-desk-nav', 'aria-label': 'Teaching desk' }, [...paneButtons.values()]), list, corrections);
    switchPane(activePane);
    try {
      const [sessions, requests] = await Promise.all([api('/api/sessions'), api('/api/corrections')]);
      const pending = requests.filter(request => request.state === 'pending');
      paneButtons.get('corrections').append(h('span', { className: 'teacher-nav-count' }, pending.length));
      const requestList = h('div', { className: 'teacher-request-list' });
      const requestResult = h('p', { className: 'staff-results muted', role: 'status' });
      const noRequests = h('p', { className: 'empty-state' }, 'No correction requests match these filters.');
      const requestFilter = h('select', { value: requestState, onchange: event => {
        requestState = event.target.value;
        updateRequests();
      } }, [['pending', 'Pending'], ['resolved', 'Resolved'], ['all', 'All requests']]
        .map(([value, label]) => h('option', { value }, label)));
      const requestQuery = h('input', { type: 'search', value: requestSearch, placeholder: 'Student, roll number or subject',
        oninput: event => { requestSearch = event.target.value; updateRequests(); } });
      const requestsByRow = new Map();
      const inboxHeading = h('h2', { tabindex: '-1' }, 'Correction requests');
      corrections.append(inboxHeading, h('div', { className: 'filters teacher-filters' },
        h('label', {}, 'Search requests', requestQuery), h('label', {}, 'Request status', requestFilter)),
      requestResult, noRequests, requestList);
      for (const request of requests) {
        const summary = h('summary', {},
          h('span', {}, h('strong', {}, request.studentName), h('small', {}, request.subject, ' · ',
            h('time', { datetime: request.date }, classDay.format(Date.parse(request.date))), ` · Period ${request.period}`)),
          h('span', { className: 'badge', 'data-state': request.state === 'pending' ? 'in_review' :
            request.state === 'approved' ? 'published' : 'cancelled' },
          request.state[0].toUpperCase() + request.state.slice(1)));
        const message = h('div', {}, h('h3', {}, 'Student request'), h('p', {}, request.reason));
        if (request.state !== 'pending') {
          requestsByRow.set(request, h('details', {}, summary, h('div', { className: 'teacher-request-body' }, message,
            request.decisionReason && h('div', {}, h('h3', {}, 'Decision reason'), h('p', {}, request.decisionReason)))));
          continue;
        }
        const reason = h('textarea', { required: true, rows: 2, maxlength: 750 });
        const evidence = h('div', { className: 'teacher-request-evidence', 'aria-live': 'polite' });
        const open = button('View recorded mark', async () => {
          open.disabled = true;
          try {
            const detail = await api(`/api/sessions/${request.sessionId}`);
            const publication = detail.history.filter(entry => entry.action === 'publish').at(-1);
            const status = publication?.marks.find(mark => mark.studentId === request.studentId)?.status;
            evidence.replaceChildren(h('p', {}, status ? `Published mark: ${markLabels[status]}` : 'No published mark.'));
            if (photoUrl(publication?.photo)) {
              const original = h('img', { src: publication.photo, alt: 'Register photo from the published attendance record' });
              evidence.append(h('details', {}, h('summary', {}, 'View full register photo'), original));
              if (publication.photo === detail.photo && detail.photoCorners) {
                try {
                  const image = await loadImage(publication.photo);
                  const result = scanRegister(image, detail.photoCorners, detail.roster, { preview: true });
                  const row = result.find(mark => mark.studentId === request.studentId);
                  if (row) evidence.prepend(h('img', {
                    src: cropMarks(h, await loadImage(result.previewDataUrl), row.boxes),
                    alt: 'Present and absent boxes for this correction request',
                  }));
                } catch {
                  evidence.querySelector('details').open = true;
                }
              } else {
                evidence.querySelector('details').open = true;
              }
            }
          } catch (error) {
            report(error, 'The recorded mark could not be opened.');
          } finally {
            open.disabled = false;
          }
        });
        const approve = h('button', { type: 'submit', value: 'approved', className: 'primary' }, 'Approve and mark present');
        const decline = h('button', { type: 'submit', value: 'declined' }, 'Decline');
        const form = h('form', { onsubmit: async event => {
          event.preventDefault();
          const decision = event.submitter?.value;
          if (!decision) return;
          approve.disabled = decline.disabled = true;
          try {
            await api(`/api/corrections/${request.id}`, {
              method: 'PUT', body: { decision, reason: reason.value },
            });
            notify(decision === 'approved' ? 'Attendance corrected.' : 'Correction request declined.');
            if (corrections.parentNode === view) await showSessions({ focusInbox: activePane === 'corrections' });
          } catch (error) {
            report(error, 'The request could not be resolved.');
          } finally {
            approve.disabled = decline.disabled = false;
          }
        } }, h('label', {}, 'Decision reason', reason), h('div', { className: 'actions' }, approve, decline));
        requestsByRow.set(request, h('details', {}, summary, h('div', { className: 'teacher-request-body' },
          h('p', { className: 'muted' }, `Roll number ${request.rollNumber}`), message, open, evidence, form)));
      }

      function updateRequests() {
        const query = requestSearch.trim().toLowerCase();
        const visible = requests.filter(request => (requestState === 'all' || (requestState === 'pending') === (request.state === 'pending')) &&
          (!query || `${request.studentName} ${request.rollNumber} ${request.subject} ${request.date}`.toLowerCase().includes(query)));
        requestList.replaceChildren(...visible.map(request => requestsByRow.get(request)));
        requestResult.textContent = `${visible.length} ${visible.length === 1 ? 'request' : 'requests'}`;
        noRequests.hidden = visible.length > 0;
      }
      updateRequests();
      if (focusInbox && activePane === 'corrections') inboxHeading.focus();

      const search = h('input', { type: 'search', value: filters.search, placeholder: 'Subject, section or date',
        oninput: event => { filters.search = event.target.value; refresh(); } });
      const picker = (key, all, options) => h('select', { value: filters[key], onchange: event => {
        filters[key] = event.target.value;
        refresh();
      } }, h('option', { value: '' }, all), options.map(([value, label]) => h('option', { value }, label)));
      const distinct = key => [...new Set(sessions.map(session => session[key]))].sort().map(value => [value, value]);
      const section = picker('section', 'All sections', distinct('sectionName'));
      const subject = picker('subject', 'All subjects', distinct('subject'));
      const status = picker('state', 'All statuses', Object.entries(states));
      const count = h('p', { className: 'staff-results muted', role: 'status' });
      const rows = h('div', { className: 'teacher-queue-rows' });
      const clear = button('Clear filters', () => {
        filters.search = filters.section = filters.subject = filters.state = '';
        search.value = section.value = subject.value = status.value = '';
        refresh();
        search.focus();
      });
      let opening = false;
      function openButton(session, label, attrs) {
        const control = button(label, async () => {
          if (opening) return;
          control.disabled = opening = true;
          try {
            const detail = await api(`/api/sessions/${session.id}`);
            if (list.parentNode === view && activePane === 'queue') {
              returnToSession = session.id;
              showEditor(detail);
            }
          } catch (error) {
            report(error, 'The session could not be opened.');
          } finally {
            control.disabled = opening = false;
          }
        }, attrs);
        return control;
      }
      const cards = new Map(sessions.map(session => [session.id, h('article', { className: 'teacher-session' },
          h('div', { className: 'teacher-session-copy' },
            h('h3', {}, session.subject),
            h('p', { className: 'muted' }, `${session.sectionName} · Period ${session.period}`),
          ),
          h('div', { className: 'teacher-session-actions' },
            h('p', { className: 'badge', 'data-state': session.state }, states[session.state]),
            openButton(session, session.state === 'in_review' ? 'Continue draft' :
              unfinished(session) ? 'Open attendance' : 'View register', { 'data-session-id': session.id })),
        )]));
      const tabs = new Map(Object.entries(queues).map(([key, [label]]) => [key,
        button(label, () => { filters.queue = key; refresh(); })]));
      const due = teacherSessionQueue(sessions, today);
      const next = due.find(session => session.date === today && session.state === 'in_review') ?? due[0] ??
        teacherSessionQueue(sessions, today, { queue: 'upcoming' })[0];
      const brief = h('div', { className: 'teacher-brief' }, h('div', {},
        h('h2', {}, next ? (next.date > today ? 'Next scheduled class' : next.state === 'in_review' ? 'Continue taking attendance' : 'Class to mark') :
          'Attendance queue is clear'),
        next ? h('p', {}, next.subject, ' · ', sessionCaption(next)) :
          h('p', {}, 'New classes will appear when they’re scheduled.')),
      next && openButton(next, next.date > today ? 'View upcoming register' :
        next.state === 'in_review' ? 'Continue draft' : 'Take attendance', { className: 'primary' }));
      const empty = h('p', { className: 'empty-state', hidden: true }, 'No classes match these filters.');
      function refresh() {
        const visible = teacherSessionQueue(sessions, today, filters);
        const groups = new Map();
        for (const session of visible) {
          if (!groups.has(session.date)) groups.set(session.date, []);
          groups.get(session.date).push(cards.get(session.id));
        }
        rows.replaceChildren(...[...groups].map(([date, classRows]) => h('section', { className: 'teacher-date-group' },
          h('h3', {}, h('time', { datetime: date }, date === today ? 'Today' : classDay.format(Date.parse(date)))), classRows)));
        for (const [key, control] of tabs) control.setAttribute('aria-pressed', String(filters.queue === key));
        empty.hidden = visible.length > 0;
        empty.textContent = !sessions.length ? 'Scheduled classes will appear here when your administrator assigns them.' :
          'No classes match this queue and its filters.';
        clear.hidden = !filters.search && !filters.section && !filters.subject && !filters.state;
        count.textContent = `${visible.length} ${visible.length === 1 ? 'class' : 'classes'}`;
      }
      list.replaceChildren(brief, h('div', { className: 'teacher-register-panel' },
        h('h2', {}, 'Class registers'), h('div', { className: 'teacher-queue-tabs', role: 'group', 'aria-label': 'Class queues' }, [...tabs.values()]),
        h('div', { className: 'teacher-filters filters' },
          h('label', {}, 'Search classes', search), h('label', {}, 'Section', section),
          h('label', {}, 'Subject', subject), h('label', {}, 'Status', status), clear), count, rows, empty));
      refresh();
      if (returnToSession) {
        (rows.querySelector(`[data-session-id="${returnToSession}"]`) ?? paneButtons.get('queue')).focus();
        returnToSession = undefined;
      }
    } catch (error) {
      report(error, 'Sessions could not be loaded.');
      switchPane('queue');
      list.replaceChildren(h('p', {}, 'Sessions could not be loaded.'), button('Try again', showSessions));
    }
  }

  function showEditor(initial) {
    let session = initial;
    let photo = session.photo;
    let photoCorners = session.photoCorners;
    let saving = false;
    let stale = false;
    const marks = new Map(session.marks.map(({ studentId, status }) => [studentId, status]));
    const flags = new Map((session.review ?? []).map(id => [id, { message: 'Review this mark against the attached photo.' }]));
    const scans = new Map();
    const hasPublication = () => session.history.some(entry => entry.action === 'publish');
    const cancelled = session.state === 'cancelled';
    let cancelledConflict = false;
    const state = h('p', { className: 'badge' }, states[session.state]);
    const progress = h('p', { role: 'status' });
    const meter = h('progress', { max: Math.max(1, session.roster.length), 'aria-label': 'Roster marked' });
    const tally = h('dl', { className: 'teacher-mark-tally' });
    const saveStatus = h('p', { className: 'teacher-save-status', role: 'status' });
    const tbody = h('tbody');
    const history = h('section', { className: 'panel teacher-history' });
    const attached = h('div', { className: 'teacher-attached-photo' });
    const reason = h('textarea', { rows: 2, maxlength: 1000 });
    const reasonField = h('label', {}, 'Correction reason', reason);
    const scanPanel = h('details', { className: 'teacher-scan' });
    const back = button('Back to sessions', () => {
      if (!mayLeave()) return;
      window.removeEventListener('beforeunload', beforeUnload);
      mayLeave = () => true;
      showSessions();
    });
    const draft = button('Save draft', () => save(false));
    const publish = button('Publish attendance', () => save(true), { className: 'primary' });
    const compare = button('Compare saved changes', compareSaved);
    const conflict = h('div', { className: 'notice', hidden: true },
      h('p', {}, 'This register changed since you opened it. Compare the saved changes before trying again.'), compare);
    const fieldset = h('fieldset', { className: 'teacher-editor-fields' });
    const rows = new Map();
    const searchRoster = h('input', { type: 'search', placeholder: 'Name or roll number', oninput: filterRoster });
    const filterMark = h('select', { onchange: filterRoster }, [['all', 'Everyone'], ['unmarked', 'Unmarked'],
      ['review', 'Needs review'], ...Object.entries(markLabels).filter(([key]) => key)]
      .map(([value, label]) => h('option', { value }, label)));
    const rosterResult = h('p', { className: 'staff-results muted', role: 'status' });
    const emptyRoster = h('p', { className: 'empty-state', hidden: true }, 'No students match these filters.');
    const canScan = session.roster.length > 0 && session.roster.length <= maxRows;
    const markUnmarked = button('Mark unmarked present', () => {
      for (const { id } of session.roster) {
        if (!marks.has(id) && !flags.has(id)) {
          marks.set(id, 'present');
          updateRow(id);
        }
      }
      updateProgress();
    });

    function dirty() {
      if (cancelled || cancelledConflict) return false;
      return photo !== session.photo || JSON.stringify(photoCorners) !== JSON.stringify(session.photoCorners) ||
        Boolean(reason.value.trim()) || marks.size !== session.marks.length ||
        session.marks.some(mark => marks.get(mark.studentId) !== mark.status) ||
        flags.size !== (session.review?.length ?? 0) || (session.review ?? []).some(id => !flags.has(id));
    }

    function beforeUnload(event) {
      if (!dirty() && !saving) return;
      event.preventDefault();
      event.returnValue = '';
    }

    mayLeave = () => {
      if (saving) { notify('Wait for the save to finish before leaving this register.', 'error'); return false; }
      return !dirty() || window.confirm('Leave this register and discard unsaved changes?');
    };

    function filterRoster() {
      const query = searchRoster.value.trim().toLowerCase();
      const filter = filterMark.value;
      let visible = 0;
      for (const student of session.roster) {
        const { row } = rows.get(student.id);
        const mark = marks.get(student.id);
        const matches = filter === 'all' || (filter === 'review' ? flags.has(student.id) :
          filter === 'unmarked' ? !mark : mark === filter);
        row.hidden = !matches || (query && !`${student.name} ${student.rollNumber}`.toLowerCase().includes(query));
        if (!row.hidden) visible++;
      }
      emptyRoster.hidden = visible > 0;
      rosterResult.textContent = `${visible} of ${session.roster.length} students`;
    }

    function updateProgress() {
      const remaining = session.roster.length - marks.size;
      progress.textContent = `${marks.size} of ${session.roster.length} marked${flags.size ? `, ${flags.size} to review` : ''}`;
      meter.value = marks.size;
      const counts = { present: 0, absent: 0, excused: 0, unmarked: remaining, review: flags.size };
      for (const mark of marks.values()) counts[mark]++;
      const captions = { ...markLabels, unmarked: 'Unmarked', review: 'To review' };
      tally.replaceChildren(...Object.entries(counts).map(([key, value]) => h('div', { 'data-mark': key },
        h('dt', {}, captions[key]), h('dd', {}, value))));
      filterRoster();
      if (dirty() || saving) window.addEventListener('beforeunload', beforeUnload, { signal });
      else window.removeEventListener('beforeunload', beforeUnload);
      if (!saving) saveStatus.textContent = cancelled || cancelledConflict ? '' : dirty() ? 'Unsaved changes' :
        session.state === 'in_review' ? 'Draft saved' : session.state === 'published' ? 'Attendance published' : '';
      draft.disabled = saving || stale;
      publish.disabled = saving || stale || remaining > 0 || !session.roster.length || flags.size > 0 ||
        (hasPublication() && !reason.value.trim());
      markUnmarked.disabled = !session.roster.some(({ id }) => !marks.has(id) && !flags.has(id));
    }

    function updateRow(studentId) {
      const { select, review, row } = rows.get(studentId);
      const flag = flags.get(studentId);
      select.value = marks.get(studentId) ?? '';
      row.dataset.mark = select.value || 'unmarked';
      review.replaceChildren();
      const scan = scans.get(studentId);
      if (scan) {
        review.append(h('details', { open: Boolean(flag) }, h('summary', {}, 'View marks from photo'),
          h('img', { src: scan, alt: 'Present and absent boxes from the photo' })));
      }
      if (!flag) return;
      review.append(h('p', {}, flag.message));
      if (select.value) review.append(button('Confirm mark', () => {
        flags.delete(studentId);
        updateRow(studentId);
        updateProgress();
        const next = [...rows.values()].find(item => !item.row.hidden && item.row.querySelector('.teacher-row-review button'));
        (row.hidden ? next?.select ?? filterMark : select).focus();
      }, { 'aria-label': `Confirm mark for ${session.roster.find(student => student.id === studentId).name}` }));
    }

    function updateDetails() {
      state.textContent = states[session.state];
      state.dataset.state = session.state;
      reasonField.hidden = !hasPublication();
      publish.textContent = hasPublication() ? 'Publish correction' : 'Publish attendance';
      history.replaceChildren(h('h2', {}, 'Publication history'));
      if (!session.history.length) history.append(h('p', {}, 'No publications yet.'));
      for (const entry of [...session.history].reverse()) {
        const when = new Date(entry.createdAt);
        const title = entry.action === 'cancel' ? 'Cancelled' : 'Published';
        const summary = new Map(entry.marks.map(({ studentId, status }) => [studentId, status]));
        history.append(h('details', {},
          h('summary', {}, `${title} · ${when.toLocaleString()}`),
          h('p', {}, `Version ${entry.version} · ${entry.actorUsername || 'Account ' + entry.actorId}`),
          entry.reason ? h('p', {}, entry.reason) : null,
          h('ul', {}, ...session.roster.map(student => h('li', {},
            `${student.rollNumber} · ${student.name} · ${markLabels[summary.get(student.id) ?? '']}`,
          ))),
        ));
      }
      attached.replaceChildren();
      if (photoUrl(photo)) attached.append(h('details', {},
        h('summary', {}, 'Attendance photo'),
        h('img', { src: photo, alt: 'Attached attendance register photo', loading: 'lazy' }),
      ));
      updateProgress();
    }

    async function compareSaved() {
      if (saving) return;
      saving = fieldset.disabled = back.disabled = true;
      try {
        const latest = await api(`/api/sessions/${session.id}`);
        if (latest.state === 'cancelled') {
          cancelledConflict = true;
          scanPanel.inert = true;
          state.textContent = states.cancelled;
          state.dataset.state = 'cancelled';
          conflict.replaceChildren(h('p', {}, 'This class was cancelled. Your edits are still available for reference.'));
          return;
        }
        if (latest.roster.length !== session.roster.length || latest.roster.some(student => !rows.has(student.id))) {
          conflict.replaceChildren(h('p', {}, 'The saved roster changed. Keep this register open while you check the new roster.'));
          return;
        }
        const base = new Map(session.marks.map(mark => [mark.studentId, mark.status]));
        const saved = new Map(latest.marks.map(mark => [mark.studentId, mark.status]));
        const baseReview = new Set(session.review);
        const savedReview = new Set(latest.review);
        const takeSaved = [];
        const differences = [];
        for (const { id, name, rollNumber } of session.roster) {
          const localChanged = marks.get(id) !== base.get(id) || flags.has(id) !== baseReview.has(id);
          const savedChanged = saved.get(id) !== base.get(id) || savedReview.has(id) !== baseReview.has(id);
          if (!localChanged) takeSaved.push(id);
          else if (savedChanged && (marks.get(id) !== saved.get(id) || flags.has(id) !== savedReview.has(id))) {
            const describe = (mark, needsReview) => markLabels[mark ?? ''] + (needsReview ? ' (needs review)' : '');
            differences.push(`${name} (${rollNumber}): saved ${describe(saved.get(id), savedReview.has(id))}, yours ${describe(marks.get(id), flags.has(id))}`);
          }
        }
        const samePhoto = (first, second) => first.photo === second.photo &&
          JSON.stringify(first.photoCorners) === JSON.stringify(second.photoCorners);
        const localPhoto = { photo, photoCorners };
        const changedPhoto = !samePhoto(localPhoto, session);
        if (changedPhoto && !samePhoto(latest, session) && !samePhoto(localPhoto, latest)) {
          differences.push('The saved register has a different photo or crop.');
        }
        if (differences.length && !window.confirm(`Both versions changed these items:\n\n${differences.join('\n')}\n\nKeep your edits for these items? You can review everything before saving.`)) return;
        for (const id of takeSaved) {
          if (saved.has(id)) marks.set(id, saved.get(id));
          else marks.delete(id);
          if (savedReview.has(id)) flags.set(id, { message: 'Review this mark against the attached photo.' });
          else flags.delete(id);
        }
        if (!changedPhoto && !samePhoto(localPhoto, latest)) {
          photo = latest.photo;
          photoCorners = latest.photoCorners;
          scans.clear();
        }
        session = latest;
        stale = false;
        conflict.hidden = true;
        for (const id of rows.keys()) updateRow(id);
        updateDetails();
        notify('Saved changes loaded. Review the roster before saving.');
        heading.focus();
      } catch (error) {
        report(error, 'The saved register could not be opened.');
      } finally {
        saving = back.disabled = false;
        fieldset.disabled = cancelled || cancelledConflict;
        updateProgress();
      }
    }

    async function save(publishing) {
      if (saving || stale || (publishing && publish.disabled)) return;
      const body = {
        version: session.version,
        publish: publishing,
        marks: Array.from(marks, ([studentId, status]) => ({ studentId, status })),
        review: [...flags.keys()],
      };
      if (photo !== session.photo) body.photo = photo;
      if (photoCorners !== session.photoCorners) body.photoCorners = photoCorners;
      if (publishing && reason.value.trim()) body.reason = reason.value.trim();
      saving = true;
      fieldset.disabled = back.disabled = true;
      saveStatus.textContent = publishing ? 'Publishing attendance…' : 'Saving draft…';
      try {
        session = await api(`/api/sessions/${session.id}`, { method: 'PUT', body });
        photoCorners = session.photoCorners;
        if (publishing) reason.value = '';
        updateDetails();
        notify(publishing ? 'Attendance published.' : 'Draft saved.');
      } catch (error) {
        if (error.status === 409) {
          stale = true;
          conflict.hidden = false;
        }
        report(error, 'Attendance could not be saved.');
      } finally {
        saving = false;
        fieldset.disabled = back.disabled = false;
        updateProgress();
        if (stale) compare.focus();
      }
    }

    for (const student of session.roster) {
      const { id, rollNumber, name } = student;
      const select = h('select', {
        'aria-label': `Attendance for ${name}, roll ${rollNumber}`,
        onchange: () => {
          if (select.value) marks.set(id, select.value);
          else marks.delete(id);
          flags.delete(id);
          updateRow(id);
          updateProgress();
        },
      }, ...Object.entries(markLabels).map(([value, label]) => h('option', { value }, label)));
      select.disabled = cancelled;
      const review = h('div', { className: 'teacher-row-review' });
      const row = h('tr', {}, h('td', {}, rollNumber), h('th', { scope: 'row' }, name), h('td', {}, select, review));
      rows.set(id, { select, review, row });
      tbody.append(row);
      updateRow(id);
    }
    reason.addEventListener('input', updateProgress);

    function showScan() {
      const includeInstructions = h('input', { type: 'checkbox' });
      includeInstructions.checked = true;
      const scanArea = h('div');
      const status = h('p', { role: 'status' });
      let selection = 0;
      const file = h('input', {
        type: 'file', accept: 'image/jpeg,image/png',
        onchange: async () => {
          const request = ++selection;
          const chosen = file.files[0];
          scanArea.replaceChildren();
          status.textContent = '';
          if (!chosen) return;
          status.textContent = 'Loading photo…';
          try {
            const loaded = await readPhoto(chosen);
            if (cancelledConflict || request !== selection) return;
            status.textContent = '';
            chooseCorners(loaded, request);
          } catch (error) {
            if (cancelledConflict || request !== selection) return;
            status.textContent = 'The photo could not be opened. Choose a valid JPEG or PNG up to 5 MB.';
            file.value = '';
          }
        },
      });
      scanPanel.append(h('summary', {}, 'Scan a register photo'),
        h('div', { className: 'scan-controls' },
        h('p', {}, 'Print this class register on A4 at actual size. Photograph all four corners and check the subject, date and period before scanning.'),
        h('label', {}, includeInstructions, ' Include instructions on the register'),
        button('Download register PDF', () => {
          try {
            const canvas = registerCanvas(h, session, includeInstructions.checked);
            const url = URL.createObjectURL(registerPdf(canvas));
            h('a', { href: url, download: `attendance-register-${session.id}.pdf` }).click();
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
          } catch (error) {
            report(error, 'The register could not be prepared.');
          }
        }),
        h('label', {}, 'Register photo', file),
        status,
        scanArea));

      function chooseCorners({ src, image }, request) {
        const { naturalWidth, naturalHeight } = image;
        const scale = Math.min(1, 720 / Math.max(naturalWidth, naturalHeight));
        const corners = [];
        let keyboardPoint;
        let scanning = false;
        const canvas = h('canvas', {
          className: 'teacher-photo-preview',
          width: Math.max(1, Math.round(naturalWidth * scale)),
          height: Math.max(1, Math.round(naturalHeight * scale)),
          tabindex: '0',
          'aria-label': 'Register photo. Use arrow keys to move the corner and Enter to set it.',
          onkeydown: event => {
            const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
            const move = moves[event.key];
            if ((!move && event.key !== 'Enter' && event.key !== ' ') || scanning || corners.length === 4) return;
            event.preventDefault();
            const fromRight = corners.length === 1 || corners.length === 2;
            keyboardPoint ??= { x: naturalWidth * (fromRight ? .9 : .1), y: naturalHeight * (corners.length >= 2 ? .9 : .1) };
            if (!move) {
              addCorner(keyboardPoint.x, keyboardPoint.y);
              return;
            }
            const step = (event.shiftKey ? 12 : 1) / scale;
            keyboardPoint.x = Math.min(naturalWidth, Math.max(0, keyboardPoint.x + move[0] * step));
            keyboardPoint.y = Math.min(naturalHeight, Math.max(0, keyboardPoint.y + move[1] * step));
            feedback.textContent = `X ${Math.round(keyboardPoint.x)}, Y ${Math.round(keyboardPoint.y)}`;
            redraw();
          },
          onblur: () => { keyboardPoint = undefined; redraw(); },
          onclick: event => {
            const bounds = canvas.getBoundingClientRect();
            addCorner((event.clientX - bounds.left) / bounds.width * naturalWidth,
              (event.clientY - bounds.top) / bounds.height * naturalHeight);
          },
        });
        const ctx = canvas.getContext('2d');
        const prompt = h('p', { role: 'status' });
        const feedback = h('p', { role: 'status' });
        const x = h('input', { type: 'number', min: 0, max: naturalWidth });
        const y = h('input', { type: 'number', min: 0, max: naturalHeight });
        const add = button('Add corner', () => {
          const px = x.valueAsNumber;
          const py = y.valueAsNumber;
          if (!Number.isFinite(px) || !Number.isFinite(py) ||
              px < 0 || py < 0 || px > naturalWidth || py > naturalHeight) {
            feedback.textContent = 'Enter coordinates inside the photo.';
            return;
          }
          addCorner(px, py);
        });
        const undo = button('Undo last corner', () => {
          corners.pop();
          keyboardPoint = undefined;
          feedback.textContent = '';
          redraw();
        });
        const scan = button('Read marks', async () => {
          scanning = true;
          redraw();
          feedback.textContent = 'Reading marks…';
          try {
            const result = scanRegister(image, corners, session.roster, { preview: true });
            const rectified = await loadImage(result.previewDataUrl);
            if (cancelledConflict || request !== selection) return;
            if (saving) {
              feedback.textContent = 'Read the marks again after saving.';
              return;
            }
            for (const { studentId, status, flagged, boxes } of result) {
              const current = marks.get(studentId);
              scans.set(studentId, cropMarks(h, rectified, boxes));
              if (flagged || (current && current !== status)) {
                flags.set(studentId, {
                  message: flagged ? 'Check the photo and choose a mark.' : `Photo suggests ${markLabels[status].toLowerCase()}.`,
                });
              } else {
                if (!current) marks.set(studentId, status);
                flags.delete(studentId);
              }
              updateRow(studentId);
            }
            photo = src;
            photoCorners = corners.map(point => ({ ...point }));
            updateDetails();
            feedback.textContent = flags.size
              ? `Review ${flags.size} flagged ${flags.size === 1 ? 'row' : 'rows'} in the roster.`
              : 'Photo marks are ready to review in the roster.';
          } catch (error) {
            feedback.textContent = error.message || 'The photo could not be read.';
          } finally {
            scanning = false;
            redraw();
          }
        });

        function addCorner(px, py) {
          if (scanning || corners.length === 4) return;
          corners.push({ x: px, y: py });
          keyboardPoint = undefined;
          x.value = y.value = feedback.textContent = '';
          redraw();
        }

        function redraw() {
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          ctx.font = 'bold 12px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          for (const [index, point] of corners.entries()) {
            const px = Math.min(canvas.width - 10, Math.max(10, point.x / naturalWidth * canvas.width));
            const py = Math.min(canvas.height - 10, Math.max(10, point.y / naturalHeight * canvas.height));
            ctx.beginPath();
            ctx.arc(px, py, 10, 0, Math.PI * 2);
            ctx.fillStyle = '#154ac2';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(String(index + 1), px, py);
          }
          if (keyboardPoint) {
            const px = keyboardPoint.x * canvas.width / naturalWidth;
            const py = keyboardPoint.y * canvas.height / naturalHeight;
            ctx.beginPath();
            ctx.moveTo(px - 9, py);
            ctx.lineTo(px + 9, py);
            ctx.moveTo(px, py - 9);
            ctx.lineTo(px, py + 9);
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 4;
            ctx.stroke();
            ctx.strokeStyle = '#002c53';
            ctx.lineWidth = 2;
            ctx.stroke();
          }
          const complete = corners.length === 4;
          prompt.textContent = complete ? 'Four corners selected.' : `Select the ${cornerLabels[corners.length]} page corner.`;
          undo.disabled = scanning || !corners.length;
          x.disabled = y.disabled = add.disabled = scanning || complete;
          scan.disabled = cancelledConflict || scanning || !complete;
        }

        redraw();
        scanArea.replaceChildren(prompt, canvas, h('p', { className: 'muted' },
          'With the photo focused, move the crosshair with the arrow keys and press Enter to set a corner.'), h('details', {},
          h('summary', {}, 'Enter source pixel coordinates'),
          h('label', {}, 'X coordinate', x),
          h('label', {}, 'Y coordinate', y),
          add,
        ), h('div', { className: 'actions' }, undo, scan), feedback);
      }
    }

    if (canScan && !cancelled) showScan();
    const openScanner = canScan && !cancelled && button('Go to photo scan', () => {
      scanPanel.open = true;
      scanPanel.querySelector('summary').focus();
    });
    const rosterSection = h('section', { className: 'panel teacher-roster' },
      h('div', { className: 'section-heading' }, h('h2', {}, cancelled ? 'Attendance' : 'Attendance entry'),
        h('div', { className: 'actions' }, openScanner, !cancelled && session.roster.length ? markUnmarked : null)),
      h('div', { className: 'teacher-roster-progress' }, progress, meter), tally,
    );
    if (session.roster.length) {
      rosterSection.append(h('div', { className: 'filters teacher-roster-filters' },
        h('label', {}, 'Search roster', searchRoster), h('label', {}, 'Show roster rows', filterMark)), rosterResult,
        h('div', { className: 'table-wrap', tabindex: '0', 'aria-label': 'Student attendance marks' }, h('table', {},
        h('thead', {}, h('tr', {}, ...['Roll number', 'Student', 'Mark'].map(label => h('th', { scope: 'col' }, label)))),
        tbody,
      )), emptyRoster);
    } else {
      rosterSection.append(h('p', {}, 'This session has no students on its roster.'));
    }
    fieldset.append(h('div', { className: 'teacher-editor-layout' }, rosterSection, h('aside', { className: 'teacher-editor-tools' },
      canScan && !cancelled && scanPanel, !canScan && !cancelled && session.roster.length ? h('p', { className: 'muted' },
        `Register scanning supports up to ${maxRows} students. Enter attendance in the roster.`) : null, attached, history)));
    if (!cancelled) fieldset.append(conflict, reasonField, h('div', { className: 'actions editor-actions' }, saveStatus, draft, publish));
    updateDetails();
    const heading = h('h2', { tabindex: '-1' }, session.subject);
    view.replaceChildren(back, h('div', { className: 'teacher-editor-heading' },
      h('div', {}, heading, h('p', { className: 'muted' }, sessionCaption(session))), state), fieldset);
    heading.focus();
    if (canScan && photo && photoCorners) {
      const savedPhoto = photo;
      const savedCorners = photoCorners;
      void (async () => {
        try {
          const image = await loadImage(savedPhoto);
          if (cancelledConflict || saving || photo !== savedPhoto || photoCorners !== savedCorners) return;
          const results = scanRegister(image, savedCorners, session.roster, { preview: true });
          const rectified = await loadImage(results.previewDataUrl);
          if (cancelledConflict || saving || photo !== savedPhoto || photoCorners !== savedCorners) return;
          for (const row of results) {
            scans.set(row.studentId, cropMarks(h, rectified, row.boxes));
            updateRow(row.studentId);
          }
        } catch {
          // The original attachment remains available if this preview cannot be restored.
        }
      })();
    }
  }

  await showSessions();
}

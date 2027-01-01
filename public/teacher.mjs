import { registerLayout, scanRegister } from './scan.mjs';
import {
  naturalRollCompare, sortRoster, parseRapidRolls, createUndoStack,
  diffPublicationMarks, buildExceptionSummary, resizePhotoIfNeeded,
} from './teacher-register.mjs';
import { saveLocalDraft, loadLocalDraft, clearLocalDraft, pruneExpiredDrafts } from './teacher-draft.mjs';
import { renderMyClasses, sessionRegisterCsv } from './teacher-classes.mjs';
import { renderCorrectionInbox } from './teacher-inbox.mjs';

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
const byPeriod = (first, second) => naturalRollCompare(first.period, second.period);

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

async function validatePhoto(file) {
  const png = file.type === 'image/png';
  if (!png && file.type !== 'image/jpeg') {
    throw new Error('Choose a JPEG or PNG photo up to 5 MB.');
  }
  const signature = png ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255];
  const bytes = new Uint8Array(await file.slice(0, signature.length).arrayBuffer());
  if (!signature.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Choose a valid JPEG or PNG photo.');
  }
}

async function readPhoto(file) {
  if (file.size > MAX_PHOTO_BYTES) throw new Error('Photo exceeds 5 MB.');
  await validatePhoto(file);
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
  ctx.font = 'bold 15px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`Session #${session.id} · Page 1 of 1`, layout.width - 46, 57, 355);
  ctx.textAlign = 'start';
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

export async function render({ root, api, h, notify, signal, user }) {
  const view = h('section', { className: 'teacher-view' });
  root.replaceChildren(view);
  const button = (label, action, attrs = {}) =>
    h('button', { type: 'button', ...attrs, onclick: action }, label);
  const report = (error, fallback) => notify(error.message || fallback, 'error');
  const filters = { queue: 'due', search: '', section: '', subject: '', state: '' };
  let activePane = 'queue';
  const inboxFilters = {};
  const accountId = user?.id ?? 'teacher';
  let sessions = [];
  let deskVersion = 0;
  let deviceWrites = Promise.resolve();
  let refreshPeriods = () => {};
  let returnToSession;
  let mayLeave = () => true;
  let closeEditor = () => {};
  root.addEventListener('portal:leave', event => {
    if (!mayLeave()) event.preventDefault();
  }, { signal });
  signal?.addEventListener('abort', () => closeEditor(), { once: true });

  async function loadEvidence(request, evidence) {
    const detail = await api(`/api/sessions/${encodeURIComponent(request.sessionId)}`);
    const publication = detail.history.findLast(entry => entry.action === 'publish');
    const status = publication?.marks.find(mark => mark.studentId === request.studentId)?.status;
    evidence.replaceChildren(h('p', {}, status ? `Published mark: ${markLabels[status]}` : 'No published mark.'));
    if (!photoUrl(publication?.photo)) return;
    const full = h('details', { open: true }, h('summary', {}, 'View full register photo'),
      h('img', { src: publication.photo, alt: 'Register photo from the published attendance record' }));
    evidence.append(full);
    if (publication.photo !== detail.photo || !detail.photoCorners) return;
    try {
      const image = await loadImage(publication.photo);
      const result = scanRegister(image, detail.photoCorners, detail.roster, { preview: true });
      const row = result.find(mark => mark.studentId === request.studentId);
      if (row) {
        evidence.prepend(h('img', { src: cropMarks(h, await loadImage(result.previewDataUrl), row.boxes),
          alt: 'Present and absent boxes for this correction request' }));
        full.open = false;
      }
    } catch {
      // Keep the full publication visible when a crop cannot be reconstructed.
    }
  }

  // Derive compact controls and mobile labels from the report's own options and headings.
  function classElement(tag, attrs, ...children) {
    const element = h(tag, attrs, ...children);
    if (tag === 'div' && attrs?.className === 'filters') {
      const select = element.querySelector('select[aria-label="Filter students"]');
      if (select) {
        const choices = [...select.options].map(option => button(option.textContent, () => {
          select.value = option.value;
          select.dispatchEvent(new Event('change'));
        }));
        function sync() {
          choices.forEach((choice, index) => choice.setAttribute('aria-pressed', String(index === select.selectedIndex)));
        }
        select.addEventListener('change', sync);
        sync();
        select.parentElement.after(h('div', { className: 'teacher-shortage-filters', role: 'group',
          'aria-label': 'Filter students' }, choices));
      }
    }
    if (tag === 'div' && attrs?.className === 'table-wrap') {
      const table = element.querySelector('table');
      if (attrs['aria-label'] === 'Semester attendance register') {
        table.setAttribute('class', 'teacher-matrix-table');
        return element;
      }
      const headings = table.tHead.rows[0].cells;
      for (const row of table.tBodies[0].rows) {
        for (const cell of row.cells) {
          if (cell.tagName === 'TD' && !cell.querySelector('button, details')) {
            cell.dataset.label = headings[cell.cellIndex].textContent;
          }
        }
      }
    }
    return element;
  }

  function showSessions() {
    closeEditor();
    const version = ++deskVersion;
    const list = h('section', { className: 'teacher-sessions', id: 'teacher-register-queue' });
    const classes = h('section', { className: 'panel teacher-classes', id: 'teacher-classes' });
    const corrections = h('section', { className: 'panel correction-inbox', id: 'teacher-correction-inbox' });
    const badge = h('span', { className: 'teacher-nav-count', 'aria-live': 'polite', hidden: true });
    const paneButtons = new Map();
    const panels = { queue: list, classes, corrections };
    let openVersion = 0;
    let classesLoaded = false;
    async function openSession(id) {
      if (list.parentNode !== view || signal?.aborted) return;
      const version = ++openVersion;
      const current = () => version === openVersion && list.parentNode === view && !signal?.aborted;
      try {
        const detail = await api(`/api/sessions/${encodeURIComponent(id)}`);
        if (!current()) return;
        returnToSession = id;
        showEditor(detail);
      } catch (error) {
        if (current()) report(error, 'The session could not be opened.');
      }
    }
    function switchPane(pane) {
      if (pane !== activePane) openVersion++;
      activePane = pane;
      for (const [key, control] of paneButtons) {
        panels[key].hidden = key !== pane;
        control.setAttribute('aria-pressed', String(key === pane));
      }
      if (pane === 'classes' && !classesLoaded) {
        classesLoaded = true;
        renderMyClasses({ container: classes, api, h: classElement, notify, openSession });
      }
    }
    for (const [pane, label] of [['queue', 'Register queue'], ['classes', 'My classes'], ['corrections', 'Correction inbox']]) {
      paneButtons.set(pane, button(label, () => switchPane(pane), { 'aria-controls': panels[pane].id }));
    }
    paneButtons.get('corrections').append(badge);
    view.replaceChildren(h('nav', { className: 'teacher-desk-nav', 'aria-label': 'Teaching desk' },
      [...paneButtons.values()]), list, classes, corrections);
    switchPane(activePane);
    if (returnToSession) paneButtons.get(activePane).focus();

    async function loadPane(container, label, path, draw) {
      container.replaceChildren(h('p', { role: 'status' }, `Loading ${label}…`));
      try {
        const data = await api(path);
        if (signal?.aborted || version !== deskVersion) return;
        if (container.parentNode === view) draw(data);
        else if (container === list) {
          // The inbox or a report can open an editor before this queue responds.
          sessions = data;
          refreshPeriods();
        }
      } catch (error) {
        if (container.parentNode !== view || signal?.aborted) return;
        container.replaceChildren(h('p', { role: 'alert' }, error.message || `Could not load ${label}.`),
          button('Retry', () => loadPane(container, label, path, draw)));
      }
    }
    function onPendingCount(count) {
      if (!badge.hidden && badge.textContent !== String(count)) classesLoaded = false;
      badge.textContent = String(count);
      badge.hidden = false;
      badge.setAttribute('aria-label', `${count} pending`);
    }
    void loadPane(corrections, 'corrections', '/api/corrections', requests => {
      renderCorrectionInbox({ container: corrections, requests, api, h, notify, openSession,
        onPendingCount, loadEvidence, state: inboxFilters });
    });
    return loadPane(list, 'sessions', '/api/sessions', data => {
      sessions = data;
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
      function openButton(session, label, attrs) {
        const control = button(label, async () => {
          control.disabled = true;
          try { await openSession(session.id); }
          finally { control.disabled = false; }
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
      const summary = h('div', { className: 'teacher-sessions' });
      let displayedDate;
      function refreshSummary(today) {
        if (displayedDate === today) return;
        displayedDate = today;
        const todaySessions = teacherSessionQueue(sessions, today, { queue: 'all' })
          .filter(item => item.date === today);
        const labels = { published: '✓', in_review: 'Draft', awaiting_upload: 'Pending', cancelled: 'Cancelled' };
        const periods = h('section', { className: 'teacher-today', hidden: !todaySessions.length },
          h('h2', {}, 'Today'), h('div', { className: 'teacher-periods' }, todaySessions.map(item =>
            openButton(item, [h('span', {}, `Period ${item.period}`),
              h('span', { className: 'badge', 'data-state': item.state, 'aria-label': states[item.state] }, labels[item.state]),
              h('strong', {}, item.subject), h('small', {}, item.sectionName)]))));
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
        summary.replaceChildren(periods, brief);
      }
      const empty = h('p', { className: 'empty-state', hidden: true }, 'No classes match these filters.');
      function refresh() {
        const today = todayKey();
        refreshSummary(today);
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
      list.replaceChildren(summary, h('div', { className: 'teacher-register-panel' },
        h('h2', {}, 'Class registers'), h('div', { className: 'teacher-queue-tabs', role: 'group', 'aria-label': 'Class queues' }, [...tabs.values()]),
        h('div', { className: 'teacher-filters filters' },
          h('label', {}, 'Search classes', search), h('label', {}, 'Section', section),
          h('label', {}, 'Subject', subject), h('label', {}, 'Status', status), clear), count, rows, empty));
      refresh();
      if (returnToSession && activePane === 'queue') {
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(String(returnToSession))
          : String(returnToSession).replace(/["\\]/g, '\\$&');
        (rows.querySelector(`[data-session-id="${escapedId}"]`) ?? paneButtons.get('queue')).focus();
      }
      returnToSession = undefined;
    });
  }

  function showEditor(initial) {
    let session = initial;
    let photo = session.photo;
    let photoCorners = session.photoCorners;
    let saving = false;
    let stale = false;
    let marks = new Map(session.marks.map(({ studentId, status }) => [studentId, status]));
    const reviewMessage = 'Review this mark against the attached photo.';
    let flags = new Map((session.review ?? []).map(id => [id, { message: reviewMessage }]));
    let scans = new Map();
    let annotations = structuredClone(session.annotations ?? {});
    const undoStack = createUndoStack(20);
    const annotationFlags = { '': 'None', late: 'Late arrival', left_early: 'Left early', verify: 'Verification needed' };
    let activeId;
    let ordered = session.roster;
    let localTimer, serverTimer;
    let localDraftBaseVersion = session.version;
    let deviceDraft;
    let editVersion = 0;
    let completionOpenVersion = 0;
    let localSaved = false;
    let failed = false;
    let recovering = false;
    let checking = true;
    let manualReview = false;
    let pendingScan;
    const isSubstitute = session.coverTeacherId != null && session.coverTeacherId === user?.id;
    const coveredByAnother = session.coverTeacherId != null && !isSubstitute &&
      !session.history.some(entry => entry.action === 'publish');
    const locked = () => cancelled || cancelledConflict || saving || (isSubstitute && hasPublication());
    const current = () => !signal?.aborted && fieldset.parentNode === view;
    const hasPublication = () => session.history.some(entry => entry.action === 'publish');
    const canAutoSave = () => localDraftBaseVersion === session.version && !stale && !manualReview && !hasPublication();
    const cancelled = session.state === 'cancelled' || coveredByAnother;
    let cancelledConflict = false;
    const state = h('p', { className: 'badge' }, states[session.state]);
    const progress = h('p', { role: 'status' });
    const meter = h('progress', { max: Math.max(1, session.roster.length), 'aria-label': 'Roster marked' });
    const tallyCounts = new Map(['present', 'absent', 'excused', 'unmarked', 'review'].map(key => [key, h('dd', {}, 0)]));
    const tallyCaptions = { ...markLabels, unmarked: 'Unmarked', review: 'To review' };
    const tally = h('dl', { className: 'teacher-mark-tally' },
      ...[...tallyCounts].map(([key, value]) => h('div', { 'data-mark': key }, h('dt', {}, tallyCaptions[key]), value)));
    const saveStatus = h('p', { className: 'teacher-save-status', role: 'status' });
    const tbody = h('tbody');
    const history = h('section', { className: 'panel teacher-history' });
    const attached = h('div', { className: 'teacher-attached-photo' });
    const reason = h('textarea', { rows: 2, maxlength: 1000 });
    const reasonField = h('label', {}, 'Correction reason', reason);
    const scanPanel = h('details', { className: 'teacher-scan' });
    const heading = h('h2', { tabindex: '-1' }, session.subject);
    const recovery = h('div', { className: 'teacher-recovery', role: 'status', hidden: true });
    const completion = h('section', { className: 'teacher-completion', tabindex: '-1', hidden: true });
    const exceptions = h('section', { className: 'teacher-exceptions' });
    const blockers = h('div', { className: 'teacher-blockers' });
    const lastEdit = h('span', { role: 'status' });
    const undo = button('Undo', undoEdit);
    let retryPublish = false;
    const retry = button('Retry', () => save(retryPublish), { hidden: true });
    const back = button('Back to sessions', () => { if (mayLeave()) showSessions(); });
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
    const sort = h('select', { onchange: () => {
      try { localStorage.setItem('teacher-roster-sort', sort.value); } catch { /* Optional preference. */ }
      orderRows();
    } }, [['original', 'Original order'], ['roll', 'Roll number'], ['name', 'Student name'], ['status', 'Attendance status']]
      .map(([value, text]) => h('option', { value }, text)));
    try { sort.value = localStorage.getItem('teacher-roster-sort') || 'original'; } catch { /* Use original order. */ }
    if (!sort.value) sort.value = 'original';
    const markUnmarked = button('', () => {
      const remaining = unmarked();
      if (!remaining.length || locked()) return;
      snapshot();
      for (const { id } of remaining) setMark(id, 'present');
      edited(`Marked ${remaining.length} present`);
    });
    const copyPeriod = button('Copy previous period as draft', copyPrevious, { hidden: true });
    const jumpFlagged = button('Jump to next flagged student', nextFlag, { hidden: true });
    refreshPeriods = () => {
      copyPeriod.hidden = !previousPeriod();
      if (!completion.hidden) showCompletion();
    };
    const rapidInput = h('textarea', { rows: 2, placeholder: '024, 031, 048', oninput: previewRapid });
    const rapidTarget = h('select', { onchange: previewRapid }, ['absent', 'present', 'excused']
      .map(value => h('option', { value }, markLabels[value])));
    const rapidPreview = h('div', { className: 'teacher-rapid-preview', 'aria-live': 'polite' });
    const applyRapid = button('Apply 0 changes', () => {
      const changes = previewRapid();
      if (!changes.length || locked()) return;
      snapshot();
      for (const { student, to } of changes) setMark(student.id, to);
      rapidInput.value = '';
      edited(`Updated ${changes.length} marks`);
    });
    const rapid = h('details', { className: 'teacher-rapid-entry' }, h('summary', {}, 'Rapid roll entry'),
      h('div', { className: 'filters' }, h('label', {}, 'Roll numbers separated by commas, spaces or lines', rapidInput),
        h('label', {}, 'Mark as', rapidTarget)), rapidPreview, applyRapid);
    const shortcuts = h('details', { className: 'teacher-shortcuts' }, h('summary', {}, 'Keyboard shortcuts'),
      h('p', {}, 'Mark and advance with P (present), A (absent) or E (excused).'),
      h('p', {}, '↑ ↓ move · Backspace clear · / search · Enter jump to roll'),
      h('p', {}, 'Ctrl or ⌘ + Z undo · Ctrl or ⌘ + S save draft'));

    function previewRapid() {
      if (!rapidInput.value.trim()) {
        if (rapidPreview.childNodes.length) rapidPreview.replaceChildren();
        applyRapid.textContent = 'Apply 0 changes';
        applyRapid.disabled = true;
        return [];
      }
      const { matched, duplicates, unknown } = parseRapidRolls(rapidInput.value, session.roster, marks, flags, rapidTarget.value);
      const changes = matched.filter(item => item.warning !== 'unchanged');
      const warnings = { flagged: 'Flagged — clears review', excused: 'Replaces excused', unchanged: 'Unchanged' };
      rapidPreview.replaceChildren();
      if (matched.length) rapidPreview.append(h('div', { className: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, ['Roll', 'Student', 'Change', 'Warning'].map(text => h('th', { scope: 'col' }, text)))),
        h('tbody', {}, matched.map(({ student, from, to, warning }) => h('tr', {},
          h('td', {}, student.rollNumber), h('th', { scope: 'row' }, student.name),
          h('td', {}, `${markLabels[from ?? '']} → ${markLabels[to]}`), h('td', {}, warnings[warning] ?? '')))))));
      if (duplicates.length) rapidPreview.append(h('p', {}, `Duplicate rolls ignored: ${duplicates.join(', ')}`));
      if (unknown.length) rapidPreview.append(h('p', {}, `Unknown rolls ignored: ${unknown.join(', ')}`));
      applyRapid.textContent = `Apply ${changes.length} changes`;
      applyRapid.disabled = locked() || !changes.length;
      return changes;
    }

    function unmarked() {
      return session.roster.filter(({ id }) => !marks.has(id) && !flags.has(id));
    }

    function payload() {
      return { marks: Array.from(marks, ([studentId, status]) => ({ studentId, status })),
        review: [...flags.keys()], annotations: structuredClone(annotations) };
    }

    function sameNote(a, b) {
      return (a?.flag ?? null) === (b?.flag ?? null) && (a?.note ?? '') === (b?.note ?? '');
    }

    function matchesRegister(record) {
      return marks.size === record.marks.length && record.marks.every(mark => marks.get(mark.studentId) === mark.status) &&
        flags.size === (record.review?.length ?? 0) && (record.review ?? []).every(id => flags.has(id)) &&
        session.roster.every(({ id }) => sameNote(annotations[id], record.annotations?.[id]));
    }

    function dirty() {
      if (cancelled || cancelledConflict) return false;
      return photo !== session.photo || JSON.stringify(photoCorners) !== JSON.stringify(session.photoCorners) ||
        Boolean(reason.value.trim()) || !matchesRegister(session);
    }

    function beforeUnload(event) {
      if (!dirty() && !saving) return;
      event.preventDefault();
      event.returnValue = '';
    }

    function stopTimers() {
      clearTimeout(localTimer);
      clearTimeout(serverTimer);
    }

    closeEditor = () => {
      stopTimers();
      window.removeEventListener('beforeunload', beforeUnload);
      view.removeEventListener('keydown', keyboard);
      refreshPeriods = () => {};
      mayLeave = () => true;
      closeEditor = () => {};
    };
    mayLeave = () => {
      if (saving) { notify('Wait for the save to finish before leaving this register.', 'error'); return false; }
      if (!dirty()) return true;
      if (!window.confirm('Leave this register and discard unsaved changes?')) return false;
      stopTimers();
      if (!recovering) clearDeviceDraft();
      return true;
    };

    function snapshot() {
      undoStack.push({ marks, flags, annotations, photo, photoCorners, scans: new Map(scans) });
    }

    function edited(message) {
      editVersion++;
      localSaved = failed = false;
      lastEdit.textContent = message;
      completion.hidden = true;
      updateProgress();
      scheduleDraft();
    }

    function undoEdit() {
      if (locked()) return;
      const previous = undoStack.undo();
      if (!previous) return;
      ({ marks, flags, annotations, photo, photoCorners, scans } = previous);
      for (const id of rows.keys()) updateRow(id);
      updateDetails();
      edited('Last change undone');
    }

    function clearDeviceDraft() {
      localSaved = false;
      deviceWrites = deviceWrites.then(async () => {
        if (!deviceDraft) return;
        await clearLocalDraft(accountId, session.id, deviceDraft);
        deviceDraft = undefined;
      });
    }

    function scheduleDraft() {
      stopTimers();
      if (!current() || locked() || recovering || checking) return;
      if (!dirty()) { clearDeviceDraft(); return; }
      const sequence = editVersion;
      localTimer = setTimeout(() => {
        const { marks, review, annotations } = payload();
        const data = { baseVersion: localDraftBaseVersion, marks, review, annotations, savedAt: Date.now() };
        deviceWrites = deviceWrites.then(() => saveLocalDraft(accountId, session.id, data)).then(saved => {
          if (saved) deviceDraft = data;
          if (current() && sequence === editVersion && saved) {
            localSaved = true;
            showSync();
          }
        });
      }, 400);
      if (canAutoSave()) serverTimer = setTimeout(() => {
        if (current() && !locked() && canAutoSave() && dirty() && !fieldset.closest('[hidden]')) save(false, true);
      }, 4000);
    }

    async function recoverDraft() {
      void pruneExpiredDrafts();
      await deviceWrites;
      const local = await loadLocalDraft(accountId, session.id);
      if (!current()) return;
      checking = false;
      if (cancelled || cancelledConflict) return;
      const valid = Array.isArray(local?.marks) && Array.isArray(local.review) &&
        local.marks.every(mark => rows.has(mark?.studentId) && ['present', 'absent', 'excused'].includes(mark.status)) &&
        local.review.every(id => rows.has(id)) && Object.entries(local.annotations ?? {}).every(([id, value]) =>
          rows.has(Number(id)) && Object.hasOwn(annotationFlags, value?.flag ?? '') &&
          typeof value?.note === 'string' && value.note.length <= 300);
      if (valid) deviceDraft = local;
      if (valid && !matchesRegister(local)) {
        recovering = true;
        const older = local.baseVersion !== session.version;
        recovery.replaceChildren(h('strong', {}, 'Recovered unsaved edits from this device'),
          h('p', {}, older ? 'The register version has changed. Review the differences below before restoring. Saving the restored draft will apply these differences to the saved register.' :
            'Restore marks, review flags and staff notes, or keep the saved register.'),
          older ? recoveryDifferences(local) : null,
          button('Restore local edits', () => {
            if (locked()) return;
            snapshot();
            marks = new Map(local.marks.map(mark => [mark.studentId, mark.status]));
            flags = new Map(local.review.map(id => [id, { message: reviewMessage }]));
            annotations = local.annotations ?? {};
            localDraftBaseVersion = local.baseVersion;
            manualReview = true;
            recovering = false;
            recovery.hidden = true;
            for (const id of rows.keys()) updateRow(id);
            edited('Local edits restored. Review before saving.');
            heading.focus();
          }), button('Discard', () => {
            localDraftBaseVersion = session.version;
            recovering = false;
            recovery.hidden = true;
            clearDeviceDraft();
            updateProgress();
            if (dirty()) scheduleDraft();
            heading.focus();
          }));
        recovery.hidden = false;
      } else if (editVersion) scheduleDraft();
      updateProgress();
    }

    function recoveryDifferences(local) {
      const markChanges = new Map(diffPublicationMarks(session.roster, session.marks, local.marks)
        .map(change => [change.rollNumber, change]));
      const savedReview = new Set(session.review);
      const localReview = new Set(local.review);
      const describeNote = note => [note?.flag && annotationFlags[note.flag], note?.note].filter(Boolean).join(' · ') || 'No staff note';
      const differences = [];
      for (const { id, rollNumber, name } of session.roster) {
        const changes = [];
        const mark = markChanges.get(rollNumber);
        if (mark) changes.push(`${markLabels[mark.from ?? '']} → ${markLabels[mark.to ?? '']}`);
        if (savedReview.has(id) !== localReview.has(id)) {
          changes.push(localReview.has(id) ? 'Review flag added' : 'Review flag removed');
        }
        const savedNote = session.annotations?.[id];
        const localNote = local.annotations?.[id];
        if (!sameNote(savedNote, localNote)) changes.push(`Staff note: ${describeNote(savedNote)} → ${describeNote(localNote)}`);
        if (changes.length) differences.push(h('li', {}, `${rollNumber} · ${name} · ${changes.join('; ')}`));
      }
      return h('div', {}, h('strong', {}, 'Saved register → device draft'),
        h('ul', { className: 'teacher-diff' }, differences));
    }

    function showSync() {
      retry.hidden = !failed || stale || saving;
      saveStatus.textContent = cancelled || cancelledConflict ? '' : saving ? 'Saving…' :
        stale ? 'Compare saved changes' : failed ? 'Save failed —' : dirty() ?
          localSaved && !reason.value.trim() && photo === session.photo ? 'Saved on this device' : 'Unsaved changes' :
          session.state === 'in_review' ? 'Draft saved' : session.state === 'published' ? 'Attendance published' : '';
    }

    function orderRows(preserveActive = false) {
      const sorted = sortRoster(session.roster, sort.value, marks, flags);
      if (!preserveActive || sorted.some(({ id }, index) => ordered[index]?.id !== id)) {
        const focused = document.activeElement;
        ordered = sorted;
        tbody.replaceChildren(...ordered.map(({ id }) => rows.get(id).row));
        if (!preserveActive) activate(undefined);
        else if (tbody.contains(focused)) focused.focus({ preventScroll: true });
      }
      filterRoster();
    }

    function visibleIds() {
      return ordered.filter(({ id }) => !rows.get(id).row.hidden).map(({ id }) => id);
    }

    function activate(id, focus = false) {
      if (activeId != null) delete rows.get(activeId).row.dataset.activeRow;
      activeId = id;
      if (id == null) return;
      const { row, controls } = rows.get(id);
      row.dataset.activeRow = 'true';
      if (focus) {
        const target = locked() ? row : controls.get(marks.get(id) ?? 'present');
        target.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }

    function jumpTo(id, filter = 'all') {
      searchRoster.value = '';
      filterMark.value = filter;
      filterRoster();
      activate(id, true);
    }

    function nextFlag() {
      const index = ordered.findIndex(student => student.id === activeId);
      const next = [...ordered.slice(index + 1), ...ordered.slice(0, index + 1)].find(({ id }) => flags.has(id));
      if (next) jumpTo(next.id, 'review');
    }

    searchRoster.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      const match = ordered.find(student => String(student.rollNumber).toLowerCase() === searchRoster.value.trim().toLowerCase());
      if (match) { event.preventDefault(); jumpTo(match.id); }
    });

    function keyboard(event) {
      if (event.defaultPrevented || event.altKey || event.isComposing || locked() ||
          event.target.closest('input, textarea, select, button:not(.teacher-mark), canvas, [contenteditable]')) return;
      const key = event.key.toLowerCase();
      if (event.ctrlKey || event.metaKey) {
        if (event.shiftKey || !['z', 's'].includes(key)) return;
        event.preventDefault();
        if (key === 'z') undoEdit();
        else save(false);
        return;
      }
      if (key === '/') { event.preventDefault(); searchRoster.focus(); return; }
      if (activeId == null) return;
      const keys = { p: 'present', a: 'absent', e: 'excused', backspace: '' };
      const ids = visibleIds();
      const index = ids.indexOf(activeId);
      if (key === 'arrowdown' || key === 'arrowup') {
        event.preventDefault();
        activate(ids[index + (key === 'arrowdown' ? 1 : -1)] ?? activeId, true);
      } else if (Object.hasOwn(keys, key)) {
        event.preventDefault();
        if (event.repeat) return;
        const id = activeId;
        markOne(id, keys[key]);
        const next = key === 'backspace' && !rows.get(id).row.hidden ? id : ids[index + 1];
        if (next != null || activeId != null) activate(next ?? activeId, true);
        else filterMark.focus();
      }
    }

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
      if (activeId == null || rows.get(activeId).row.hidden) activate(visibleIds()[0]);
      emptyRoster.hidden = visible > 0;
      rosterResult.textContent = `${visible} of ${session.roster.length} students`;
    }

    function updateProgress() {
      const remaining = session.roster.length - marks.size;
      progress.textContent = `${marks.size} of ${session.roster.length} marked${flags.size ? `, ${flags.size} to review` : ''}`;
      meter.value = marks.size;
      const counts = { present: 0, absent: 0, excused: 0, unmarked: remaining, review: flags.size };
      for (const mark of marks.values()) counts[mark]++;
      for (const [key, value] of Object.entries(counts)) {
        const cell = tallyCounts.get(key);
        const text = String(value);
        if (cell.textContent !== text) cell.textContent = text;
      }
      if (sort.value === 'status') orderRows(true);
      else filterRoster();
      if (dirty() || saving) window.addEventListener('beforeunload', beforeUnload, { signal });
      else window.removeEventListener('beforeunload', beforeUnload);
      showSync();
      draft.disabled = locked() || stale || recovering || checking;
      hasReason = Boolean(reason.value.trim());
      publish.disabled = draft.disabled || remaining > 0 || !session.roster.length || flags.size > 0 ||
        (hasPublication() && !hasReason);
      const available = unmarked().length;
      markUnmarked.textContent = `Mark ${available} remaining students present`;
      markUnmarked.disabled = locked() || !available;
      undo.disabled = locked() || !undoStack.canUndo();
      jumpFlagged.hidden = !flags.size;
      copyPeriod.hidden = !previousPeriod();
      previewRapid();
      pendingScan?.();
      showExceptions();
    }

    function setMark(id, value) {
      if (value) marks.set(id, value);
      else marks.delete(id);
      flags.delete(id);
      updateRow(id);
    }

    function markOne(id, value) {
      if (locked()) return;
      activate(id);
      if (value === (marks.get(id) ?? '') && !flags.has(id)) return;
      const ids = visibleIds();
      const index = ids.indexOf(id);
      snapshot();
      setMark(id, value);
      edited(`Roll ${rows.get(id).student.rollNumber} ${value ? 'marked ' + value : 'cleared'}`);
      if (rows.get(id).row.hidden) {
        const next = ids[index + 1] ?? ids[index - 1];
        if (next != null) activate(next, true);
        else filterMark.focus();
      }
    }

    function updateRow(studentId) {
      const { controls, review, row, student, note, flagSelect, noteTitle } = rows.get(studentId);
      const flag = flags.get(studentId);
      const value = marks.get(studentId) ?? '';
      row.dataset.mark = value || 'unmarked';
      for (const [mark, control] of controls) {
        control.setAttribute('aria-pressed', String(mark === value));
        control.disabled = cancelled || cancelledConflict;
      }
      const annotation = annotations[studentId];
      noteTitle.textContent = annotation ? 'Note •' : 'Note';
      flagSelect.value = annotation?.flag ?? '';
      if (note.value !== (annotation?.note ?? '')) note.value = annotation?.note ?? '';
      review.replaceChildren();
      const scan = scans.get(studentId);
      if (scan) {
        review.append(h('details', { open: Boolean(flag) }, h('summary', {}, 'View marks from photo'),
          h('img', { src: scan, alt: 'Present and absent boxes from the photo' })));
      }
      if (!flag) return;
      review.append(h('p', {}, flag.message));
      if (value) review.append(button('Confirm mark', () => {
        markOne(studentId, value);
        if (!row.hidden) activate(studentId, true);
      }, { 'aria-label': `Confirm mark for ${student.name}` }));
    }

    function addRow(student) {
      const { id, rollNumber, name } = student;
      const controls = new Map(['present', 'absent', 'excused', ''].map(value => {
        const label = value ? markLabels[value] : 'Clear';
        return [value, button(value ? label[0] : label, () => markOne(id, value), {
          className: 'teacher-mark', 'data-value': value, title: label, 'aria-label': `${label} for ${name}, roll ${rollNumber}`,
        })];
      }));
      const review = h('div', { className: 'teacher-row-review' });
      const noteTitle = h('summary', {}, 'Note');
      let noteSnapshotted = false;
      const note = h('textarea', {
        maxlength: 300, rows: 2, disabled: cancelled,
        oninput: () => editNote(true),
        onblur: () => { noteSnapshotted = false; },
      });
      const flagSelect = h('select', { onchange: () => editNote(false), disabled: cancelled },
        Object.entries(annotationFlags).map(([value, label]) => h('option', { value }, label)));
      function editNote(fromTyping) {
        if (locked()) return;
        if (!fromTyping || !noteSnapshotted) {
          snapshot();
          if (fromTyping) noteSnapshotted = true;
        }
        if (flagSelect.value || note.value) annotations[id] = { flag: flagSelect.value || null, note: note.value };
        else delete annotations[id];
        noteTitle.textContent = annotations[id] ? 'Note •' : 'Note';
        edited(`Roll ${rollNumber} note updated`);
      }
      const row = h('tr', { tabindex: '-1', onfocusin: () => activate(id) },
        h('td', {}, rollNumber), h('th', { scope: 'row' }, name),
        h('td', {}, h('div', { className: 'teacher-segments', role: 'group',
          'aria-label': `Attendance for ${name}, roll ${rollNumber}` }, [...controls.values()]),
        review, h('details', { className: 'teacher-note' }, noteTitle,
          h('label', {}, 'Staff flag', flagSelect), h('label', {}, 'Staff-only note', note))));
      rows.set(id, { student, controls, row, review, noteTitle, note, flagSelect });
      updateRow(id);
    }

    function diffList(previous, next) {
      const changes = diffPublicationMarks(session.roster, previous, next);
      return changes.length ? h('ul', { className: 'teacher-diff' }, changes.map(({ rollNumber, name, from, to }) =>
        h('li', {}, `${rollNumber} · ${name} · ${markLabels[from ?? '']} → ${markLabels[to ?? '']}`))) :
        h('p', { className: 'muted' }, 'No mark changes.');
    }

    const totals = summary => `${summary.present} present · ${summary.absent} absent · ${summary.excused} excused`;

    function showExceptions() {
      if (cancelled) return;
      const summary = buildExceptionSummary(session.roster, marks);
      exceptions.replaceChildren(h('strong', {}, totals(summary)));
      for (const [label, students] of [['Absent', summary.absentStudents], ['Excused', summary.excusedStudents]]) {
        if (students.length) exceptions.append(h('div', { className: 'teacher-rolls' }, label,
          students.map(({ id, name, rollNumber }) => button(rollNumber, () => jumpTo(id), { title: name,
            'aria-label': `Show ${name}, roll ${rollNumber}` }))));
      }
      const last = session.history.findLast(entry => entry.action === 'publish');
      if (last) exceptions.append(h('h3', {}, 'Changes since last publication'), diffList(last.marks, marks));
      blockers.replaceChildren();
      if (cancelledConflict || stale) return;
      if (!session.roster.length) blockers.append('No students on this roster.');
      if (recovering) blockers.append(button('Review recovered edits', () => recovery.querySelector('button').focus()));
      if (summary.unmarked) blockers.append(button(`${summary.unmarked} ${summary.unmarked === 1 ? 'student' : 'students'} unmarked — Show`,
        () => jumpTo(ordered.find(({ id }) => !marks.has(id)).id, 'unmarked')));
      if (flags.size) blockers.append(button(`${flags.size} flagged ${flags.size === 1 ? 'row' : 'rows'} — Review next`, nextFlag));
      if (last && !reason.value.trim()) blockers.append(button('Enter a correction reason', () => reason.focus()));
    }

    function updateDetails() {
      state.textContent = states[session.state];
      state.dataset.state = session.state;
      reasonField.hidden = !hasPublication();
      publish.textContent = hasPublication() ? 'Publish correction' : 'Publish attendance';
      history.replaceChildren(h('h2', {}, 'Publication history'));
      if (!session.history.length) history.append(h('p', {}, 'No publications yet.'));
      let previous;
      const entries = [];
      for (const entry of session.history) {
        const when = new Date(entry.createdAt);
        const title = entry.action === 'cancel' ? 'Cancelled' : 'Published';
        const snapshot = h('details', {}, h('summary', {}, 'Full snapshot'));
        snapshot.addEventListener('toggle', function renderSnapshot() {
          if (!snapshot.open) return;
          snapshot.removeEventListener('toggle', renderSnapshot);
          const summary = new Map(entry.marks.map(({ studentId, status }) => [studentId, status]));
          snapshot.append(h('ul', {}, session.roster.map(student => {
            const annotation = entry.annotations?.[student.id];
            return h('li', {}, [student.rollNumber, student.name, markLabels[summary.get(student.id) ?? ''],
              annotation?.flag && annotationFlags[annotation.flag], annotation?.note].filter(Boolean).join(' · '));
          })));
        });
        entries.push(h('details', {},
          h('summary', {}, `${title} · ${when.toLocaleString()}`),
          h('p', {}, `Version ${entry.version} · ${entry.actorUsername || 'Account ' + entry.actorId}`),
          entry.reason ? h('p', {}, entry.reason) : null,
          previous && entry.action === 'publish' ? diffList(previous.marks, entry.marks) : null,
          snapshot));
        if (entry.action === 'publish') previous = entry;
      }
      history.append(...entries.reverse());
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
          stopTimers();
          for (const id of rows.keys()) updateRow(id);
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
        const mergedNotes = structuredClone(latest.annotations ?? {});
        for (const { id, name, rollNumber } of session.roster) {
          const baseNote = session.annotations?.[id];
          const savedNote = latest.annotations?.[id];
          if (!sameNote(annotations[id], baseNote)) {
            if (!sameNote(savedNote, baseNote) && !sameNote(annotations[id], savedNote)) {
              const describe = note => [annotationFlags[note?.flag ?? ''], note?.note].filter(Boolean).join(' · ');
              differences.push(`${name} (${rollNumber}): saved note ${describe(savedNote)}, yours ${describe(annotations[id])}`);
            }
            if (annotations[id]) mergedNotes[id] = annotations[id];
            else delete mergedNotes[id];
          }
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
          if (savedReview.has(id)) flags.set(id, { message: reviewMessage });
          else flags.delete(id);
        }
        if (!changedPhoto && !samePhoto(localPhoto, latest)) {
          photo = latest.photo;
          photoCorners = latest.photoCorners;
          scans.clear();
        }
        session = latest;
        localDraftBaseVersion = session.version;
        annotations = mergedNotes;
        undoStack.clear();
        lastEdit.textContent = '';
        manualReview = true;
        failed = localSaved = false;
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
        if (!stale) scheduleDraft();
      }
    }

    async function save(publishing, automatic = false) {
      if (!current() || locked() || stale || recovering || checking || (publishing && publish.disabled)) return;
      const body = { version: session.version, publish: publishing, ...payload() };
      if (photo !== session.photo) body.photo = photo;
      if (photoCorners !== session.photoCorners) body.photoCorners = photoCorners;
      if (publishing && reason.value.trim()) body.reason = reason.value.trim();
      const focused = document.activeElement;
      clearTimeout(serverTimer);
      saving = fieldset.disabled = back.disabled = true;
      failed = false;
      showSync();
      try {
        session = await api(`/api/sessions/${session.id}`, { method: 'PUT', body });
        if (!current()) return;
        stopTimers();
        editVersion++;
        clearDeviceDraft();
        localDraftBaseVersion = session.version;
        manualReview = false;
        photoCorners = session.photoCorners;
        annotations = structuredClone(session.annotations ?? {});
        for (const { student, note } of rows.values()) {
          if (note.value !== (annotations[student.id]?.note ?? '')) updateRow(student.id);
        }
        const item = sessions.find(item => item.id === session.id);
        if (item) item.state = session.state;
        if (publishing) {
          reason.value = '';
          undoStack.clear();
          lastEdit.textContent = '';
          showCompletion();
        }
        updateDetails();
        if (!automatic) notify(publishing ? 'Attendance published.' : 'Draft saved.');
      } catch (error) {
        if (error.status === 409) {
          stale = true;
          conflict.hidden = false;
        } else {
          failed = true;
          retryPublish = publishing;
        }
        report(error, 'Attendance could not be saved.');
      } finally {
        saving = false;
        if (!current()) return;
        fieldset.disabled = locked();
        back.disabled = false;
        updateProgress();
        if (stale) compare.focus();
        else if (publishing && !failed) completion.focus();
        else if (!automatic && failed && !retry.hidden && !fieldset.closest('[hidden]')) retry.focus();
        else if ((document.activeElement === document.body || document.activeElement === retry) && fieldset.contains(focused)) {
          const target = !focused.hidden && !focused.disabled ? focused : !automatic ? draft : null;
          target?.focus({ preventScroll: true });
        }
      }
    }

    function previousPeriod() {
      if (marks.size || hasPublication() || cancelled || cancelledConflict) return;
      return sessions.filter(item => item.sectionId === session.sectionId && item.subject === session.subject &&
        item.date === session.date && byPeriod(item, session) < 0 &&
        ['published', 'in_review'].includes(item.state)).sort(byPeriod).at(-1);
    }

    async function copyPrevious() {
      const previous = previousPeriod();
      if (!previous || locked()) return;
      const sequence = editVersion;
      copyPeriod.disabled = true;
      try {
        const detail = await api(`/api/sessions/${previous.id}`);
        if (!current() || sequence !== editVersion || locked() || !previousPeriod()) return;
        if (detail.state === 'cancelled' || detail.sectionId !== session.sectionId || detail.subject !== session.subject ||
            detail.date !== session.date || byPeriod(detail, session) >= 0) {
          throw new Error('The previous period is no longer available.');
        }
        const matching = detail.marks.filter(mark => rows.has(mark.studentId));
        if (!matching.length) { notify('The previous period has no matching marks.'); return; }
        snapshot();
        for (const { studentId, status } of matching) {
          marks.set(studentId, status);
          if (detail.review?.includes(studentId)) flags.set(studentId, { message: 'Verify this copied mark.' });
          updateRow(studentId);
        }
        const message = `Copied ${matching.length} marks from period ${detail.period}. Review before publishing.`;
        edited(message);
        notify(message);
      } catch (error) {
        report(error, 'The previous period could not be copied.');
      } finally {
        copyPeriod.disabled = false;
      }
    }

    function showCompletion() {
      const summary = buildExceptionSummary(session.roster, session.marks);
      const next = teacherSessionQueue(sessions, todayKey()).find(item => item.id !== session.id);
      const period = sessions.filter(item => item.sectionId === session.sectionId && item.date === session.date &&
        item.state !== 'cancelled' && byPeriod(item, session) > 0).sort(byPeriod)[0];
      async function openNext(item) {
        if (!current() || completion.hidden) return;
        const request = ++completionOpenVersion;
        const sequence = editVersion;
        const selectedReason = reason.value;
        const selected = () => current() && !completion.hidden &&
          request === completionOpenVersion && sequence === editVersion && reason.value === selectedReason;
        try {
          const detail = await api(`/api/sessions/${item.id}`);
          if (!selected() || !mayLeave()) return;
          closeEditor();
          returnToSession = item.id;
          showEditor(detail);
        } catch (error) {
          if (selected()) report(error, 'The session could not be opened.');
        }
      }
      completion.replaceChildren(h('strong', {}, `Attendance published · ${totals(summary)} · ${summary.percent == null ? '—' : summary.percent + '%'}`),
        h('div', { className: 'actions' }, button('Download completed register CSV', () => {
          const csv = sessionRegisterCsv(session, { generatedAt: new Date().toISOString() });
          const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
          h('a', { href: url, download: `attendance-register-${session.id}.csv` }).click();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }), next && button('Open next class', () => openNext(next), { title: sessionCaption(next) }),
        period && button('Open next period for this section', () => openNext(period), { title: sessionCaption(period) }),
        button('Return to register queue', () => {
          if (!mayLeave()) return;
          activePane = 'queue';
          showSessions();
        })));
      completion.hidden = false;
    }

    for (const student of session.roster) addRow(student);
    orderRows();
    let hasReason = Boolean(reason.value.trim());
    reason.addEventListener('input', () => {
      const nextHasReason = Boolean(reason.value.trim());
      if (dirty() || saving) window.addEventListener('beforeunload', beforeUnload, { signal });
      else window.removeEventListener('beforeunload', beforeUnload);
      showSync();
      const remaining = session.roster.length - marks.size;
      publish.disabled = draft.disabled || remaining > 0 || !session.roster.length || flags.size > 0 ||
        (hasPublication() && !nextHasReason);
      if (nextHasReason !== hasReason) {
        hasReason = nextHasReason;
        showExceptions();
      }
    });

    function showScan() {
      const includeInstructions = h('input', { type: 'checkbox' });
      includeInstructions.checked = true;
      const scanArea = h('div');
      const status = h('p', { role: 'status' });
      let selection = 0;
      const fileInput = capture => h('input', { capture,
        type: 'file', accept: 'image/jpeg,image/png',
        onchange: async event => {
          const file = event.target;
          const request = ++selection;
          const chosen = file.files[0];
          pendingScan = undefined;
          scanArea.replaceChildren();
          status.textContent = '';
          if (!chosen) return;
          status.textContent = 'Loading photo…';
          try {
            if (chosen.size > MAX_PHOTO_BYTES) await validatePhoto(chosen);
            const loaded = await readPhoto(await resizePhotoIfNeeded(chosen));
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
        h('label', {}, 'Register photo', fileInput()),
        h('label', {}, 'Take a photo', fileInput('environment')),
        status,
        scanArea));

      function chooseCorners({ src, image }, request) {
        const { naturalWidth, naturalHeight } = image;
        const scale = Math.min(1, 720 / Math.max(naturalWidth, naturalHeight));
        const corners = [];
        let keyboardPoint;
        let scanning = false;
        const loupe = h('canvas', { className: 'teacher-loupe', width: 148, height: 148, hidden: true,
          'aria-label': 'Magnified corner with crosshair' });
        function magnify(px, py) {
          if (scanning || corners.length === 4) return;
          loupe.hidden = false;
          loupe.dataset.side = px > naturalWidth / 2 ? 'left' : 'right';
          const zoom = loupe.getContext('2d');
          const span = Math.min(naturalWidth, naturalHeight) / 10;
          zoom.fillStyle = '#edf3f6';
          zoom.fillRect(0, 0, 148, 148);
          zoom.drawImage(image, px - span / 2, py - span / 2, span, span, 0, 0, 148, 148);
          zoom.beginPath();
          zoom.moveTo(52, 74);
          zoom.lineTo(96, 74);
          zoom.moveTo(74, 52);
          zoom.lineTo(74, 96);
          zoom.strokeStyle = '#fff';
          zoom.lineWidth = 4;
          zoom.stroke();
          zoom.strokeStyle = '#002c53';
          zoom.lineWidth = 2;
          zoom.stroke();
        }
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
          onpointermove: event => {
            const bounds = canvas.getBoundingClientRect();
            magnify((event.clientX - bounds.left) / bounds.width * naturalWidth,
              (event.clientY - bounds.top) / bounds.height * naturalHeight);
          },
          onpointerleave: () => { loupe.hidden = true; },
          onblur: () => { keyboardPoint = undefined; loupe.hidden = true; redraw(); },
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
          pendingScan = undefined;
          scanSummary.replaceChildren();
          keyboardPoint = undefined;
          feedback.textContent = '';
          redraw();
        });
        const scanSummary = h('div', { className: 'teacher-scan-summary' });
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
            const crops = new Map(result.map(row => [row.studentId, cropMarks(h, rectified, row.boxes)]));
            const counts = h('p', { role: 'status' });
            pendingScan = () => {
              const ambiguous = result.filter(row => row.flagged).length;
              const conflicts = result.filter(row => !row.flagged && marks.has(row.studentId) &&
                marks.get(row.studentId) !== row.status).length;
              counts.textContent = `${result.length - ambiguous - conflicts} confident · ${ambiguous} ambiguous · ${conflicts} conflicting`;
            };
            pendingScan();
            feedback.textContent = '';
            scanSummary.replaceChildren(counts, button('Apply scan', () => {
              if (locked() || request !== selection || scanning || corners.length !== 4) return;
              snapshot();
              pendingScan = undefined;
              scans = crops;
              for (const { studentId, status, flagged } of result) {
                const current = marks.get(studentId);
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
              edited('Scan applied. Review before publishing.');
              scanSummary.replaceChildren();
              feedback.textContent = flags.size
                ? `Review ${flags.size} flagged ${flags.size === 1 ? 'row' : 'rows'} in the roster.`
                : 'Photo marks are ready to review in the roster.';
            }, { className: 'primary' }));
          } catch (error) {
            feedback.textContent = error.message || 'The photo could not be read.';
          } finally {
            scanning = false;
            redraw();
          }
        });

        function addCorner(px, py) {
          if (scanning || corners.length === 4) return;
          loupe.hidden = true;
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
            magnify(keyboardPoint.x, keyboardPoint.y);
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
        scanArea.replaceChildren(prompt, h('div', { className: 'teacher-scan-image' }, canvas, loupe), h('p', { className: 'muted' },
          'With the photo focused, move the crosshair with the arrow keys and press Enter to set a corner.'), h('details', {},
          h('summary', {}, 'Enter source pixel coordinates'),
          h('label', {}, 'X coordinate', x),
          h('label', {}, 'Y coordinate', y),
          add,
        ), h('div', { className: 'actions' }, undo, scan), feedback, scanSummary, jumpFlagged);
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
      !cancelled && session.roster.length > 0 && [copyPeriod, rapid, shortcuts],
    );
    if (session.roster.length) {
      rosterSection.append(h('div', { className: 'filters teacher-roster-filters' },
        h('label', {}, 'Search roster', searchRoster), h('label', {}, 'Show roster rows', filterMark),
        h('label', {}, 'Sort by', sort)), rosterResult,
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
    if (!cancelled) fieldset.append(conflict, reasonField, exceptions, blockers,
      h('div', { className: 'actions editor-actions' }, h('div', { className: 'teacher-undo-bar' }, lastEdit, undo),
        h('div', { className: 'teacher-sync' }, saveStatus, retry), draft, publish));
    updateDetails();
    view.replaceChildren(back, h('div', { className: 'teacher-editor-heading' },
      h('div', {}, heading, h('p', { className: 'muted' }, sessionCaption(session)),
        isSubstitute ? h('p', {}, 'Substitute register') : coveredByAnother ? h('p', {}, 'A substitute is marking this register.') : null),
      state), recovery, completion, fieldset);
    view.addEventListener('keydown', keyboard);
    void recoverDraft();
    heading.focus();
    if (canScan && photoUrl(photo) && photoCorners) {
      const savedPhoto = photo;
      const savedCorners = photoCorners;
      void (async () => {
        try {
          const image = await loadImage(savedPhoto);
          if (!current() || cancelledConflict || saving || photo !== savedPhoto || photoCorners !== savedCorners) return;
          const results = scanRegister(image, savedCorners, session.roster, { preview: true });
          const rectified = await loadImage(results.previewDataUrl);
          if (!current() || cancelledConflict || saving || photo !== savedPhoto || photoCorners !== savedCorners) return;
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

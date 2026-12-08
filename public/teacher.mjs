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

export async function render({ root, api, h, notify }) {
  const view = h('section', { className: 'teacher-view' });
  root.replaceChildren(view);
  const button = (label, action, attrs = {}) =>
    h('button', { type: 'button', ...attrs, onclick: action }, label);
  const report = (error, fallback) => notify(error.message || fallback, 'error');

  async function showSessions() {
    const loading = h('p', { role: 'status' }, 'Loading sessions…');
    const list = h('div', { className: 'teacher-sessions' }, loading);
    const corrections = h('section', { className: 'panel correction-inbox' });
    view.replaceChildren(h('h2', {}, 'Teaching sessions'), list, corrections);
    try {
      const [sessions, requests] = await Promise.all([api('/api/sessions'), api('/api/corrections')]);
      const pending = requests.filter(request => request.state === 'pending');
      corrections.append(h('h2', {}, 'Correction requests'));
      if (!pending.length) corrections.append(h('p', {}, 'No correction requests to check.'));
      for (const request of pending) {
        const reason = h('textarea', { required: true, rows: 2, maxlength: 750 });
        const evidence = h('div');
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
        const approve = h('button', { type: 'submit', value: 'approved' }, 'Approve and mark present');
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
            await showSessions();
          } catch (error) {
            report(error, 'The request could not be resolved.');
          } finally {
            approve.disabled = decline.disabled = false;
          }
        } }, h('label', {}, 'Decision reason', reason), h('div', { className: 'actions' }, approve, decline));
        corrections.append(h('details', {},
          h('summary', {}, `${request.studentName}, ${request.subject}, ${request.date}, period ${request.period}`),
          h('p', {}, `Roll ${request.rollNumber}, period ${request.period}`),
          h('p', {}, request.reason), open, evidence, form));
      }
      if (!sessions.length) {
        list.replaceChildren(h('div', { className: 'empty-state' }, h('h3', {}, 'No classes assigned yet'),
          h('p', {}, 'Scheduled classes will appear here when your administrator assigns them.')));
        return;
      }
      const search = h('input', { type: 'search', placeholder: 'Search subject, section or date', 'aria-label': 'Search teaching sessions' });
      const filter = h('select', { 'aria-label': 'Filter teaching sessions by status' },
        h('option', { value: '' }, 'All statuses'),
        Object.entries(states).map(([value, label]) => h('option', { value }, label)));
      const count = h('p', { className: 'staff-results muted', role: 'status' });
      const cards = sessions.map(session => {
        const open = button(
          session.state === 'cancelled' ? 'View attendance' : 'Open attendance',
          async () => {
            open.disabled = true;
            try {
              const detail = await api(`/api/sessions/${session.id}`);
              if (list.parentNode === view) showEditor(detail);
            } catch (error) {
              report(error, 'The session could not be opened.');
            } finally {
              open.disabled = false;
            }
          },
        );
        return h('article', { className: 'panel teacher-session' },
          h('div', { className: 'teacher-session-copy' },
            h('h3', {}, session.subject),
            h('p', { className: 'muted' }, sessionCaption(session)),
          ),
          h('div', { className: 'teacher-session-actions' },
            h('p', { className: 'badge', 'data-state': session.state }, states[session.state]), open),
        );
      });
      const empty = h('p', { className: 'empty-state', hidden: true }, 'No classes match these filters.');
      const refresh = () => {
        const query = search.value.trim().toLowerCase();
        cards.forEach((card, index) => {
          const session = sessions[index];
          card.hidden = Boolean((filter.value && filter.value !== session.state) ||
            (query && !`${session.subject} ${sessionCaption(session)}`.toLowerCase().includes(query)));
        });
        const visible = cards.filter(card => !card.hidden).length;
        empty.hidden = visible > 0;
        count.textContent = `${visible} ${visible === 1 ? 'class' : 'classes'}`;
      };
      search.addEventListener('input', refresh);
      filter.addEventListener('change', refresh);
      list.replaceChildren(h('div', { className: 'teacher-filters filters' },
        h('label', {}, 'Search classes', search), h('label', {}, 'Status', filter)), count, ...cards, empty);
      refresh();
    } catch (error) {
      report(error, 'Sessions could not be loaded.');
      list.replaceChildren(h('p', {}, 'Sessions could not be loaded.'), button('Try again', showSessions));
    }
  }

  function showEditor(initial) {
    let session = initial;
    let photo = session.photo;
    let photoCorners = session.photoCorners;
    let saving = false;
    const marks = new Map(session.marks.map(({ studentId, status }) => [studentId, status]));
    const flags = new Map((session.review ?? []).map(id => [id, { message: 'Review this mark against the attached photo.' }]));
    const scans = new Map();
    const hasPublication = () => session.history.some(entry => entry.action === 'publish');
    const cancelled = session.state === 'cancelled';
    const state = h('p', { className: 'badge' }, states[session.state]);
    const progress = h('p', { role: 'status' });
    const tbody = h('tbody');
    const history = h('section', { className: 'panel teacher-history' });
    const attached = h('div', { className: 'teacher-attached-photo' });
    const reason = h('textarea', { rows: 2 });
    const reasonField = h('label', {}, 'Correction reason', reason);
    const scanPanel = h('details', { className: 'teacher-scan' });
    const back = button('Back to sessions', showSessions);
    const draft = button('Save draft', () => save(false));
    const publish = button('Publish attendance', () => save(true), { className: 'primary' });
    const fieldset = h('fieldset', { className: 'teacher-editor-fields' });
    const rows = new Map();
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

    function updateProgress() {
      const remaining = session.roster.length - marks.size;
      progress.textContent = `${marks.size} of ${session.roster.length} marked${flags.size ? `, ${flags.size} to review` : ''}`;
      publish.disabled = saving || remaining > 0 || !session.roster.length || flags.size > 0 ||
        (hasPublication() && !reason.value.trim());
      markUnmarked.disabled = !session.roster.some(({ id }) => !marks.has(id) && !flags.has(id));
    }

    function updateRow(studentId) {
      const { select, review } = rows.get(studentId);
      const flag = flags.get(studentId);
      select.value = marks.get(studentId) ?? '';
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
      }));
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
          h('p', {}, `Version ${entry.version} · Account ${entry.actorId}`),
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

    async function save(publishing) {
      if (saving || (publishing && publish.disabled)) return;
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
      try {
        session = await api(`/api/sessions/${session.id}`, { method: 'PUT', body });
        photoCorners = session.photoCorners;
        if (publishing) reason.value = '';
        updateDetails();
        notify(publishing ? 'Attendance published.' : 'Draft saved.');
      } catch (error) {
        report(error, 'Attendance could not be saved.');
      } finally {
        saving = false;
        fieldset.disabled = back.disabled = false;
        updateProgress();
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
      rows.set(id, { select, review });
      tbody.append(h('tr', {}, h('td', {}, rollNumber), h('th', { scope: 'row' }, name),
        h('td', {}, select, review)));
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
            if (request !== selection) return;
            status.textContent = '';
            chooseCorners(loaded, request);
          } catch (error) {
            if (request !== selection) return;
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
        const canvas = h('canvas', {
          className: 'teacher-photo-preview',
          width: Math.max(1, Math.round(naturalWidth * scale)),
          height: Math.max(1, Math.round(naturalHeight * scale)),
          'aria-label': 'Register photo preview. You can also enter corner coordinates below.',
          onclick: event => {
            const bounds = canvas.getBoundingClientRect();
            addCorner((event.clientX - bounds.left) / bounds.width * naturalWidth,
              (event.clientY - bounds.top) / bounds.height * naturalHeight);
          },
        });
        const ctx = canvas.getContext('2d');
        const corners = [];
        let scanning = false;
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
            if (request !== selection) return;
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
          const complete = corners.length === 4;
          prompt.textContent = complete ? 'Four corners selected.' : `Select the ${cornerLabels[corners.length]} page corner.`;
          undo.disabled = scanning || !corners.length;
          x.disabled = y.disabled = add.disabled = scanning || complete;
          scan.disabled = scanning || !complete;
        }

        redraw();
        scanArea.replaceChildren(prompt, canvas, h('details', {},
          h('summary', {}, 'Enter source pixel coordinates'),
          h('label', {}, 'X coordinate', x),
          h('label', {}, 'Y coordinate', y),
          add,
        ), h('div', { className: 'actions' }, undo, scan), feedback);
      }
    }

    if (canScan && !cancelled) showScan();
    const rosterSection = h('section', { className: 'panel teacher-roster' },
      h('div', { className: 'section-heading' }, h('h2', {}, cancelled ? 'Attendance' : 'Attendance entry'),
        !cancelled && session.roster.length ? markUnmarked : null),
      progress,
    );
    if (session.roster.length) {
      rosterSection.append(h('div', { className: 'table-wrap', tabindex: '0', 'aria-label': 'Student attendance marks' }, h('table', {},
        h('thead', {}, h('tr', {}, ...['Roll number', 'Student', 'Mark'].map(label => h('th', { scope: 'col' }, label)))),
        tbody,
      )));
    } else {
      rosterSection.append(h('p', {}, 'This session has no students on its roster.'));
    }
    if (canScan && !cancelled) fieldset.append(scanPanel);
    if (!canScan && !cancelled && session.roster.length) fieldset.append(h('p', { className: 'muted' },
      `Register scanning supports up to ${maxRows} students. Enter attendance in the roster below.`));
    fieldset.append(attached, rosterSection);
    if (!cancelled) fieldset.append(reasonField, h('div', { className: 'actions editor-actions' }, draft, publish));
    updateDetails();
    const heading = h('h2', { tabindex: '-1' }, session.subject);
    view.replaceChildren(back, h('div', { className: 'teacher-editor-heading' },
      h('div', {}, heading, h('p', { className: 'muted' }, sessionCaption(session))), state), fieldset, history);
    heading.focus();
    if (canScan && photo && photoCorners) {
      const savedPhoto = photo;
      const savedCorners = photoCorners;
      void (async () => {
        try {
          const image = await loadImage(savedPhoto);
          const results = scanRegister(image, savedCorners, session.roster, { preview: true });
          const rectified = await loadImage(results.previewDataUrl);
          if (photo !== savedPhoto || photoCorners !== savedCorners) return;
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

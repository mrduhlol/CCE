const dayMs = 86_400_000;
const svgNamespace = 'http://www.w3.org/2000/svg';
const colors = ['#002c53', '#b34b12', '#00796b', '#6947a5', '#a12f61', '#2265a1', '#57721f', '#795447'];
export const statuses = { present: 'Attended', absent: 'Missed', excused: 'Excused', pending: 'Awaiting publication' };
const shortDate = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short' });
const longDate = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'long' });
const publicationDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const monthName = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short' });
const monthAndYear = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', year: 'numeric' });

export const subjectKey = subject => subject.toLowerCase();
export const dayNumber = date => Date.parse(date) / dayMs;
export const isoDate = date => new Date(date * dayMs).toISOString().slice(0, 10);
export const percentage = value => `${Number(value.toFixed(2))}%`;
export const minimumAttendance = 75;

export function localToday() {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / dayMs;
}

export function semesterFor(day) {
  const date = new Date(day * dayMs);
  const month = date.getUTCMonth() < 6 ? 0 : 6;
  const label = `${month === 0 ? 'Jan–Jun' : 'Jul–Dec'} ${date.getUTCFullYear()}`;
  date.setUTCMonth(month, 1);
  const start = date.getTime() / dayMs;
  date.setUTCMonth(month + 6);
  return { start, end: date.getTime() / dayMs - 1, label };
}

export function attendanceSemesters(history, current) {
  const semesters = new Map([[current.start, current]]);
  for (const record of history) {
    const date = dayNumber(record.date);
    if (!Number.isFinite(date) || date > current.end) continue;
    const term = semesterFor(date);
    if (!semesters.has(term.start)) semesters.set(term.start, term);
  }
  return [...semesters.values()].sort((first, second) => second.start - first.start);
}

export function attendanceStanding({ attended, held }, cutoff) {
  const deficit = cutoff * held - 100 * attended;
  const below = held > 0 && deficit > 1e-9;
  if (!below) {
    const atRisk = held > 0 && cutoff * (held + 1) - 100 * attended > 1e-9;
    const canMiss = !held || atRisk ? 0 : cutoff <= 0 ? Infinity : Math.max(0, Math.floor((100 * attended - cutoff * held + 1e-9) / cutoff));
    return { below, needed: 0, atRisk, canMiss };
  }
  if (cutoff === 100) return { below, needed: Infinity, atRisk: false, canMiss: 0 };
  const needed = Math.max(1, Math.ceil((deficit - 1e-9) / (100 - cutoff)));
  return { below, needed, atRisk: false, canMiss: 0 };
}

function attendanceGuidance({ needed, atRisk, canMiss }, cutoff) {
  if (needed === Infinity) return 'Even perfect attendance from now on stays below 100%.';
  if (needed) return `Attend the next ${needed} ${needed === 1 ? 'class' : 'classes'} to reach ${cutoff}%.`;
  if (atRisk) return `One more missed class would put you below ${cutoff}%.`;
  if (canMiss && Number.isFinite(canMiss)) {
    return `You can miss ${canMiss} ${canMiss === 1 ? 'class' : 'classes'} and stay at or above ${cutoff}%.`;
  }
  return '';
}

export function attendanceRequirement(record, college) {
  const minimum = attendanceStanding(record, minimumAttendance);
  const target = attendanceStanding(record, college);
  const guidance = minimum.below || college < minimumAttendance
    ? attendanceGuidance(minimum, minimumAttendance) : attendanceGuidance(target, college);
  if (!record.held) return { label: 'No counted classes', state: 'neutral', priority: 0, guidance };
  if (minimum.below) return { label: 'Below minimum', state: 'cancelled', priority: 3, guidance };
  if (target.below) return { label: 'Below college requirement', state: 'in_review', priority: 2, guidance };
  if (target.atRisk || minimum.atRisk) return { label: 'Meets college requirement', state: 'in_review', priority: 1, guidance };
  return { label: 'Meets college requirement', state: 'published', priority: 0, guidance };
}

export function attendanceTimeline(history, assignedSubjects, today = localToday()) {
  const courses = new Map();
  function course(subject) {
    const key = subjectKey(subject);
    if (!courses.has(key)) courses.set(key, { key, subject, attended: 0, held: 0, points: [], missedDates: new Map(), publishedAt: null });
    return courses.get(key);
  }
  const dates = new Map();
  for (const subject of assignedSubjects) course(subject);
  for (const record of history) {
    const subject = course(record.subject);
    const date = dayNumber(record.date);
    if (!Number.isFinite(date) || date > today) continue;
    const published = record.status === 'pending' || !record.publishedAt ? NaN : Date.parse(record.publishedAt);
    if (Number.isFinite(published) && (subject.publishedAt === null || published > subject.publishedAt)) {
      subject.publishedAt = published;
    }
    if (!dates.has(date)) dates.set(date, []);
    dates.get(date).push(record);
  }
  const orderedDays = [...dates.keys()].sort((a, b) => a - b);
  for (const date of orderedDays) {
    const updated = new Set();
    for (const record of dates.get(date)) {
      if (record.status !== 'present' && record.status !== 'absent') continue;
      const subject = course(record.subject);
      subject.held++;
      if (record.status === 'present') subject.attended++;
      else subject.missedDates.set(date, (subject.missedDates.get(date) ?? 0) + 1);
      updated.add(subject);
    }
    for (const subject of updated) {
      subject.points.push({ date, percent: 100 * subject.attended / subject.held });
    }
  }
  const subjects = [...courses.values()].sort((a, b) => a.subject.localeCompare(b.subject));
  subjects.forEach((subject, index) => {
    subject.color = colors[index] ?? `hsl(${Math.round(index * 137.508) % 360} 63% 34%)`;
  });
  const overall = subjects.reduce((total, { attended, held }) => ({
    attended: total.attended + attended, held: total.held + held,
  }), { attended: 0, held: 0 });
  return { today, subjects, dates, orderedDays, overall };
}

function svgNode(name, attributes = {}, value) {
  const node = document.createElementNS(svgNamespace, name);
  for (const [key, attr] of Object.entries(attributes)) node.setAttribute(key, attr);
  if (value !== undefined) node.textContent = value;
  return node;
}

function windowPoints(points, start, end) {
  const previous = points.findLast(point => point.date <= start);
  const visible = points.filter(point => point.date > start && point.date <= end);
  if (previous) visible.unshift({ ...previous, date: start });
  const last = visible.at(-1);
  if (last && last.date < end) visible.push({ ...last, date: end });
  return visible;
}

function chartDates(start, end, width, weekly) {
  const dates = [];
  if (weekly) {
    for (let date = start; date < end; date += width < 420 ? 14 : 7) {
      if (date === start || (end - date) / (end - start) * (width - 47) >= 108) {
        dates.push({ date, label: shortDate.format(date * dayMs) });
      }
    }
  } else {
    const next = new Date(start * dayMs);
    const acrossYears = next.getUTCFullYear() !== new Date(end * dayMs).getUTCFullYear();
    const formatter = acrossYears ? monthAndYear : monthName;
    next.setUTCDate(1);
    const tick = () => next.getTime() / dayMs;
    const spacing = (end - start) * (acrossYears ? 66 : 45) / width;
    const endSpacing = (end - start) * (acrossYears ? 116 : 104) / (width - 47);
    if (tick() < start) next.setUTCMonth(next.getUTCMonth() + 1);
    if (tick() - start >= spacing || tick() > end - endSpacing) {
      dates.push({ date: start, label: formatter.format(start * dayMs) });
    }
    while (tick() < end) {
      const date = tick();
      if ((!dates.length || date - dates.at(-1).date >= spacing) && end - date >= endSpacing) {
        dates.push({ date, label: formatter.format(date * dayMs) });
      }
      next.setUTCMonth(next.getUTCMonth() + 1);
    }
  }
  return dates;
}

function drawPlot(plot, { series, cutoff, minimum, start, end, current, weekly, selected, activeDate, mini, id, openDate, openMarker, showHover }) {
  const width = plot.clientWidth;
  const height = plot.clientHeight;
  if (width < 135 || !height) return;
  const left = 37;
  const separateTargetLabel = !mini && width >= 540;
  const right = width - (separateTargetLabel ? 100 : 10);
  const top = mini ? 13 : 29;
  const bottom = height - 25;
  const x = date => left + (right - left) * (date - start) / (end - start);
  const y = percent => top + (bottom - top) * (100 - percent) / (100 - minimum);
  const title = mini ? `${series[0].subject} attendance trend` : `Attendance through ${longDate.format(end * dayMs)}`;
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img',
    'aria-label': `${title}. College requirement ${cutoff}%. Minimum requirement ${minimumAttendance}%.` });
  const label = (value, atX, atY, anchor, className = '') => svgNode('text', {
    x: atX, y: atY, 'text-anchor': anchor, class: `student-axis ${className}`,
  }, value);
  const range = 100 - minimum;
  const step = range > 70 ? 20 : range > 35 ? 10 : 5;
  const ticks = mini ? [...new Set([100, cutoff, minimumAttendance, minimum])].sort((first, second) => second - first) : [];
  if (!mini) {
    for (let tick = 100; tick >= minimum; tick -= step) ticks.push(tick);
  }
  let lastLabel = -Infinity;
  for (const tick of ticks) {
    const at = y(tick);
    if (tick !== cutoff && tick !== minimumAttendance) {
      svg.append(svgNode('line', { x1: left, x2: right, y1: at, y2: at, class: 'student-gridline' }));
    }
    if (at - lastLabel < 14) continue;
    svg.append(label(`${tick}%`, left - 6, at + 4, 'end'));
    lastLabel = at;
  }
  const thresholds = cutoff === minimumAttendance ? [['college', cutoff]] :
    [['college', cutoff], ['minimum', minimumAttendance]];
  for (const [kind, value] of thresholds) {
    svg.append(svgNode('line', { x1: left, x2: right, y1: y(value), y2: y(value),
      class: `student-threshold student-threshold-${kind}` }));
  }
  if (!mini && activeDate !== null) svg.append(svgNode('line', { x1: x(activeDate), x2: x(activeDate), y1: top,
    y2: bottom, class: 'student-date-marker' }));
  const visible = selected ? [...series.filter(item => item !== selected), selected] : series;
  const markers = [];
  for (const subject of visible) {
    const points = windowPoints(subject.points, start, end);
    if (!points.length) continue;
    const first = points[0];
    const last = points.at(-1);
    const trace = `M${x(first.date)} ${y(first.percent)}` + points.slice(1)
      .map(point => `H${x(point.date)}V${y(point.percent)}`).join('');
    if ((mini || subject === selected) && first.date < last.date) {
      const gradient = svgNode('linearGradient', { id, x2: 0, y2: 1 });
      gradient.append(svgNode('stop', { offset: 0, 'stop-color': subject.color, 'stop-opacity': .17 }),
        svgNode('stop', { offset: 1, 'stop-color': subject.color, 'stop-opacity': 0 }));
      const defs = svgNode('defs');
      defs.append(gradient);
      svg.append(defs, svgNode('path', { d: `${trace}V${bottom}H${x(first.date)}Z`, fill: `url(#${id})` }));
    }
    const opacity = selected && selected !== subject ? .3 : 1;
    svg.append(svgNode('path', { d: trace, fill: 'none', stroke: subject.color, 'stroke-opacity': opacity,
      'stroke-width': mini ? 1.8 : 2.3, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    svg.append(svgNode('circle', { cx: x(last.date), cy: y(last.percent), r: mini ? 3 : 4,
      fill: subject.color, opacity, stroke: 'white', 'stroke-width': 1 }));
    if (openMarker && subject === selected) {
      for (const point of subject.points) {
        const count = subject.missedDates.get(point.date);
        if (!count || point.date < start || point.date > end) continue;
        const marker = document.createElement('button');
        marker.type = 'button';
        marker.className = 'student-missed-marker';
        marker.dataset.day = String(point.date);
        marker.style.left = `${x(point.date)}px`;
        marker.style.top = `${y(point.percent)}px`;
        marker.style.color = subject.color;
        const name = `${subject.subject}, ${longDate.format(point.date * dayMs)}: ${count} missed ${count === 1 ? 'class' : 'classes'}`;
        marker.setAttribute('aria-label', name);
        marker.addEventListener('click', () => openMarker(point.date));
        markers.push(marker);
      }
    }
  }
  if (!mini && Math.abs(y(cutoff) - y(minimumAttendance)) >= 16) {
    for (const [kind, value] of thresholds) {
      const targetY = separateTargetLabel ? y(value) + 4 : y(value) - 7;
      svg.append(label(`${value}% ${kind}`, separateTargetLabel ? right + 9 : right, targetY,
        separateTargetLabel ? 'start' : 'end', `student-target-label student-target-label-${kind}`));
    }
  }
  const dates = mini ? [{ date: start, label: shortDate.format(start * dayMs) }] : chartDates(start, end, right + 10, weekly);
  for (const { date, label: value } of dates) svg.append(label(value, x(date), height - 5, date === start ? 'start' : 'middle'));
  svg.append(label(`${shortDate.format(end * dayMs)}${!mini && current ? ' · Today' : ''}`,
    right, height - 5, 'end', 'student-today-label'));
  function position(event) {
    const box = svg.getBoundingClientRect();
    const pointer = (event.clientX - box.left) * width / box.width;
    const vertical = (event.clientY - box.top) * height / box.height;
    const date = start + Math.round((end - start) * Math.min(1, (pointer - left) / (right - left)));
    return { pointer, vertical, date };
  }
  if (openDate) svg.addEventListener('click', event => {
    const { pointer, date } = position(event);
    if (pointer >= left && pointer <= right + 5) openDate(date);
  });
  if (showHover) {
    plot.onpointermove = event => {
      const marker = event.target.closest('.student-missed-marker');
      const { pointer, vertical, date } = position(event);
      if (event.pointerType === 'touch' || (!marker &&
        (pointer < left || pointer > right + 5 || vertical < top - 5 || vertical > bottom))) {
        showHover(null);
        return;
      }
      showHover(marker ? Number(marker.dataset.day) : date, pointer, vertical);
    };
    plot.onpointerleave = () => showHover(null);
  }
  plot.replaceChildren(svg, ...markers);
}

export function studentCharts({ h, timeline, cutoff, semesterStart, current, onMissed, onSubject, signal }) {
  const { subjects, today, dates, orderedDays } = timeline;
  const series = subjects.filter(subject => subject.points.length);
  const first = Math.max(semesterStart, Math.min(orderedDays[0] ?? today, today - 35));
  const lowest = series.reduce((minimum, subject) => subject.points.reduce((value, point) =>
    Math.min(value, point.percent), minimum), Math.min(73, cutoff));
  const minimum = Math.max(0, Math.floor((lowest - 3) / 5) * 5);
  const overview = h('section', { className: 'student-chart-panel', 'aria-labelledby': 'trend-heading' });
  const cards = h('div', { className: 'student-subjects' });
  const plots = new Map();
  let weekly = false;
  let selected = null;
  let activeDate = null;

  const standings = subjects.map(subject => ({ subject, ...attendanceRequirement(subject, cutoff) }));
  standings.sort((first, second) => second.priority - first.priority);
  for (const { subject, label: status, state, guidance } of standings) {
    const current = subject.held ? percentage(100 * subject.attended / subject.held) : '—';
    const plot = h('div', { className: 'student-plot student-mini-plot' });
    if (subject.held) plots.set(plot, subject);
    cards.append(h('article', { className: 'student-subject' },
      h('div', { className: 'student-subject-heading' },
        h('h3', {}, h('button', { className: 'student-subject-link', type: 'button',
          onclick: event => onSubject(subject, event.currentTarget) }, swatch(subject), subject.subject)),
        h('strong', {}, current)),
      subject.held ? plot : h('p', { className: 'student-chart-empty muted' }, 'Attendance appears when class marks are published.'),
      h('div', { className: 'student-subject-status' },
        h('span', { className: 'badge', 'data-state': state }, status),
        h('span', { className: 'muted' }, `${subject.attended} of ${subject.held} attended`)),
      guidance && h('p', { className: 'student-recovery', 'data-state': state }, guidance),
      h('p', { className: 'student-published muted' }, subject.publishedAt === null ? 'No attendance published yet.' :
        `Last published ${publicationDate.format(subject.publishedAt)}`)));
  }

  const heading = h('h2', { id: 'trend-heading' }, 'Attendance over time');
  const chartEmpty = h('p', { className: 'muted' }, 'The graph starts when an attended or missed class is published.');
  if (!orderedDays.length) {
    overview.append(heading, chartEmpty);
    return { overview, cards };
  }

  const chart = h('div', { className: 'student-plot', id: 'student-attendance-trend' });
  const tooltip = h('div', { className: 'student-chart-hover', hidden: true, 'aria-hidden': 'true' });
  let hoverDay = null;
  const dateInput = h('input', { type: 'date', id: 'student-chart-date', max: isoDate(today), value: isoDate(today), onchange: () => {
    if (!dateInput.value) return;
    openDate(dayNumber(dateInput.value));
  } });
  const detail = h('div', { className: 'student-day-detail', 'aria-live': 'polite' });
  const minus = h('button', { type: 'button', 'aria-label': 'Zoom out to months', onclick: () => zoom(false) }, '−');
  const plus = h('button', { type: 'button', 'aria-label': 'Zoom in to weeks', onclick: () => zoom(true) }, '+');
  const scale = h('span', { 'aria-live': 'polite' });
  const legend = h('div', { className: 'student-chart-legend', role: 'group', 'aria-label': 'Highlight a subject' });
  const hint = h('p', { className: 'student-marker-hint muted', hidden: true }, 'Outlined dots mark missed classes.');
  const legendButtons = series.map(subject => h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => {
    selected = selected === subject ? null : subject;
    update();
  } }, swatch(subject), subject.subject));
  legend.append(...legendButtons);
  if (series.length) {
    overview.append(h('div', { className: 'student-chart-header' },
      h('div', {}, heading, h('p', { className: 'muted' }, 'Cumulative attendance by subject')),
      h('div', { className: 'student-chart-zoom', role: 'group', 'aria-label': 'Chart zoom' }, scale, minus, plus)), legend,
      h('div', { className: 'student-threshold-key' },
        h('span', { 'data-kind': 'college' }, `${cutoff}% college requirement`),
        h('span', { 'data-kind': cutoff === minimumAttendance ? 'college' : 'minimum' }, `${minimumAttendance}% minimum requirement`)),
      hint, chart);
  } else {
    overview.append(heading, chartEmpty);
  }
  overview.append(h('div', { className: 'student-chart-inspect' },
    h('label', { htmlFor: 'student-chart-date' }, 'Class date'), dateInput), detail);

  function swatch(subject) {
    const mark = h('span', { className: 'student-swatch', 'aria-hidden': 'true' });
    mark.style.backgroundColor = subject.color;
    return mark;
  }

  function startDate() { return weekly ? Math.max(first, today - 35) : first; }

  function inspectedDays() {
    return orderedDays.filter(day => day >= startDate() && (!selected ||
      dates.get(day).some(record => subjectKey(record.subject) === selected.key)));
  }

  function closestDate(date) {
    return inspectedDays().reduce((best, day) =>
      best === null || Math.abs(day - date) < Math.abs(best - date) ? day : best, null) ?? date;
  }

  function openDate(date, snap = false) {
    const start = startDate();
    activeDate = snap ? closestDate(date) : Math.max(start, Math.min(today, date));
    update();
  }

  function showHover(date, x, y) {
    if (date === null) {
      hoverDay = null;
      tooltip.hidden = true;
      return;
    }
    const day = closestDate(date);
    if (day !== hoverDay) {
      hoverDay = day;
      const daily = dates.get(day) ?? [];
      const rows = (selected ? [selected] : series).map(subject => {
        const point = subject.points.findLast(item => item.date <= day);
        const marks = daily.filter(record => subjectKey(record.subject) === subject.key);
        const status = marks.map(record => marks.length === 1 ? statuses[record.status] :
          `Period ${record.period} ${statuses[record.status].toLowerCase()}`).join(' · ');
        return h('div', { className: 'student-hover-subject' }, swatch(subject),
          h('div', {}, h('strong', {}, subject.subject), h('span', {}, status || 'No class recorded')),
          h('strong', {}, point ? percentage(point.percent) : '—'));
      });
      tooltip.replaceChildren(h('p', { className: 'student-hover-date' }, longDate.format(day * dayMs)), ...rows);
    }
    tooltip.hidden = false;
    const left = x + 12 + tooltip.offsetWidth <= chart.clientWidth ? x + 12 : x - tooltip.offsetWidth - 12;
    tooltip.style.left = `${Math.max(0, left)}px`;
    tooltip.style.top = `${Math.max(0, Math.min(y + 12, chart.clientHeight - tooltip.offsetHeight))}px`;
  }

  function updateDetail() {
    const day = activeDate ?? inspectedDays().at(-1) ?? today;
    dateInput.value = isoDate(day);
    const records = (dates.get(day) ?? []).filter(record => !selected || subjectKey(record.subject) === selected.key);
    detail.replaceChildren(h('p', { className: 'muted' }, records.length ? longDate.format(day * dayMs) :
      `No ${selected ? selected.subject + ' ' : ''}class records for ${longDate.format(day * dayMs)}.`));
    if (!records.length) return;
    const list = h('ul', { className: 'student-day-records' });
    for (const record of records) {
      const course = subjects.find(subject => subject.key === subjectKey(record.subject));
      const point = course.points.findLast(item => item.date <= day);
      list.append(h('li', {}, h('div', {}, h('strong', {}, record.subject),
        h('span', { className: 'muted' }, `Period ${record.period} · ${statuses[record.status]}`)),
      point && h('span', {}, percentage(point.percent)),
      record.status === 'absent' && h('button', { type: 'button', onclick: () => onMissed(record) }, 'Open missed class')));
    }
    detail.append(list);
  }

  function openMarker(date) {
    openDate(date);
    const action = detail.querySelector('button');
    if (action) {
      action.focus({ preventScroll: true });
      detail.scrollIntoView({ block: 'nearest' });
    }
  }

  function draw() {
    if (!series.length) return;
    const settings = { cutoff, minimum, start: Math.min(startDate(), today - 1), end: today, current, weekly,
      activeDate: dayNumber(dateInput.value) };
    drawPlot(chart, { ...settings, series, selected, id: 'attendance-selected-fill',
      openDate: date => openDate(date, true), openMarker, showHover });
    showHover(null);
    chart.append(tooltip);
    let index = 0;
    for (const [plot, subject] of plots) {
      drawPlot(plot, { ...settings, series: [subject], mini: true, id: `attendance-subject-fill-${index++}` });
    }
  }

  function update() {
    minus.disabled = !weekly;
    plus.disabled = weekly;
    scale.textContent = weekly ? 'Weeks' : 'Months';
    dateInput.min = isoDate(startDate());
    hint.hidden = !selected || ![...selected.missedDates.keys()].some(date => date >= startDate());
    legendButtons.forEach((button, index) => button.setAttribute('aria-pressed', String(series[index] === selected)));
    updateDetail();
    draw();
  }

  function zoom(value) {
    weekly = value;
    if (activeDate !== null && activeDate < startDate()) activeDate = null;
    update();
    (weekly ? minus : plus).focus({ preventScroll: true });
  }

  if (series.length) {
    const observer = new ResizeObserver(draw);
    observer.observe(chart);
    for (const plot of plots.keys()) observer.observe(plot);
    signal?.addEventListener('abort', () => observer.disconnect(), { once: true });
  }
  update();
  return { overview, cards };
}

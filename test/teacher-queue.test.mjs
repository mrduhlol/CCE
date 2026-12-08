import assert from 'node:assert/strict';
import test from 'node:test';
import { teacherSessionQueue } from '../public/teacher.mjs';

const today = '2026-12-09';
const sessions = [
  { id: 1, date: today, period: 10, state: 'awaiting_upload', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 2, date: today, period: 2, state: 'in_review', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 3, date: '2026-12-08', period: 1, state: 'awaiting_upload', subject: 'Digital Logic', sectionName: 'Section B' },
  { id: 4, date: '2026-12-12', period: 1, state: 'awaiting_upload', subject: 'Digital Logic', sectionName: 'Section B' },
  { id: 5, date: '2026-12-10', period: 1, state: 'in_review', subject: 'Digital Logic', sectionName: 'Section A' },
  { id: 6, date: today, period: 4, state: 'published', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 7, date: '2026-12-10', period: 4, state: 'cancelled', subject: 'Digital Logic', sectionName: 'Section A' },
];
const queue = (options) => teacherSessionQueue(sessions, today, options).map(session => session.id);

test('teacher queues keep due, upcoming, and closed classes distinct', () => {
  assert.deepEqual(queue(), [2, 1, 3]);
  assert.deepEqual(queue({ queue: 'upcoming' }), [5, 4]);
  assert.deepEqual(queue({ queue: 'closed' }), [7, 6]);
  assert.deepEqual(queue({ queue: 'all' }), [4, 5, 7, 2, 6, 1, 3]);
  assert.deepEqual(sessions.map(session => session.id), [1, 2, 3, 4, 5, 6, 7]);
});

test('teacher queue search combines section, subject, and status filters', () => {
  assert.deepEqual(queue({ queue: 'all', search: '  SECTION A ', subject: 'Data Structures', state: 'in_review' }), [2]);
  assert.deepEqual(queue({ queue: 'upcoming', search: '12-10', section: 'Section A', subject: 'Digital Logic' }), [5]);
  assert.deepEqual(queue({ queue: 'due', section: 'Section B', state: 'published' }), []);
});

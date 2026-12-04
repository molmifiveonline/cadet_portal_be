const test = require('node:test');
const assert = require('node:assert/strict');
const { emailTemplates } = require('../src/services/emailService');

test('single invitation omits the time line when the time is blank', () => {
  const data = { date: '2026-11-20', location: 'Main Office', timeLabel: 'Interview Time' };
  assert.doesNotMatch(emailTemplates.stageInvite({ ...data, time: ' ' }).html, /Interview Time|TBD/);
  assert.match(emailTemplates.stageInvite({ ...data, time: '09:30' }).html, /Interview Time: <strong>09:30<\/strong>/);
});

test('batch invitation omits the Time column when every cadet and appointment lacks a time', () => {
  const { html } = emailTemplates.stageInviteBatch({
    cadets: [
      { cadetName: 'Cadet A', date: '2026-11-20', time: '' },
      { cadetName: 'Cadet B', appointmentDetails: [{ date: '2026-11-21', time: null, center_name: 'Clinic' }] },
    ],
  });
  assert.doesNotMatch(html, />Time<|TBD/);
  assert.match(html, />Date</);
  assert.match(html, /Clinic/);
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => (row[1].match(/<td>/g) || []).length === 6));
});

test('batch invitation displays entered times and leaves unscheduled times blank', () => {
  const { html } = emailTemplates.stageInviteBatch({
    cadets: [
      { cadetName: 'Cadet A', date: '2026-11-20' },
      { cadetName: 'Cadet B', date: '2026-11-20', time: '09:30' },
      {
        cadetName: 'Cadet C',
        appointmentDetails: [
          { date: '2026-11-21', time: '', center_name: 'First Clinic' },
          { date: '2026-11-22', time: '10:45', center_name: 'Second Clinic' },
        ],
      },
    ],
  });
  assert.match(html, />Time</);
  assert.match(html, /<td>09:30<\/td>/);
  assert.match(html, /<td><div>&nbsp;<\/div><hr[^>]+\/><div>10:45<\/div><\/td>/);
  assert.match(html, /<td>Cadet A<\/td>[\s\S]*?<td><\/td>/);
  assert.doesNotMatch(html, /TBD/);
});

// Doctor & Optometrist Master — naming, classification and picker grouping
// (utils/professionalNames.js). Run: npm run test:professionals
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCTOR, OPTOMETRIST, displayName, legacyRecordsToImport, matchesProfessional, professionalOptions,
  professionalRoleLabel, professionalTypeOfName, stripTitle,
} from '../professionalNames.js';

test('Doctor names get "Dr.", Optometrist names get "Opt."', () => {
  assert.equal(displayName(DOCTOR, 'Muhammed Nafih'), 'Dr. Muhammed Nafih');
  assert.equal(displayName(OPTOMETRIST, 'Muhammed Nafih'), 'Opt. Muhammed Nafih');
});

test('a typed title is never doubled or carried to the wrong type', () => {
  assert.equal(displayName(DOCTOR, 'Dr. Anil'), 'Dr. Anil');
  assert.equal(displayName(DOCTOR, 'dr anil'), 'Dr. anil');
  assert.equal(displayName(OPTOMETRIST, 'Dr. Anu'), 'Opt. Anu');
  assert.equal(displayName(OPTOMETRIST, 'Opt. Opt Anu'), 'Opt. Anu');
  assert.equal(stripTitle('  Dr.  Rajesh   Kumar '), 'Rajesh Kumar');
  assert.equal(stripTitle('Drake Ramoray'), 'Drake Ramoray');
  assert.equal(stripTitle('Optimus Prime'), 'Optimus Prime');
  assert.equal(displayName(DOCTOR, '   '), '');
});

test('the title on a stored name tells the kind of professional', () => {
  assert.equal(professionalTypeOfName('Dr. Rajesh'), DOCTOR);
  assert.equal(professionalTypeOfName('Opt. Anu'), OPTOMETRIST);
  assert.equal(professionalTypeOfName('Anu'), null);
  assert.equal(professionalTypeOfName('Drake'), null);
  assert.equal(professionalRoleLabel('Opt. Anu'), 'Optometrist');
  assert.equal(professionalRoleLabel('Dr. Rajesh', 'Optometrist'), 'Doctor');
  assert.equal(professionalRoleLabel('Anu', 'Optometrist'), 'Optometrist');
  assert.equal(professionalRoleLabel(''), 'Optometrist / Doctor');
});

const MASTER = [
  { professional_id: 'DOC-0001', professional_type: DOCTOR, full_name: 'Ravi Menon', display_name: 'Dr. Ravi Menon', is_active: true },
  { professional_id: 'OPT-0001', professional_type: OPTOMETRIST, full_name: 'Anu Joseph', display_name: 'Opt. Anu Joseph', is_active: true },
  { professional_id: 'OPT-0002', professional_type: OPTOMETRIST, full_name: 'Sam Paul', display_name: 'Opt. Sam Paul', is_active: false },
  { professional_id: 'OPT-0003', professional_type: OPTOMETRIST, full_name: 'Beena', display_name: 'Opt. Beena', is_active: true },
];

test('pickers list active professionals only, grouped by type, Optometrists first for eye tests', () => {
  const opts = professionalOptions(MASTER, ['Dr. Ravi Menon', 'Old Typed Name', 'Dr. Leena'], { first: OPTOMETRIST });
  assert.deepEqual(opts.map((o) => [o.group, o.name]), [
    ['Optometrists', 'Opt. Anu Joseph'],
    ['Optometrists', 'Opt. Beena'],
    ['Doctors', 'Dr. Leena'],
    ['Doctors', 'Dr. Ravi Menon'],
    ['Other', 'Old Typed Name'],
  ]);
  assert.ok(!opts.some((o) => o.name === 'Opt. Sam Paul'), 'inactive professional must not be offered');
  assert.equal(opts.find((o) => o.name === 'Dr. Ravi Menon').id, 'DOC-0001');
});

test('appointments list Doctors first; an Optometrist is never labelled a Doctor', () => {
  const opts = professionalOptions(MASTER, [], { first: DOCTOR });
  assert.equal(opts[0].group, 'Doctors');
  for (const o of opts) {
    assert.equal(o.group === 'Doctors', o.name.startsWith('Dr.'));
    assert.equal(o.group === 'Optometrists', o.name.startsWith('Opt.'));
  }
});

test('search by name, id, registration number and phone', () => {
  const p = { full_name: 'Anu Joseph', display_name: 'Opt. Anu Joseph', professional_id: 'OPT-0001',
    registration_number: 'KOC-778', phone: '+91 98470 12345', former_professional_id: 'DOC-347' };
  for (const q of ['anu', 'Opt. Anu', 'OPT-0001', 'koc-778', '9847012345', '12345', 'DOC-347', '']) {
    assert.ok(matchesProfessional(p, q), q);
  }
  for (const q of ['ravi', 'DOC-0001', '55555']) assert.ok(!matchesProfessional(p, q), q);
});

test('old browser-only records are carried over once', () => {
  const recs = [{ id: 'DOC-347', name: 'Dr. Rajesh' }, { id: 'x', name: '  ' }, null];
  assert.deepEqual(legacyRecordsToImport(recs, false), [{ id: 'DOC-347', name: 'Dr. Rajesh' }]);
  assert.deepEqual(legacyRecordsToImport(recs, true), []);
  assert.deepEqual(legacyRecordsToImport('junk', false), []);
});

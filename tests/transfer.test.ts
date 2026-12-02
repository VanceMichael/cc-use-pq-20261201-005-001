import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';
import {
  transferDeadlines, transferDetail, transferHistory, transferPlans, transferTasks,
} from '../src/transfer.js';
import {workQueue, stationInventory, stationCalendar} from '../src/planning.js';
import {exceptionDesk} from '../src/reporting.js';

const early = '2026-10-05T08:00:00.000Z';
const eastSlotStart = '2026-10-05T09:00:00.000Z';
const eastSlotEnd = '2026-10-05T09:30:00.000Z';
const westSlotStart = '2026-10-05T10:00:00.000Z';
const westSlotEnd = '2026-10-05T10:30:00.000Z';
const target = '2026-10-05T12:00:00.000Z';
const transferDeadline = '2026-10-05T09:10:00.000Z';
const profile = {
  kind: 'walker',
  minWidthMm: 450,
  maxWidthMm: 520,
  requiredFeatures: ['brake'],
  loadKg: 100,
};

function actor(role: StaffRole, station: string, id?: string): Actor {
  return {role, id: id ?? role + '-' + station, station};
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

function harness(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'desk-transfer-'));
  const store = new JournalStore(join(folder, 'journal.json'));
  let counter = 0;
  let at = early;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(
    caller: Actor,
    action: string,
    input: Record<string, unknown>,
    requestId?: string,
  ) {
    return execute(store, caller, at, action,
      {requestId: requestId ?? 'q' + ++counter, ...input});
  }
  function view() {
    return store.read();
  }
  function eastReservedCase(caseId = 'case-1') {
    command(actor('intake', 'east'), 'openCase', {
      id: caseId,
      applicant: {reference: 'family-7', contactChannel: 'private-line', district: 'river'},
      requestedKind: 'walker',
      priority: 'urgent',
      targetAt: target,
    });
    command(actor('assessor', 'east'), 'assess', {
      caseId, caseVersion: 1, profile, evidence: 'East station measurements',
    });
    command(actor('stock', 'east'), 'registerAsset', {
      id: 'east-asset', serial: 'east-serial', kind: 'walker', widthMm: 500,
      loadKg: 190, features: ['brake'],
    });
    command(actor('stock', 'east'), 'inspect', {
      assetId: 'east-asset', assetVersion: 1, passed: true, note: 'Checked',
    });
    command(actor('supervisor', 'east'), 'addSlot', {
      id: 'east-slot', specialist: 'assessor-east', kinds: ['walker'],
      startsAt: eastSlotStart, endsAt: eastSlotEnd,
    });
    command(actor('intake', 'east'), 'reserve', {
      caseId, caseVersion: 2, assetId: 'east-asset', assetVersion: 2,
      slotId: 'east-slot', slotVersion: 1,
    });
  }
  function westStock(id = 'west-asset', widthMm = 500) {
    command(actor('stock', 'west'), 'registerAsset', {
      id, serial: 'serial-' + id, kind: 'walker', widthMm,
      loadKg: 190, features: ['brake'],
    });
    command(actor('stock', 'west'), 'inspect', {
      assetId: id, assetVersion: 1, passed: true, note: 'West check',
    });
  }
  function westSlot(id = 'west-slot', start = westSlotStart, end = westSlotEnd) {
    command(actor('supervisor', 'west'), 'addSlot', {
      id, specialist: 'assessor-west', kinds: ['walker'], startsAt: start, endsAt: end,
    });
  }
  function requestTransfer(overrides: Record<string, unknown> = {}) {
    return command(actor('supervisor', 'east'), 'requestTransfer', {
      id: 'transfer-1', caseId: 'case-1', caseVersion: 3,
      destinationStation: 'west', expiresAt: transferDeadline,
      reason: 'Family cannot reach the east station', ...overrides,
    });
  }
  function propose(overrides: Record<string, unknown> = {}) {
    return command(actor('intake', 'west'), 'proposeTransfer', {
      transferId: 'transfer-1', transferVersion: 1,
      assetId: 'west-asset', assetVersion: 2,
      slotId: 'west-slot', slotVersion: 1, note: 'Morning arrangement', ...overrides,
    });
  }
  return {
    command, view,
    at: (value: string) => { at = value; },
    eastReservedCase, westStock, westSlot, requestTransfer, propose,
    supervisorEast: actor('supervisor', 'east'),
    intakeEast: actor('intake', 'east'),
    assessorEast: actor('assessor', 'east'),
    intakeWest: actor('intake', 'west'),
    supervisorWest: actor('supervisor', 'west'),
    assessorWest: actor('assessor', 'west'),
    stockWest: actor('stock', 'west'),
  };
}

test('a booked transfer carries the assessment while the case and booking stay at the origin', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  assert.equal(f.requestTransfer().status, 'requested');
  const view = f.view();
  const transfer = view.transfers.get('transfer-1');
  assert.equal(transfer?.status, 'requested');
  assert.equal(transfer?.assessment.revision, 1);
  assert.equal(transfer?.originalAssetId, 'east-asset');
  assert.equal(transfer?.applicantReference, 'family-7');
  assert.equal(view.cases.get('case-1')?.station, 'east');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');
  assert.equal(view.assets.get('east-asset')?.status, 'held');
  assert.equal(view.slots.get('east-slot')?.status, 'held');
  rejects(() => f.requestTransfer({id: 'transfer-2'}), 'transfer_open');
  rejects(() => f.command(actor('intake', 'east'), 'requestTransfer', {
    id: 'transfer-x', caseId: 'case-1', caseVersion: 3,
    destinationStation: 'west', expiresAt: transferDeadline, reason: 'again',
  }), 'forbidden');
});

test('transfer requests require a reserved case and a deadline inside the original window', t => {
  const f = harness(t);
  f.command(actor('intake', 'east'), 'openCase', {
    id: 'open-case',
    applicant: {reference: 'family-9', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: target,
  });
  rejects(() => f.command(actor('supervisor', 'east'), 'requestTransfer', {
    id: 'transfer-1', caseId: 'open-case', caseVersion: 1,
    destinationStation: 'west', expiresAt: transferDeadline, reason: 'no booking',
  }), 'transfer_state');
  f.eastReservedCase();
  rejects(() => f.requestTransfer({destinationStation: 'east'}), 'transfer_state');
  rejects(() => f.requestTransfer({expiresAt: '2026-10-05T09:20:00.000Z'}), 'invalid_time');
});

test('the receiving station sees only the assessment snapshot and never the origin private data', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.requestTransfer();
  rejects(() => transferDetail(f.view(), actor('intake', 'north'), 'transfer-1', early), 'not_found', 404);
  const west = transferDetail(f.view(), f.intakeWest, 'transfer-1', early);
  assert.equal(west.applicant.reference, 'family-7');
  assert.equal(west.applicant.district, 'river');
  assert.ok(!Object.hasOwn(west.applicant, 'contactChannel'));
  assert.equal(west.assessment.minWidthMm, 450);
  assert.ok(!('assetId' in west.originalAppointment));
  assert.equal(west.originalAppointment.startsAt, eastSlotStart);
  rejects(() => transferHistory(f.view(), f.intakeWest, 'unknown-transfer'), 'not_found', 404);
  const east = transferDetail(f.view(), f.supervisorEast, 'transfer-1', early);
  assert.equal(east.originalAppointment.assetId, 'east-asset');
});

test('the receiving station plans against the original assessment with issue reasons', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock('west-asset', 500);
  f.westStock('too-wide', 600);
  f.westStock('repair', 480);
  f.command(actor('stock', 'west'), 'sendToInspection', {
    assetId: 'repair', assetVersion: 2, reason: 'Squeak',
  });
  f.westSlot('west-slot');
  f.westSlot('late-slot', '2026-10-05T11:30:00.000Z', '2026-10-05T12:30:00.000Z');
  f.requestTransfer();
  const plans = transferPlans(f.view(), f.intakeWest, 'transfer-1', early, 12);
  assert.deepEqual(plans.candidates.map(c => [c.assetId, c.slotId]), [
    ['west-asset', 'west-slot'],
  ]);
  assert.equal(plans.assetIssues.width, 1);
  assert.equal(plans.assetIssues.inspection, 1);
  assert.equal(plans.appointmentIssues['after-target'], 1);
  rejects(() => transferPlans(f.view(), f.intakeEast, 'transfer-1', early, 12), 'forbidden', 403);
});

test('a proposal holds destination resources exclusively while the origin booking remains usable', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  assert.equal(f.propose().status, 'proposed');
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.status, 'held');
  assert.equal(view.assets.get('west-asset')?.transferId, 'transfer-1');
  assert.equal(view.assets.get('west-asset')?.caseId, undefined);
  assert.equal(view.slots.get('west-slot')?.transferId, 'transfer-1');
  assert.equal(view.cases.get('case-1')?.station, 'east');
  assert.equal(view.cases.get('case-1')?.hold?.assetId, 'east-asset');
  f.command(actor('intake', 'west'), 'openCase', {
    id: 'west-case',
    applicant: {reference: 'family-8', contactChannel: 'desk', district: 'hill'},
    requestedKind: 'walker', priority: 'routine', targetAt: target,
  });
  f.command(actor('assessor', 'west'), 'assess', {
    caseId: 'west-case', caseVersion: 1, profile, evidence: 'measured',
  });
  rejects(() => f.command(actor('intake', 'west'), 'reserve', {
    caseId: 'west-case', caseVersion: 2, assetId: 'west-asset', assetVersion: 3,
    slotId: 'west-slot', slotVersion: 2,
  }), 'unavailable');
});

test('the destination cannot hold a second quota for a family already in progress there', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.command(actor('intake', 'west'), 'openCase', {
    id: 'dup-case',
    applicant: {reference: 'family-7', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: target,
  });
  rejects(() => f.propose(), 'open_case_exists');
  assert.equal(f.view().assets.get('west-asset')?.status, 'available');
});

test('acceptance switches the case and releases only the origin resources', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  const result = f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 2, caseId: 'case-1', caseVersion: 3,
    proposalRevision: 1, reason: 'Family accepts the west arrangement',
  });
  assert.equal(result.status, 'accepted');
  const view = f.view();
  const moved = view.cases.get('case-1');
  assert.equal(moved?.station, 'west');
  assert.equal(moved?.status, 'reserved');
  assert.equal(moved?.hold?.assetId, 'west-asset');
  assert.equal(moved?.hold?.slotId, 'west-slot');
  assert.equal(moved?.assessment?.revision, 1);
  assert.equal(view.assets.get('east-asset')?.status, 'available');
  assert.equal(view.assets.get('east-asset')?.caseId, undefined);
  assert.equal(view.slots.get('east-slot')?.status, 'available');
  assert.equal(view.slots.get('east-slot')?.caseId, undefined);
  assert.equal(view.assets.get('west-asset')?.status, 'held');
  assert.equal(view.assets.get('west-asset')?.caseId, 'case-1');
  assert.equal(view.assets.get('west-asset')?.transferId, undefined);
  assert.equal(view.transfers.get('transfer-1')?.status, 'accepted');
  f.at(westSlotStart);
  assert.equal(f.command(actor('assessor', 'west'), 'fit', {
    caseId: 'case-1', caseVersion: 4, satisfactory: true, evidence: 'Fitted on accepted assessment',
  }).status, 'fitting');
});

test('the family must accept the exact arrangement version they were shown', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westStock('west-asset-2', 510);
  f.westSlot();
  f.westSlot('west-slot-2', '2026-10-05T10:30:00.000Z', '2026-10-05T11:00:00.000Z');
  f.requestTransfer();
  f.propose();
  f.command(actor('intake', 'west'), 'withdrawTransferProposal', {
    transferId: 'transfer-1', transferVersion: 2, reason: 'Replacing the slot',
  });
  f.propose({
    transferVersion: 3, assetId: 'west-asset-2', assetVersion: 2,
    slotId: 'west-slot-2', slotVersion: 1,
  });
  assert.equal(f.view().transfers.get('transfer-1')?.version, 4);
  rejects(() => f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 4, caseId: 'case-1', caseVersion: 3,
    proposalRevision: 1, reason: 'Stale confirmation',
  }), 'transfer_proposal_changed', 422);
  assert.equal(f.view().cases.get('case-1')?.station, 'east');
});

test('a fitting at the origin invalidates the pending transfer and blocks a stale acceptance', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  f.at(eastSlotStart);
  f.command(actor('assessor', 'east'), 'fit', {
    caseId: 'case-1', caseVersion: 3, satisfactory: true, evidence: 'Fitted at origin after all',
  });
  const view = f.view();
  assert.equal(view.transfers.get('transfer-1')?.status, 'withdrawn');
  assert.equal(view.assets.get('west-asset')?.status, 'available');
  assert.equal(view.slots.get('west-slot')?.status, 'available');
  const sequence = view.sequence;
  rejects(() => f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 3, caseId: 'case-1', caseVersion: 4,
    proposalRevision: 1, reason: 'Late confirmation',
  }), 'transfer_state');
  assert.equal(f.view().sequence, sequence);
  assert.equal(f.view().assets.get('west-asset')?.status, 'available');
});

test('releasing the origin reservation closes the transfer and frees the destination hold once', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  f.command(actor('intake', 'east'), 'release', {
    caseId: 'case-1', caseVersion: 3, reason: 'Family cancels the east booking',
  });
  const view = f.view();
  assert.equal(view.transfers.get('transfer-1')?.status, 'withdrawn');
  assert.equal(view.assets.get('west-asset')?.status, 'available');
  assert.equal(view.assets.get('west-asset')?.version, 4);
  rejects(() => f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 3, caseId: 'case-1', caseVersion: 4,
    proposalRevision: 1, reason: 'old',
  }), 'transfer_state');
  assert.equal(f.view().assets.get('west-asset')?.version, 4);
});

test('decline releases the new hold without touching the origin reservation', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  const declined = f.command(actor('intake', 'east'), 'declineTransfer', {
    transferId: 'transfer-1', transferVersion: 2, reason: 'Family keeps the east booking',
  });
  assert.equal(declined.status, 'declined');
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.status, 'available');
  assert.equal(view.slots.get('west-slot')?.status, 'available');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');
  assert.equal(view.assets.get('east-asset')?.status, 'held');
  rejects(() => f.command(actor('intake', 'east'), 'declineTransfer', {
    transferId: 'transfer-1', transferVersion: 3, reason: 'again',
  }), 'transfer_state');
});

test('a replayed decline receipt does not release anything twice', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  const payload = {
    transferId: 'transfer-1', transferVersion: 2, reason: 'Family declines',
  };
  const first = f.command(actor('intake', 'east'), 'declineTransfer', payload, 'receipt-decline');
  const sequence = f.view().sequence;
  const replay = f.command(actor('intake', 'east'), 'declineTransfer', payload, 'receipt-decline');
  assert.deepEqual(replay, first);
  assert.equal(f.view().sequence, sequence);
});

test('a replayed acceptance switches exactly once and keeps both allocations consistent', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  const payload = {
    transferId: 'transfer-1', transferVersion: 2, caseId: 'case-1', caseVersion: 3,
    proposalRevision: 1, reason: 'Family accepts',
  };
  const first = f.command(actor('intake', 'east'), 'acceptTransfer', payload, 'receipt-accept');
  const sequence = f.view().sequence;
  const replay = f.command(actor('intake', 'east'), 'acceptTransfer', payload, 'receipt-accept');
  assert.deepEqual(replay, first);
  assert.equal(f.view().sequence, sequence);
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.caseId, 'case-1');
  assert.equal(view.assets.get('east-asset')?.caseId, undefined);
  assert.equal([...view.assets.values()].filter(asset => asset.status === 'held').length, 1);
});

test('a failed acceptance leaves every hold in place', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  rejects(() => f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 2, caseId: 'case-1', caseVersion: 3,
    proposalRevision: 9, reason: 'Wrong arrangement version',
  }), 'transfer_proposal_changed', 422);
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.station, 'east');
  assert.equal(view.assets.get('east-asset')?.status, 'held');
  assert.equal(view.assets.get('west-asset')?.status, 'held');
  assert.equal(view.slots.get('east-slot')?.status, 'held');
  assert.equal(view.slots.get('west-slot')?.status, 'held');
});

test('the deadline can expire a proposal and frees the held pair', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  rejects(() => f.command(actor('intake', 'east'), 'expireTransfer', {
    transferId: 'transfer-1', transferVersion: 2,
  }), 'transfer_not_due');
  f.at(transferDeadline);
  assert.deepEqual(
    transferDeadlines(f.view(), f.intakeEast, transferDeadline).map(row => row.id),
    ['transfer-1'],
  );
  assert.equal(f.command(actor('intake', 'east'), 'expireTransfer', {
    transferId: 'transfer-1', transferVersion: 2,
  }).status, 'expired');
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.status, 'available');
  assert.equal(view.slots.get('west-slot')?.status, 'available');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');
});
test('withdrawing a proposal returns the request so another arrangement can be offered', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westStock('west-asset-2', 505);
  f.westSlot();
  f.requestTransfer();
  f.propose();
  assert.equal(f.command(actor('supervisor', 'west'), 'withdrawTransferProposal', {
    transferId: 'transfer-1', transferVersion: 2, reason: 'Device needed elsewhere',
  }).status, 'requested');
  assert.equal(f.view().assets.get('west-asset')?.status, 'available');
  f.propose({
    transferVersion: 3, assetId: 'west-asset-2', assetVersion: 2,
    slotId: 'west-slot', slotVersion: 3,
  });
  assert.equal(f.view().transfers.get('transfer-1')?.proposal?.revision, 2);
});

test('withdrawing the held asset lapses the arrangement and notifies both stations', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  f.command(actor('supervisor', 'west'), 'withdrawAsset', {
    assetId: 'west-asset', assetVersion: 3, notice: 'NB-9', reason: 'Loose brake',
  });
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.status, 'maintenance');
  assert.equal(view.assets.get('west-asset')?.withdrawal?.code, 'NB-9');
  assert.equal(view.slots.get('west-slot')?.status, 'available');
  assert.equal(view.transfers.get('transfer-1')?.status, 'requested');
  assert.equal(view.transfers.get('transfer-1')?.events.at(-1)?.step, 'lapsed');
  assert.equal(view.cases.get('case-1')?.hold?.assetId, 'east-asset');
  const westHistory = transferHistory(view, f.supervisorWest, 'transfer-1');
  assert.ok(westHistory.some(row => row.action === 'transfer-arrangement-lapsed-destination'));
  const eastHistory = transferHistory(view, f.supervisorEast, 'transfer-1');
  assert.ok(eastHistory.some(row => row.action === 'transfer-arrangement-lapsed-origin'));
});

test('retiring the held asset and cancelling the held slot both lapse the arrangement', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westStock('west-asset-2', 505);
  f.westSlot();
  f.westSlot('west-slot-2', '2026-10-05T10:30:00.000Z', '2026-10-05T11:00:00.000Z');
  f.requestTransfer();
  f.propose();
  f.command(actor('supervisor', 'west'), 'retire', {
    assetId: 'west-asset', assetVersion: 3, reason: 'End of life',
  });
  assert.equal(f.view().transfers.get('transfer-1')?.status, 'requested');
  assert.equal(f.view().assets.get('west-asset')?.status, 'retired');
  f.propose({
    transferVersion: 3, assetId: 'west-asset-2', assetVersion: 2,
    slotId: 'west-slot', slotVersion: 3,
  });
  assert.equal(f.view().transfers.get('transfer-1')?.version, 4);
  f.command(actor('assessor', 'west'), 'cancelSlot', {
    slotId: 'west-slot', slotVersion: 4, reason: 'Specialist leave',
  });
  const view = f.view();
  assert.equal(view.slots.get('west-slot')?.status, 'cancelled');
  assert.equal(view.transfers.get('transfer-1')?.status, 'requested');
  assert.equal(view.assets.get('west-asset-2')?.status, 'available');
});

test('the origin station can withdraw the request and the destination hold is released', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  assert.equal(f.command(actor('supervisor', 'east'), 'withdrawTransfer', {
    transferId: 'transfer-1', transferVersion: 2, reason: 'Family found transport',
  }).status, 'withdrawn');
  const view = f.view();
  assert.equal(view.assets.get('west-asset')?.status, 'available');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');
  rejects(() => f.propose({transferVersion: 3}), 'transfer_state');
});

test('work queues and exception desks show transfer tasks at both stations', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  const eastDesk = workQueue(f.view(), f.intakeEast, early);
  assert.equal(eastDesk.transfers[0]?.direction, 'outgoing');
  assert.equal(eastDesk.transfers[0]?.nextAction, 'await-receiving-station');
  const westDesk = workQueue(f.view(), f.intakeWest, early);
  assert.equal(westDesk.transfers[0]?.direction, 'incoming');
  assert.equal(westDesk.transfers[0]?.nextAction, 'propose-arrangement');
  f.propose();
  assert.equal(workQueue(f.view(), f.intakeEast, early).transfers[0]?.nextAction,
    'confirm-or-decline-with-family');
  f.at(transferDeadline);
  const exceptions = exceptionDesk(f.view(), f.supervisorWest, transferDeadline);
  assert.deepEqual(exceptions.transferDeadlines.map(row => row.id), ['transfer-1']);
});

test('after switching, the origin loses the case but keeps its handover record', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  f.command(actor('intake', 'east'), 'acceptTransfer', {
    transferId: 'transfer-1', transferVersion: 2, caseId: 'case-1', caseVersion: 3,
    proposalRevision: 1, reason: 'Accepted',
  });
  rejects(() => transferDetail(f.view(), actor('intake', 'north'), 'transfer-1', early), 'not_found', 404);
  const originHistory = transferHistory(f.view(), f.supervisorEast, 'transfer-1');
  assert.ok(originHistory.some(row => row.action === 'transfer-accepted-origin'));
  const destinationHistory = transferHistory(f.view(), f.supervisorWest, 'transfer-1');
  assert.ok(destinationHistory.some(row => row.action === 'transfer-accepted-destination'));
  const tasks = transferTasks(f.view(), f.supervisorEast, early);
  assert.equal(tasks.find(row => row.id === 'transfer-1')?.status, 'accepted');
  rejects(() => f.command(f.intakeEast, 'reserve', {
    caseId: 'case-1', caseVersion: 4,
    assetId: 'east-asset', assetVersion: 3, slotId: 'east-slot', slotVersion: 2,
  }), 'not_found', 404);
});

test('a plain unbooked redirect still releases resources without a transfer', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westSlot();
  assert.equal(f.command(actor('supervisor', 'east'), 'redirect', {
    caseId: 'case-1', caseVersion: 3, station: 'west', reason: 'Classical referral',
  }).status, 'open');
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.station, 'west');
  assert.equal(view.cases.get('case-1')?.assessment, undefined);
  assert.equal(view.assets.get('east-asset')?.status, 'available');
  assert.equal(view.transfers.size, 0);
});

test('an in-flight transfer and its holds survive a journal restart', t => {
  const folder = mkdtempSync(join(tmpdir(), 'desk-transfer-restart-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  const run = (caller: Actor, action: string, input: Record<string, unknown>) =>
    execute(store, caller, early, action, {requestId: 'r' + ++counter, ...input});
  try {
    run(actor('intake', 'east'), 'openCase', {
      id: 'case-1',
      applicant: {reference: 'family-7', contactChannel: 'private', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: target,
    });
    run(actor('assessor', 'east'), 'assess', {
      caseId: 'case-1', caseVersion: 1, profile, evidence: 'measured',
    });
    run(actor('stock', 'east'), 'registerAsset', {
      id: 'east-asset', serial: 'east-sn', kind: 'walker', widthMm: 500,
      loadKg: 190, features: ['brake'],
    });
    run(actor('stock', 'east'), 'inspect', {
      assetId: 'east-asset', assetVersion: 1, passed: true, note: 'ok',
    });
    run(actor('supervisor', 'east'), 'addSlot', {
      id: 'east-slot', specialist: 'assessor-east', kinds: ['walker'],
      startsAt: eastSlotStart, endsAt: eastSlotEnd,
    });
    run(actor('intake', 'east'), 'reserve', {
      caseId: 'case-1', caseVersion: 2, assetId: 'east-asset', assetVersion: 2,
      slotId: 'east-slot', slotVersion: 1,
    });
    run(actor('stock', 'west'), 'registerAsset', {
      id: 'west-asset', serial: 'west-sn', kind: 'walker', widthMm: 500,
      loadKg: 190, features: ['brake'],
    });
    run(actor('stock', 'west'), 'inspect', {
      assetId: 'west-asset', assetVersion: 1, passed: true, note: 'ok',
    });
    run(actor('supervisor', 'west'), 'addSlot', {
      id: 'west-slot', specialist: 'assessor-west', kinds: ['walker'],
      startsAt: westSlotStart, endsAt: westSlotEnd,
    });
    run(actor('supervisor', 'east'), 'requestTransfer', {
      id: 'transfer-1', caseId: 'case-1', caseVersion: 3,
      destinationStation: 'west', expiresAt: transferDeadline, reason: 'transport',
    });
    run(actor('intake', 'west'), 'proposeTransfer', {
      transferId: 'transfer-1', transferVersion: 1,
      assetId: 'west-asset', assetVersion: 2, slotId: 'west-slot', slotVersion: 1,
      note: 'offered',
    });
    store.close();
    store = new JournalStore(path);
    const view = store.read();
    assert.equal(view.transfers.get('transfer-1')?.status, 'proposed');
    assert.equal(view.assets.get('west-asset')?.transferId, 'transfer-1');
    assert.equal(view.slots.get('west-slot')?.transferId, 'transfer-1');
    assert.equal(view.cases.get('case-1')?.station, 'east');
    const accepted = execute(store, actor('intake', 'east'), early, 'acceptTransfer', {
      requestId: 'after-restart', transferId: 'transfer-1', transferVersion: 2,
      caseId: 'case-1', caseVersion: 3, proposalRevision: 1, reason: 'accepted after restart',
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(store.read().cases.get('case-1')?.station, 'west');
  } finally {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a proposal cannot be made after the request deadline passes', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.at(transferDeadline);
  rejects(() => f.propose({transferVersion: 1}), 'transfer_expired');
  assert.equal(f.view().assets.get('west-asset')?.status, 'available');
});

test('inventory and calendar explain transfer-held resources', t => {
  const f = harness(t);
  f.eastReservedCase();
  f.westStock();
  f.westSlot();
  f.requestTransfer();
  f.propose();
  const inventory = stationInventory(f.view(), f.stockWest);
  const held = inventory.find(item => item.id === 'west-asset');
  assert.equal(held?.status, 'held');
  assert.equal(held?.transferId, 'transfer-1');
  const calendar = stationCalendar(f.view(), f.supervisorWest, early, target);
  const appointment = calendar.find(item => item.id === 'west-slot');
  assert.equal(appointment?.transferId, 'transfer-1');
  assert.equal(appointment?.caseId, undefined);
});

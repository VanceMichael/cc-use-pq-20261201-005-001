import type {
  Actor, Asset, Audit, CaseRecord, Change, CommandContext, EventMeta, JsonObject,
  Slot, TransferEvent, TransferRecord, TransferStatus,
} from './contracts.js';
import {
  addMinutes, assertFuture, assertRole, assertStation, assertVersion, fail, instant,
  integer, key, present, text,
} from './contracts.js';
import {caseAt, slotAt, transferAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch} from './station.js';

const activeStatuses: readonly TransferStatus[] = ['requested', 'proposed'];

function isActive(status: TransferStatus): boolean {
  return activeStatuses.includes(status);
}

function transferVersion(view: View, cx: CommandContext, row: JsonObject): TransferRecord {
  const item = transferAt(view, key(row, 'transferId'), cx.actor);
  assertVersion(item, integer(row, 'transferVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function requireStatus(item: TransferRecord, ...statuses: readonly TransferStatus[]): void {
  if (!statuses.includes(item.status)) {
    fail('transfer_state', 'This action is unavailable while the transfer is ' + item.status);
  }
}

function eventAudit(cx: CommandContext, action: string, station: string, actorId: string, metadata: EventMeta): Audit {
  return {action, actor: actorId, station, at: cx.now, metadata};
}

function transferEvent(step: TransferEvent['step'], cx: CommandContext, note?: string): TransferEvent {
  return {step, at: cx.now, actor: cx.actor.id, station: cx.actor.station, note};
}

function appointmentAfterRelease(slot: Slot, at: string): Slot {
  return {
    ...slot, version: slot.version + 1,
    status: at >= slot.startsAt ? 'cancelled' : 'available',
    caseId: undefined, transferId: undefined,
  };
}

function proposalResourceChanges(view: View, item: TransferRecord, at: string): Change[] {
  const proposal = present(item.proposal, 'Transfer arrangement');
  const asset = present(view.assets.get(proposal.assetId), 'Transfer asset');
  const slot = present(view.slots.get(proposal.slotId), 'Transfer appointment');
  return [
    {kind: 'asset', value: {
      ...asset, version: asset.version + 1, status: 'available',
      caseId: undefined, transferId: undefined, availableSince: at,
    }},
    {kind: 'slot', value: appointmentAfterRelease(slot, at)},
  ];
}

/**
 * Lapse the proposal while an external command already decided the fate of one
 * held resource (for example a withdrawn asset). The override replaces the
 * normal release change for that resource.
 */
function lapseProposalWithOverride(
  view: View,
  item: TransferRecord,
  cx: CommandContext,
  reason: string,
  override?: Change,
): {changes: Change[]; audits: Audit[]} {
  const base = lapseProposal(view, item, cx, reason);
  if (!override) {
    return base;
  }
  const changes = base.changes.filter(change => {
    if (override.kind === 'asset' && change.kind === 'asset' &&
        change.value.id === override.value.id) {
      return false;
    }
    if (override.kind === 'slot' && change.kind === 'slot' &&
        change.value.id === override.value.id) {
      return false;
    }
    return true;
  });
  return {changes: [override, ...changes], audits: base.audits};
}

function releasedTransfer(item: TransferRecord, status: TransferStatus, at: string): TransferRecord {
  return {
    ...item, version: item.version + 1, status, proposal: undefined, closedAt: at,
  };
}

function hasActiveCaseTransfer(view: View, caseId: string): boolean {
  for (const transfer of view.transfers.values()) {
    if (transfer.caseId === caseId && isActive(transfer.status)) {
      return true;
    }
  }
  return false;
}

/**
 * Origin station opens a time-limited station-change request carrying the
 * existing assessment and reservation. The case and its booking stay with the
 * origin station until the family accepts a concrete arrangement.
 */
export function requestTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const id = key(row, 'id');
  if (view.transfers.has(id)) {
    fail('duplicate_id', 'Identifier already exists');
  }
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(item, integer(row, 'caseVersion', 1, Number.MAX_SAFE_INTEGER));
  if (item.status !== 'reserved' || !item.hold || !item.assessment) {
    return fail('transfer_state', 'A booked transfer needs a current assessment and reservation');
  }
  const destination = key(row, 'destinationStation');
  if (destination === item.station) {
    return fail('transfer_state', 'Choose a different receiving station', 422);
  }
  if (hasActiveCaseTransfer(view, item.id)) {
    return fail('transfer_open', 'This case already has an open transfer request');
  }
  const expiresAt = instant(row, 'expiresAt');
  assertFuture(expiresAt, cx.now, 'Transfer deadline');
  if (expiresAt > item.hold.expiresAt) {
    return fail('invalid_time', 'The transfer deadline cannot outlast the original appointment window', 422);
  }
  const reason = text(row, 'reason', 500);
  const slot = slotAt(view, item.hold.slotId, cx.actor);
  const transfer: TransferRecord = {
    id,
    caseId: item.id,
    caseVersion: item.version,
    originStation: item.station,
    destinationStation: destination,
    status: 'requested',
    version: 1,
    applicantReference: item.applicant.reference,
    applicantDistrict: item.applicant.district,
    requestedKind: item.requestedKind,
    targetAt: item.targetAt,
    priority: item.priority,
    assessment: item.assessment,
    originalAssetId: item.hold.assetId,
    originalSlotId: item.hold.slotId,
    originalSlotStartsAt: slot.startsAt,
    originalSlotEndsAt: slot.endsAt,
    requestedAt: cx.now,
    expiresAt,
    proposalSequence: 0,
    events: [{step: 'requested', at: cx.now, actor: cx.actor.id, station: cx.actor.station, note: reason}],
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-requested', item.station, cx.actor.id, {
      transferId: id, caseId: item.id, reason,
    }),
    eventAudit(cx, 'transfer-request-received', destination, cx.actor.id, {
      transferId: id, caseId: item.id, reason,
    }),
  ];
  return {
    result: {id, version: 1, status: 'requested'},
    changes: [{kind: 'transfer', value: transfer}],
    audits,
  };
}

function duplicateCaseAtDestination(view: View, item: TransferRecord): CaseRecord | undefined {
  return [...view.cases.values()].find(other =>
    other.station === item.destinationStation &&
    other.applicant.reference === item.applicantReference &&
    other.requestedKind === item.requestedKind &&
    !['closed', 'cancelled'].includes(other.status));
}

/**
 * Receiving station queries its own stock and calendar against the original
 * assessment and holds one concrete asset/appointment pair for this transfer.
 */
export function proposeTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = transferVersion(view, cx, row);
  assertStation(cx.actor, item.destinationStation);
  requireStatus(item, 'requested');
  if (cx.now >= item.expiresAt) {
    return fail('transfer_expired', 'The transfer request has passed its deadline');
  }
  if (duplicateCaseAtDestination(view, item)) {
    return fail('open_case_exists', 'Destination already has an in-progress case for this family and equipment');
  }
  const asset = present(view.assets.get(key(row, 'assetId')), 'Asset');
  if (asset.station !== item.destinationStation) {
    return fail('not_found', 'Asset was not found at this station', 404);
  }
  assertVersion(asset, integer(row, 'assetVersion', 1, Number.MAX_SAFE_INTEGER));
  const slot = present(view.slots.get(key(row, 'slotId')), 'Appointment');
  if (slot.station !== item.destinationStation) {
    return fail('not_found', 'Appointment was not found at this station', 404);
  }
  assertVersion(slot, integer(row, 'slotVersion', 1, Number.MAX_SAFE_INTEGER));
  const issues = mismatch(asset, item.assessment);
  if (issues.length) {
    return fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (asset.status !== 'available' || asset.caseId || asset.transferId) {
    return fail('unavailable', 'The equipment must be free');
  }
  if (slot.status !== 'available' || slot.caseId || slot.transferId) {
    return fail('unavailable', 'The appointment must be free');
  }
  assertFuture(slot.startsAt, cx.now, 'Appointment start');
  if (!slot.kinds.includes(item.assessment.kind)) {
    return fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    return fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  const heldAsset: Asset = {
    ...asset, version: asset.version + 1, status: 'held', transferId: item.id,
  };
  const heldSlot: Slot = {
    ...slot, version: slot.version + 1, status: 'held', transferId: item.id,
  };
  const proposalSequence = item.proposalSequence + 1;
  const revised: TransferRecord = {
    ...item,
    version: item.version + 1,
    status: 'proposed',
    proposalSequence,
    proposal: {
      revision: proposalSequence,
      assetId: asset.id,
      assetVersion: heldAsset.version,
      slotId: slot.id,
      slotVersion: heldSlot.version,
      assessmentRevision: item.assessment.revision,
      caseVersion: item.caseVersion,
      offeredAt: cx.now,
      expiresAt: item.expiresAt,
    },
    events: [...item.events, transferEvent('proposed', cx, text(row, 'note', 500))],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId, assetId: asset.id, slotId: slot.id,
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-arrangement-proposed', item.destinationStation, cx.actor.id, metadata),
    eventAudit(cx, 'transfer-arrangement-notified', item.originStation, cx.actor.id, metadata),
  ];
  return {
    result: {id: item.id, version: revised.version, status: 'proposed'},
    changes: [
      {kind: 'asset', value: heldAsset},
      {kind: 'slot', value: heldSlot},
      {kind: 'transfer', value: revised},
    ],
    audits,
  };
}

/** Receiving station withdraws its own pending arrangement; the request stays open. */
export function withdrawTransferProposal(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = transferVersion(view, cx, row);
  assertStation(cx.actor, item.destinationStation);
  requireStatus(item, 'proposed');
  const reason = text(row, 'reason', 500);
  const resourceChanges = proposalResourceChanges(view, item, cx.now);
  const revised: TransferRecord = {
    ...item,
    version: item.version + 1,
    status: 'requested',
    proposal: undefined,
    events: [...item.events, transferEvent('proposal-withdrawn', cx, reason)],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId, reason,
    assetId: item.proposal?.assetId, slotId: item.proposal?.slotId,
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-arrangement-withdrawn', item.destinationStation, cx.actor.id, metadata),
    eventAudit(cx, 'transfer-arrangement-withdrawn-notice', item.originStation, cx.actor.id, metadata),
  ];
  return {
    result: {id: item.id, version: revised.version, status: 'requested'},
    changes: [...resourceChanges, {kind: 'transfer', value: revised}],
    audits,
  };
}

function originCaseStale(view: View, item: TransferRecord): string | undefined {
  const caseItem = view.cases.get(item.caseId);
  if (!caseItem || caseItem.station !== item.originStation) {
    return 'case-moved';
  }
  if (caseItem.status !== 'reserved') {
    return 'case-state';
  }
  const hold = caseItem.hold;
  if (!hold || hold.assetId !== item.originalAssetId || hold.slotId !== item.originalSlotId) {
    return 'reservation-changed';
  }
  if (caseItem.fitting) {
    return 'fitting-done';
  }
  if (!caseItem.assessment || caseItem.assessment.revision !== item.assessment.revision) {
    return 'assessment-changed';
  }
  return undefined;
}

/**
 * The family accepts the exact arrangement they were shown. The origin
 * reservation is released only at this point and the case moves with the
 * accepted original assessment.
 */
export function acceptTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = transferVersion(view, cx, row);
  assertStation(cx.actor, item.originStation);
  requireStatus(item, 'proposed');
  const caseItem = caseAt(view, item.caseId, cx.actor);
  assertVersion(caseItem, integer(row, 'caseVersion', 1, Number.MAX_SAFE_INTEGER));
  const expectedRevision = integer(row, 'proposalRevision', 1, Number.MAX_SAFE_INTEGER);
  const proposal = present(item.proposal, 'Transfer arrangement');
  if (expectedRevision !== proposal.revision) {
    return fail('transfer_proposal_changed', 'The family must accept the arrangement version they were shown', 422);
  }
  if (cx.now >= item.expiresAt) {
    return fail('transfer_expired', 'The transfer request has passed its deadline');
  }
  const stale = originCaseStale(view, item);
  if (stale) {
    return fail('transfer_stale', 'The original booking changed; the old confirmation cannot be switched: ' + stale, 409);
  }
  const hold = present(caseItem.hold, 'Allocation');
  const originAsset = present(view.assets.get(hold.assetId), 'Original asset');
  const originSlot = present(view.slots.get(hold.slotId), 'Original appointment');
  const destinationAsset = present(view.assets.get(proposal.assetId), 'Destination asset');
  const destinationSlot = present(view.slots.get(proposal.slotId), 'Destination appointment');
  if (destinationAsset.status !== 'held' || destinationAsset.transferId !== item.id ||
      destinationSlot.status !== 'held' || destinationSlot.transferId !== item.id) {
    return fail('transfer_arrangement_gone', 'The proposed equipment or appointment is no longer held');
  }
  if (destinationSlot.startsAt <= cx.now) {
    return fail('transfer_appointment_started', 'The proposed appointment window has already started');
  }
  const reason = text(row, 'reason', 500);
  const expiresAt = addMinutes(destinationSlot.startsAt,
    Math.min(15, (Date.parse(destinationSlot.endsAt) - Date.parse(destinationSlot.startsAt)) / 60_000));
  const movedCase: CaseRecord = {
    ...caseItem,
    version: caseItem.version + 1,
    station: item.destinationStation,
    status: 'reserved',
    hold: {
      assetId: destinationAsset.id,
      slotId: destinationSlot.id,
      assessmentRevision: item.assessment.revision,
      expiresAt,
      madeAt: cx.now,
    },
    fitting: undefined,
  };
  const releasedAsset: Asset = {
    ...originAsset, version: originAsset.version + 1, status: 'available',
    caseId: undefined, availableSince: cx.now,
  };
  const releasedSlot: Slot = {
    ...originSlot,
    version: originSlot.version + 1,
    status: cx.now >= originSlot.startsAt ? 'cancelled' : 'available',
    caseId: undefined,
  };
  const claimedAsset: Asset = {
    ...destinationAsset, version: destinationAsset.version + 1,
    status: 'held', caseId: caseItem.id, transferId: undefined,
  };
  const claimedSlot: Slot = {
    ...destinationSlot, version: destinationSlot.version + 1,
    status: 'held', caseId: caseItem.id, transferId: undefined,
  };
  const closed: TransferRecord = {
    ...releasedTransfer(item, 'accepted', cx.now),
    caseVersion: movedCase.version,
    events: [...item.events, transferEvent('accepted', cx, reason)],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId,
    assetId: destinationAsset.id, slotId: destinationSlot.id, reason,
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-accepted-origin', item.originStation, cx.actor.id, {
      ...metadata, assetId: originAsset.id, slotId: originSlot.id,
    }),
    eventAudit(cx, 'transfer-accepted-destination', item.destinationStation, cx.actor.id, metadata),
  ];
  return {
    result: {id: item.id, version: closed.version, status: 'accepted'},
    changes: [
      {kind: 'case', value: movedCase},
      {kind: 'asset', value: releasedAsset},
      {kind: 'slot', value: releasedSlot},
      {kind: 'asset', value: claimedAsset},
      {kind: 'slot', value: claimedSlot},
      {kind: 'transfer', value: closed},
    ],
    audits,
  };
}

function closeByFamily(
  view: View,
  cx: CommandContext,
  row: JsonObject,
  status: TransferStatus,
  step: TransferEvent['step'],
  originAction: string,
  destinationAction: string,
): Pending {
  const item = transferVersion(view, cx, row);
  assertStation(cx.actor, item.originStation);
  requireStatus(item, ...activeStatuses);
  const reason = text(row, 'reason', 500);
  const changes: Change[] = [];
  if (item.status === 'proposed') {
    changes.push(...proposalResourceChanges(view, item, cx.now));
  }
  const revised: TransferRecord = {
    ...releasedTransfer(item, status, cx.now),
    events: [...item.events, transferEvent(step, cx, reason)],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId, reason,
    assetId: item.proposal?.assetId, slotId: item.proposal?.slotId,
  };
  const audits: Audit[] = [
    eventAudit(cx, originAction, item.originStation, cx.actor.id, metadata),
    eventAudit(cx, destinationAction, item.destinationStation, cx.actor.id, metadata),
  ];
  return {
    result: {id: item.id, version: revised.version, status},
    changes: [...changes, {kind: 'transfer', value: revised}],
    audits,
  };
}

/** Family declines; any destination arrangement is released, the origin booking stays. */
export function declineTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  return closeByFamily(view, cx, row, 'declined', 'declined',
    'transfer-declined-origin', 'transfer-declined-destination');
}

/** Request deadline passes without an accepted arrangement. */
export function expireTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = transferVersion(view, cx, row);
  if (cx.now < item.expiresAt) {
    return fail('transfer_not_due', 'The transfer request has not reached its deadline');
  }
  const changes: Change[] = [];
  if (item.status === 'proposed') {
    changes.push(...proposalResourceChanges(view, item, cx.now));
  }
  const revised: TransferRecord = {
    ...releasedTransfer(item, 'expired', cx.now),
    events: [...item.events, transferEvent('expired', cx, 'deadline-passed')],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId,
    assetId: item.proposal?.assetId, slotId: item.proposal?.slotId,
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-expired-origin', item.originStation, cx.actor.id, metadata),
    eventAudit(cx, 'transfer-expired-destination', item.destinationStation, cx.actor.id, metadata),
  ];
  return {
    result: {id: item.id, version: revised.version, status: 'expired'},
    changes: [...changes, {kind: 'transfer', value: revised}],
    audits,
  };
}

/** Origin station cancels the request before the family decides. */
export function withdrawTransfer(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  return closeByFamily(view, cx, row, 'withdrawn', 'withdrawn',
    'transfer-withdrawn-origin', 'transfer-withdrawn-destination');
}

/**
 * A destination asset or appointment can no longer honor the arrangement.
 * Lapse the proposal, release the held pair and leave the request open so the
 * receiving station can plan again. The origin reservation is untouched.
 */
function lapseProposal(view: View, item: TransferRecord, cx: CommandContext, reason: string): {
  changes: Change[];
  audits: Audit[];
} {
  const resourceChanges = proposalResourceChanges(view, item, cx.now);
  const revised: TransferRecord = {
    ...item,
    version: item.version + 1,
    status: 'requested',
    proposal: undefined,
    events: [...item.events, transferEvent('lapsed', cx, reason)],
  };
  const metadata: EventMeta = {
    transferId: item.id, caseId: item.caseId, reason,
    assetId: item.proposal?.assetId, slotId: item.proposal?.slotId,
  };
  const audits: Audit[] = [
    eventAudit(cx, 'transfer-arrangement-lapsed-destination', item.destinationStation, cx.actor.id, metadata),
    eventAudit(cx, 'transfer-arrangement-lapsed-origin', item.originStation, cx.actor.id, metadata),
  ];
  return {
    changes: [...resourceChanges, {kind: 'transfer', value: revised}],
    audits,
  };
}

/** Used by asset withdrawal/retirement commands when the asset backs a transfer proposal. */
export function lapseTransferForAsset(
  view: View, cx: CommandContext, asset: Asset, reason: string, override?: Change,
): {changes: Change[]; audits: Audit[]} {
  if (!asset.transferId) {
    return {changes: [], audits: []};
  }
  const item = present(view.transfers.get(asset.transferId), 'Transfer');
  if (item.status !== 'proposed' || item.proposal?.assetId !== asset.id) {
    return {changes: [], audits: []};
  }
  return lapseProposalWithOverride(view, item, cx, reason, override);
}

/** Used by appointment cancellation when the slot backs a transfer proposal. */
export function lapseTransferForSlot(
  view: View, cx: CommandContext, slot: Slot, reason: string, override?: Change,
): {changes: Change[]; audits: Audit[]} {
  if (!slot.transferId) {
    return {changes: [], audits: []};
  }
  const item = present(view.transfers.get(slot.transferId), 'Transfer');
  if (item.status !== 'proposed' || item.proposal?.slotId !== slot.id) {
    return {changes: [], audits: []};
  }
  return lapseProposalWithOverride(view, item, cx, reason, override);
}

/**
 * Close any open transfer for a case whose origin booking progressed or
 * changed. Destination holds are released; the origin keeps its resources.
 */
export function closeTransfersForCase(
  view: View, cx: CommandContext, caseId: string, reason: string,
): {changes: Change[]; audits: Audit[]} {
  const changes: Change[] = [];
  const audits: Audit[] = [];
  for (const item of view.transfers.values()) {
    if (item.caseId !== caseId || !isActive(item.status)) {
      continue;
    }
    if (item.status === 'proposed') {
      changes.push(...proposalResourceChanges(view, item, cx.now));
    }
    const revised: TransferRecord = {
      ...item,
      version: item.version + 1,
      status: 'withdrawn',
      proposal: undefined,
      closedAt: cx.now,
      events: [...item.events, transferEvent('withdrawn', cx, reason)],
    };
    changes.push({kind: 'transfer', value: revised});
    const metadata: EventMeta = {
      transferId: item.id, caseId: item.caseId, reason,
      assetId: item.proposal?.assetId, slotId: item.proposal?.slotId,
    };
    audits.push(
      eventAudit(cx, 'transfer-auto-withdrawn-origin', item.originStation, cx.actor.id, metadata),
      eventAudit(cx, 'transfer-auto-withdrawn-destination', item.destinationStation, cx.actor.id, metadata),
    );
  }
  return {changes, audits};
}

export interface TransferPlanCandidate {
  readonly assetId: string;
  readonly assetVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly spareWidthMm: number;
}

export interface TransferPlanResult {
  readonly asOf: string;
  readonly sequence: number;
  readonly transferId: string;
  readonly transferVersion: number;
  readonly assessmentRevision: number;
  readonly candidates: readonly TransferPlanCandidate[];
  readonly assetIssues: Readonly<Record<string, number>>;
  readonly appointmentIssues: Readonly<Record<string, number>>;
  readonly truncated: boolean;
}

function countIssue(issues: Map<string, number>, issue: string): void {
  issues.set(issue, (issues.get(issue) ?? 0) + 1);
}

function sortedCounts(issues: Map<string, number>): Readonly<Record<string, number>> {
  return Object.fromEntries([...issues.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

const natural = new Intl.Collator('en', {numeric: true});

/**
 * Receiving station explores its own stock and calendar against the original
 * assessment. Read-only: nothing is held until proposeTransfer is committed.
 */
export function transferPlans(
  view: View, actor: Actor, id: string, at: string, maximum: number,
): TransferPlanResult {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100) {
    return fail('invalid_limit', 'Plan limit must be between 1 and 100', 400);
  }
  const item = transferAt(view, id, actor);
  if (item.destinationStation !== actor.station) {
    return fail('forbidden', 'Only the receiving station can plan this transfer', 403);
  }
  if (!isActive(item.status)) {
    return fail('transfer_state', 'The transfer request is no longer open');
  }
  const assessment = item.assessment;
  const assets: Asset[] = [];
  const slots: Slot[] = [];
  const assetIssues = new Map<string, number>();
  const appointmentIssues = new Map<string, number>();
  for (const asset of view.assets.values()) {
    if (asset.station !== actor.station || asset.kind !== assessment.kind) {
      continue;
    }
    if (asset.status !== 'available') {
      countIssue(assetIssues, asset.caseId ? 'held' : asset.transferId ? 'transfer-held' : asset.status);
      continue;
    }
    const reasons = mismatch(asset, assessment);
    if (reasons.length) {
      for (const reason of reasons) {
        countIssue(assetIssues, reason);
      }
      continue;
    }
    assets.push(asset);
  }
  for (const slot of view.slots.values()) {
    if (slot.station !== actor.station) {
      continue;
    }
    if (slot.status !== 'available') {
      countIssue(appointmentIssues, slot.caseId ? 'held' : slot.transferId ? 'transfer-held' : slot.status);
    } else if (slot.startsAt <= at) {
      countIssue(appointmentIssues, 'already-started');
    } else if (slot.endsAt > item.targetAt) {
      countIssue(appointmentIssues, 'after-target');
    } else if (!slot.kinds.includes(assessment.kind)) {
      countIssue(appointmentIssues, 'different-kind');
    } else {
      slots.push(slot);
    }
  }
  assets.sort((left, right) =>
    left.widthMm - right.widthMm ||
    (left.availableSince ?? '').localeCompare(right.availableSince ?? '') ||
    natural.compare(left.id, right.id));
  slots.sort((left, right) =>
    left.startsAt.localeCompare(right.startsAt) ||
    left.endsAt.localeCompare(right.endsAt) ||
    natural.compare(left.specialist, right.specialist) ||
    natural.compare(left.id, right.id));
  const candidates: TransferPlanCandidate[] = [];
  outer: for (const slot of slots) {
    for (const asset of assets) {
      if (candidates.length >= maximum) {
        break outer;
      }
      candidates.push({
        assetId: asset.id,
        assetVersion: asset.version,
        slotId: slot.id,
        slotVersion: slot.version,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        specialist: slot.specialist,
        spareWidthMm: asset.widthMm - assessment.minWidthMm,
      });
    }
  }
  return {
    asOf: at, sequence: view.sequence, transferId: item.id, transferVersion: item.version,
    assessmentRevision: assessment.revision, candidates,
    assetIssues: sortedCounts(assetIssues),
    appointmentIssues: sortedCounts(appointmentIssues),
    truncated: assets.length * slots.length > maximum,
  };
}

export interface TransferTask {
  readonly id: string;
  readonly status: TransferStatus;
  readonly direction: 'outgoing' | 'incoming';
  readonly otherStation: string;
  readonly caseId: string;
  readonly kind: TransferRecord['requestedKind'];
  readonly priority: TransferRecord['priority'];
  readonly targetAt: string;
  readonly deadline: string;
  readonly overdue: boolean;
  readonly version: number;
  readonly proposalRevision?: number;
  readonly nextAction: string;
}

function nextAction(item: TransferRecord, direction: 'outgoing' | 'incoming'): string {
  switch (item.status) {
    case 'requested':
      return direction === 'incoming' ? 'propose-arrangement' : 'await-receiving-station';
    case 'proposed':
      return direction === 'outgoing' ? 'confirm-or-decline-with-family' : 'await-family-decision';
    default:
      return 'none';
  }
}

function taskView(item: TransferRecord, actor: Actor, at: string): TransferTask {
  const direction = item.originStation === actor.station ? 'outgoing' : 'incoming';
  return {
    id: item.id,
    status: item.status,
    direction,
    otherStation: direction === 'outgoing' ? item.destinationStation : item.originStation,
    caseId: item.caseId,
    kind: item.requestedKind,
    priority: item.priority,
    targetAt: item.targetAt,
    deadline: item.expiresAt,
    overdue: isActive(item.status) && item.expiresAt <= at,
    version: item.version,
    proposalRevision: item.proposal?.revision,
    nextAction: nextAction(item, direction),
  };
}

export function transferTasks(view: View, actor: Actor, at: string): TransferTask[] {
  if (actor.role !== 'intake' && actor.role !== 'supervisor') {
    return [];
  }
  return [...view.transfers.values()]
    .filter(item => item.originStation === actor.station || item.destinationStation === actor.station)
    .map(item => taskView(item, actor, at))
    .sort((left, right) =>
      Number(right.overdue) - Number(left.overdue) ||
      left.deadline.localeCompare(right.deadline) ||
      natural.compare(left.id, right.id));
}

function proposalView(item: TransferRecord, view: View) {
  const proposal = item.proposal;
  if (!proposal) {
    return undefined;
  }
  const slot = view.slots.get(proposal.slotId);
  return {
    revision: proposal.revision,
    assetId: proposal.assetId,
    assetVersion: proposal.assetVersion,
    slotId: proposal.slotId,
    slotVersion: proposal.slotVersion,
    assessmentRevision: proposal.assessmentRevision,
    offeredAt: proposal.offeredAt,
    expiresAt: proposal.expiresAt,
    startsAt: slot?.startsAt,
    endsAt: slot?.endsAt,
    specialist: slot?.specialist,
  };
}

/** Station-shaped detail: the destination never sees contact channels or origin resource ids. */
export function transferDetail(view: View, actor: Actor, id: string, at: string) {
  assertRole(actor, 'intake', 'assessor', 'supervisor');
  const item = transferAt(view, id, actor);
  const atOrigin = item.originStation === actor.station;
  return {
    ...taskView(item, actor, at),
    applicant: {reference: item.applicantReference, district: item.applicantDistrict},
    assessment: item.assessment,
    originalAppointment: atOrigin ? {
      assetId: item.originalAssetId,
      slotId: item.originalSlotId,
      startsAt: item.originalSlotStartsAt,
      endsAt: item.originalSlotEndsAt,
    } : {
      startsAt: item.originalSlotStartsAt,
      endsAt: item.originalSlotEndsAt,
    },
    requestedAt: item.requestedAt,
    closedAt: item.closedAt,
    proposal: proposalView(item, view),
    events: item.events,
  };
}

export function transferHistory(view: View, actor: Actor, id: string) {
  assertRole(actor, 'supervisor', 'intake');
  const item = transferAt(view, id, actor);
  return view.audits.filter(event =>
    event.station === actor.station && event.metadata.transferId === item.id);
}

export interface TransferDeadline {
  readonly id: string;
  readonly version: number;
  readonly caseId: string;
  readonly status: TransferStatus;
  readonly deadline: string;
}

export function transferDeadlines(view: View, actor: Actor, at: string): TransferDeadline[] {
  return [...view.transfers.values()]
    .filter(item =>
      (item.originStation === actor.station || item.destinationStation === actor.station) &&
      isActive(item.status) && item.expiresAt <= at)
    .map(item => ({
      id: item.id, version: item.version, caseId: item.caseId,
      status: item.status, deadline: item.expiresAt,
    }))
    .sort((left, right) => left.deadline.localeCompare(right.deadline) || natural.compare(left.id, right.id));
}

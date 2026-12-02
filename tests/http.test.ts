import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {StaffAccounts, stationServer} from '../src/http.js';
import {JournalStore} from '../src/state.js';

const now = '2026-10-05T08:00:00.000Z';
const targetAt = '2026-10-05T12:00:00.000Z';
const startsAt = '2026-10-05T09:00:00.000Z';
const endsAt = '2026-10-05T09:30:00.000Z';
const profile = {kind: 'walker', minWidthMm: 400, maxWidthMm: 520, loadKg: 80, requiredFeatures: []};

async function api(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'desk-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'intake', station: 'east', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'assessor', station: 'east', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'stock', station: 'east', role: 'stock', token: randomBytes(24).toString('hex')},
    {id: 'west', station: 'west', role: 'intake', token: randomBytes(24).toString('hex')},
  ];
  const server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  function authorization(id: string): string {
    const account = people.find(row => row.id === id);
    assert(account);
    return 'Bearer ' + account.token;
  }
  function request(path: string, role?: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (role) {
      headers.set('Authorization', authorization(role));
    }
    return fetch(base + path, {...init, headers});
  }
  function command(role: string, name: string, input: Record<string, unknown>) {
    return request('/commands/' + name, role, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'http-' + ++counter, ...input}),
    });
  }
  async function expectOk(role: string, name: string, input: Record<string, unknown>) {
    const response = await command(role, name, input);
    assert.equal(response.status, 200, await response.text());
  }
  async function requestFit(id: string) {
    await expectOk('intake', 'openCase', {
      id,
      applicant: {reference: 'subject-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker',
      targetAt,
      priority: 'urgent',
    });
    await expectOk('assessor', 'assess', {caseId: id, caseVersion: 1, profile, evidence: 'Measured'});
  }
  return {request, command, expectOk, requestFit, view: () => store.read()};
}

test('HTTP commands check scopes before exposing private records or accepting writes', async t => {
  const d = await api(t);
  const health = await d.request('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {status: 'ok'});
  const anonymous = await d.request('/desk');
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json() as {error: string}).error, 'unauthenticated');
  await d.requestFit('first');
  const outOfScope = await d.request('/cases/first', 'west');
  assert.equal(outOfScope.status, 404);
  const read = await d.request('/cases/first', 'assessor');
  const visible = await read.json() as {applicant: Record<string, unknown>};
  assert.equal(visible.applicant.reference, 'subject-first');
  assert.ok(!Object.hasOwn(visible.applicant, 'contactChannel'));
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const blocked = await d.command('stock', 'cancelCase', {caseId: 'first', caseVersion: 2, reason: 'Mistake'});
  assert.equal(blocked.status, 403);
  assert.equal(d.view().sequence, 2);
});

test('two competing HTTP calls never reserve the same pair of resources', async t => {
  const d = await api(t);
  await d.requestFit('first');
  await d.requestFit('second');
  await d.expectOk('stock', 'registerAsset', {
    id: 'walker-1', serial: 'sample-1', kind: 'walker', widthMm: 500, loadKg: 100, features: [],
  });
  await d.expectOk('stock', 'inspect', {assetId: 'walker-1', assetVersion: 1, passed: true, note: 'Checked'});
  await d.expectOk('assessor', 'addSlot', {
    id: 'next', startsAt, endsAt, specialist: 'assessor', kinds: ['walker'],
  });
  const competing = {
    caseVersion: 2, assetId: 'walker-1', assetVersion: 2, slotId: 'next', slotVersion: 1,
  };
  const responses = await Promise.all([
    d.command('intake', 'reserve', {caseId: 'first', ...competing}),
    d.command('intake', 'reserve', {caseId: 'second', ...competing}),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const current = d.view();
  const cases = [...current.cases.values()];
  const winner = cases.find(c => c.status === 'reserved');
  const waiting = cases.find(c => c.status === 'assessed');
  assert.notEqual(winner?.id, waiting?.id);
  assert.equal(waiting?.hold, undefined);
  assert.equal(current.assets.get('walker-1')?.caseId, winner?.id);
  assert.equal(current.slots.get('next')?.caseId, winner?.id);
});

test('transfer endpoints are station scoped and run the booking handover over HTTP', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'desk-transfer-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'east-intake', station: 'east', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'east-assessor', station: 'east', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'east-stock', station: 'east', role: 'stock', token: randomBytes(24).toString('hex')},
    {id: 'east-super', station: 'east', role: 'supervisor', token: randomBytes(24).toString('hex')},
    {id: 'west-intake', station: 'west', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'west-assessor', station: 'west', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'west-stock', station: 'west', role: 'stock', token: randomBytes(24).toString('hex')},
  ];
  const server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  const call = (id: string) => ({
    Authorization: 'Bearer ' + (people.find(row => row.id === id)?.token),
  });
  async function command(who: string, name: string, input: Record<string, unknown>) {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...call(who), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'http-tx-' + ++counter, ...input}),
    });
    return {status: response.status, body: await response.json() as Record<string, unknown>};
  }
  async function get(who: string, path: string) {
    const response = await fetch(base + path, {headers: call(who)});
    return {status: response.status, body: await response.json() as Record<string, unknown>};
  }
  await command('east-intake', 'openCase', {
    id: 'booked',
    applicant: {reference: 'family-1', contactChannel: 'private', district: 'river'},
    requestedKind: 'walker', targetAt, priority: 'urgent',
  });
  await command('east-assessor', 'assess', {
    caseId: 'booked', caseVersion: 1, profile, evidence: 'Measured',
  });
  await command('east-stock', 'registerAsset', {
    id: 'east-walker', serial: 'east-sn', kind: 'walker', widthMm: 500,
    loadKg: 100, features: [],
  });
  await command('east-stock', 'inspect', {
    assetId: 'east-walker', assetVersion: 1, passed: true, note: 'ok',
  });
  await command('east-assessor', 'addSlot', {
    id: 'east-appt', specialist: 'east-assessor', kinds: ['walker'], startsAt, endsAt,
  });
  await command('east-intake', 'reserve', {
    caseId: 'booked', caseVersion: 2, assetId: 'east-walker', assetVersion: 2,
    slotId: 'east-appt', slotVersion: 1,
  });
  const requested = await command('east-super', 'requestTransfer', {
    id: 'move-1', caseId: 'booked', caseVersion: 3, destinationStation: 'west',
    expiresAt: '2026-10-05T09:10:00.000Z', reason: 'No transport',
  });
  assert.equal(requested.status, 200);
  assert.equal((await get('east-stock', '/transfers/move-1')).status, 403);
  assert.equal((await get('west-intake', '/transfers/move-1')).status, 200);
  const hidden = await get('west-intake', '/transfers/move-1');
  const applicant = hidden.body.applicant as Record<string, unknown>;
  assert.equal(applicant.reference, 'family-1');
  assert.ok(!Object.hasOwn(applicant, 'contactChannel'));
  await command('west-stock', 'registerAsset', {
    id: 'west-walker', serial: 'west-sn', kind: 'walker', widthMm: 500,
    loadKg: 100, features: [],
  });
  await command('west-stock', 'inspect', {
    assetId: 'west-walker', assetVersion: 1, passed: true, note: 'ok',
  });
  await command('west-assessor', 'addSlot', {
    id: 'west-appt', specialist: 'west-assessor', kinds: ['walker'],
    startsAt: '2026-10-05T10:00:00.000Z', endsAt: '2026-10-05T10:30:00.000Z',
  });
  const plans = await get('west-intake', '/transfers/move-1/plans');
  assert.equal(plans.status, 200);
  assert.deepEqual(
    ((plans.body.candidates as unknown[])[0] as Record<string, unknown>).assetId,
    'west-walker',
  );
  const proposed = await command('west-intake', 'proposeTransfer', {
    transferId: 'move-1', transferVersion: 1, assetId: 'west-walker', assetVersion: 2,
    slotId: 'west-appt', slotVersion: 1, note: 'West morning arrangement',
  });
  assert.equal(proposed.status, 200);
  assert.equal((await get('west-intake', '/transfers')).status, 200);
  const accepted = await command('east-intake', 'acceptTransfer', {
    transferId: 'move-1', transferVersion: 2, caseId: 'booked', caseVersion: 3,
    proposalRevision: 1, reason: 'Family accepts',
  });
  assert.equal(accepted.status, 200);
  assert.equal((accepted.body as {status: string}).status, 'accepted');
  assert.equal((await get('east-intake', '/cases/booked')).status, 404);
  const moved = await get('west-intake', '/cases/booked');
  assert.equal(moved.status, 200);
  assert.equal((moved.body as {status: string}).status, 'reserved');
  const originHistory = await get('east-super', '/transfers/move-1/history');
  const actions = (originHistory.body.items as {action: string}[]).map(row => row.action);
  assert.ok(actions.includes('transfer-accepted-origin'));
});

test('malformed and oversized request bodies leave the journal untouched', async t => {
  const d = await api(t);
  const before = d.view().sequence;
  const common = {method: 'POST', headers: {'Content-Type': 'application/json'}};
  const broken = await d.request('/commands/openCase', 'intake', {...common, body: '{broken'});
  assert.equal(broken.status, 400);
  assert.equal((await broken.json() as {error: string}).error, 'invalid_json');
  const big = await d.request('/commands/openCase', 'intake', {...common, body: 'a'.repeat(65_537)});
  assert.equal(big.status, 413);
  assert.equal((await big.json() as {error: string}).error, 'body_limit');
  const untyped = await d.request('/commands/openCase', 'intake', {method: 'POST', body: '{}'});
  assert.equal(untyped.status, 415);
  assert.equal(d.view().sequence, before);
});

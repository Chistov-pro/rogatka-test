'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {handler, makeHandler} = require('./index');
const {makeStore} = require('./ydb-store');

const origin = 'https://test.invalid';
const payload = {name: 'Тест', phone: '80000000000', product: 'side:plastik',
  size: 95, quantity: 1, consent: true, consentVersion: '2026-12-03-quote'};
const event = (changes = {}) => ({httpMethod: 'POST', headers: {origin, 'content-type': 'application/json'},
  body: JSON.stringify({...payload, ...changes})});

function harness(overrides = {}) {
  const calls = [];
  const app = makeHandler({enabled: true, origin, store: {
    accept: async order => { calls.push(['store', order]); return {id: 'test-id'}; },
    mark: async (...args) => { calls.push(args); }
  }, mail: async (...args) => { calls.push(['mail', ...args]); },
  telegram: async (...args) => { calls.push(['telegram', ...args]); }, ...overrides});
  return {app, calls};
}

test('public handler disabled unless deliberately enabled', async () => {
  assert.equal((await handler(event())).statusCode, 503);
});
test('rejects invalid consent, version, fields, phone and quantities before storage', async () => {
  const {app, calls} = harness();
  for (const changes of [{consent: false}, {consent: 'true'}, {consentVersion: 'old'},
    {product: 'other'}, {size: '95'}, {quantity: 21}, {quantity: 1.5},
    {phone: 'bad'}, {email: 'example.invalid'}, {name: 'x'.repeat(2048)}]) {
    assert.equal((await app(event(changes))).statusCode, 400);
  }
  assert.equal((await app({...event(), httpMethod: 'GET'})).statusCode, 405);
  assert.equal((await app({...event(), headers: {origin: 'https://other.invalid'}})).statusCode, 403);
  assert.deepEqual(calls, []);
});
test('first write, then email, then only fixed text in Telegram', async () => {
  const {app, calls} = harness();
  assert.equal((await app(event())).statusCode, 202);
  assert.equal(calls[0][0], 'store');
  assert.equal(calls[0][1].phone, '+70000000000');
  assert.equal(calls[1][0], 'mail');
  assert.deepEqual(calls[3], ['telegram', 'Новая заявка на ВСЕРОГАТКИ.РФ. Проверьте почту']);
});
test('duplicates, quotas and storage failure never send notifications', async () => {
  for (const [accept, status] of [[async () => ({duplicate: true}), 200],
    [async () => ({limited: true}), 429], [async () => { throw Error('private'); }, 503]]) {
    const {app, calls} = harness({store: {accept}});
    const result = await app(event());
    assert.equal(result.statusCode, status);
    assert(!result.body.includes('private'));
    assert.deepEqual(calls, []);
  }
});
test('SMTP failure leaves recorded order for review and skips Telegram', async () => {
  const {app, calls} = harness({mail: async () => { throw Error('private'); }});
  const result = await app(event({name: undefined}));
  assert.equal(result.statusCode, 202);
  assert.equal(calls[0][1].name, null);
  assert.deepEqual(calls[1], ['test-id', 'mail', 'review']);
  assert.equal(calls.length, 2);
});
function storeHarness({counts = [], duplicate = false, failInsert = false} = {}) {
  const calls = [];
  const session = {
    beginTransaction: async settings => { calls.push(['begin', settings]); return {id: 'tx'}; },
    rollbackTransaction: async tx => { calls.push(['rollback', tx]); },
    commitTransaction: async tx => { calls.push(['commit', tx]); },
    executeQuery: async (query, params, tx) => {
      calls.push([query, params, tx]);
      if (query.includes('SELECT entry_key')) {
        return {resultSets: [counts.map(([key, hits]) => ({entry_key: params[key], hits})), duplicate ? [{}] : []]};
      }
      if (failInsert && query.includes('INSERT INTO quote_requests')) throw Error('unavailable');
    }
  };
  const client = {withSessionRetry: callback => callback(session), withSession: callback => callback(session)};
  const identity = value => value;
  const sdk = {TypedValues: {utf8: identity, timestamp: identity, uint32: identity,
    optional: identity, optionalNull: () => null}, Types: {UTF8: 'Utf8'}, TypedData: {createNativeObjects: identity}};
  const now = Date.parse('2026-12-03T08:30:00Z');
  return {calls, now, store: makeStore(client, sdk, {secret: 'test-key', retentionDays: 7, clock: () => now})};
}

test('YDB serializable transaction writes request and guard keys with expiration', async () => {
  const {store, calls, now} = storeHarness();
  const result = await store.accept({...payload, phone: '+70000000000'}, payload.consentVersion);
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0], ['begin', {serializableReadWrite: {}}]);
  const [query, params, tx] = calls[2];
  assert.match(query, /INSERT INTO quote_requests/);
  assert(!query.includes('+70000000000'));
  assert.equal(params.$contact, '+70000000000');
  assert.equal(+params.$expires, now + 7 * 86400000);
  assert.equal(params.$version, payload.consentVersion);
  assert.deepEqual(tx, {txId: 'tx'});
  assert.equal(+calls[3][1].$dedupExpires, now + 15 * 60000);
  assert(!JSON.stringify(calls[3][1]).includes('+70000000000'));
  assert.deepEqual(calls.at(-1), ['commit', {txId: 'tx'}]);
});
test('YDB rolls back duplicates, both thresholds and failed insert', async () => {
  for (const [options, expected] of [[{duplicate: true}, {duplicate: true}],
    [{counts: [['$global', 30]]}, {limited: true}], [{counts: [['$phone', 3]]}, {limited: true}]]) {
    const {store, calls} = storeHarness(options);
    assert.deepEqual(await store.accept(payload, payload.consentVersion), expected);
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1)[0], 'rollback');
  }
  const {store, calls} = storeHarness({failInsert: true});
  await assert.rejects(() => store.accept(payload, payload.consentVersion));
  assert.equal(calls.at(-1)[0], 'rollback');
});
test('status updates cannot create or resurrect rows', async () => {
  const {store, calls} = storeHarness();
  await store.mark('id', 'mail', 'review');
  assert.match(calls[0][0], /UPDATE quote_requests SET mail_state.*expires_at/s);
  assert.deepEqual(calls[0][1], {$id: 'id', $state: 'review'});
});

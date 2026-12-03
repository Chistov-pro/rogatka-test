'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {handler, makeHandler, makeStore} = require('./index');

const origin = 'https://test.invalid';
const payload = {name: 'Тест', phone: '80000000000', product: 'side:plastik',
  size: 95, quantity: 1, consent: true, consentVersion: '2026-12-03'};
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
test('store uses transaction and parameterized insert', async () => {
  const sql = [];
  const db = {query: async (q, args) => {
    sql.push([q, args]);
    return {rowCount: 0, rows: [{total: '0', phone: '0'}]};
  }, release() {}};
  const store = makeStore({connect: async () => db}, 'test-key', 30);
  await store.accept({...payload, phone: '+70000000000'});
  assert.equal(sql[0][0], 'BEGIN');
  assert.match(sql[1][0], /pg_advisory_xact_lock/);
  assert.equal(sql.at(-2)[1][1], '+70000000000');
  assert(!sql.at(-2)[0].includes('+70000000000'));
  assert.equal(sql.at(-1)[0], 'COMMIT');
});

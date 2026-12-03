'use strict';

const {createHmac, randomUUID} = require('node:crypto');
const VERSION = '2026-12-03';
const NOTICE = 'Новая заявка на ВСЕРОГАТКИ.РФ. Проверьте почту';
const RECIPIENT = 'chistov_pro@mail.ru';
const PRODUCTS = new Set(['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera']);
const FIELDS = new Set(['name', 'phone', 'product', 'size', 'quantity', 'consent', 'consentVersion']);
const MAX_BODY = 2048;

function parseOrder(event) {
  const raw = event.body;
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BODY * (event.isBase64Encoded ? 2 : 1)) return null;
  const json = event.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
  if (Buffer.byteLength(json) > MAX_BODY) return null;
  let input;
  try { input = JSON.parse(json); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !FIELDS.has(key)) ||
      input.consent !== true || input.consentVersion !== VERSION ||
      !PRODUCTS.has(input.product) || ![95, 105].includes(input.size) ||
      !Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 20 ||
      typeof input.phone !== 'string' || !/^\+?[\d ()-]{10,30}$/.test(input.phone) ||
      (input.name !== undefined && typeof input.name !== 'string')) return null;
  const name = input.name?.trim() || null;
  if (name && !/^[\p{L}\p{M} .’'-]{1,80}$/u.test(name)) return null;
  let phone = input.phone.replace(/\D/g, '');
  if (phone.length < 10 || phone.length > 15) return null;
  if (phone.length === 10) phone = '7' + phone;
  if (phone.length === 11 && phone[0] === '8') phone = '7' + phone.slice(1);
  return {name, phone: '+' + phone, product: input.product, size: input.size, quantity: input.quantity};
}

function response(statusCode, body) {
  return {statusCode, headers: {'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}, body: JSON.stringify(body)};
}

function makeHandler({enabled, origin, store, mail, telegram}) {
  return async function handler(event) {
    if (!enabled) return response(503, {error: 'disabled'});
    if (event.httpMethod !== 'POST') return response(405, {error: 'method'});
    const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (headers.origin !== origin) return response(403, {error: 'origin'});
    if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] || '')) return response(415, {error: 'content_type'});
    const order = parseOrder(event);
    if (!order) return response(400, {error: 'invalid_order'});
    let result;
    try { result = await store.accept(order); }
    catch { return response(503, {error: 'unavailable'}); }
    if (result.limited) return response(429, {error: 'rate_limit'});
    if (result.duplicate) return response(200, {accepted: true});

    // At most one automatic attempt per channel, after the database commit.
    // Pending/review rows are checked manually before any resend.
    try {
      await mail(order, result.id);
      await store.mark(result.id, 'mail', 'sent');
    } catch {
      try { await store.mark(result.id, 'mail', 'review'); } catch { /* Do not log request data. */ }
      return response(202, {accepted: true, id: result.id});
    }
    try {
      await telegram(NOTICE);
      await store.mark(result.id, 'telegram', 'sent');
    } catch {
      try { await store.mark(result.id, 'telegram', 'review'); } catch { /* Do not log request data. */ }
    }
    return response(202, {accepted: true, id: result.id});
  };
}

function makeStore(pool, secret, dailyLimit) {
  const digest = data => createHmac('sha256', secret).update(data).digest('hex');
  return {
    async accept(order) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        // All intake instances share this lock. Counts and insertion are atomic.
        await db.query('SELECT pg_advisory_xact_lock(84031825)');
        const phoneKey = digest(order.phone);
        const duplicateKey = digest(JSON.stringify([order.phone, order.product, order.size, order.quantity]));
        const duplicate = await db.query(
          "SELECT id FROM orders WHERE duplicate_key = $1 AND created_at >= now() - interval '15 minutes' ORDER BY created_at DESC LIMIT 1",
          [duplicateKey]);
        const counts = duplicate.rowCount ? null : await db.query(
          "SELECT count(*) AS total, count(*) FILTER (WHERE phone_key = $1) AS phone FROM orders WHERE created_at >= now() - interval '24 hours'",
          [phoneKey]);
        if (duplicate.rowCount || Number(counts.rows[0].total) >= dailyLimit || Number(counts.rows[0].phone) >= 3) {
          await db.query('ROLLBACK');
          return duplicate.rowCount ? {duplicate: true, id: duplicate.rows[0].id} : {limited: true};
        }
        const id = randomUUID();
        await db.query(
          'INSERT INTO orders (id, phone, customer_name, product, size_mm, quantity, consent_version, phone_key, duplicate_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [id, order.phone, order.name, order.product, order.size, order.quantity, VERSION, phoneKey, duplicateKey]);
        await db.query('COMMIT');
        return {id};
      } catch (error) {
        try { await db.query('ROLLBACK'); } catch { /* Connection will be discarded if broken. */ }
        throw error;
      } finally { db.release(); }
    },
    async mark(id, channel, state) {
      const sql = channel === 'mail' ?
        'UPDATE orders SET mail_state = $1 WHERE id = $2' :
        'UPDATE orders SET telegram_state = $1 WHERE id = $2';
      await pool.query(sql, [state, id]);
    }
  };
}

let liveHandler;
exports.handler = async function (event) {
  if (process.env.ORDERS_ENABLED !== 'true') return response(503, {error: 'disabled'});
  try {
    if (!liveHandler) liveHandler = configure(process.env);
    return await liveHandler(event);
  } catch { return response(503, {error: 'unavailable'}); }
};

function configure(env) {
  const required = ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PG_CA_PEM', 'SMTP_USER',
    'SMTP_PASSWORD', 'TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID', 'DEDUPE_SECRET', 'ORDER_ORIGIN'];
  if (required.some(key => !env[key]) || env.DEDUPE_SECRET.length < 32 ||
      env.ORDER_ORIGIN !== 'https://xn--80addhrlzphp.xn--p1ai' ||
      !/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_TOKEN)) throw new Error('incomplete configuration');
  const {Pool} = require('pg');
  const pool = new Pool({host: env.PGHOST, port: 6432, database: env.PGDATABASE,
    user: env.PGUSER, password: env.PGPASSWORD, max: 1, connectionTimeoutMillis: 2500,
    statement_timeout: 2500, ssl: {ca: env.PG_CA_PEM, rejectUnauthorized: true}});
  pool.on('error', () => { /* Do not expose connection or query details. */ });
  const smtp = require('nodemailer').createTransport({host: 'smtp.mail.ru', port: 465,
    secure: true, auth: {user: env.SMTP_USER, pass: env.SMTP_PASSWORD},
    connectionTimeout: 2500, greetingTimeout: 2500, socketTimeout: 3000,
    logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true});
  return makeHandler({
    enabled: true, origin: env.ORDER_ORIGIN, store: makeStore(pool, env.DEDUPE_SECRET, 30),
    mail: async (order, id) => {
      const result = await smtp.sendMail({from: env.SMTP_USER, to: RECIPIENT,
        subject: 'Новая заявка с ВСЕРОГАТКИ.РФ',
        text: ['Заявка: ' + id, 'Телефон: ' + order.phone, 'Имя: ' + (order.name || 'не указано'),
          'Товар: ' + order.product, 'Размер: ' + order.size + ' мм', 'Комплектов: ' + order.quantity].join('\n')});
      if (!result.accepted?.length) throw new Error('mail not accepted');
    },
    telegram: async text => {
      const result = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_TOKEN + '/sendMessage', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({chat_id: env.TELEGRAM_CHAT_ID, text})
      });
      if (!result.ok || !(await result.json()).ok) throw new Error('telegram not accepted');
    }
  });
}

exports.makeHandler = makeHandler;
exports.makeStore = makeStore;

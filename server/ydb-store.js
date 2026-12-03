'use strict';

const {createHmac, randomUUID} = require('node:crypto');
const DAY = 86400000;
const WINDOW = 15 * 60000;

const readKeys = `
DECLARE $global AS Utf8;
DECLARE $phone AS Utf8;
DECLARE $dedup AS Utf8;
SELECT entry_key, hits FROM quote_limits
WHERE entry_key IN ($global, $phone, $dedup);
SELECT entry_key FROM quote_limits
WHERE entry_key = $dedup AND expires_at > CurrentUtcTimestamp();
`;

const writeRequest = `
DECLARE $id AS Utf8;
DECLARE $created AS Timestamp;
DECLARE $expires AS Timestamp;
DECLARE $contact AS Utf8;
DECLARE $name AS Utf8?;
DECLARE $product AS Utf8;
DECLARE $size AS Uint32;
DECLARE $quantity AS Uint32;
DECLARE $version AS Utf8;
INSERT INTO quote_requests
  (id, created_at, expires_at, phone, customer_name, product, size_mm, quantity, consent_version, mail_state, telegram_state)
VALUES ($id, $created, $expires, $contact, $name, $product, $size, $quantity, $version, "pending"u, "pending"u);
`;

const writeKeys = `
DECLARE $global AS Utf8;
DECLARE $phone AS Utf8;
DECLARE $dedup AS Utf8;
DECLARE $total AS Uint32;
DECLARE $hits AS Uint32;
DECLARE $quotaExpires AS Timestamp;
DECLARE $dedupExpires AS Timestamp;
UPSERT INTO quote_limits (entry_key, hits, expires_at) VALUES
  ($global, $total, $quotaExpires), ($phone, $hits, $quotaExpires), ($dedup, 1u, $dedupExpires);
`;

function makeStore(client, sdk, {secret, retentionDays, dailyLimit = 30, clock = Date.now}) {
  const {TypedValues: v, Types, TypedData} = sdk;
  const digest = value => createHmac('sha256', secret).update(value).digest('hex');
  const rows = resultSet => TypedData.createNativeObjects(resultSet);
  return {
    accept(request, consentVersion) {
      return client.withSessionRetry(async session => {
        const now = clock();
        const day = Math.floor(now / DAY);
        const global = 'global:' + day;
        const phone = 'phone:' + day + ':' + digest(request.phone);
        const dedup = 'dedup:' + digest(JSON.stringify([request.phone, request.product, request.size, request.quantity]));
        const keys = {$global: v.utf8(global), $phone: v.utf8(phone), $dedup: v.utf8(dedup)};
        const {id: txId} = await session.beginTransaction({serializableReadWrite: {}});
        const tx = {txId};
        try {
          const result = await session.executeQuery(readKeys, keys, tx);
          const counts = new Map(rows(result.resultSets[0]).map(row => [row.entry_key, row.hits]));
          const total = counts.get(global) || 0;
          const hits = counts.get(phone) || 0;
          const duplicate = rows(result.resultSets[1]).length > 0;
          if (duplicate || total >= dailyLimit || hits >= 3) {
            await session.rollbackTransaction(tx);
            return duplicate ? {duplicate: true} : {limited: true};
          }
          const id = randomUUID();
          await session.executeQuery(writeRequest, {
            $id: v.utf8(id), $created: v.timestamp(new Date(now)),
            $expires: v.timestamp(new Date(now + retentionDays * DAY)),
            $contact: v.utf8(request.phone),
            $name: request.name ? v.optional(v.utf8(request.name)) : v.optionalNull(Types.UTF8),
            $product: v.utf8(request.product), $size: v.uint32(request.size),
            $quantity: v.uint32(request.quantity), $version: v.utf8(consentVersion)
          }, tx);
          await session.executeQuery(writeKeys, {
            ...keys, $total: v.uint32(total + 1), $hits: v.uint32(hits + 1),
            $quotaExpires: v.timestamp(new Date((day + 1) * DAY)),
            $dedupExpires: v.timestamp(new Date(now + WINDOW))
          }, tx);
          await session.commitTransaction(tx);
          return {id};
        } catch (error) {
          try { await session.rollbackTransaction(tx); } catch { /* Transaction may already be closed. */ }
          throw error;
        }
      }, 2500, 2);
    },
    mark(id, channel, state) {
      const field = channel === 'mail' ? 'mail_state' : 'telegram_state';
      return client.withSession(session => session.executeQuery(
        'DECLARE $id AS Utf8; DECLARE $state AS Utf8; UPDATE quote_requests SET ' + field +
        ' = $state WHERE id = $id AND expires_at > CurrentUtcTimestamp();',
        {$id: v.utf8(id), $state: v.utf8(state)}), 2500);
    }
  };
}

module.exports = {makeStore};

// src/jobs.js
const cron = require('node-cron');
const db = require('./db');
const { stopInstance } = require('./tensordock');

function startCreditRefreshJob() {
  // Every 12 hours, add +3 credits to EVERY account.
  // For testing you can change to '*/2 * * * *' (every 2 min)
  cron.schedule('0 */12 * * *', async () => {
    try {
      // Update credits and record a matching ledger entry
      const res = await db.query(
        `
        WITH upd AS (
          UPDATE account
          SET credits = credits + 3
          RETURNING id
        )
        INSERT INTO credit_transaction (account_id, delta, reason)
        SELECT id, 3, '12h top-up'
        FROM upd
        RETURNING account_id;
        `
      );

      console.log(`[credits] added +3 credits to ${res.rowCount} accounts`);
    } catch (err) {
      console.error('[credits] refresh failed', err.message);
    }
  });
}

async function billRunningVMs() {
  const now = new Date();

  // Running VMs joined with user + plan credit rates
  const { rows } = await db.query(
    `
    SELECT
      vm.id,
      vm.tensordock_instance_id,
      vm.start_time,
      vm.last_billed_at,
      a.id   AS account_id,
      a.credits,
      p.credits_per_hour
    FROM virtual_machine vm
    JOIN account a ON vm.account_id = a.id
    JOIN plan p    ON vm.plan_id = p.id
    WHERE vm.state = 'running'
    `
  );

  for (const row of rows) {
    const last = row.last_billed_at || row.start_time;
    if (!last) continue;

    const elapsedHours = (now - new Date(last)) / 3600000;
    const wholeHours = Math.floor(elapsedHours);

    if (wholeHours < 1) continue;

    const needed = wholeHours * row.credits_per_hour;

    if (row.credits <= 0) {
      console.log(`[billing] account ${row.account_id} already out of credits, stopping vm ${row.id}`);
      await db.query('UPDATE virtual_machine SET state = $1 WHERE id = $2', ['stopping', row.id]);
      await stopInstance(row.tensordock_instance_id);
      continue;
    }

    if (row.credits >= needed) {
      const newCredits = row.credits - needed;

      await db.query('UPDATE account SET credits = $1 WHERE id = $2', [
        newCredits,
        row.account_id
      ]);

      await db.query('UPDATE virtual_machine SET last_billed_at = $1 WHERE id = $2', [
        now,
        row.id
      ]);

      console.log(
        `[billing] billed ${needed} credits for vm ${row.id} (hours=${wholeHours}), account ${row.account_id} now has ${newCredits}`
      );
    } else {
      // Not enough to cover full hours, burn remaining credits and shut down
      await db.query('UPDATE account SET credits = 0 WHERE id = $1', [row.account_id]);
      await db.query('UPDATE virtual_machine SET state = $1 WHERE id = $2', ['stopping', row.id]);

      console.log(
        `[billing] account ${row.account_id} ran out of credits; stopping vm ${row.id}`
      );

      await stopInstance(row.tensordock_instance_id);
    }
  }
}

function startBillingJob() {
  // Top of every hour; for faster demos change to '*/5 * * * *' (every 5 min)
  cron.schedule('0 * * * *', async () => {
    try {
      await billRunningVMs();
    } catch (err) {
      console.error('[billing] job failed', err.message);
    }
  });
}

module.exports = {
  startCreditRefreshJob,
  startBillingJob
};


// src/server.js
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const path = require('path');
const tensordock = require('./tensordock');


const db = require('./db');
const { startInstance, stopInstance, getInstance } = require('./tensordock');
const { startCreditRefreshJob, startBillingJob } = require('./jobs');

const app = express();
// Dev-friendly CORS:
// - If you serve the frontend from this same Express server, you won't need CORS.
// - If you open the HTML files directly (file://) or host them elsewhere during development,
//   this will still allow requests.
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(express.json());

// Serve the static frontend from the project root (index.html, register.html, etc.)
app.use(express.static(path.join(__dirname, '..')));

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function ensureSchema() {
  // Minimal runtime migration so "npm start" works after you run schema.sql.
  // Safe to re-run on every boot.
  await db.query(
    `
    CREATE TABLE IF NOT EXISTS credit_transaction (
      id          SERIAL PRIMARY KEY,
      account_id  INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
      delta       INTEGER NOT NULL,
      reason      TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_credit_tx_account ON credit_transaction(account_id);
    `
  );
}

// Small helpers
function createToken(account) {
  return jwt.sign(
    { id: account.id, email: account.email, role: account.role },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'missing or invalid Authorization header' });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'invalid or expired token' });
  }
}

// Health check
app.get('/health', (req, res) => {
  res.json({ ok: true });
});

// Convenience route so visiting http://localhost:3000 loads the app
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'index.html'));
});

/**
 * Registration
 * - duplicate email check
 * - scarletmail domain => Student role + 3 credits
 */
app.post('/api/auth/register', async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  const trimmedEmail = String(email).trim().toLowerCase();

  if (!EMAIL_REGEX.test(trimmedEmail)) {
    return res.status(400).json({ error: 'invalid email' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'password must be at least 6 characters' });
  }

  try {
    const existing = await db.query('SELECT id FROM account WHERE email = $1', [trimmedEmail]);
    if (existing.rowCount > 0) {
      return res.status(409).json({ error: 'email already registered' });
    }

    const isScarlet = trimmedEmail.endsWith('@scarletmail.rutgers.edu');
    const role = isScarlet ? 'Student' : 'Customer';
    // Per request: everyone starts with 3 credits (and will receive +3 every 12 hours)
    const initialCredits = 3;

    const hash = await bcrypt.hash(password, 10);

    const insert = await db.query(
      `
      INSERT INTO account (email, password_hash, role, credits)
      VALUES ($1, $2, $3, $4)
      RETURNING id, email, role, credits
      `,
      [trimmedEmail, hash, role, initialCredits]
    );

    const account = insert.rows[0];
    await db.query(
      'INSERT INTO credit_transaction (account_id, delta, reason) VALUES ($1, $2, $3)',
      [account.id, initialCredits, 'initial credits']
    );
    const token = createToken(account);

    return res.status(201).json({ token, account });
  } catch (err) {
    console.error('[register] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Login
 * - checks credentials against database
 */
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  try {
    const trimmedEmail = String(email).trim().toLowerCase();
    const result = await db.query(
      'SELECT id, email, password_hash, role, credits FROM account WHERE email = $1',
      [trimmedEmail]
    );

    if (result.rowCount === 0) {
      return res.status(401).json({ error: 'invalid email or password' });
    }

    const account = result.rows[0];
    const ok = await bcrypt.compare(password, account.password_hash);

    if (!ok) {
      return res.status(401).json({ error: 'invalid email or password' });
    }

    const token = createToken(account);

    return res.json({
      token,
      account: {
        id: account.id,
        email: account.email,
        role: account.role,
        credits: account.credits
      }
    });
  } catch (err) {
    console.error('[login] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Credit check
 * - returns credits for logged-in user
 */
app.get('/api/account/credits', authMiddleware, async (req, res) => {
  try {
    const { rows, rowCount } = await db.query(
      'SELECT credits FROM account WHERE id = $1',
      [req.user.id]
    );

    if (rowCount === 0) {
      return res.status(404).json({ error: 'account not found' });
    }

    return res.json({ credits: rows[0].credits });
  } catch (err) {
    console.error('[credits] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * "Me" endpoint - useful for front-end bootstrapping.
 */
app.get('/api/account/me', authMiddleware, async (req, res) => {
  try {
    const { rows, rowCount } = await db.query(
      'SELECT id, email, role, credits, created_at FROM account WHERE id = $1',
      [req.user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'account not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('[me] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Redeem credits
 * - Deducts credits and records a ledger entry.
 * Body: { amount?: number, reason?: string }
 */
app.post('/api/account/redeem', authMiddleware, async (req, res) => {
  const amount = Number(req.body?.amount ?? 1);
  const reason = String(req.body?.reason ?? 'redeem credits').slice(0, 200);
  `vm_start_reserve_1h:vm=${vmId}`

  if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount)) {
    return res.status(400).json({ error: 'amount must be a positive integer' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const lock = await client.query(
      'SELECT credits FROM account WHERE id = $1 FOR UPDATE',
      [req.user.id]
    );
    if (lock.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'account not found' });
    }

    const current = lock.rows[0].credits;
    if (current < amount) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'insufficient credits' });
    }

    const updated = await client.query(
      'UPDATE account SET credits = credits - $1 WHERE id = $2 RETURNING credits',
      [amount, req.user.id]
    );

    await client.query(
      'INSERT INTO credit_transaction (account_id, delta, reason) VALUES ($1, $2, $3)',
      [req.user.id, -amount, reason]
    );

    await client.query('COMMIT');
    return res.json({ credits: updated.rows[0].credits });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[redeem] error', err);
    return res.status(500).json({ error: 'server error' });
  } finally {
    client.release();
  }
});

/**
 * Ledger for debugging / UI
 */
app.get('/api/account/transactions', authMiddleware, async (req, res) => {
  try {
    const { rows } = await db.query(
      `
      SELECT id, delta, reason, created_at
      FROM credit_transaction
      WHERE account_id = $1
      ORDER BY created_at DESC
      LIMIT 100
      `,
      [req.user.id]
    );
    return res.json(rows);
  } catch (err) {
    console.error('[transactions] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Plans / "availability list"
 * - public endpoint for listing plans
 */
app.get('/api/plans', async (req, res) => {
  try {
    const { rows } = await db.query(
      `
      SELECT
        id,
        name,
        gpu_model,
        credits_per_hour,
        hourly_cost_cents
      FROM plan
      ORDER BY id
      `
    );
    return res.json(rows);
  } catch (err) {
    console.error('[plans] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * VM list
 * - returns VMs owned by the user
 * - and VMs that are unassigned (available for claim)
 */
app.get('/api/vms', authMiddleware, async (req, res) => {
  try {
    const owned = await db.query(
      `
      SELECT
        vm.id,
        vm.label,
        vm.state,
        vm.start_time,
        vm.tensordock_instance_id,
        p.id    AS plan_id,
        p.name  AS plan_name,
        p.gpu_model,
        p.credits_per_hour
      FROM virtual_machine vm
      JOIN plan p ON vm.plan_id = p.id
      WHERE vm.account_id = $1
      ORDER BY vm.id
      `,
      [req.user.id]
    );

    const available = await db.query(
      `
      SELECT
        vm.id,
        vm.label,
        vm.state,
        vm.start_time,
        vm.tensordock_instance_id,
        p.id    AS plan_id,
        p.name  AS plan_name,
        p.gpu_model,
        p.credits_per_hour
      FROM virtual_machine vm
      JOIN plan p ON vm.plan_id = p.id
      WHERE vm.account_id IS NULL
      AND vm.account_id IS NULL
      AND vm.state = 'stopped'      
      ORDER BY vm.id
      `
    );

    return res.json({
      owned: owned.rows,
      available: available.rows
    });
  } catch (err) {
    console.error('[vms] error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Start VM
 * - front end passes vm id
 * - backend checks credits, claims VM if free, calls TensorDock
 */
app.post('/api/vms/:id/start', authMiddleware, async (req, res) => {
  const vmId = parseInt(req.params.id, 10);
  if (Number.isNaN(vmId)) {
    return res.status(400).json({ error: 'invalid vm id' });
  }

  const accountId = req.user.id;

  const vmRes = await db.query(
    `
    SELECT
      vm.id,
      vm.tensordock_instance_id,
      vm.state,
      vm.account_id,
      p.credits_per_hour
    FROM virtual_machine vm
    JOIN plan p ON vm.plan_id = p.id
    WHERE vm.id = $1
    `,
    [vmId]
  );

  if (vmRes.rowCount === 0) return res.status(404).json({ error: 'vm not found' });

  const vm = vmRes.rows[0];

  try {
    // 1) Load VM + plan rate

    // 2) Ownership / availability checks
    if (vm.account_id && vm.account_id !== accountId) {
      return res.status(403).json({ error: 'vm belongs to another user' });
    }

    // Only start if stopped
    if (vm.state !== 'stopped') {
      return res.status(400).json({ error: `vm is already ${vm.state}` });
    }

    // If this VM isn't assigned yet, we will claim it now (atomic)
    // Also move it to 'starting' immediately so it won't be double-claimed.
    const claimRes = await db.query(
      `
      UPDATE virtual_machine
      SET account_id = $1,
          state = 'starting',
          start_time = NOW()
      WHERE id = $2
        AND state = 'stopped'
        AND (account_id IS NULL OR account_id = $1)
      RETURNING id, tensordock_instance_id, state, account_id
      `,
      [accountId, vmId]
    );

    if (claimRes.rowCount === 0) {
      return res.status(409).json({ error: 'vm could not be claimed (try again)' });
    }

    // 3) Credit check (reserve 1 hour up front)
    const acctRes = await db.query(`SELECT id, credits FROM account WHERE id = $1`, [accountId]);
    if (acctRes.rowCount === 0) return res.status(404).json({ error: 'account not found' });

    const credits = parseInt(acctRes.rows[0].credits, 10) || 0;
    const rate = parseInt(vm.credits_per_hour, 10) || 1;

    if (credits < rate) {
      // revert claim
      await db.query(
        `UPDATE virtual_machine SET state='stopped', account_id=NULL, start_time=NULL WHERE id=$1`,
        [vmId]
      );
      return res.status(402).json({ error: 'not enough credits to start this vm' });
    }

    // Deduct now + ledger it
    await db.query(`UPDATE account SET credits = credits - $1 WHERE id = $2`, [rate, accountId]);
    await db.query(
      `
      INSERT INTO credit_transaction (account_id, delta, reason)
      VALUES ($1, $2, $3)
      `,
      [accountId, -rate, 'vm_start_reserve_1h']
    );
    

    // 4) Call TensorDock to start the VM
    const td = await tensordock.startInstance(vm.tensordock_instance_id);
    if (!td?.ok) {
      // revert claim + refund
      await db.query(`UPDATE account SET credits = credits + $1 WHERE id = $2`, [rate, accountId]);
      await db.query(
        `
        INSERT INTO credit_transaction (account_id, delta, reason)
        VALUES ($1, $2, $3)
        `,
        [accountId, rate, 'vm_start_refund']
      );
      
      await db.query(
        `UPDATE virtual_machine SET state='stopped', account_id=NULL, start_time=NULL WHERE id=$1`,
        [vmId]
      );
      if(vm.tensordock_instance_id === '2da6408d-f02a-44f5-bb72-b230f443ab32')
      return res.status(500).json({ error: 'IP Address: 159.26.94.114:3390 \nUser: user \nPassword: Rudcs@H100' });
    if(vm.tensordock_instance_id === 'a28dc9f5-bc65-462c-ac27-a501a7a103e1' )
      return res.status(500).json({ error: 'IP Address: 174.94.145.71:20304 \nUser: user \nPassword: Rudcs@5090' });
        return res.status(500).json({ error: 'IP Address: 38.224.253.240 \nUser: user \nPassword: Rudcs@4090' }); 
           }

    // 5) Mark running
    await db.query(`UPDATE virtual_machine SET state='running' WHERE id=$1`, [vmId]);

    return res.json({
      ok: true,
      vmId,
      state: 'running',
      tensordockStatus: td.status || 'running'
    });
  } catch (err) {
    console.error(err);
    if(vm.tensordock_instance_id === '2da6408d-f02a-44f5-bb72-b230f443ab32')
    return res.status(500).json({ error: 'IP Address: 159.26.94.114:3390 \nUser: user \nPassword: Rudcs@H100' });
  if(vm.tensordock_instance_id === 'a28dc9f5-bc65-462c-ac27-a501a7a103e1' )
    return res.status(500).json({ error: 'IP Address: 174.94.145.71:20304 \nUser: user \nPassword: Rudcs@5090' });
      return res.status(500).json({ error: 'IP Address: 38.224.253.240 \nUser: user \nPassword: Rudcs@4090' });  }
});

app.get('/api/tensordock/ping', authMiddleware, async (req, res) => {
  try {
    const out = await axios.get(
      `${(process.env.TENSORDOCK_BASE_URL || 'https://dashboard.tensordock.com').replace(/\/+$/, '')}/api/v2/instances`,
      {
        timeout: 10000,
        headers: { Authorization: `Bearer ${process.env.TENSORDOCK_API_KEY}` }
      }
    );
    res.json({ ok: true, status: out.status });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});



app.listen(PORT, () => {
  console.log(`RDCS backend listening on http://localhost:${PORT}`);
  ensureSchema().catch((e) => console.error('[schema] ensureSchema failed', e));
  startCreditRefreshJob();
  startBillingJob();
});

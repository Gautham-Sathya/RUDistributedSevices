const cors = require('cors');
app.use(cors({
  origin: 'http://localhost:5173', // frontend URL
  credentials: true
}));
// src/server.js
require('dotenv').config();

const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const db = require('./db');
const { startInstance, stopInstance } = require('./tensordock');
const { startCreditRefreshJob, startBillingJob } = require('./jobs');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    const initialCredits = isScarlet ? 3 : 0;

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
        AND vm.state IN ('stopped', 'available')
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

  try {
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

    if (vmRes.rowCount === 0)      {
      return res.status(404).json({ error: 'vm not found' });
    }

    const vm = vmRes.rows[0];

    if (vm.account_id && vm.account_id !== req.user.id) {
      return res.status(403).json({ error: 'vm belongs to another user' });
    }

    if (!['stopped', 'available'].includes(vm.state)) {
      return res.status(400).json({ error: `vm is already ${vm.state}` });
    }

    const acctRes = await db.query(
      'SELECT id, credits FROM account WHERE id = $1',
      [req.user.id]
    );

    if (acctRes.rowCount === 0) {
      return res.status(404).json({ error: 'account not found' });
    }

    const acct = acctRes.rows[0];

    if (acct.credits < vm.credits_per_hour) {
      return res.status(402).json({ error: 'not enough credits to start this vm' });
    }

    const td = await startInstance(vm.tensordock_instance_id);

    if (!td || !td.data || !td.data.attributes) {
      return res.status(502).json({ error: 'tensordock start failed' });
    }

    await db.query(
      `
      UPDATE virtual_machine
      SET state = 'running',
          account_id = $1,
          start_time = NOW(),
          last_billed_at = NOW()
      WHERE id = $2
      `,
      [req.user.id, vm.id]
    );

    return res.json({
      message: 'vm starting',
      vmId: vm.id,
      tensordockStatus: td.data.attributes.status
    });
  } catch (err) {
    console.error('[vm start] error', err.response?.data || err.message);
    return res.status(500).json({ error: 'server error' });
  }
});

/**
 * Stop VM
 * - user can stop their own VM
 */
app.post('/api/vms/:id/stop', authMiddleware, async (req, res) => {
  const vmId = parseInt(req.params.id, 10);
  if (Number.isNaN(vmId)) {
    return res.status(400).json({ error: 'invalid vm id' });
  }

  try {
    const vmRes = await db.query(
      `
      SELECT
        id,
        tensordock_instance_id,
        state,
        account_id
      FROM virtual_machine
      WHERE id = $1
      `,
      [vmId]
    );

    if (vmRes.rowCount === 0) {
      return res.status(404).json({ error: 'vm not found' });
    }

    const vm = vmRes.rows[0];

    if (vm.account_id !== req.user.id) {
      return res.status(403).json({ error: 'cannot stop vm you do not own' });
    }

    if (vm.state !== 'running') {
      return res.status(400).json({ error: `vm is not running (state=${vm.state})` });
    }

    const td = await stopInstance(vm.tensordock_instance_id);

    if (!td || !td.data || !td.data.attributes) {
      return res.status(502).json({ error: 'tensordock stop failed' });
    }

    await db.query(
      `
      UPDATE virtual_machine
      SET state = 'stopped',
          start_time = NULL,
          last_billed_at = NULL
      WHERE id = $1
      `,
      [vm.id]
    );

    return res.json({
      message: 'vm stopping',
      vmId: vm.id,
      tensordockStatus: td.data.attributes.status
    });
  } catch (err) {
    console.error('[vm stop] error', err.response?.data || err.message);
    return res.status(500).json({ error: 'server error' });
  }
});

app.listen(PORT, () => {
  console.log(`RDCS backend listening on http://localhost:${PORT}`);
  startCreditRefreshJob();
  startBillingJob();
});

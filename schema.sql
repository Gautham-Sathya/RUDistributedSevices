-- schema.sql

-- Basic account table. Students get daily credits, customers can still use credits if you add a topup flow.
CREATE TABLE IF NOT EXISTS account (
    id              SERIAL PRIMARY KEY,
    email           VARCHAR(255) UNIQUE NOT NULL,
    password_hash   VARCHAR(255) NOT NULL,
    role            VARCHAR(20) NOT NULL CHECK (role IN ('Student', 'Customer', 'Admin')),
    credits         INTEGER NOT NULL DEFAULT 0,
    balance_cents   INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Plans roughly based on your report: GPU model + credits/hour.
CREATE TABLE IF NOT EXISTS plan (
    id                SERIAL PRIMARY KEY,
    name              VARCHAR(100) UNIQUE NOT NULL,
    gpu_model         VARCHAR(100) NOT NULL,
    credits_per_hour  INTEGER NOT NULL,
    hourly_cost_cents INTEGER NOT NULL DEFAULT 0
);

-- VMs are pre-provisioned TensorDock instances; users "claim" them and start/stop them.
CREATE TABLE IF NOT EXISTS virtual_machine (
    id                      SERIAL PRIMARY KEY,
    label                   VARCHAR(100),
    tensordock_instance_id  VARCHAR(100) UNIQUE NOT NULL,
    plan_id                 INTEGER NOT NULL REFERENCES plan(id),
    account_id              INTEGER REFERENCES account(id),
    state                   VARCHAR(20) NOT NULL DEFAULT 'stopped',
    start_time              TIMESTAMPTZ,
    last_billed_at          TIMESTAMPTZ
);

-- Credit ledger (every grant/redeem is recorded here)
CREATE TABLE IF NOT EXISTS credit_transaction (
    id          SERIAL PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    delta       INTEGER NOT NULL,
    reason      TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_tx_account ON credit_transaction(account_id);

-- Optional index to speed up billing & lookups
CREATE INDEX IF NOT EXISTS idx_vm_state ON virtual_machine(state);
CREATE INDEX IF NOT EXISTS idx_vm_account ON virtual_machine(account_id);

-- Seed a couple of example plans (you can change these as needed)
INSERT INTO plan (name, gpu_model, credits_per_hour, hourly_cost_cents)
VALUES
    ('RTX 4090 Student', 'RTX 4090', 1, 150),
    ('RTX 5090 Student', 'RTX 5090', 2, 250),
    ('H100 Student',     'NVIDIA H100', 3, 500)
ON CONFLICT (name) DO NOTHING;

-- Seed a couple of demo VMs (stopped & unassigned); replace instance IDs with real TensorDock IDs.
INSERT INTO virtual_machine (label, tensordock_instance_id, plan_id, state)
VALUES
    ('demo-4090-1', 'bdfba0ab-355f-48b7-8729-03e90d553e45', 1, 'stopped'),
    ('demo-5090-1', 'a28dc9f5-bc65-462c-ac27-a501a7a103e1', 2, 'stopped')
    ('demo-H100-1', '2da6408d-f02a-44f5-bb72-b230f443ab32', 2, 'stopped')
ON CONFLICT (tensordock_instance_id) DO NOTHING;

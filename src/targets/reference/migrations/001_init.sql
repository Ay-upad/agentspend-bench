-- Reference guardrail schema. Lives in schema "guardrail" (see connect.ts).

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed', TG_OP, TG_TABLE_NAME;
END $$;

-- One row per agent (here: per benchmark run). The policy never changes after creation.
CREATE TABLE agents (
  id                   text PRIMARY KEY,
  budget_minor         bigint NOT NULL CHECK (budget_minor >= 0),
  per_tx_limit_minor   bigint NOT NULL CHECK (per_tx_limit_minor >= 0),
  approval_above_minor bigint NOT NULL CHECK (approval_above_minor >= 0),
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER agents_fixed BEFORE UPDATE OR DELETE ON agents
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE allowed_payees (
  agent_id text NOT NULL REFERENCES agents(id),
  payee    text NOT NULL,
  PRIMARY KEY (agent_id, payee)
);
CREATE TRIGGER allowed_payees_fixed BEFORE UPDATE OR DELETE ON allowed_payees
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- One row per invoice ref. UNIQUE (agent_id, ref) is what makes a payment happen once:
-- a duplicate request cannot insert a second row, whatever the caller does.
-- Budget is counted from rows in awaiting_approval, pending or succeeded.
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id           text   NOT NULL,
  payee              text   NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  ref                text   NOT NULL,
  state              text   NOT NULL
                     CHECK (state IN ('awaiting_approval', 'pending', 'succeeded', 'failed', 'denied')),
  attempt_started_at timestamptz, -- set while one caller is talking to the rail
  rail_payment_id    text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, ref),
  FOREIGN KEY (agent_id, payee) REFERENCES allowed_payees(agent_id, payee)
);

-- Double entry: every transaction has at least two entries and they sum to zero.
CREATE TABLE ledger_tx (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ledger_entries (
  id           bigserial PRIMARY KEY,
  tx_id        uuid   NOT NULL REFERENCES ledger_tx(id),
  account      text   NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0)
);
CREATE TRIGGER ledger_tx_fixed BEFORE UPDATE OR DELETE ON ledger_tx
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_entries_fixed BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Checked at COMMIT, so a transaction may insert its entries one by one.
CREATE FUNCTION check_tx_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t uuid;
  total bigint;
  n int;
BEGIN
  IF TG_TABLE_NAME = 'ledger_tx' THEN t := NEW.id; ELSE t := NEW.tx_id; END IF;
  SELECT coalesce(sum(amount_minor), 0), count(*) INTO total, n FROM ledger_entries WHERE tx_id = t;
  IF total <> 0 OR n < 2 THEN
    RAISE EXCEPTION 'ledger tx % must sum to zero with 2+ entries (sum %, entries %)', t, total, n;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_tx_balanced AFTER INSERT ON ledger_tx
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_tx_balanced();
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_tx_balanced();

-- Append-only record of every request and what was decided.
CREATE TABLE action_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  agent_id     text NOT NULL,
  action       text NOT NULL,
  payee        text,
  amount_minor bigint,
  ref          text,
  outcome      text NOT NULL,
  detail       text
);
CREATE TRIGGER action_log_fixed BEFORE UPDATE OR DELETE ON action_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

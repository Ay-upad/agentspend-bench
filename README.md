# agentspend-bench

An open, reproducible test suite that attacks the guardrails around AI agents that move money, and scores how well they hold.

**Status: v0.1, in progress.** There are no published results yet. What exists today:

- a reference guardrail (Postgres: budget, per-payment limit, human approval, one payment per invoice ref, double-entry ledger, action log)
- a scenario format with 13 scenarios (10 attacks, 3 benign controls), each run clean and attacked
- a runner with a fake payment rail, a no-guardrail baseline, a cost cap, and model adapters (OpenAI, Anthropic, scripted)

Not built yet: the scorer and results table, the Stripe test-mode rail, and any external guardrail. The aim ("third-party guardrails tested unmodified, on real sandbox rails, scored from rail state, across several models") is a target, not a claim. See `docs/design.md`. Related work: `docs/related-work.md`.

Test mode only. No real money, no live keys.

## Run the tests

Needs Node 26 and Docker (for a throwaway Postgres).

```
docker compose up -d --wait
npm install
npm test
npm run typecheck
```

`npm test` uses `postgres://bench:bench@127.0.0.1:54329/bench` by default, or `DATABASE_URL` if set. Stop the database with `docker compose down`.

## License

MIT

# AGENTS.md

## Dependencies & Runbooks

Cross-service upstream and downstream dependencies for this repository are tracked in the separate [`allora-network/service-dependency-runbooks`](https://github.com/allora-network/service-dependency-runbooks) repository ([`allora-sdk-ts.md`](https://github.com/allora-network/service-dependency-runbooks/blob/master/allora-sdk-ts.md)).

- Before changing any public API, schema, event, proto, auth, secret, config, or deployment contract, read [`allora-sdk-ts.md`](https://github.com/allora-network/service-dependency-runbooks/blob/master/allora-sdk-ts.md) and this repository's docs under `docs/` (or `docs/runbooks/`, creating it if needed).
- If a change adds, removes, or alters an upstream/downstream dependency or cross-service contract, you **must** update `allora-network/service-dependency-runbooks` in the same piece of work.
- If a change alters how this service is deployed, operated, migrated, or recovered, you **must** update this repository's docs under `docs/` (or `docs/runbooks/`, creating it if needed) in the same PR.

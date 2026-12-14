# RWA Indexer & Compliance API

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)](./tsconfig.json)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000)](./src/server.ts)
[![viem](https://img.shields.io/badge/viem-2.x-purple)](./src/indexer/eventIndexer.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

Deterministic EVM event indexer and institutional compliance REST API bridging the on-chain smart contracts in [`rwa-tokenization-evm`](https://github.com/julitodk06/rwa-tokenization-evm) with off-chain cap-table reconciliation, real-time KYC/freeze eligibility verification, and append-only audit trails.

---

## 1. System Architecture

```text
  [EVM Chain / Anvil / L2]
    ├── RWATokenFactory   (OfferingDeployed, DefaultRegistryUpdated)
    ├── IdentityRegistry  (InvestorRegistered, InvestorKycRenewed, InvestorRevoked)
    └── RWASecurityToken  (Transfer, TokensIssued, TokensRedeemed, AccountFreezeUpdated, ...)
             │
             ▼ viem getLogs + block-hash reorg detection
  [EventIndexer]
    ├── Idempotent ingestion keyed by UNIQUE(tx_hash, log_index)
    ├── Automatic rollbackFromBlock() on parent-hash reorg mismatch
    └── Dynamic token discovery from OfferingDeployed events
             │
             ▼ ComplianceStore (PostgreSQL 16 in production / In-Memory for deterministic tests)
  [Fastify 5 REST API + OpenAPI 3.1 (/docs)]
    ├── GET /health
    ├── GET /v1/offerings
    ├── GET /v1/offerings/:assetId/cap-table
    ├── GET /v1/investors/:address/eligibility?token=0x...
    └── GET /v1/audit-trail?limit=50&eventType=...
```

---

## 2. Key Engineering Controls

- **Idempotent Log Ingestion:** Every ingested event is deduplicated on `(tx_hash, log_index)` in both `PostgresComplianceStore` (`ON CONFLICT DO NOTHING`) and `InMemoryComplianceStore`.
- **Reorg Resilience:** Each sync compares the stored block hash against the canonical chain head; if a reorganization is detected, state is rolled back cleanly to a safe floor (`rollbackFromBlock`) and re-indexed deterministically.
- **Zero PII Storage:** Indexes only wallet addresses, compliance flags, ISO-3166 numeric jurisdiction codes, accreditation tiers, expiration timestamps, and off-chain dossier hashes (`bytes32`).
- **Dual-Layer Eligibility Verification:** `/v1/investors/:address/eligibility` combines indexed KYC/freeze records with live on-chain `IdentityRegistry.isVerified()` and `RWASecurityToken.canHoldTokens()` RPC reads before signing transactions.
- **Live EVM Integration Tests:** Vitest spins up a real **Foundry Anvil** node, deploys compiled `IdentityRegistry`, `RWATokenFactory`, and `RWASecurityToken` contracts, runs `EventIndexer.syncOnce()`, and asserts live Fastify HTTP endpoints end-to-end.

---

## 3. Quick Start

### Prerequisites

- Node.js 20+ (22 recommended)
- Foundry (`anvil`) for live EVM integration tests
- Docker & Docker Compose (optional, for PostgreSQL 16 deployment)

### Install, Typecheck & Run Tests (Unit + Live Anvil Integration)

```bash
npm ci
npm run typecheck
npm test
npm run build
```

### Run Locally with PostgreSQL 16 (Docker Compose)

```bash
cp .env.example .env
# Populate RPC_URL, IDENTITY_REGISTRY_ADDRESS, and TOKEN_FACTORY_ADDRESS in .env
docker compose up --build
```

Open Swagger / OpenAPI documentation at `http://localhost:3000/docs`.

---

## 4. API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Service health, indexed offering count, and current block cursor. |
| `GET` | `/v1/offerings` | Lists all isolated `RWASecurityToken` offerings discovered from `RWATokenFactory`. |
| `GET` | `/v1/offerings/:assetId/cap-table` | Reconciled cap table with holder balances, ownership basis points (`bps`), remaining `MAX_SUPPLY`, and freeze/KYC flags. |
| `GET` | `/v1/investors/:address/eligibility?token=0x...` | Pre-trade compliance check combining indexed state and live on-chain `isVerified` / `canHoldTokens` calls. |
| `GET` | `/v1/audit-trail` | Append-only compliance and token lifecycle audit log filterable by `eventType`, `contractAddress`, and `limit`. |
| `GET` | `/docs` | Interactive OpenAPI 3.1 / Swagger UI. |

---

## 5. Scope & Confidentiality Notice

> **Note:** This repository is a clean **reference architecture** demonstrating off-chain EVM indexing, cap-table reconciliation, and compliance API design connected to [`rwa-tokenization-evm`](https://github.com/julitodk06/rwa-tokenization-evm). Production client backends and deployments remain in private repositories under Non-Disclosure Agreements (NDA).

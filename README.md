# PXM Integration Platform

A product information (PIM) and product experience (PXM) platform for a supermarket catalog, built to show how product data is **modeled, enriched, governed and syndicated**, and how it is **integrated** with the systems around it: ERP, DAM, sales channels and AI.

[![CI](https://github.com/poke1896/pxm-integration-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/poke1896/pxm-integration-platform/actions/workflows/ci.yml)
[![Security](https://github.com/poke1896/pxm-integration-platform/actions/workflows/security.yml/badge.svg)](https://github.com/poke1896/pxm-integration-platform/actions/workflows/security.yml)
[![Container](https://github.com/poke1896/pxm-integration-platform/actions/workflows/container.yml/badge.svg)](https://github.com/poke1896/pxm-integration-platform/actions/workflows/container.yml)

**Live demo: https://pxm-integration-platform.vercel.app** · [OpenAPI](https://pxm-integration-platform.vercel.app/openapi.json) · [GraphQL section](https://pxm-integration-platform.vercel.app/#graphql)

Every shelf label in the demo is a real API record: the price is a formula, the barcode is drawn from a GS1-validated GTIN, the stamps are channel-readiness scores, and the receipt on the right prints the signed webhooks the platform sends.

## What it covers

| Area | What is implemented |
|---|---|
| **Data model** | Typed property definitions (text, rich text, number, boolean, enum, date, asset, GTIN), grouped attributes, localized values (`es-CR`, `en-US`), product families with **variants** that inherit values and differ on variant axes (size, flavor). |
| **Formulas** | A safe expression language for computed properties (`ROUND(price * (1 + tax_rate / 100), 0)`), with a Pratt parser and interpreter: no `eval`, size and depth limits, dependency ordering and cycle detection. |
| **Workflows** | `draft → enrichment → review → approved → published` state machine with role checks, guards (a product cannot reach review while the web store would reject it), a **four-eyes rule**, rejections with comments, and edits after publishing sending the product back to review. |
| **PXM / syndication** | Per-channel readiness scores (required attributes per locale, image count, title length), and channel feeds in **JSON, CSV and XML** with each channel's own field mapping. Products that are not ready are listed with the reason. |
| **REST API** | Cursor pagination with `Link` headers, filtering, partial updates, **ETag / If-None-Match** caching, **If-Match optimistic concurrency** (412), **Idempotency-Key** on POST, RFC 9457 problem details, scoped API keys, rate limiting, OpenAPI 3.1. |
| **GraphQL** | Same data and rules as REST: product + variants + values resolved for a locale + readiness in one request; depth-limited queries; mutations with version checks. |
| **Webhooks out** | Subscriptions per event, HMAC-SHA256 signatures over `timestamp.body`, stable event ids, at-least-once delivery, exponential backoff with jitter, no retries on permanent 4xx, **dead-letter queue** and replay. |
| **Webhooks in** | A DAM pushes new assets: signature and timestamp verification (constant-time compare), replay protection by event id, payload validation, asset linked to the product by SKU. |
| **ERP integration** | SAP-style material master **XML → JSON** mapping (MATNR, EAN11, MAKTX per language, MATKL, NTGEW/GEWEI, TAXKM...), record-level validation, matching by material number and content hashing so re-sending a file is **idempotent**. DTDs/entities are rejected (XXE). |
| **AI enrichment** | Copy generation with **Claude** (Anthropic SDK) or **Gemini** (REST), or an offline template provider. Only catalog facts go in; output is schema-validated and checked by deterministic guardrails (no invented numbers, no health claims, brand present, no HTML). Results are **suggestions**: a person approves them, and approval is an audited update. |
| **MCP server** | Seven tools (search, get, readiness, formulas, update, transition, feed summary) so an AI agent can work with the catalog **through the API**, with the same permissions, validation and audit trail as a person. |

## Concepts in one picture

```mermaid
flowchart LR
  ERP[ERP<br/>SAP material master] -- XML import<br/>idempotent --> PIM
  DAM[DAM<br/>digital assets] -- signed webhook --> PIM
  subgraph PIM[PXM Integration Platform]
    M[Data model<br/>properties, variants] --> F[Formulas]
    F --> W[Workflow<br/>review, approval]
    W --> R[Channel readiness]
    AI[AI enrichment<br/>human approval] --> W
  end
  PIM -- JSON / CSV / XML feeds --> CH[Channels<br/>web store, marketplace]
  PIM -- signed webhooks --> SUB[Subscribers]
  PIM <-- REST + GraphQL --> APPS[Apps and integrations]
  AGENT[AI agent] -- MCP --> PIM
```

- **ERP** owns transactional master data: material numbers, prices, stock, tax class.
- **PIM** owns product information: attributes, descriptions, variants, translations, quality.
- **DAM** owns digital assets: images, videos, documents.
- **PXM** is about how the product is presented on each channel: per-channel mapping, completeness, formatting.

## Reliability decisions

| Problem | How it is handled |
|---|---|
| The ERP retries after a timeout and sends the same file twice | Products are matched by material number; a content hash per material skips unchanged records; nothing is duplicated. |
| A client retries a POST | `Idempotency-Key`: same key + same body returns the original response; same key + different body is rejected. |
| Two editors save the same product | `If-Match` with the version; the second save gets **412** with the current version instead of silently overwriting. |
| A subscriber is down | Exponential backoff with jitter, up to 6 attempts, then the dead-letter queue with full attempt history and a replay endpoint. |
| A webhook is captured and re-sent | Timestamp is signed and checked against a tolerance window; event ids are remembered to drop duplicates. |
| One bad record in a batch | Each material succeeds or fails on its own; the import report lists what was created, updated, unchanged and rejected, and why. |

## Try it

```bash
npm ci
npm run dev            # http://localhost:8080
npm test               # 58 tests
npm run demo           # end-to-end walkthrough against a running server
npm run mcp            # MCP server over stdio (in-process demo catalog)
```

Demo API keys (sandbox only, turned off with `DEMO_KEYS=off`): `demo-editor`, `demo-reviewer`, `demo-publisher`, `demo-integration`, `demo-readonly`.

```bash
# products in the dairy aisle, values resolved in English
curl -H "Authorization: Bearer demo-readonly" "http://localhost:8080/api/v1/products?category=dairy&locale=en-US&limit=5"

# partial update with optimistic concurrency
curl -X PATCH -H "Authorization: Bearer demo-editor" -H 'If-Match: W/"prd_00000002-v1"' \
  -H "Content-Type: application/json" -d '{"price": 1290}' http://localhost:8080/api/v1/products/prd_00000002

# import the sample ERP file (run it twice)
curl -s http://localhost:8080/api/v1/imports/erp/sample | curl -X POST -H "Authorization: Bearer demo-integration" \
  -H "Content-Type: application/xml" --data-binary @- http://localhost:8080/api/v1/imports/erp

# GraphQL
curl -X POST -H "Content-Type: application/json" http://localhost:8080/graphql \
  -d '{"query":"{ products(first: 1, onlyParents: true) { items { sku variants { sku resolved(locale: en_US) } } } }"}'
```

MCP client configuration (Claude Desktop, Claude Code, Cursor):

```json
{ "mcpServers": { "pxm": { "command": "npx", "args": ["tsx", "src/mcp/stdio.ts"], "cwd": "/path/to/pxm-integration-platform" } } }
```

Set `PXM_API_URL` and `PXM_API_KEY` to point the MCP server at a deployed instance instead.

## DevSecOps pipeline

Every push runs, with actions pinned by commit SHA and least-privilege tokens:

- **CI:** ESLint with `eslint-plugin-security` (zero warnings), strict TypeScript, tests with a coverage gate (90 % lines), production build, end-to-end demo against the built server.
- **Security:** CodeQL and Semgrep (SAST), gitleaks (secrets), `npm audit` and OSV-Scanner (dependencies), OpenSSF Scorecard.
- **Container:** distroless Node 22 image running as non-root with a read-only filesystem, Trivy scan, SPDX SBOM, OWASP ZAP baseline against the running container; on `main` the image is pushed to GHCR, **signed with cosign (keyless, Sigstore)** and gets **SLSA build provenance**.
- **Runtime:** CSP and security headers, body size limits, rate limiting, hashed API keys compared in constant time, XML without DTDs, CSV formula-injection escaping, problem-details errors that never leak stack traces.

## Project layout

```
src/domain        data model, formula engine, GTIN, values/readiness, workflow
src/store         catalog repository (versions, audit trail, events)
src/integrations  webhooks (out), signatures (in/out), ERP XML, channel feeds
src/ai            enrichment providers, guardrails, human review
src/http          REST helpers, GraphQL, auth, OpenAPI
src/mcp           MCP tools and stdio server
src/seed          deterministic supermarket catalog (brands are invented)
web               demo UI (vanilla TypeScript, bundled with esbuild)
test              unit, integration and API tests
```

The store is in memory behind a small interface so it can move to Postgres; on serverless hosting each instance holds its own seeded sandbox, which keeps the public demo safe to edit.

## License

MIT

# Antigravity Family Usage Tracker — Architecture & Interface Contract

This document is the single source of truth shared between the **Rust Server (`server/`)** and the **Antigravity Plugin (`plugin/`)**.

---

## 1. Core Principles & Scope

1. **Monitoring & Transparency Only**: Never block, rate-limit, or restrict any family member's usage.
2. **Weekly Quota Only**: Only `weekly` buckets are tracked, synced, calibrated, and archived. All `5h` buckets and legacy `argon` standalone buckets are ignored.
3. **Dual Pool Separation**:
   - `gemini` — `"Gemini Models"` (`gemini-weekly`)
   - `claude_gpt` — `"Claude & GPT"` (`3p-weekly`)
   - The CLI status line reports a distinct `reset_time` for each pool (rolling 7-day window per pool). Therefore, weekly cycles, official remaining fractions, weekly USD benchmarks, consensus reset times, and archives are maintained **per pool**, plus a combined family overview across active pools.
4. **Strict UTC Everywhere Internally**: All timestamps in client collection, JSON payloads, SQLite storage, and cycle boundary checks MUST be UTC (RFC3339 `...Z` in JSON, `i64` UTC epoch milliseconds in SQLite). Local timezone formatting happens strictly in UI and CLI display layers.
5. **Privacy Hard Constraint**: Never upload conversation text, prompts, assistant outputs, local file paths, workspace paths, or raw email addresses. Only member identity (`member_id`, an optional sanitized display name), hashed conversation IDs (`conv_id_hash`), model names, token counts, API-equivalent costs, and quota metadata are transmitted.
6. **Model API Pricing Synchronization & Server-Local Config APIs**:
   - Server holds the authoritative **Model API Pricing Table** (`models[]`, `usd_to_cny`) and **Weekly Quota USD Benchmarks** (`weekly_quota_usd: { gemini, claude_gpt }`, default `120.0` each for Google AI Pro).
   - Server exposes dedicated write endpoints (`PUT /api/v1/config/pricing`, `PUT /api/v1/config/quota-budget`, and unified `PUT /api/v1/config`) restricted to **direct server-local loopback requests** (`127.0.0.1` / `::1`, rejecting non-loopback peers and requests carrying reverse-proxy forwarding headers with `403 Forbidden`). Client plugins (Sidecar / CLI / MCP) display pricing and benchmarks strictly read-only.
   - Client and server exchange pricing & API calculation values on every sync: client uploads raw tokens + `model_name` + `client_cost_usd` breakdown + `client_pricing_version`; server computes canonical USD/CNY using its authoritative pricing table, returns `pricing_config` + per-model API value breakdowns (`by_model`), and client adopts the server's authoritative pricing table locally.

---

## 2. Repository Structure

```text
family-usage-plug/
├── README.md
├── docs/
│   └── DESIGN_CONTRACT.md
├── server/
│   ├── Cargo.toml
│   ├── src/
│   │   ├── main.rs
│   │   ├── config.rs
│   │   ├── db.rs
│   │   ├── cycle.rs
│   │   ├── pricing.rs
│   │   ├── archive.rs
│   │   ├── summary.rs
│   │   ├── api.rs
│   │   └── dashboard.html
│   └── tests/
│       └── integration_tests.rs
└── plugin/
    ├── plugin.json
    ├── hooks.json
    ├── mcp_config.json
    ├── package.json
    ├── assets/
    │   └── logo.svg
    ├── hooks/
    │   ├── run.sh
    │   └── tracker.mjs
    ├── shared/
    │   ├── config.mjs
    │   ├── identity.mjs
    │   ├── pricing.mjs
    │   ├── quota_parser.mjs
    │   ├── store.mjs
    │   ├── collector.mjs
    │   └── sync_client.mjs
    ├── bin/
    │   ├── sync_worker.mjs
    │   ├── mcp_server.mjs
    │   └── family_usage_cli.mjs
    ├── sidecars/
    │   └── family_monitor/
    │       ├── sidecar.json
    │       ├── package.json
    │       ├── main.mjs
    │       ├── service.mjs
    │       ├── index.html
    │       ├── styles.css
    │       └── app.js
    └── test/
        └── plugin.test.mjs
```

---

## 3. Data Models & Authoritative Pricing Config

### 3.1 `PricingConfig` JSON Schema

`models` is an **ordered array** evaluated top-to-bottom (specific profiles like `gemini-4-neon` and `claude-opus` MUST precede generic rules; `default` MUST be last).

The default table uses the December 1, 2026 standard rates for Gemini 4 Carbon and Argon, with an exchange rate of 6.66 CNY per USD. [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing#gemini-4-carbon)

```json
{
  "version": 1,
  "updated_at": "2026-11-30T00:00:00Z",
  "usd_to_cny": 6.66,
  "plan_hint": "Google AI Pro",
  "weekly_quota_usd": {
    "gemini": 120.0,
    "claude_gpt": 120.0
  },
  "reset_tolerance_sec": 600,
  "models": [
    {
      "key": "gemini-4-carbon",
      "label": "Gemini 4 Carbon",
      "pool_id": "gemini",
      "patterns": ["carbon"],
      "input_per_1m": 4.0,
      "cache_read_per_1m": 0.2,
      "output_per_1m": 20.0
    },
    {
      "key": "gemini-4-argon",
      "label": "Gemini 4 Argon",
      "pool_id": "gemini",
      "patterns": ["argon"],
      "input_per_1m": 4.0,
      "cache_read_per_1m": 0.2,
      "output_per_1m": 20.0
    },
    {
      "key": "gemini-4-neon",
      "label": "Gemini 4 Neon",
      "pool_id": "gemini",
      "patterns": ["neon"],
      "input_per_1m": 3.0,
      "cache_read_per_1m": 0.15,
      "output_per_1m": 15.0
    },
    {
      "key": "gemini-4-hydrogen",
      "label": "Gemini 4 Hydrogen",
      "pool_id": "gemini",
      "patterns": ["hydrogen"],
      "input_per_1m": 1.5,
      "cache_read_per_1m": 0.075,
      "output_per_1m": 7.5
    },
    {
      "key": "gemini-3.8-flash",
      "label": "Gemini 3.8 / 3.6 Flash",
      "pool_id": "gemini",
      "patterns": ["3.8-flash", "3.8 flash", "3.6-flash", "3.6 flash"],
      "input_per_1m": 0.75,
      "cache_read_per_1m": 0.075,
      "output_per_1m": 3.75
    },
    {
      "key": "gemini-pro",
      "label": "Gemini 3.1 / 2.5 Pro",
      "pool_id": "gemini",
      "patterns": ["gemini-3.1-pro", "gemini-3", "gemini-2.5-pro", "pro", "ultra", "gemini-4"],
      "input_per_1m": 2.0,
      "cache_read_per_1m": 0.2,
      "output_per_1m": 12.0
    },
    {
      "key": "gemini-flash",
      "label": "Gemini Flash",
      "pool_id": "gemini",
      "patterns": ["flash", "lite", "gemini-2.5-flash"],
      "input_per_1m": 0.3,
      "cache_read_per_1m": 0.03,
      "output_per_1m": 2.5
    },
    {
      "key": "claude-opus",
      "label": "Claude Opus 5.5",
      "pool_id": "claude_gpt",
      "patterns": ["opus"],
      "input_per_1m": 4.0,
      "cache_read_per_1m": 0.2,
      "output_per_1m": 20.0
    },
    {
      "key": "claude-sonnet",
      "label": "Claude Sonnet 5.5 / Haiku",
      "pool_id": "claude_gpt",
      "patterns": ["claude", "sonnet", "haiku"],
      "input_per_1m": 2.0,
      "cache_read_per_1m": 0.1,
      "output_per_1m": 10.0
    },
    {
      "key": "gpt",
      "label": "GPT / o-series / Codex",
      "pool_id": "claude_gpt",
      "patterns": ["gpt", "o1", "o3", "o4", "codex"],
      "input_per_1m": 2.0,
      "cache_read_per_1m": 0.1,
      "output_per_1m": 10.0
    },
    {
      "key": "default",
      "label": "Default (Auto)",
      "pool_id": "gemini",
      "patterns": [],
      "input_per_1m": 1.5,
      "cache_read_per_1m": 0.075,
      "output_per_1m": 7.5
    }
  ]
}
```

### 3.2 Cost Calculation Formula (Identical on Client & Server)

Given `input_tokens`, `cache_read_tokens`, `output_tokens` (>= 0) and resolved model profile `P`:
- `input_usd = (input_tokens / 1_000_000) * P.input_per_1m`
- `cache_read_usd = (cache_read_tokens / 1_000_000) * P.cache_read_per_1m`
- `output_usd = (output_tokens / 1_000_000) * P.output_per_1m`
- `total_usd = input_usd + cache_read_usd + output_usd`
- `total_cny = total_usd * usd_to_cny`

Model matching rule:
1. Lowercase and trim `model_name`. If empty or `"auto"`, select `default` profile.
2. Iterate `models` in order (skipping `default`):
   - Match the lowercased profile key or any case-insensitive substring in `model.patterns`.
   - The exact Antigravity identifier `gemini-pro-orchestrator` also matches the `gemini-4-carbon` profile. The `-neon` and `-argon` variants match their respective model patterns. [Antigravity model identifiers](https://antigravity.google/docs/models?app=antigravity)
3. Fallback to `default` (or hardcoded default if absent).

---

## 4. HTTP API Contract (`/api/v1/...`)

### Authentication
- All `/api/v1/*` endpoints require header: `Authorization: Bearer <group_token>`.
- Invalid or missing token returns HTTP `401` with `{ "error": "unauthorized", "message": "Invalid or missing group token" }`.
- `GET /health` and `GET /` (HTML shell) are unauthenticated.

### 4.1 `GET /health`
Returns `200 OK`:
```json
{
  "status": "ok",
  "service": "agy-family-usage-server",
  "version": "0.1.0",
  "utc_now": "2026-11-28T15:30:00Z"
}
```

### 4.2 `POST /api/v1/sync` (Push + Pull)

#### Request Body
```json
{
  "client_utc": "2026-11-28T15:30:00Z",
  "client_version": "0.1.0",
  "sync_reason": "startup",
  "client_pricing_version": 1,
  "member": {
    "member_id": "usr_a1b2c3d4e5f60718",
    "display_name": "Alice",
    "identity_source": "account_email_hash",
    "device_id": "dev_9f8e7d6c5b4a",
    "client_kind": "ide",
    "tier_name": "Google AI Pro"
  },
  "quota_snapshots": [
    {
      "pool_id": "gemini",
      "observed_at": "2026-11-28T15:29:58Z",
      "remaining_fraction": 0.45884502,
      "next_reset_at": "2026-12-03T07:11:44Z",
      "last_reset_at": "2026-11-26T07:11:44Z",
      "reset_source": "next_reset_minus_7d",
      "reset_confidence": 2
    },
    {
      "pool_id": "claude_gpt",
      "observed_at": "2026-11-28T15:29:58Z",
      "remaining_fraction": 0.815364,
      "next_reset_at": "2026-12-03T07:50:47Z",
      "last_reset_at": "2026-11-26T07:50:47Z",
      "reset_source": "next_reset_minus_7d",
      "reset_confidence": 2
    }
  ],
  "events": [
    {
      "conv_id_hash": "c_0123456789abcdef0123",
      "step_index": 4,
      "occurred_at": "2026-11-28T15:28:10Z",
      "pool_id": "gemini",
      "model_name": "Gemini 4 Neon",
      "pricing_profile_key": "gemini-4-neon",
      "input_tokens": 12000,
      "cache_read_tokens": 180000,
      "output_tokens": 2400,
      "client_cost_usd": 0.099,
      "client_input_usd": 0.036,
      "client_cache_read_usd": 0.027,
      "client_output_usd": 0.036
    }
  ]
}
```

Field rules:
- `sync_reason`: `"startup" | "interval" | "manual" | "cli"` (optional string).
- `reset_source`: `"transition_anchor" | "next_reset_minus_7d" | "server_authoritative" | "unknown"`.
- `reset_confidence`: `3` (`transition_anchor`), `2` (`next_reset_minus_7d`), `1` (`provisional`), `0` (`unknown`).
- `remaining_fraction`: optional float `0.0..=1.0`.
- `next_reset_at`, `last_reset_at`: optional RFC3339 UTC strings.
- The server accepts `account_email_hash` identities for sync writes. The local `merge-member` command migrates an explicitly confirmed legacy device member in one transaction.
- `events`: array (may be empty `[]` for pure pull/heartbeat sync). Idempotency key: `(member.member_id, event.conv_id_hash, event.step_index)`.

#### Response Body (`200 OK`)
```json
{
  "server_utc": "2026-11-28T15:30:01Z",
  "ingest": {
    "received_events": 1,
    "inserted_events": 1,
    "updated_events": 0,
    "archived_cycle_events": 0,
    "out_of_range_events": 0
  },
  "pricing_config": { "...PricingConfig..." },
  "summary": { "...FamilySummary..." }
}
```

### 4.3 `GET /api/v1/summary`
Returns `200 OK`:
```json
{
  "server_utc": "2026-11-28T15:30:01Z",
  "pricing_config": { "...PricingConfig..." },
  "summary": { "...FamilySummary..." }
}
```

#### `FamilySummary` Schema
```json
{
  "generated_at": "2026-11-28T15:30:01Z",
  "usd_to_cny": 6.66,
  "pools": {
    "gemini": {
      "pool_id": "gemini",
      "pool_label": "Gemini Models",
      "cycle_id": 3,
      "last_reset_at": "2026-11-26T07:11:44Z",
      "next_reset_at": "2026-12-03T07:11:44Z",
      "reset_confidence": 2,
      "reset_reporters": 2,
      "benchmark_usd": 120.0,
      "official_remaining_fraction": 0.45884502,
      "official_consumed_pct": 54.115498,
      "official_snapshot_at": "2026-11-28T15:29:58Z",
      "tracked_cost_usd": 52.40,
      "tracked_cost_cny": 348.984,
      "tracked_benchmark_pct": 43.6667,
      "unattributed_pct": 10.4488,
      "unattributed_cost_usd": 12.5386,
      "unattributed_cost_cny": 83.5071,
      "implied_full_usd": 96.83,
      "total_input_tokens": 1200000,
      "total_cache_read_tokens": 24000000,
      "total_output_tokens": 450000,
      "members": [
        {
          "member_id": "usr_a1b2c3d4e5f60718",
          "display_name": "Alice",
          "cost_usd": 31.44,
          "cost_cny": 209.3904,
          "client_reported_cost_usd": 31.44,
          "benchmark_pct": 26.20,
          "normalized_share_pct": 32.4693,
          "relative_share_pct": 60.0,
          "input_tokens": 700000,
          "cache_read_tokens": 14000000,
          "output_tokens": 270000,
          "event_count": 42,
          "last_active_at": "2026-11-28T15:28:10Z",
          "last_sync_at": "2026-11-28T15:30:01Z",
          "by_model": [
            {
              "model_name": "Gemini 4 Neon",
              "pricing_profile_key": "gemini-4-neon",
              "input_per_1m": 3.0,
              "cache_read_per_1m": 0.15,
              "output_per_1m": 15.0,
              "input_tokens": 700000,
              "cache_read_tokens": 14000000,
              "output_tokens": 270000,
              "cost_usd": 31.44,
              "cost_cny": 209.3904
            }
          ]
        }
      ],
      "by_model": [
        {
          "model_name": "Gemini 4 Neon",
          "pricing_profile_key": "gemini-4-neon",
          "input_per_1m": 3.0,
          "cache_read_per_1m": 0.15,
          "output_per_1m": 15.0,
          "input_tokens": 1200000,
          "cache_read_tokens": 24000000,
          "output_tokens": 450000,
          "cost_usd": 52.40,
          "cost_cny": 348.984
        }
      ]
    },
    "claude_gpt": { "...same PoolSummary structure..." }
  },
  "overall": {
    "tracked_cost_usd": 74.90,
    "tracked_cost_cny": 498.834,
    "combined_benchmark_usd": 240.0,
    "combined_benchmark_pct": 31.2083,
    "members": [
      {
        "member_id": "usr_a1b2c3d4e5f60718",
        "display_name": "Alice",
        "total_cost_usd": 45.0,
        "total_cost_cny": 299.70,
        "relative_share_pct": 60.08,
        "last_active_at": "2026-11-28T15:28:10Z",
        "last_sync_at": "2026-11-28T15:30:01Z",
        "by_pool": {
          "gemini": {
            "cost_usd": 31.44,
            "cost_cny": 209.3904,
            "benchmark_pct": 26.20,
            "relative_share_pct": 60.0,
            "normalized_share_pct": 32.4693
          },
          "claude_gpt": {
            "cost_usd": 13.56,
            "cost_cny": 90.3096,
            "benchmark_pct": 11.30,
            "relative_share_pct": 60.27,
            "normalized_share_pct": 11.05
          }
        }
      }
    ]
  }
}
```
Note: If a pool has no active cycle yet, `pools.<pool_id>` is still present with `cycle_id: null`, `last_reset_at: null`, `next_reset_at: null`, `members: []`, `by_model: []`, and its configured `benchmark_usd`.

### 4.4 `GET /api/v1/history` & `GET /api/v1/history/:cycle_id` & `POST /api/v1/history/:cycle_id/export`
- `GET /api/v1/history?pool=gemini|claude_gpt&limit=52`:
  Returns `{ "server_utc": "...", "cycles": [ ArchivedCycleSummary, ... ] }` ordered by `last_reset_at DESC`.
- `GET /api/v1/history/:cycle_id`:
  Returns full `ArchivedCycleDetail` including member rows, `by_model`, `archive_json_path`, `archive_md_path`.
- `POST /api/v1/history/:cycle_id/export?format=json|markdown`:
  Regenerates both `history/*.json` and `history/*.md` on disk for that cycle (works for both archived and active cycles on demand!) and returns `{ "cycle_id": ..., "json_path": "...", "markdown_path": "...", "markdown": "..." }`.

### 4.5 Configuration & Server-Local Write Endpoints
- `GET /api/v1/config` — Returns `{ "server_utc": "...", "pricing_config": PricingConfig }` (accessible to authenticated remote clients).
- Write endpoints (`PUT /api/v1/config/pricing`, `PUT /api/v1/config/quota-budget`, `PUT /api/v1/config`) require BOTH valid `Authorization: Bearer <group_token>` AND a **direct server-local loopback peer** (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`) with NO reverse-proxy forwarding headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`). Remote or proxied write requests receive `403 Forbidden` with `{ "error": "forbidden", "message": "Pricing and quota benchmarks can only be modified locally on the server host" }`.
- `PUT /api/v1/config/pricing` — Server-local write API that replaces the model API pricing table. Send the entire ordered array from section 3.1 to apply the defaults. Minimal request body:
  ```json
  {
    "usd_to_cny": 6.66,
    "models": [
      {
        "key": "gemini-4-neon",
        "label": "Gemini 4 Neon",
        "pool_id": "gemini",
        "patterns": ["neon"],
        "input_per_1m": 3.0,
        "cache_read_per_1m": 0.15,
        "output_per_1m": 15.0
      }
    ]
  }
  ```
  Validation requires a non-empty `models` array, finite non-negative rates, a finite positive `usd_to_cny` if supplied, valid `pool_id` (`"gemini"` or `"claude_gpt"`), and unique keys. The server ensures that a `default` fallback is last. It increments `version`, persists to SQLite, refreshes the hot cache, and returns `{ "server_utc": "...", "pricing_config": PricingConfig, "summary": FamilySummary }`. Startup defaults seed new databases. Use this endpoint to update existing databases after deployment.
- `PUT /api/v1/config/quota-budget` — Reserved write API for per-pool weekly quota USD benchmarks:
  Request body:
  ```json
  {
    "weekly_quota_usd": {
      "gemini": 120.0,
      "claude_gpt": 120.0
    },
    "plan_hint": "Google AI Pro"
  }
  ```
  Validation: values must be finite and `> 0`. Increments `version`, persists to SQLite, updates active cycles' `benchmark_usd`, refreshes hot cache, returns `{ "server_utc": "...", "pricing_config": PricingConfig, "summary": FamilySummary }`.
- `PUT /api/v1/config` — Unified endpoint updating any subset of `usd_to_cny`, `weekly_quota_usd`, `plan_hint`, `models`, `reset_tolerance_sec` (min `60`, max `7200`).

---

## 5. Weekly Reset Consensus & Auto-Archiving Rules

1. **Per-Pool Cycle Tracking**: `gemini` and `claude_gpt` maintain independent cycles. Antigravity's official `resetTime` (`next_reset_at`, UTC) is the primary rolling anchor.
2. **Contiguous Rolling Window Geometry (Including Google Ad-Hoc Early Resets)**:
   - Let `inferred_start = new_next_reset_at - 7 days` (or `observed_at` if `new_next_reset_at` is absent on a `remaining_fraction == 1.0` transition).
   - **First cycle for a pool** (or after a multi-week gap where `inferred_start > prev.next_reset_at + 7d`): `last_reset_at = inferred_start` (a full preceding week).
   - **Normal consecutive rollover** (`prev.next_reset_at - reset_tolerance_ms <= inferred_start <= prev.next_reset_at + 7d`): chain contiguously with `last_reset_at = prev.next_reset_at` (zero gaps/overlaps during idle periods), while `next_reset_at` tracks the consensus Antigravity `resetTime`.
   - **Google ad-hoc / mid-week early reset** (`inferred_start < prev.next_reset_at - reset_tolerance_ms`, when `new_next_reset_at > prev.next_reset_at + reset_tolerance_ms` or `remaining_fraction` jumped `>= 0.15`): close & archive `prev` with its end truncated to `inferred_start` (`prev.next_reset_at = inferred_start`), and start the new cycle at `last_reset_at = inferred_start`, `next_reset_at = new_next_reset_at`. This prevents future start dates and cleanly splits pre-reset vs post-reset usage!
   - **Mid-week quota-only refill (unchanged `reset_time`)**: when the official weekly `reset_time` stays at its original future timestamp, but `remaining_fraction` is topped up (jumps `>= 0.15` or refills from `<= 0.95` to `1.0`), the client anchors the new cycle's `last_reset_at` at the observation time while retaining the original `next_reset_at`. The server truncates and archives the previous cycle as `[original_start, refill_at]`, immediately opens a new active cycle `[refill_at, original_next_reset_at]` and splits events across `refill_at`, filters out stale pre-refill snapshots, and prevents duplicate splits when multiple members observe the same refill; once the original `next_reset_at` arrives, normal contiguous cross-week rollover resumes.
3. **Tolerance Window**: `reset_tolerance_ms = reset_tolerance_sec * 1000` (default `600_000` ms = ±10 minutes).
4. **Consensus Update within Same Cycle** (`|reported_next - active.next_reset_at_ms| <= reset_tolerance_ms`):
   - Store/update `(cycle_id, member_id)` report in `cycle_reset_reports`.
   - Authoritative `next_reset_at_ms` converges by precedence:
     - If any report for this cycle has `reset_confidence == 3` (`transition_anchor`), take the median of all `confidence == 3` reports; set cycle `reset_confidence = 3`.
     - Else if `>= 2` reports have `reset_confidence >= 2`, take the median of those reports; set cycle `reset_confidence = 2`.
     - Else retain the single valid report.
   - For the first cycle (not chained from a previous cycle), `last_reset_at_ms = next_reset_at_ms - 7 * 86_400_000`; for a chained cycle, `last_reset_at_ms` stays pinned to `prev_cycle.next_reset_at_ms`.
   - Update `official_remaining_fraction` whenever `observed_at_ms >= active.official_snapshot_at_ms` (or none recorded yet), ignoring stale snapshots observed before a mid-week refill's `active.last_reset_at_ms`.
5. **Cross-Week Rollover & Auto-Archiving**:
   - Triggered when a snapshot for `pool_id` reports:
     - `reported_next_reset_at_ms > active.next_reset_at_ms + reset_tolerance_ms` (new weekly `resetTime` rolled forward), OR
     - `reset_confidence == 3` AND `remaining_fraction` jumped by `>= 0.15` above `active.official_remaining_fraction` with `observed_at_ms > active.official_snapshot_at_ms` (if `next_reset_at_ms` is absent because remaining is `1.0`, use `observed_at_ms + 7d` as provisional `next_reset_at_ms` until real `resetTime` arrives), OR
     - Mid-week quota-only refill with unchanged future `next_reset_at_ms` (`remaining_fraction` jumped `>= 0.15` or refilled from `<= 0.95` to `1.0` with `observed_at_ms > active.official_snapshot_at_ms`), truncating the closing cycle to `[original_start, refill_at]`, splitting events across `refill_at`, opening `[refill_at, original_next_reset_at]`, filtering stale pre-refill snapshots, and guarding against duplicate splits from other members.
   - Action inside a SQLite transaction (then file export):
     1. Compute final pool summary for the closing cycle.
     2. Write frozen member rows into `cycle_member_archives` and `status = 'archived'`, `archived_at_ms = now_ms`.
     3. Generate human-readable archive files under `<data_dir>/history/`:
        - `<pool_id>_<YYYY-MM-DD>_to_<YYYY-MM-DD>_c<cycle_id>.json`
        - `<pool_id>_<YYYY-MM-DD>_to_<YYYY-MM-DD>_c<cycle_id>.md` (clean Markdown report with UTC window, official consumed %, benchmark USD, member table showing API USD/CNY, benchmark %, tracked relative share % summing to 100%, tokens, and unattributed loss).
     4. Open new `active` cycle chained contiguously (`last_reset_at_ms = prev.next_reset_at_ms` for consecutive rollovers, or `new_next_reset_at_ms - 7d` after a multi-week gap).
6. **Delayed / Offline Event Routing**:
   - Incoming event `occurred_at_ms` is matched against cycles for `event.pool_id`:
     - First check active cycle: if `occurred_at_ms >= active.last_reset_at_ms` (or within `-reset_tolerance_ms` of active start when no archived cycle covers it), assign to active cycle.
     - Otherwise check archived cycles in descending `last_reset_at_ms` order where `archived.last_reset_at_ms - reset_tolerance_ms <= occurred_at_ms < archived.next_reset_at_ms`: assign to that archived cycle, recompute its `cycle_member_archives`, and regenerate its `history/` archive files!
     - If older than all cycles (pre-history local transcript), count as `out_of_range_events` and do NOT contaminate the active cycle.

---

## 6. SQLite Schema (WAL Mode, `rusqlite` Bundled)

Tables:
1. `server_config (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL)`
   - Stores `"pricing_config"` (full `PricingConfig` JSON).
2. `members (member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, identity_source TEXT NOT NULL, last_device_id TEXT, last_client_kind TEXT, tier_name TEXT, first_seen_at_ms INTEGER NOT NULL, last_sync_at_ms INTEGER NOT NULL)`
3. `weekly_cycles (cycle_id INTEGER PRIMARY KEY AUTOINCREMENT, pool_id TEXT NOT NULL, status TEXT NOT NULL, last_reset_at_ms INTEGER NOT NULL, next_reset_at_ms INTEGER NOT NULL, reset_confidence INTEGER NOT NULL, official_remaining_fraction REAL, official_snapshot_at_ms INTEGER, benchmark_usd REAL NOT NULL, created_at_ms INTEGER NOT NULL, archived_at_ms INTEGER, archive_json_path TEXT, archive_md_path TEXT)`
   - Index: `idx_cycles_pool_status ON weekly_cycles(pool_id, status)`
   - Index: `idx_cycles_pool_range ON weekly_cycles(pool_id, last_reset_at_ms, next_reset_at_ms)`
4. `cycle_reset_reports (cycle_id INTEGER NOT NULL, member_id TEXT NOT NULL, last_reset_at_ms INTEGER NOT NULL, next_reset_at_ms INTEGER NOT NULL, confidence INTEGER NOT NULL, reported_at_ms INTEGER NOT NULL, PRIMARY KEY (cycle_id, member_id))`
5. `usage_events (member_id TEXT NOT NULL, conv_id_hash TEXT NOT NULL, step_index INTEGER NOT NULL, cycle_id INTEGER NOT NULL, pool_id TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL, model_name TEXT NOT NULL, pricing_profile_key TEXT NOT NULL, input_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, client_cost_usd REAL NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (member_id, conv_id_hash, step_index))`
   - Index: `idx_events_cycle_member ON usage_events(cycle_id, member_id)`
6. `cycle_member_archives (cycle_id INTEGER NOT NULL, member_id TEXT NOT NULL, display_name TEXT NOT NULL, cost_usd REAL NOT NULL, cost_cny REAL NOT NULL, benchmark_pct REAL NOT NULL, normalized_share_pct REAL, relative_share_pct REAL NOT NULL, input_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, event_count INTEGER NOT NULL, by_model_json TEXT NOT NULL, PRIMARY KEY (cycle_id, member_id))`

PRAGMAs on startup:
- `PRAGMA journal_mode = WAL;`
- `PRAGMA synchronous = NORMAL;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA foreign_keys = ON;`

---

## 7. Server Runtime Configuration (macOS & Linux)

Environment variables & CLI flags (CLI overrides env):
- `--bind` / `FAMILY_USAGE_BIND` (default `0.0.0.0:8787`)
- `--data-dir` / `FAMILY_USAGE_DATA_DIR` (default `./data`)
- `--token` / `FAMILY_USAGE_TOKEN` (required; if omitted, refuses to start with clear error unless `--allow-insecure-dev-token` is passed for local testing)
- `--gemini-weekly-usd` / `FAMILY_USAGE_GEMINI_WEEKLY_USD` (initial default `120.0`, only seeds DB if no config exists yet)
- `--claude-weekly-usd` / `FAMILY_USAGE_CLAUDE_WEEKLY_USD` (initial default `120.0`)
- `--usd-to-cny` / `FAMILY_USAGE_USD_TO_CNY` (initial default `6.66`)
- `--reset-tolerance-sec` / `FAMILY_USAGE_RESET_TOLERANCE_SEC` (initial default `600`)

---

## 8. Client Plugin Architecture & Non-Blocking Guarantees

1. **Data Directory**: `<appDataDir>/agy_family_usage/` (overridable via `AGY_FAMILY_DATA_DIR`).
2. **Cross-Root Transcript Discovery**: Reuse `resolveAppDataDirs` logic from `/Users/loc0/New/antigravity-plug/shared/store.mjs` to scan `~/.gemini/antigravity` (IDE / 2.0), `~/.gemini/antigravity-cli` (`agy` CLI), `~/.gemini/antigravity-ide`, etc., deduplicating identical `convId` by newest `mtimeMs`/`size`.
3. **Config (`config.json`)**:
   - `serverUrl`: accepts domain (`quota.example.com`, `https://quota.example.com`) OR `ip:port` (`192.168.1.10:8787`, `http://192.168.1.10:8787`, `[::1]:8787`). Domain without scheme -> `https://`; IP/localhost without scheme -> `http://`. Strips trailing slash.
   - `groupToken`: Bearer token string.
   - The normalized email hash identifies an account across surfaces and devices. The optional display name is stored separately. A device ID is used as source metadata.
   - `accounts.json` stores hashed conversation ownership, explicitly bound account identity and per-account quota snapshots. The CLI status line supplies signed-in email and quota observations. Missing account information leaves previous ownership intact. If the same conversation is touched sequentially by multiple accounts, it is marked as conflicted so unowned events no longer linger in the local outbox.
   - The outbox retains events with unresolved ownership (excluding conflicted multi-account conversations). Each uploaded batch contains events and quota snapshots for one account, and sync prioritizes account batches carrying quota snapshots. Explicit binding claims the unowned local entries; an already owned event retains its original account.
   - `syncIntervalSec`: default `300` (5 minutes; min `30`).
4. **Hook Non-Blocking Contract (`hooks/tracker.mjs`, 3s timeout)**:
   - Reads stdin payload, performs a bounded local transcript scan (preferring the latest per-account weekly quota snapshots in `accounts.json` over legacy `weekly_quota.json` for the local scan window), appends sanitized delta events into `outbox.jsonl` (deduped locally by `(conv_id_hash, step_index)`), NEVER performs remote HTTP or invokes headless CLI quota refresh inside the hook!
   - Spawns `bin/sync_worker.mjs` with `{ detached: true, stdio: 'ignore' }` + `.unref()` ONLY when:
     - `serverUrl` and `groupToken` are configured, AND
     - (`eventName === 'SessionStart'` and `now - lastSyncAt >= 15_000`) OR (`now - lastSyncAt >= syncIntervalSec * 1000`).
   - `sync_worker.mjs` acquires `sync.lock` (non-blocking fail-fast if another sync is running), performs `POST /api/v1/sync` for owned events and fresh quota snapshots, or reads `GET /api/v1/summary`, adopts server `pricing_config` & authoritative `last_reset_at`, caches latest `summary` into `cached_summary.json`, clears acked outbox items, and exits cleanly.
   - On network failure: retains `outbox.jsonl` for next retry, records last error in `sync_state.json`, never crashes or blocks.
5. **Headless Official Quota Refresh (`agy -p /usage --output-format json`)**:
   - Compliant official quota polling channel via the Antigravity headless CLI: consumes **0 tokens** and creates **no conversation**.
   - **Sync-Phase-Only Execution**: Invoked on demand strictly during sync phases — Sidecar startup / periodic timer / manual refresh (`立即刷新`), CLI `sync`, and MCP `family_usage_refresh`. Regular syncs are throttled at **60s**, while manual refresh forces an immediate fetch. It is **NEVER** called inside the 3s Lifecycle Hook (`hooks/tracker.mjs`), and silently degrades if `agy` CLI is not installed or the command fails.
   - **Safe Attribution Boundary**: Because `/usage` output does not include an email address, snapshots are written only when the machine has a single unambiguous account (explicitly bound via `bind-account`, or `accounts.profiles` contains exactly 1 account). Shared multi-account machines without an explicit binding rely exclusively on the interactive CLI `statusLine` (which includes `email`).
   - **Surface Ergonomics**: Antigravity App users with `bind-account` configured and `agy` CLI installed can click **立即刷新** directly in the Sidecar to fetch the latest official quota without switching to an interactive terminal. The interactive CLI `statusLine` remains the preferred primary channel for automatic email-aware account identification.
6. **Sidecar (`sidecars/family_monitor/`)**:
   - On startup: immediately calls `syncNow({ reason: 'startup' })` if configured; starts timer every `syncIntervalSec * 1000` (default 5 min, dynamically re-armed when user changes interval).
   - UI exposes:
     - Header with current UTC-aligned weekly cycle range & next reset countdown (formatted in local timezone), last sync time, and **Manual Refresh (`立即刷新`)** button (bypasses 5-min throttle).
     - Pool switcher: `总览` / `Gemini Models` / `Claude & GPT`.
     - Core cards: Family official weekly consumption, tracked API value (USD/CNY), unattributed loss, official quota snapshot observation time (`official_snapshot_at`, formatted in local timezone and distinct from last server sync time), and member comparison table (`tabular-nums`, API value USD/CNY, benchmark %, tracked share % summing to 100% per pool, per-model expandable details).
     - Collapsible/tabbed views: **历史周记录** (archived cycles), **单价与基准** (read-only server pricing and weekly USD benchmarks), and **连接设置** (server domain or `ip:port`, connectivity test, `groupToken`, sync interval, locked account identification, and read-only account name).
7. **`agy` CLI Support**:
   - `mcp_config.json` registers `bin/mcp_server.mjs` (zero-dependency JSON-RPC 2.0 stdio MCP server) exposing:
     - `family_usage_summary`
     - `family_usage_refresh` (triggers immediate manual sync)
     - `family_usage_history`
     - `family_usage_pricing`
   - `bin/family_usage_cli.mjs` provides direct terminal commands (`bind-account`, `status`, `sync`, `history`, `pricing`, `config`) with clean aligned tables.

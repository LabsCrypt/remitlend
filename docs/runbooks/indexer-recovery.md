# Indexer Recovery Runbook

When the event indexer falls behind, crashes, or encounters an RPC outage, use this runbook to restore normal operation.

> **Note:** The indexer runs in-process with the backend. There are currently **no admin pause/resume endpoints**. "Pausing" means stopping the backend/indexer process (or scaling it down) and restarting it after investigation. Use the status and reindex endpoints below for recovery.

---

## 1. Detecting Indexer Lag

### Via Status Endpoint (admin API key required)

```bash
curl -H "x-api-key: ${INTERNAL_API_KEY}" \
  "http://localhost:3001/api/indexer/status"
```

The endpoint requires an `admin:indexer` scoped API key. Check `data.lastIndexedLedger` against the current Stellar ledger sequence (RPC `getLatestLedger`). A growing gap indicates lag.

### Via Prometheus Metrics (future)

Once Prometheus is deployed, alert on:

- `indexer_lag_ledgers > 100`
- `indexer_last_indexed_timestamp > 5 minutes ago`

### Via Database Query

```sql
SELECT
  (SELECT MAX(ledger) FROM contract_events) AS last_indexed_ledger,
  (SELECT MAX(ledger_closed_at) FROM contract_events) AS last_indexed_timestamp;
```

Compare the timestamp to `NOW()`. A difference > 5 minutes suggests the indexer is stuck or has crashed.

---

## 2. Safe Pause / Resume (Operational)

### Pause the Indexer

Pause/resume API endpoints are **not implemented**. To pause indexing safely:

1. Stop the backend process (or scale the service to zero) so no new poll cycles start.
2. Confirm the process has exited; the indexer finishes its in-flight work on shutdown.
3. In-flight events are not lost because progress is tracked in `indexer_state`.

### Verify Paused State

- Confirm the backend/indexer process is stopped in your deployment platform.
- Optionally confirm `last_indexed_ledger` is no longer advancing:

```bash
curl -H "x-api-key: ${INTERNAL_API_KEY}" \
  "http://localhost:3001/api/indexer/status"
```

### Resume the Indexer

Restart the backend service. On startup the indexer resumes from the last indexed ledger/cursor stored in `indexer_state`.

---

## 3. Using `reindex-ledger-range`

When events are missing or corrupted for a specific ledger range, re-index that range.

### Endpoint

`POST /api/admin/reindex?fromLedger=<start>&toLedger=<end>`

- Auth: `x-api-key` with `admin:indexer` scope (or `*`)
- Query params:
  - `fromLedger` (integer, required)
  - `toLedger` (integer, required)
- The requested range must be valid and within `REINDEX_MAX_RANGE` (default `25000` ledgers).

### Example

```bash
curl -X POST \
  -H "x-api-key: ${INTERNAL_API_KEY}" \
  "http://localhost:3001/api/admin/reindex?fromLedger=123456&toLedger=123500"
```

### Response (200)

```json
{
  "success": true,
  "data": {
    "fromLedger": 123456,
    "toLedger": 123500,
    "fetchedEvents": 12,
    "ingestedEvents": 12,
    "quarantinedEvents": 0,
    "failedEvents": 0
  }
}
```

### When to Use

- A batch of events was mis-decoded due to a schema upgrade.
- The `contract_events` table has gaps in a known ledger range.
- An RPC node returned incomplete results and you need to retry.

### Behaviour

- The indexer replays events for the requested ledger range and ingests them.
- Existing events are upserted/ignored by event ID (duplicates are not re-inserted).
- After reindexing, normal polling continues from the persisted indexer cursor/ledger.

---

## 4. Inspecting and Reprocessing Quarantined Events

Events that fail decoding or validation are stored in `quarantine_events`.

### View Quarantined Events

`GET /api/admin/quarantine-events?limit=<n>&cursor=<id>`

```bash
curl -H "x-api-key: ${INTERNAL_API_KEY}" \
  "http://localhost:3001/api/admin/quarantine-events?limit=50"
```

Response (200):

```json
{
  "success": true,
  "data": {
    "events": [
      {
        "id": 42,
        "event_id": "0000...",
        "ledger": 123456,
        "tx_hash": "abcd...",
        "contract_id": "C...",
        "raw_xdr": { "...": "..." },
        "error_message": "decode failed",
        "quarantined_at": "2026-01-01T00:00:00.000Z"
      }
    ]
  },
  "meta": {
    "total": 1,
    "limit": 50,
    "count": 1,
    "nextCursor": null,
    "hasPrevPage": false
  }
}
```

### Reprocess Quarantined Events

`POST /api/admin/quarantine-events/reprocess`

- Auth: `x-api-key` with `admin:indexer` scope
- JSON body (optional):
  - `ids` (integer[], optional): specific quarantine row IDs to reprocess
  - `limit` (integer, optional, default `50`, max `500`): used when `ids` is not provided

Reprocess specific IDs:

```bash
curl -X POST \
  -H "Content-Type: application/json" \
  -H "x-api-key: ${INTERNAL_API_KEY}" \
  -d '{"ids":[42,43]}' \
  "http://localhost:3001/api/admin/quarantine-events/reprocess"
```

Reprocess next batch (no `ids`):

```bash
curl -X POST \
  -H "Content-Type: application/json" \
  -H "x-api-key: ${INTERNAL_API_KEY}" \
  -d '{"limit":100}' \
  "http://localhost:3001/api/admin/quarantine-events/reprocess"
```

Response (200):

```json
{
  "success": true,
  "data": {
    "requested": 2,
    "reprocessed": 2,
    "failed": 0,
    "remaining": 10
  }
}
```

> **Note:** A `/reprocess-all` endpoint is **not implemented**. To drain the backlog, repeat the reprocess request in batches until `remaining` is `0`.

---

## 5. Handling an RPC Outage

### Symptoms

- `GET /api/indexer/status` fails or shows stale `data.lastUpdated`.
- Backend logs show repeated RPC/timeout errors from the Soroban RPC.

### Steps

1. **Verify RPC availability** from a separate host:
   ```bash
   curl -X POST "${STELLAR_RPC_URL}" \
     -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}'
   ```

2. **Failover to a secondary RPC** if available:
   - Update the `STELLAR_RPC_URL` environment variable.
   - Restart the backend/indexer process.

3. **If no secondary RPC is available:**
   - Pause indexing by stopping the backend/indexer process (see Section 2).
   - Monitor the RPC provider status page.
   - Once RPC is restored, restart the service. The indexer catches up from the last indexed ledger/cursor.

4. **If the outage exceeds 1 hour:**
   - After recovery, consider running `POST /api/admin/reindex` for the suspected missing ledger range (Section 3).

---

## 6. Escalation Contacts

For incidents that cannot be resolved with the steps above, escalate via the [contributor Telegram group](https://t.me/+DOylgFv1jyJlNzM0).

When escalating, include:

- Ledger range of the gap
- Indexer status JSON output (`GET /api/indexer/status`)
- Relevant backend log excerpts (redact any secrets)
- Steps already attempted

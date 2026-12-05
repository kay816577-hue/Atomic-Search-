// src/db/pg.js — PostgreSQL connection layer.
// - Pool with bounded size (see config.pg.max)
// - Automatic reconnection: transient errors trigger health recovery and the
//   pool re-establishes connections on demand (pg does this internally); we
//   additionally track health + a waitUntilReady() used by the startup
//   sequence so HTTP traffic only starts once the DB is reachable.
// - Every statement goes through q()/tx() helpers so caller code never touches
//   the pool directly.

import pg from "pg";
import { getConfig } from "../config.js";

let _pool = null;
let _healthy = false;
let _lastError = null;
let _lastConnectAt = null;
let _metrics = { queries: 0, errors: 0, retries: 0 };

export function isPgHealthy() {
  return _healthy;
}

export function pgStatus() {
  return {
    healthy: _healthy,
    lastError: _lastError,
    lastConnectAt: _lastConnectAt,
    totalCount: _pool ? _pool.totalCount : 0,
    idleCount: _pool ? _pool.idleCount : 0,
    waitingCount: _pool ? _pool.waitingCount : 0,
    ..._metrics,
  };
}

export function getPool() {
  if (_pool) return _pool;
  const cfg = getConfig().pg;
  _pool = new pg.Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: cfg.max,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    connectionTimeoutMillis: cfg.connTimeoutMs,
    // A crashed query should never hang a request forever.
    statement_timeout: 30000,
    query_timeout: 30000,
    application_name: "atomic-search",
  });
  _pool.on("error", (err) => {
    // Client errors (backend restart, network drop). pg removes the client;
    // the pool lazily reconnects. We just track health here.
    _lastError = String(err?.message || err);
    _healthy = false;
  });
  return _pool;
}

// Health probe + wait loop used at startup. Retries with capped backoff so a
// slow database container does not crash the app before it is ready.
export async function waitUntilReady({ timeoutMs = 60000, probeIntervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      await q("SELECT 1");
      _healthy = true;
      _lastError = null;
      _lastConnectAt = Date.now();
      return true;
    } catch (err) {
      lastErr = err;
      _metrics.retries += 1;
      _lastError = String(err?.message || err);
      await new Promise((r) => setTimeout(r, probeIntervalMs));
    }
  }
  _healthy = false;
  _lastError = String(lastErr?.message || lastErr || "timeout");
  return false;
}

export async function q(text, params = []) {
  const pool = getPool();
  _metrics.queries += 1;
  try {
    const res = await pool.query(text, params);
    _healthy = true;
    return res;
  } catch (err) {
    _metrics.errors += 1;
    _lastError = String(err?.message || err);
    // Surface a stable error class for callers that want to degrade
    // gracefully instead of crashing.
    err.pgError = true;
    throw err;
  }
}

// Transaction helper. fn receives a client with .query bound; commit/rollback
// and client release are handled here so callers can never leak connections.
export async function tx(fn) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wrapped = {
      query: (text, params = []) => client.query(text, params),
    };
    const out = await fn(wrapped);
    await client.query("COMMIT");
    _healthy = true;
    return out;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* connection may be gone */ }
    _metrics.errors += 1;
    _lastError = String(err?.message || err);
    throw err;
  } finally {
    client.release();
  }
}

export async function closePg() {
  if (_pool) {
    const p = _pool;
    _pool = null;
    _healthy = false;
    try { await p.end(); } catch { /* ignore */ }
  }
}

// Batched insert helper: builds a single multi-row INSERT ... VALUES (...),
// (...) statement. Returns { rows, rowCount } like pg.query. Parameters are
// flattened ($1..$n) — safe against injection because values are placeholders.
export function bulkInsert(client, table, columns, rows, {
  conflictTarget = null,
  updateSet = null,
  chunk = 500,
} = {}) {
  const statements = [];
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const params = [];
    const tuples = [];
    let p = 1;
    for (const row of slice) {
      const parts = [];
      for (const col of columns) {
        params.push(row[col] ?? null);
        parts.push(`$${p++}`);
      }
      tuples.push(`(${parts.join(",")})`);
    }
    let sql = `INSERT INTO ${table} (${columns.join(",")}) VALUES ${tuples.join(",")}`;
    if (conflictTarget) {
      sql += ` ON CONFLICT ${conflictTarget}`;
      if (updateSet) sql += ` DO UPDATE SET ${updateSet}`;
      else sql += ` DO NOTHING`;
    }
    statements.push(client.query(sql, params));
  }
  return Promise.all(statements);
}

export default { getPool, q, tx, waitUntilReady, closePg, isPgHealthy, pgStatus, bulkInsert };

// SQLite persistence. One file under AETHER_DATA_DIR, WAL mode so the scheduler and the
// request handlers can read and write concurrently.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

let _db: Database.Database | null = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS locations (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	lat REAL NOT NULL,
	lon REAL NOT NULL,
	is_home INTEGER NOT NULL DEFAULT 0,
	created INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated INTEGER NOT NULL,
	expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stations (
	id TEXT PRIMARY KEY,
	name TEXT,
	lat REAL NOT NULL,
	lon REAL NOT NULL,
	elev REAL,
	source TEXT NOT NULL,
	last_seen INTEGER
);

-- Observations, one row per station / hour / variable.
CREATE TABLE IF NOT EXISTS obs (
	station TEXT NOT NULL,
	t INTEGER NOT NULL,
	var TEXT NOT NULL,
	value REAL NOT NULL,
	source TEXT NOT NULL,
	PRIMARY KEY (station, t, var)
);
CREATE INDEX IF NOT EXISTS obs_t ON obs(t);

-- Forecast errors (forecast minus observation) used to learn weights and biases.
CREATE TABLE IF NOT EXISTS errors (
	model TEXT NOT NULL,
	var TEXT NOT NULL,
	lead_day INTEGER NOT NULL,
	station TEXT NOT NULL,
	t INTEGER NOT NULL,
	fc REAL NOT NULL,
	ob REAL NOT NULL,
	PRIMARY KEY (model, var, lead_day, station, t)
);
CREATE INDEX IF NOT EXISTS errors_t ON errors(t);

-- Forecast snapshots awaiting verification, for sources without a "previous runs" archive
-- (MET Norway, Met Office Spot, and Aether's own blend).
CREATE TABLE IF NOT EXISTS pending (
	model TEXT NOT NULL,
	station TEXT NOT NULL,
	issued INTEGER NOT NULL,
	valid INTEGER NOT NULL,
	var TEXT NOT NULL,
	value REAL NOT NULL,
	PRIMARY KEY (model, station, issued, valid, var)
);
CREATE INDEX IF NOT EXISTS pending_valid ON pending(valid);

CREATE TABLE IF NOT EXISTS api_usage (
	day TEXT NOT NULL,
	provider TEXT NOT NULL,
	calls INTEGER NOT NULL DEFAULT 0,
	weight REAL NOT NULL DEFAULT 0,
	PRIMARY KEY (day, provider)
);

CREATE TABLE IF NOT EXISTS source_status (
	id TEXT PRIMARY KEY,
	label TEXT NOT NULL,
	ok INTEGER NOT NULL,
	last_success INTEGER,
	last_error TEXT,
	last_error_at INTEGER,
	note TEXT
);
`;

export function db(): Database.Database {
	if (_db) return _db;
	fs.mkdirSync(config.dataDir, { recursive: true });
	const file = path.join(config.dataDir, config.mock ? 'aether-mock.db' : 'aether.db');
	try {
		_db = new Database(file);
	} catch (e) {
		const uid = typeof process.getuid === 'function' ? process.getuid() : '?';
		throw new Error(
			`Cannot open ${file} (${(e as Error).message}). The data directory must be writable by uid ${uid}. ` +
				`With Docker, set PUID/PGID to the owner of the mounted folder, or chown it to ${uid}.`
		);
	}
	_db.pragma('journal_mode = WAL');
	_db.pragma('synchronous = NORMAL');
	_db.pragma('foreign_keys = ON');
	_db.exec(SCHEMA);
	migrate(_db);
	seed(_db);
	return _db;
}

/** Additive schema changes for databases created by older versions. */
function migrate(d: Database.Database) {
	const cols = (d.prepare('PRAGMA table_info(locations)').all() as { name: string }[]).map((c) => c.name);
	if (!cols.includes('sort')) {
		d.exec('ALTER TABLE locations ADD COLUMN sort INTEGER NOT NULL DEFAULT 0');
		// Keep the old order: home first, then in the order they were added.
		const rows = d.prepare('SELECT id FROM locations ORDER BY is_home DESC, id').all() as { id: number }[];
		const set = d.prepare('UPDATE locations SET sort = ? WHERE id = ?');
		rows.forEach((r, i) => set.run(i, r.id));
	}
}

/** For tests: an isolated in-memory database. */
export function useMemoryDb(): Database.Database {
	_db = new Database(':memory:');
	_db.exec(SCHEMA);
	migrate(_db);
	seed(_db);
	return _db;
}

function seed(d: Database.Database) {
	const n = d.prepare('SELECT COUNT(*) AS n FROM locations').get() as { n: number };
	if (n.n === 0) {
		d.prepare('INSERT INTO locations (name, lat, lon, is_home, created) VALUES (?, ?, ?, 1, ?)').run(
			config.home.name,
			config.home.lat,
			config.home.lon,
			Date.now()
		);
	}
}

// ---------- key/value cache ----------

export function kvGet<T>(key: string, allowStale = false): { value: T; updated: number; stale: boolean } | null {
	const row = db().prepare('SELECT value, updated, expires FROM kv WHERE key = ?').get(key) as
		| { value: string; updated: number; expires: number }
		| undefined;
	if (!row) return null;
	const stale = row.expires < Date.now();
	if (stale && !allowStale) return null;
	return { value: JSON.parse(row.value) as T, updated: row.updated, stale };
}

export function kvSet(key: string, value: unknown, ttlMs: number) {
	const now = Date.now();
	db()
		.prepare(
			'INSERT INTO kv (key, value, updated, expires) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated, expires=excluded.expires'
		)
		.run(key, JSON.stringify(value), now, now + ttlMs);
}

// ---------- API usage ----------

export function dayKey(t = Date.now()): string {
	return new Date(t).toISOString().slice(0, 10);
}

export function recordUsage(provider: string, weight: number) {
	db()
		.prepare(
			'INSERT INTO api_usage (day, provider, calls, weight) VALUES (?, ?, 1, ?) ON CONFLICT(day, provider) DO UPDATE SET calls = calls + 1, weight = weight + excluded.weight'
		)
		.run(dayKey(), provider, weight);
}

export function usageToday(provider: string): { calls: number; weight: number } {
	const row = db().prepare('SELECT calls, weight FROM api_usage WHERE day = ? AND provider = ?').get(dayKey(), provider) as
		| { calls: number; weight: number }
		| undefined;
	return row ?? { calls: 0, weight: 0 };
}

// ---------- source health ----------

export function markSource(id: string, label: string, ok: boolean, err?: string, note?: string) {
	const now = Date.now();
	if (ok) {
		db()
			.prepare(
				`INSERT INTO source_status (id, label, ok, last_success, note) VALUES (?, ?, 1, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET label=excluded.label, ok=1, last_success=excluded.last_success, note=COALESCE(excluded.note, note)`
			)
			.run(id, label, now, note ?? null);
	} else {
		db()
			.prepare(
				`INSERT INTO source_status (id, label, ok, last_error, last_error_at, note) VALUES (?, ?, 0, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET label=excluded.label, ok=0, last_error=excluded.last_error, last_error_at=excluded.last_error_at, note=COALESCE(excluded.note, note)`
			)
			.run(id, label, (err ?? 'error').slice(0, 500), now, note ?? null);
	}
}

export function sourceStatuses() {
	return db().prepare('SELECT * FROM source_status ORDER BY id').all() as {
		id: string;
		label: string;
		ok: number;
		last_success: number | null;
		last_error: string | null;
		last_error_at: number | null;
		note: string | null;
	}[];
}

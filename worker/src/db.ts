export interface D1PreparedStatement {
	bind(...values: unknown[]): D1PreparedStatement;
	all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
	run(): Promise<unknown>;
}

export interface D1Database {
	prepare(query: string): D1PreparedStatement;
	batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
	exec(query: string): Promise<unknown>;
}

export interface Env {
	ASSETS: { fetch(req: Request | string): Promise<Response> };
	DB: D1Database;
	APP_PIN?: string;
}

let schemaReady = false;

export class D1Client {
	private db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async ensureSchema(): Promise<void> {
		if (schemaReady) return;
		await this.db.batch([
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS events (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					platform TEXT NOT NULL,
					external_id TEXT NOT NULL,
					name TEXT NOT NULL,
					canonical_name TEXT,
					event_date TEXT,
					is_demo INTEGER DEFAULT 0,
					created_at TEXT DEFAULT (datetime('now', '-3 hours')),
					UNIQUE(platform, external_id)
				)`,
			),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS sales (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					platform TEXT NOT NULL,
					external_id TEXT NOT NULL,
					event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
					event_name TEXT NOT NULL,
					sold_at TEXT NOT NULL,
					amount REAL NOT NULL,
					items_count INTEGER DEFAULT 1,
					buyer_name TEXT,
					status TEXT DEFAULT 'completed',
					is_demo INTEGER DEFAULT 0,
					raw_json TEXT,
					synced_at TEXT DEFAULT (datetime('now', '-3 hours')),
					UNIQUE(platform, external_id)
				)`,
			),
			this.db.prepare("CREATE INDEX IF NOT EXISTS idx_sales_sold_at ON sales(sold_at)"),
			this.db.prepare("CREATE INDEX IF NOT EXISTS idx_sales_platform ON sales(platform)"),
			this.db.prepare("CREATE INDEX IF NOT EXISTS idx_sales_event ON sales(event_name)"),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS sync_logs (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					platform TEXT NOT NULL,
					status TEXT NOT NULL,
					new_sales_count INTEGER DEFAULT 0,
					message TEXT,
					duration_ms INTEGER DEFAULT 0,
					created_at TEXT DEFAULT (datetime('now', '-3 hours'))
				)`,
			),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS kv_store (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL,
					updated_at TEXT DEFAULT (datetime('now', '-3 hours'))
				)`,
			),
			this.db.prepare(
				`CREATE TABLE IF NOT EXISTS push_subscriptions (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					endpoint TEXT NOT NULL UNIQUE,
					p256dh TEXT NOT NULL,
					auth TEXT NOT NULL,
					device_label TEXT,
					created_at TEXT DEFAULT (datetime('now', '-3 hours'))
				)`,
			),
		]);
		schemaReady = true;
	}

	async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
		const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
		const res = await stmt.all<T>();
		return res.results || [];
	}

	async execute(sql: string, params: unknown[] = []): Promise<void> {
		const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
		await stmt.run();
	}

	async rawBatch(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
		const prepared = statements.map((s) =>
			s.params && s.params.length > 0 ? this.db.prepare(s.sql).bind(...s.params) : this.db.prepare(s.sql),
		);
		for (let i = 0; i < prepared.length; i += 80) {
			await this.db.batch(prepared.slice(i, i + 80));
		}
	}

	async kvGet(key: string): Promise<string | null> {
		const rows = await this.query<{ value: string }>(
			"SELECT value FROM kv_store WHERE key = ?",
			[key],
		);
		return rows.length > 0 ? String(rows[0].value) : null;
	}

	async kvSet(key: string, value: string): Promise<void> {
		await this.execute(
			`INSERT INTO kv_store (key, value, updated_at)
			 VALUES (?, ?, datetime('now', '-3 hours'))
			 ON CONFLICT(key) DO UPDATE SET
			   value = excluded.value,
			   updated_at = datetime('now', '-3 hours')`,
			[key, value],
		);
	}

	async kvDelete(key: string): Promise<void> {
		await this.execute("DELETE FROM kv_store WHERE key = ?", [key]);
	}
}

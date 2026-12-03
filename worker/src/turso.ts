export interface Env {
	ASSETS: { fetch(req: Request | string): Promise<Response> };
	TURSO_DATABASE_URL: string;
	TURSO_AUTH_TOKEN: string;
	APP_PIN?: string;
}

type SqlArg =
	| { type: "null" }
	| { type: "integer"; value: string }
	| { type: "float"; value: number }
	| { type: "text"; value: string };

function encodeArg(val: unknown): SqlArg {
	if (val === null || val === undefined) return { type: "null" };
	if (typeof val === "boolean") return { type: "integer", value: val ? "1" : "0" };
	if (typeof val === "number") {
		if (Number.isInteger(val)) return { type: "integer", value: String(val) };
		return { type: "float", value: val };
	}
	return { type: "text", value: String(val) };
}

function decodeCell(cell: { type: string; value?: unknown }): unknown {
	if (cell.type === "null") return null;
	if (cell.type === "integer") return Number(cell.value);
	if (cell.type === "float") return Number(cell.value);
	return cell.value ?? null;
}

export class TursoClient {
	private endpoint: string;
	private token: string;

	constructor(url: string, token: string) {
		const httpUrl = url.trim().startsWith("libsql://")
			? "https://" + url.trim().slice("libsql://".length)
			: url.trim();
		this.endpoint = httpUrl.replace(/\/+$/, "") + "/v2/pipeline";
		this.token = token.trim();
	}

	async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
		const stmt: { sql: string; args?: SqlArg[] } = { sql };
		if (params.length > 0) stmt.args = params.map(encodeArg);

		const res = await fetch(this.endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${this.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				requests: [{ type: "execute", stmt }, { type: "close" }],
			}),
		});
		if (!res.ok) {
			throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
		}
		const data = (await res.json()) as {
			results?: Array<{
				type: string;
				error?: { message: string };
				response?: {
					type: string;
					result?: {
						cols: Array<{ name: string }>;
						rows: Array<Array<{ type: string; value?: unknown }>>;
					};
				};
			}>;
		};
		const first = data.results?.[0];
		if (!first) return [];
		if (first.type === "error") {
			throw new Error(`Turso SQL error: ${first.error?.message || "unknown"}`);
		}
		const result = first.response?.result;
		if (!result) return [];
		const cols = result.cols.map((c) => c.name);
		return result.rows.map((row) => {
			const obj: Record<string, unknown> = {};
			for (let i = 0; i < cols.length; i++) {
				obj[cols[i]] = decodeCell(row[i]);
			}
			return obj as T;
		});
	}

	async execute(sql: string, params: unknown[] = []): Promise<void> {
		await this.query(sql, params);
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

import { TursoClient } from "./turso.ts";

interface StorageState {
	cookies?: Array<{ name: string; value: string; domain?: string }>;
	origins?: Array<{ origin?: string; localStorage?: Array<{ name: string; value: string }> }>;
}

function buildCookieHeader(state: StorageState, domainFilter: string): string {
	return (state.cookies || [])
		.filter((c) => !c.domain || c.domain.includes(domainFilter))
		.map((c) => `${c.name}=${c.value}`)
		.join("; ");
}

function toArgentinaIso(isoStr: string | null | undefined): string {
	const d = isoStr ? new Date(isoStr) : new Date();
	const ms = Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
	// Argentina is permanently UTC-3 (no DST)
	const ar = new Date(ms - 3 * 3600 * 1000);
	return ar.toISOString().slice(0, 19);
}

const STOP_WORDS = new Set([
	"de", "del", "la", "el", "los", "las", "y", "en", "con", "para", "por",
	"rosario", "buenos", "aires", "cordoba", "mendoza", "argentina",
]);

function normalizeTokens(name: string): Set<string> {
	const norm = name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "");
	const words = norm.match(/[a-z0-9]+/g) || [];
	const filtered = words.filter((w) => !STOP_WORDS.has(w) && w.length > 1);
	return new Set(filtered.length > 0 ? filtered : words);
}

export async function autoPairEvents(db: TursoClient): Promise<void> {
	const rows = await db.query<{
		id: number;
		platform: string;
		external_id: string;
		name: string;
		event_date: string | null;
		is_demo: number;
	}>(
		"SELECT id, platform, external_id, name, event_date, is_demo FROM events ORDER BY COALESCE(event_date, '9999-99-99') ASC, id ASC",
	);
	if (rows.length === 0) return;

	const byPlatTokens = new Map<string, typeof rows>();
	for (const r of rows) {
		const toks = Array.from(normalizeTokens(r.name)).sort().join("|");
		const key = `${r.platform}::${r.is_demo}::${toks}`;
		const arr = byPlatTokens.get(key) || [];
		arr.push(r);
		byPlatTokens.set(key, arr);
	}

	const displayNameById = new Map<number, string>();
	for (const group of byPlatTokens.values()) {
		if (group.length > 1) {
			group.forEach((r, idx) => {
				const letter = idx < 26 ? String.fromCharCode(65 + idx) : String(idx + 1);
				const base = r.name.trim().replace(/\s*\([A-Z0-9]+\)$/, "");
				displayNameById.set(r.id, `${base} (${letter})`);
			});
		} else {
			displayNameById.set(group[0].id, group[0].name.trim());
		}
	}

	const clusters: Array<{
		isDemo: number;
		platforms: Set<string>;
		tokens: Set<string>;
		canonicalName: string;
		ids: number[];
	}> = [];

	for (const r of rows) {
		const tokens = normalizeTokens(r.name);
		const candName = displayNameById.get(r.id) || r.name.trim();
		let matched = null;
		for (const cl of clusters) {
			if (cl.isDemo !== r.is_demo || cl.platforms.has(r.platform)) continue;
			let inter = 0;
			for (const t of tokens) if (cl.tokens.has(t)) inter++;
			const minLen = Math.min(tokens.size, cl.tokens.size);
			const unionLen = tokens.size + cl.tokens.size - inter;
			if (minLen === 0) continue;
			const overlap = inter / minLen;
			const jaccard = inter / unionLen;
			if ((inter === tokens.size && inter === cl.tokens.size) || (inter >= 2 && (overlap >= 0.75 || jaccard >= 0.6))) {
				matched = cl;
				break;
			}
		}
		if (!matched) {
			clusters.push({
				isDemo: r.is_demo,
				platforms: new Set([r.platform]),
				tokens,
				canonicalName: candName,
				ids: [r.id],
			});
		} else {
			matched.platforms.add(r.platform);
			matched.ids.push(r.id);
			if (candName.length < matched.canonicalName.length && candName.length >= 6) {
				matched.canonicalName = candName;
			}
		}
	}

	for (const cl of clusters) {
		const ph = cl.ids.map(() => "?").join(",");
		await db.execute(`UPDATE events SET canonical_name = ? WHERE id IN (${ph})`, [
			cl.canonicalName,
			...cl.ids,
		]);
	}
}

interface NormalizedSale {
	external_id: string;
	event_external_id: string;
	event_name: string;
	event_date: string | null;
	sold_at: string;
	amount: number;
	items_count: number;
	raw: unknown;
}

async function upsertSalesBatch(
	db: TursoClient,
	platform: string,
	items: NormalizedSale[],
): Promise<number> {
	let newCount = 0;
	for (const item of items) {
		const existing = await db.query<{ id: number }>(
			"SELECT id FROM sales WHERE platform = ? AND external_id = ?",
			[platform, item.external_id],
		);

		await db.execute(
			`INSERT INTO events (platform, external_id, name, event_date, is_demo)
			 VALUES (?, ?, ?, ?, 0)
			 ON CONFLICT(platform, external_id) DO UPDATE SET
			   name = excluded.name,
			   event_date = COALESCE(excluded.event_date, events.event_date)`,
			[platform, item.event_external_id, item.event_name, item.event_date],
		);
		const evRow = await db.query<{ id: number }>(
			"SELECT id FROM events WHERE platform = ? AND external_id = ?",
			[platform, item.event_external_id],
		);
		const eventId = evRow[0]?.id ?? null;
		const rawJson = JSON.stringify(item.raw);

		if (existing.length === 0) {
			newCount++;
			await db.execute(
				`INSERT INTO sales (platform, external_id, event_id, event_name, sold_at, amount, items_count, status, is_demo, raw_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', 0, ?)`,
				[platform, item.external_id, eventId, item.event_name, item.sold_at, item.amount, item.items_count, rawJson],
			);
		} else {
			await db.execute(
				`UPDATE sales SET event_id = ?, event_name = ?, sold_at = ?, amount = ?, items_count = ?, raw_json = ?, synced_at = datetime('now', '-3 hours')
				 WHERE id = ?`,
				[eventId, item.event_name, item.sold_at, item.amount, item.items_count, rawJson, existing[0].id],
			);
		}
	}
	await autoPairEvents(db);
	return newCount;
}

async function logSync(
	db: TursoClient,
	platform: string,
	status: string,
	newCount: number,
	message: string,
	durationMs: number,
): Promise<void> {
	await db.execute(
		`INSERT INTO sync_logs (platform, status, new_sales_count, message, duration_ms, created_at)
		 VALUES (?, ?, ?, ?, ?, datetime('now', '-3 hours'))`,
		[platform, status, newCount, message, durationMs],
	);
}

async function syncMomentia(db: TursoClient): Promise<Record<string, unknown>> {
	const t0 = Date.now();
	const rawState = await db.kvGet("session:momentia");
	if (!rawState) {
		return { platform: "momentia", status: "auth_required", message: "Sin sesión guardada para Momentia." };
	}
	const state = JSON.parse(rawState) as StorageState;
	const cookieHeader = buildCookieHeader(state, "moment");
	const headers: Record<string, string> = {
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		Accept: "application/json",
		Cookie: cookieHeader,
	};

	// Also attach any auth token found in localStorage
	for (const org of state.origins || []) {
		for (const item of org.localStorage || []) {
			if (/token|jwt|auth/i.test(item.name) && item.value && item.value.length > 20) {
				headers["Authorization"] = item.value.startsWith("Bearer ") ? item.value : `Bearer ${item.value}`;
				break;
			}
		}
	}

	const res = await fetch("https://moment-ia.shop/api/photographer/sales?page=1&limit=20", { headers });
	if (res.status === 401 || res.status === 403) {
		await db.kvSet("session_status:momentia", "expired");
		const msg = `Sesión de Momentia expirada (HTTP ${res.status}). Reconectá tu cuenta.`;
		await logSync(db, "momentia", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "momentia", status: "auth_required", message: msg };
	}
	if (!res.ok) {
		const msg = `Error HTTP ${res.status} al consultar Momentia.`;
		await logSync(db, "momentia", "error", 0, msg, Date.now() - t0);
		return { platform: "momentia", status: "error", message: msg };
	}

	const data = (await res.json()) as { orders?: Array<Record<string, unknown>> };
	const orders = data.orders || [];
	const normalized: NormalizedSale[] = orders
		.filter((o) => o.order_id)
		.map((o) => ({
			external_id: String(o.order_id),
			event_external_id: String(o.event_id || o.event_name || "momentia"),
			event_name: String(o.event_name || "Momentia Evento").trim(),
			event_date: null,
			sold_at: toArgentinaIso(String(o.completed_at || "")),
			amount: Number(o.my_earnings ?? o.my_revenue ?? o.order_total_amount ?? 0),
			items_count: Math.max(Number(o.my_photos ?? o.order_total_photos ?? 1), 1),
			raw: o,
		}));

	const newCount = await upsertSalesBatch(db, "momentia", normalized);
	await db.kvSet("session_status:momentia", "valid");
	const msg = `Sincronizadas ${normalized.length} ventas (${newCount} nuevas).`;
	await logSync(db, "momentia", "success", newCount, msg, Date.now() - t0);
	return { platform: "momentia", status: "success", total_fetched: normalized.length, new_sales: newCount };
}

async function syncLumepic(db: TursoClient): Promise<Record<string, unknown>> {
	const t0 = Date.now();
	const rawState = await db.kvGet("session:lumepic");
	if (!rawState) {
		return { platform: "lumepic", status: "auth_required", message: "Sin sesión guardada para Lumepic." };
	}
	const state = JSON.parse(rawState) as StorageState;
	const cookieHeader = buildCookieHeader(state, "lumepic");
	const csrf = (state.cookies || []).find((c) => c.name === "lumepic-csrf-token")?.value || "";
	const hasToken = (state.cookies || []).some((c) => c.name === "lumepic-token" && c.value);
	if (!hasToken) {
		await db.kvSet("session_status:lumepic", "expired");
		const msg = "Sesión de Lumepic expirada (falta lumepic-token). Reconectá tu cuenta.";
		await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "lumepic", status: "auth_required", message: msg };
	}

	const headers: Record<string, string> = {
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		Cookie: cookieHeader,
		...(csrf ? { "x-csrf-token": csrf } : {}),
	};

	// Check auth / sales page
	const pageRes = await fetch("https://photographer.lumepic.com/es/sales", {
		headers,
		redirect: "manual",
	});
	if (pageRes.status === 401 || pageRes.status === 403 || (pageRes.status >= 300 && pageRes.status < 400)) {
		const loc = pageRes.headers.get("location") || "";
		if (pageRes.status === 401 || pageRes.status === 403 || /login|signin|ingresar|auth/i.test(loc)) {
			await db.kvSet("session_status:lumepic", "expired");
			const msg = `Sesión de Lumepic expirada (HTTP ${pageRes.status}). Reconectá tu cuenta.`;
			await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
			return { platform: "lumepic", status: "auth_required", message: msg };
		}
	}

	const html = await pageRes.text();
	if (/type=["']password["']/i.test(html)) {
		await db.kvSet("session_status:lumepic", "expired");
		const msg = "Sesión de Lumepic expirada (mostró pantalla de login). Reconectá tu cuenta.";
		await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "lumepic", status: "auth_required", message: msg };
	}

	// Extract sale UUIDs embedded in the page / RSC payload and fetch /api/sales/<uuid>
	const uuids = Array.from(new Set(html.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || []));
	const normalized: NormalizedSale[] = [];
	for (const id of uuids.slice(0, 30)) {
		const sr = await fetch(`https://photographer.lumepic.com/api/sales/${id}`, {
			headers: { ...headers, Accept: "application/json" },
		});
		if (sr.status === 401 || sr.status === 403) {
			await db.kvSet("session_status:lumepic", "expired");
			const msg = `Sesión de Lumepic expirada (HTTP ${sr.status} en /api/sales). Reconectá tu cuenta.`;
			await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
			return { platform: "lumepic", status: "auth_required", message: msg };
		}
		if (!sr.ok) continue;
		const item = (await sr.json()) as Record<string, unknown>;
		if (!item.id || !item.createdAt) continue;

		const lineItems = Array.isArray(item.lineItems) ? (item.lineItems as Array<Record<string, unknown>>) : [];
		const myLineIds = new Set<string>();
		let myGross = 0;
		let itemsCount = 0;
		let eventName = "Lumepic Venta";
		let eventExt = "lumepic_general";
		let eventDate: string | null = null;

		for (const li of lineItems) {
			if (li.id) myLineIds.add(String(li.id));
			myGross += Number(li.totalPrice ?? li.subtotalPrice ?? 0);
			const meta = (li.metadata as Record<string, unknown>) || {};
			itemsCount += Math.max(Number(meta.quantityInPackage ?? li.quantity ?? 1), 1);
			const album = (li.album as Record<string, unknown>) || {};
			if (album.description || album.name || album.title) {
				eventName = String(album.description || album.name || album.title).trim();
				eventExt = String(album.id || eventName);
				if (album.takenDate) eventDate = toArgentinaIso(String(album.takenDate)).slice(0, 10);
			}
		}
		if (myGross <= 0) myGross = Number(item.totalPrice ?? item.value ?? 0);

		let feesArs = 0;
		for (const pay of (item.payments as Array<Record<string, unknown>>) || []) {
			const rate = Number(pay.officialExchangeRate || 0);
			for (const fee of (pay.fees as Array<Record<string, unknown>>) || []) {
				const feeLi = fee.lineItemId ? String(fee.lineItemId) : "";
				if (myLineIds.size > 0 && feeLi && !myLineIds.has(feeLi)) continue;
				const fAmt = Number(fee.amount || 0);
				const fCur = String(fee.currency || "").toLowerCase();
				if (fCur === "usd" && rate > 0) feesArs += fAmt / rate;
				else if (fCur === "ars") feesArs += fAmt;
			}
		}

		normalized.push({
			external_id: String(item.id),
			event_external_id: eventExt,
			event_name: eventName,
			event_date: eventDate,
			sold_at: toArgentinaIso(String(item.createdAt)),
			amount: Math.round(Math.max(myGross - feesArs, 0) * 100) / 100,
			items_count: Math.max(itemsCount, 1),
			raw: item,
		});
	}

	const newCount = normalized.length > 0 ? await upsertSalesBatch(db, "lumepic", normalized) : 0;
	await db.kvSet("session_status:lumepic", "valid");
	const msg = `Sincronizadas ${normalized.length} ventas (${newCount} nuevas).`;
	await logSync(db, "lumepic", "success", newCount, msg, Date.now() - t0);
	return { platform: "lumepic", status: "success", total_fetched: normalized.length, new_sales: newCount };
}

export async function syncAllPlatforms(db: TursoClient, target?: string | null): Promise<Array<Record<string, unknown>>> {
	const results: Array<Record<string, unknown>> = [];
	if (!target || target === "lumepic") {
		try {
			results.push(await syncLumepic(db));
		} catch (err) {
			results.push({ platform: "lumepic", status: "error", message: String(err) });
		}
	}
	if (!target || target === "momentia") {
		try {
			results.push(await syncMomentia(db));
		} catch (err) {
			results.push({ platform: "momentia", status: "error", message: String(err) });
		}
	}

	// Update adaptive next_sync_at (10m if recent real sale in last 3h, else 120m)
	const anyNew = results.some((r) => Number(r.new_sales || 0) > 0);
	const cutoff = toArgentinaIso(new Date(Date.now() - 3 * 3600 * 1000).toISOString());
	const recent = await db.query<{ c: number }>(
		"SELECT COUNT(*) AS c FROM sales WHERE is_demo = 0 AND sold_at >= ?",
		[cutoff],
	);
	const isActive = anyNew || (recent[0]?.c ?? 0) > 0;
	const delayMin = isActive ? 10 : 120;
	const nextSync = toArgentinaIso(new Date(Date.now() + delayMin * 60_000).toISOString());
	await db.kvSet("scheduler_state", JSON.stringify({ mode: isActive ? "active" : "idle", interval_minutes: delayMin, next_sync_at: nextSync }));

	return results;
}

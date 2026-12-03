import { D1Client } from "./db.ts";

interface StorageState {
	cookies?: Array<{ name: string; value: string; domain?: string }>;
	origins?: Array<{ origin?: string; localStorage?: Array<{ name: string; value: string }> }>;
	token?: string;
}

interface SavedCreds {
	email: string;
	password: string;
}

function buildCookieHeader(state: StorageState, domainFilter: string): string {
	return (state.cookies || [])
		.filter((c) => !c.domain || c.domain.includes(domainFilter))
		.map((c) => `${c.name}=${c.value}`)
		.join("; ");
}

function extractSetCookies(res: Response, domain: string): Array<{ name: string; value: string; domain: string }> {
	const out: Array<{ name: string; value: string; domain: string }> = [];
	const h = res.headers as unknown as { getSetCookie?: () => string[]; get(n: string): string | null };
	const rawList = typeof h.getSetCookie === "function"
		? h.getSetCookie()
		: (h.get("set-cookie") ? [h.get("set-cookie")!] : []);
	for (const raw of rawList) {
		const first = raw.split(";")[0]?.trim();
		if (!first || !first.includes("=")) continue;
		const eq = first.indexOf("=");
		out.push({
			name: first.slice(0, eq).trim(),
			value: first.slice(eq + 1).trim(),
			domain,
		});
	}
	return out;
}

function toArgentinaIso(isoStr: string | null | undefined): string {
	const d = isoStr ? new Date(isoStr) : new Date();
	const ms = Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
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

export async function autoPairEvents(db: D1Client): Promise<void> {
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

	const updateStmts = clusters.map((cl) => {
		const ph = cl.ids.map(() => "?").join(",");
		return {
			sql: `UPDATE events SET canonical_name = ? WHERE id IN (${ph})`,
			params: [cl.canonicalName, ...cl.ids],
		};
	});
	if (updateStmts.length > 0) {
		await db.rawBatch(updateStmts);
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
	db: D1Client,
	platform: string,
	items: NormalizedSale[],
): Promise<number> {
	if (items.length === 0) return 0;

	const existingRows = await db.query<{ external_id: string }>(
		"SELECT external_id FROM sales WHERE platform = ? AND is_demo = 0",
		[platform],
	);
	const existingIds = new Set(existingRows.map((r) => r.external_id));
	const newItems = items.filter((it) => !existingIds.has(it.external_id));
	if (newItems.length === 0) return 0;

	// 1. Batch upsert unique events
	const uniqueEvents = new Map<string, { extId: string; name: string; date: string | null }>();
	for (const it of newItems) {
		if (!uniqueEvents.has(it.event_external_id)) {
			uniqueEvents.set(it.event_external_id, {
				extId: it.event_external_id,
				name: it.event_name,
				date: it.event_date,
			});
		}
	}
	await db.rawBatch(
		Array.from(uniqueEvents.values()).map((ev) => ({
			sql: `INSERT INTO events (platform, external_id, name, event_date, is_demo)
				  VALUES (?, ?, ?, ?, 0)
				  ON CONFLICT(platform, external_id) DO UPDATE SET
				    name = excluded.name,
				    event_date = COALESCE(excluded.event_date, events.event_date)`,
			params: [platform, ev.extId, ev.name, ev.date],
		})),
	);

	// 2. Fetch event ID map in 1 query
	const evRows = await db.query<{ id: number; external_id: string }>(
		"SELECT id, external_id FROM events WHERE platform = ? AND is_demo = 0",
		[platform],
	);
	const evIdMap = new Map(evRows.map((r) => [r.external_id, r.id]));

	// 3. Batch insert all new sales
	await db.rawBatch(
		newItems.map((it) => ({
			sql: `INSERT INTO sales (platform, external_id, event_id, event_name, sold_at, amount, items_count, status, is_demo, raw_json)
				  VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', 0, ?)
				  ON CONFLICT(platform, external_id) DO NOTHING`,
			params: [
				platform,
				it.external_id,
				evIdMap.get(it.event_external_id) ?? null,
				it.event_name,
				it.sold_at,
				it.amount,
				it.items_count,
				JSON.stringify(it.raw),
			],
		})),
	);

	await autoPairEvents(db);
	return newItems.length;
}

async function logSync(
	db: D1Client,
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

export async function loginMomentia(
	db: D1Client,
	email: string,
	password: string,
	saveCreds = true,
): Promise<{ ok: boolean; message: string }> {
	const res = await fetch("https://moment-ia.shop/api/auth/login", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		},
		body: JSON.stringify({ email: email.trim(), password }),
	});
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		const detail = String(body.detail || body.message || `HTTP ${res.status}`);
		return { ok: false, message: `Error al iniciar sesión en Momentia: ${detail}` };
	}
	const token = String(body.access_token || body.token || body.jwt || "");
	const cookies = extractSetCookies(res, "moment-ia.shop");
	const state: StorageState = { cookies, token: token || undefined };
	await db.kvSet("session:momentia", JSON.stringify(state));
	await db.kvSet("session_status:momentia", "valid");
	if (saveCreds) {
		await db.kvSet("creds:momentia", JSON.stringify({ email: email.trim(), password }));
	}
	return { ok: true, message: "Momentia conectado correctamente." };
}

export async function loginLumepic(
	db: D1Client,
	email: string,
	password: string,
	saveCreds = true,
): Promise<{ ok: boolean; message: string }> {
	const res = await fetch("https://photographer.lumepic.com/api/auth/login", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		},
		body: JSON.stringify({ email: email.trim(), password }),
	});
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		const errObj = body.error as Record<string, unknown> | string | undefined;
		const detail =
			(typeof errObj === "object" && errObj ? String(errObj.code || errObj.message || "") : "") ||
			String(body.message || `HTTP ${res.status}`);
		return { ok: false, message: `Error al iniciar sesión en Lumepic: ${detail}` };
	}
	const token = String(body.accessToken || body.access_token || body.token || "");
	const cookies = extractSetCookies(res, "photographer.lumepic.com");
	if (token && !cookies.some((c) => c.name === "lumepic-token")) {
		cookies.push({ name: "lumepic-token", value: token, domain: "photographer.lumepic.com" });
	}
	const state: StorageState = { cookies, token: token || undefined };
	await db.kvSet("session:lumepic", JSON.stringify(state));
	await db.kvSet("session_status:lumepic", "valid");
	if (saveCreds) {
		await db.kvSet("creds:lumepic", JSON.stringify({ email: email.trim(), password }));
	}
	return { ok: true, message: "Lumepic conectado correctamente." };
}

async function syncMomentia(db: D1Client, allowRelogin = true): Promise<Record<string, unknown>> {
	const t0 = Date.now();
	let rawState = await db.kvGet("session:momentia");
	if (!rawState) {
		const credsRaw = await db.kvGet("creds:momentia");
		if (credsRaw && allowRelogin) {
			const creds = JSON.parse(credsRaw) as SavedCreds;
			const relog = await loginMomentia(db, creds.email, creds.password, false);
			if (relog.ok) rawState = await db.kvGet("session:momentia");
		}
	}
	if (!rawState) {
		return { platform: "momentia", status: "auth_required", message: "Sin cuenta conectada en Momentia." };
	}

	const state = JSON.parse(rawState) as StorageState;
	const cookieHeader = buildCookieHeader(state, "moment");
	const headers: Record<string, string> = {
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		Accept: "application/json",
		...(cookieHeader ? { Cookie: cookieHeader } : {}),
	};
	if (state.token) {
		headers["Authorization"] = state.token.startsWith("Bearer ") ? state.token : `Bearer ${state.token}`;
	} else {
		for (const org of state.origins || []) {
			for (const item of org.localStorage || []) {
				if (/token|jwt|auth/i.test(item.name) && item.value && item.value.length > 20) {
					headers["Authorization"] = item.value.startsWith("Bearer ") ? item.value : `Bearer ${item.value}`;
					break;
				}
			}
		}
	}

	const res = await fetch("https://moment-ia.shop/api/photographer/sales?page=1&limit=20", { headers });
	if (res.status === 401 || res.status === 403) {
		if (allowRelogin) {
			const credsRaw = await db.kvGet("creds:momentia");
			if (credsRaw) {
				const creds = JSON.parse(credsRaw) as SavedCreds;
				const relog = await loginMomentia(db, creds.email, creds.password, false);
				if (relog.ok) return syncMomentia(db, false);
			}
		}
		await db.kvSet("session_status:momentia", "expired");
		const msg = `Sesión de Momentia expirada (HTTP ${res.status}). Reconectá tu cuenta en Cuentas y Config.`;
		await logSync(db, "momentia", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "momentia", status: "auth_required", message: msg };
	}
	if (!res.ok) {
		const msg = `Error HTTP ${res.status} al consultar Momentia.`;
		await logSync(db, "momentia", "error", 0, msg, Date.now() - t0);
		return { platform: "momentia", status: "error", message: msg };
	}

	const firstData = (await res.json()) as {
		orders?: Array<Record<string, unknown>>;
		total?: number;
		has_more?: boolean;
	};
	const allOrders = [...(firstData.orders || [])];

	// Incremental or backfill pagination
	const localRows = await db.query<{ external_id: string }>(
		"SELECT external_id FROM sales WHERE platform = 'momentia' AND is_demo = 0",
	);
	const existingIds = new Set(localRows.map((r) => r.external_id));
	const totalRemote = Number(firstData.total || 0);
	const isBackfill = existingIds.size < totalRemote;
	let hasMore = Boolean(firstData.has_more);
	const firstIds = allOrders.map((o) => String(o.order_id || ""));
	const allKnownFirst = firstIds.length > 0 && firstIds.every((id) => existingIds.has(id));

	if (hasMore && (isBackfill || !allKnownFirst)) {
		const maxPages = isBackfill ? 35 : 5;
		for (let pageNum = 2; pageNum <= maxPages; pageNum++) {
			const pr = await fetch(`https://moment-ia.shop/api/photographer/sales?page=${pageNum}&limit=20`, { headers });
			if (!pr.ok) break;
			const pData = (await pr.json()) as { orders?: Array<Record<string, unknown>>; has_more?: boolean };
			const pOrders = pData.orders || [];
			if (pOrders.length === 0) break;
			allOrders.push(...pOrders);
			hasMore = Boolean(pData.has_more);
			if (!hasMore) break;
			const pIds = pOrders.map((o) => String(o.order_id || ""));
			if (!isBackfill && pIds.every((id) => existingIds.has(id))) break;
		}
	}

	const normalized: NormalizedSale[] = allOrders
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

async function syncLumepic(db: D1Client, allowRelogin = true): Promise<Record<string, unknown>> {
	const t0 = Date.now();
	let rawState = await db.kvGet("session:lumepic");
	if (!rawState) {
		const credsRaw = await db.kvGet("creds:lumepic");
		if (credsRaw && allowRelogin) {
			const creds = JSON.parse(credsRaw) as SavedCreds;
			const relog = await loginLumepic(db, creds.email, creds.password, false);
			if (relog.ok) rawState = await db.kvGet("session:lumepic");
		}
	}
	if (!rawState) {
		return { platform: "lumepic", status: "auth_required", message: "Sin cuenta conectada en Lumepic." };
	}

	const state = JSON.parse(rawState) as StorageState;
	const cookieHeader = buildCookieHeader(state, "lumepic");
	const csrf = (state.cookies || []).find((c) => c.name === "lumepic-csrf-token")?.value || "";
	const hasToken = Boolean(state.token) || (state.cookies || []).some((c) => c.name === "lumepic-token" && c.value);
	if (!hasToken) {
		if (allowRelogin) {
			const credsRaw = await db.kvGet("creds:lumepic");
			if (credsRaw) {
				const creds = JSON.parse(credsRaw) as SavedCreds;
				const relog = await loginLumepic(db, creds.email, creds.password, false);
				if (relog.ok) return syncLumepic(db, false);
			}
		}
		await db.kvSet("session_status:lumepic", "expired");
		const msg = "Sesión de Lumepic expirada. Reconectá tu cuenta en Cuentas y Config.";
		await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "lumepic", status: "auth_required", message: msg };
	}

	const headers: Record<string, string> = {
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		Accept: "application/json",
		...(cookieHeader ? { Cookie: cookieHeader } : {}),
		...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
		...(csrf ? { "x-csrf-token": csrf } : {}),
	};

	const listRes = await fetch("https://photographer.lumepic.com/api/sales?pagination[limit]=50&pagination[skip]=0", { headers });
	if (listRes.status === 401 || listRes.status === 403) {
		if (allowRelogin) {
			const credsRaw = await db.kvGet("creds:lumepic");
			if (credsRaw) {
				const creds = JSON.parse(credsRaw) as SavedCreds;
				const relog = await loginLumepic(db, creds.email, creds.password, false);
				if (relog.ok) return syncLumepic(db, false);
			}
		}
		await db.kvSet("session_status:lumepic", "expired");
		const msg = `Sesión de Lumepic expirada (HTTP ${listRes.status}). Reconectá tu cuenta.`;
		await logSync(db, "lumepic", "auth_required", 0, msg, Date.now() - t0);
		return { platform: "lumepic", status: "auth_required", message: msg };
	}
	if (!listRes.ok) {
		const msg = `Error HTTP ${listRes.status} al consultar Lumepic.`;
		await logSync(db, "lumepic", "error", 0, msg, Date.now() - t0);
		return { platform: "lumepic", status: "error", message: msg };
	}

	const APPROVED_STATUSES = new Set(["approved", "completed", "paid"]);
	const firstData = (await listRes.json()) as { items?: Array<Record<string, unknown>>; count?: number };
	const allSummaries = [...(firstData.items || [])];
	const totalRemote = Number(firstData.count || allSummaries.length);

	const existingRows = await db.query<{ external_id: string }>(
		"SELECT external_id FROM sales WHERE platform = 'lumepic' AND is_demo = 0",
	);
	const existingIds = new Set(existingRows.map((r) => r.external_id));
	const backfillDone = Boolean(await db.kvGet("lumepic_backfill_done"));

	// Paginate older Lumepic pages only when initial backfill is not yet complete
	if (!backfillDone && allSummaries.length < totalRemote) {
		for (let skip = 50; skip < Math.min(totalRemote, 300); skip += 50) {
			const pr = await fetch(`https://photographer.lumepic.com/api/sales?pagination[limit]=50&pagination[skip]=${skip}`, { headers });
			if (!pr.ok) break;
			const pData = (await pr.json()) as { items?: Array<Record<string, unknown>> };
			if (!pData.items || pData.items.length === 0) break;
			allSummaries.push(...pData.items);
		}
	}

	const approvedSummaries = allSummaries.filter(
		(s) => s.id && APPROVED_STATUSES.has(String(s.status || "").toLowerCase()),
	);
	const newSummaries = approvedSummaries.filter((s) => !existingIds.has(String(s.id)));
	const normalized: NormalizedSale[] = [];

	// Fetch details (/api/sales/<id>) in parallel batches of 8 ONLY for genuinely new approved sales
	const toFetch = newSummaries.slice(0, 35);
	for (let i = 0; i < toFetch.length; i += 8) {
		const chunk = toFetch.slice(i, i + 8);
		const details = await Promise.all(
			chunk.map(async (summary) => {
				try {
					const sr = await fetch(`https://photographer.lumepic.com/api/sales/${summary.id}`, { headers });
					if (!sr.ok) return { summary, detail: null };
					return { summary, detail: (await sr.json()) as Record<string, unknown> };
				} catch {
					return { summary, detail: null };
				}
			}),
		);

		for (const { summary, detail } of details) {
			if (detail?.status && !APPROVED_STATUSES.has(String(detail.status).toLowerCase())) {
				continue;
			}
			const item = detail || summary;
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

			// Prefer official net totalEarnings / sellerRevenue from list summary, fallback to gross - fees
			let netAmount = Number(summary.totalEarnings ?? summary.sellerRevenue ?? 0);
			if (netAmount <= 0) {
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
				netAmount = Math.max(myGross - feesArs, 0);
			}

			normalized.push({
				external_id: String(summary.id),
				event_external_id: eventExt,
				event_name: eventName,
				event_date: eventDate,
				sold_at: toArgentinaIso(String(summary.createdAt || item.createdAt || "")),
				amount: Math.round(netAmount * 100) / 100,
				items_count: Math.max(itemsCount, 1),
				raw: item,
			});
		}
	}

	const newCount = normalized.length > 0 ? await upsertSalesBatch(db, "lumepic", normalized) : 0;
	if (!backfillDone && newSummaries.length <= 35) {
		await db.kvSet("lumepic_backfill_done", "1");
	}
	await db.kvSet("session_status:lumepic", "valid");
	const msg = `Revisadas ${approvedSummaries.length} ventas aprobadas (${newCount} nuevas).`;
	await logSync(db, "lumepic", "success", newCount, msg, Date.now() - t0);
	return { platform: "lumepic", status: "success", total_fetched: approvedSummaries.length, total_remote: totalRemote, new_sales: newCount };
}

export async function syncAllPlatforms(db: D1Client, target?: string | null): Promise<Array<Record<string, unknown>>> {
	const tasks: Array<Promise<Record<string, unknown>>> = [];
	if (!target || target === "lumepic") {
		tasks.push(syncLumepic(db).catch((err) => ({ platform: "lumepic", status: "error", message: String(err) })));
	}
	if (!target || target === "momentia") {
		tasks.push(syncMomentia(db).catch((err) => ({ platform: "momentia", status: "error", message: String(err) })));
	}
	const results = await Promise.all(tasks);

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

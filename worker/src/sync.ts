import { D1Client } from "./db.ts";
import { sendWebPushToAll } from "./webpush.ts";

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
	buyer_name?: string | null;
	raw: unknown;
}

async function upsertSalesBatch(
	db: D1Client,
	platform: string,
	items: NormalizedSale[],
): Promise<{ newCount: number; newItems: NormalizedSale[] }> {
	if (items.length === 0) return { newCount: 0, newItems: [] };

	const existingRows = await db.query<{ external_id: string }>(
		"SELECT external_id FROM sales WHERE platform = ? AND is_demo = 0",
		[platform],
	);
	const existingIds = new Set(existingRows.map((r) => r.external_id));
	const existingBaseIds = new Set(existingRows.map((r) => r.external_id.split("::")[0]));
	const newItems = items.filter(
		(it) => !existingIds.has(it.external_id) && !existingBaseIds.has(it.external_id.split("::")[0]),
	);
	if (newItems.length === 0) return { newCount: 0, newItems: [] };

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
			sql: `INSERT INTO sales (platform, external_id, event_id, event_name, sold_at, amount, items_count, buyer_name, status, is_demo, raw_json)
				  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', 0, ?)
				  ON CONFLICT(platform, external_id) DO NOTHING`,
			params: [
				platform,
				it.external_id,
				evIdMap.get(it.event_external_id) ?? null,
				it.event_name,
				it.sold_at,
				it.amount,
				it.items_count,
				it.buyer_name ?? null,
				JSON.stringify(it.raw),
			],
		})),
	);

	await autoPairEvents(db);
	return { newCount: newItems.length, newItems };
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

	// Incremental or backfill pagination (strip ::event_id suffix when counting unique checkouts)
	const localRows = await db.query<{ external_id: string }>(
		"SELECT external_id FROM sales WHERE platform = 'momentia' AND is_demo = 0",
	);
	const existingOrderIds = new Set(localRows.map((r) => r.external_id.split("::")[0]));
	const totalRemote = Number(firstData.total || 0);
	const backfillDone = Boolean(await db.kvGet("momentia_backfill_done")) || existingOrderIds.size >= 50;
	const isBackfill = !backfillDone && existingOrderIds.size < totalRemote;
	const missingCount = Math.max(0, totalRemote - existingOrderIds.size);
	let hasMore = Boolean(firstData.has_more);
	const firstIds = allOrders.map((o) => String(o.order_id || "")).filter(Boolean);
	let foundNewCount = firstIds.filter((id) => !existingOrderIds.has(id)).length;
	const allKnownFirst = firstIds.length > 0 && foundNewCount === 0;

	// Only paginate beyond page 1 for true initial backfill, or incremental runs where page 1 didn't capture all new orders
	const needMoreIncremental = !allKnownFirst && (foundNewCount < missingCount || foundNewCount >= firstIds.length);
	if (hasMore && (isBackfill || needMoreIncremental)) {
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
			const pIds = pOrders.map((o) => String(o.order_id || "")).filter(Boolean);
			const pNewCount = pIds.filter((id) => !existingOrderIds.has(id)).length;
			foundNewCount += pNewCount;
			if (!isBackfill && (pNewCount === 0 || (missingCount > 0 && foundNewCount >= missingCount))) break;
		}
	}

	// Only normalize & fetch details for genuinely new orders (splitting multi-event checkouts via /sales/<order_id>)
	const newOrders = allOrders.filter((o) => o.order_id && !existingOrderIds.has(String(o.order_id)));
	const multiPhotoNewOrders = newOrders.filter(
		(o) => Math.max(Number(o.my_photos ?? o.order_total_photos ?? 1), 1) > 1,
	);
	const detailByOrderId = new Map<string, Record<string, unknown>>();
	const toFetchDetails = multiPhotoNewOrders.slice(0, 25);
	for (let i = 0; i < toFetchDetails.length; i += 8) {
		const chunk = toFetchDetails.slice(i, i + 8);
		const fetched = await Promise.all(
			chunk.map(async (o) => {
				const oid = String(o.order_id);
				try {
					const dr = await fetch(`https://moment-ia.shop/api/photographer/sales/${oid}`, { headers });
					if (!dr.ok) return { oid, detail: null };
					return { oid, detail: (await dr.json()) as Record<string, unknown> };
				} catch {
					return { oid, detail: null };
				}
			}),
		);
		for (const { oid, detail } of fetched) {
			if (detail) detailByOrderId.set(oid, detail);
		}
	}

	const normalized: NormalizedSale[] = [];
	for (const o of newOrders) {
		const orderId = String(o.order_id);
		const detail = detailByOrderId.get(orderId);
		const buyerEmail = detail?.buyer_email_masked ? String(detail.buyer_email_masked) : null;
		const orderEarnings = Number(detail?.my_earnings ?? o.my_earnings ?? o.my_revenue ?? o.order_total_amount ?? 0);
		const soldAt = toArgentinaIso(String(o.completed_at || detail?.completed_at || ""));

		const eventDateMap = new Map<string, string | null>();
		if (Array.isArray(detail?.events)) {
			for (const ev of detail.events as Array<Record<string, unknown>>) {
				const eid = String(ev.id || ev.name || "");
				if (eid && ev.event_date) {
					eventDateMap.set(eid, String(ev.event_date).slice(0, 10));
				}
			}
		}

		const photos = Array.isArray(detail?.photos) ? (detail.photos as Array<Record<string, unknown>>) : [];
		if (photos.length > 1) {
			const groups = new Map<string, { eventExt: string; eventName: string; count: number; earnings: number }>();
			for (const p of photos) {
				const eventName = String(p.event_name || o.event_name || "Momentia Evento").trim();
				const eventExt = String(p.event_id || eventName || "momentia");
				const existing = groups.get(eventExt);
				const pEarnings = Number(p.earnings ?? 0);
				if (existing) {
					existing.count += 1;
					existing.earnings += pEarnings;
				} else {
					groups.set(eventExt, { eventExt, eventName, count: 1, earnings: pEarnings });
				}
			}

			if (groups.size > 1) {
				const groupList = Array.from(groups.values());
				const rawSum = groupList.reduce((acc, g) => acc + g.earnings, 0);
				const totalCount = groupList.reduce((acc, g) => acc + g.count, 0) || 1;
				const targetTotal = Math.round(orderEarnings * 100) / 100;
				let assigned = 0;

				groupList.forEach((g, idx) => {
					let amt: number;
					if (idx === groupList.length - 1) {
						amt = Math.round((targetTotal - assigned) * 100) / 100;
					} else if (rawSum > 0) {
						amt = Math.round(((g.earnings / rawSum) * targetTotal) * 100) / 100;
					} else {
						amt = Math.round(((g.count / totalCount) * targetTotal) * 100) / 100;
					}
					assigned += amt;

					normalized.push({
						external_id: `${orderId}::${g.eventExt}`,
						event_external_id: g.eventExt,
						event_name: g.eventName,
						event_date: eventDateMap.get(g.eventExt) ?? null,
						sold_at: soldAt,
						amount: Math.max(amt, 0),
						items_count: Math.max(g.count, 1),
						buyer_name: buyerEmail,
						raw: {
							...o,
							detail_split: {
								event_id: g.eventExt,
								event_name: g.eventName,
								photos_count: g.count,
								earnings: Math.max(amt, 0),
								events_count: groupList.length,
							},
						},
					});
				});
				continue;
			}
		}

		const fallbackExt = String(o.event_id || o.event_name || "momentia");
		normalized.push({
			external_id: orderId,
			event_external_id: fallbackExt,
			event_name: String(o.event_name || "Momentia Evento").trim(),
			event_date: eventDateMap.get(fallbackExt) ?? null,
			sold_at: soldAt,
			amount: orderEarnings,
			items_count: Math.max(Number(o.my_photos ?? o.order_total_photos ?? 1), 1),
			buyer_name: buyerEmail,
			raw: o,
		});
	}

	const { newCount, newItems } = await upsertSalesBatch(db, "momentia", normalized);
	if (!backfillDone) {
		await db.kvSet("momentia_backfill_done", "1");
	}
	await db.kvSet("session_status:momentia", "valid");
	const msg = `Sincronizadas ${allOrders.length} ventas (${newCount} nuevas).`;
	await logSync(db, "momentia", "success", newCount, msg, Date.now() - t0);
	return { platform: "momentia", status: "success", total_fetched: normalized.length, new_sales: newCount, new_items: newItems };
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
	const existingOrderIds = new Set(existingRows.map((r) => r.external_id.split("::")[0]));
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
	const newSummaries = approvedSummaries.filter((s) => !existingOrderIds.has(String(s.id)));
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
			const albumGroups = new Map<string, { eventExt: string; eventName: string; eventDate: string | null; gross: number; itemsCount: number }>();

			for (const li of lineItems) {
				if (li.id) myLineIds.add(String(li.id));
				const liGross = Number(li.totalPrice ?? li.subtotalPrice ?? 0);
				myGross += liGross;
				const meta = (li.metadata as Record<string, unknown>) || {};
				const liCount = Math.max(Number(meta.quantityInPackage ?? li.quantity ?? 1), 1);
				itemsCount += liCount;

				const album = (li.album as Record<string, unknown>) || {};
				const evName = (album.description || album.name || album.title)
					? String(album.description || album.name || album.title).trim()
					: "Lumepic Venta";
				const evExt = (album.id || evName) ? String(album.id || evName) : "lumepic_general";
				const evDate = album.takenDate ? toArgentinaIso(String(album.takenDate)).slice(0, 10) : null;

				const grp = albumGroups.get(evExt);
				if (grp) {
					grp.gross += liGross;
					grp.itemsCount += liCount;
					if (!grp.eventDate && evDate) grp.eventDate = evDate;
				} else {
					albumGroups.set(evExt, { eventExt: evExt, eventName: evName, eventDate: evDate, gross: liGross, itemsCount: liCount });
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

			const soldAt = toArgentinaIso(String(summary.createdAt || item.createdAt || ""));
			const roundedNet = Math.round(netAmount * 100) / 100;
			const groupList = Array.from(albumGroups.values());

			if (groupList.length > 1) {
				const totalGross = groupList.reduce((acc, g) => acc + g.gross, 0);
				const totalCount = groupList.reduce((acc, g) => acc + g.itemsCount, 0) || 1;
				let assigned = 0;

				groupList.forEach((g, idx) => {
					let amt: number;
					if (idx === groupList.length - 1) {
						amt = Math.round((roundedNet - assigned) * 100) / 100;
					} else if (totalGross > 0) {
						amt = Math.round(((g.gross / totalGross) * roundedNet) * 100) / 100;
					} else {
						amt = Math.round(((g.itemsCount / totalCount) * roundedNet) * 100) / 100;
					}
					assigned += amt;

					normalized.push({
						external_id: `${summary.id}::${g.eventExt}`,
						event_external_id: g.eventExt,
						event_name: g.eventName,
						event_date: g.eventDate,
						sold_at: soldAt,
						amount: Math.max(amt, 0),
						items_count: Math.max(g.itemsCount, 1),
						raw: {
							...item,
							detail_split: {
								event_id: g.eventExt,
								event_name: g.eventName,
								photos_count: g.itemsCount,
								earnings: Math.max(amt, 0),
								events_count: groupList.length,
							},
						},
					});
				});
			} else {
				const single = groupList[0];
				normalized.push({
					external_id: String(summary.id),
					event_external_id: single?.eventExt || "lumepic_general",
					event_name: single?.eventName || "Lumepic Venta",
					event_date: single?.eventDate || null,
					sold_at: soldAt,
					amount: roundedNet,
					items_count: Math.max(itemsCount, 1),
					raw: item,
				});
			}
		}
	}

	const { newCount, newItems } = normalized.length > 0
		? await upsertSalesBatch(db, "lumepic", normalized)
		: { newCount: 0, newItems: [] as NormalizedSale[] };
	if (!backfillDone && newSummaries.length <= 35) {
		await db.kvSet("lumepic_backfill_done", "1");
	}
	await db.kvSet("session_status:lumepic", "valid");
	const msg = `Revisadas ${approvedSummaries.length} ventas aprobadas (${newCount} nuevas).`;
	await logSync(db, "lumepic", "success", newCount, msg, Date.now() - t0);
	return { platform: "lumepic", status: "success", total_fetched: approvedSummaries.length, total_remote: totalRemote, new_sales: newCount, new_items: newItems };
}

interface NotifConfig {
	ntfy_topic?: string;
	telegram_bot_token?: string;
	telegram_chat_id?: string;
	currency?: string;
	active_sync_interval_minutes?: number;
	idle_sync_interval_minutes?: number;
}

async function dispatchPush(
	db: D1Client,
	cfg: NotifConfig,
	title: string,
	body: string,
	tag?: string,
): Promise<string[]> {
	const sent: string[] = [];

	// 1. Native PWA Web Push (primary)
	try {
		const wp = await sendWebPushToAll(db, { title, body, url: "/", tag });
		if (wp.delivered > 0) sent.push(`pwa (${wp.delivered} disp.)`);
	} catch {
		// Ignore Web Push failure so sync is never disrupted
	}

	// 2. Optional external channels (ntfy.sh / Telegram)
	const topic = (cfg.ntfy_topic || "").trim();
	if (topic) {
		try {
			const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
				method: "POST",
				headers: { Title: title, Tags: "camera,moneybag" },
				body,
			});
			if (res.ok) sent.push("ntfy");
		} catch {
			// Ignore notification failure so sync is never disrupted
		}
	}

	const tgToken = (cfg.telegram_bot_token || "").trim();
	const tgChat = (cfg.telegram_chat_id || "").trim();
	if (tgToken && tgChat) {
		try {
			const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendMessage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chat_id: tgChat, text: `${title}\n${body}` }),
			});
			if (res.ok) sent.push("telegram");
		} catch {
			// Ignore notification failure
		}
	}
	return sent;
}

export async function sendTestNotification(db: D1Client): Promise<{ sent: string[] }> {
	const cfgRaw = await db.kvGet("app_config");
	const cfg: NotifConfig = cfgRaw ? JSON.parse(cfgRaw) : {};
	const sent = await dispatchPush(
		db,
		cfg,
		"PhSellStats: prueba de notificación",
		"Las alertas de nuevas ventas están configuradas correctamente.",
		"phsellstats-test",
	);
	return { sent };
}

async function sendNewSaleNotifications(
	db: D1Client,
	cfg: NotifConfig,
	items: Array<NormalizedSale & { platform: string }>,
): Promise<void> {
	if (items.length === 0) return;
	const cur = cfg.currency || "ARS";
	const fmt = (n: number) => `$${Math.round(n).toLocaleString("es-AR")} ${cur}`;
	const totalPhotos = items.reduce((s, it) => s + it.items_count, 0);
	const totalAmt = items.reduce((s, it) => s + it.amount, 0);

	if (items.length === 1) {
		const it = items[0];
		const plat = it.platform === "lumepic" ? "Lumepic" : "Momentia";
		await dispatchPush(
			db,
			cfg,
			`Nueva venta en ${plat}`,
			`${it.event_name} · ${it.items_count} foto(s) · ${fmt(it.amount)}`,
			`phsellstats-sale-${it.external_id}`,
		);
		return;
	}

	const lines = items.slice(0, 3).map((it) => {
		const plat = it.platform === "lumepic" ? "Lumepic" : "Momentia";
		return `• ${plat}: ${it.event_name} (${it.items_count} f. · ${fmt(it.amount)})`;
	});
	if (items.length > 3) lines.push(`• ...y ${items.length - 3} venta(s) más`);

	await dispatchPush(
		db,
		cfg,
		`${items.length} nuevas ventas (${totalPhotos} fotos · ${fmt(totalAmt)})`,
		lines.join("\n"),
		"phsellstats-sales-batch",
	);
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

	const cfgRaw = await db.kvGet("app_config");
	const cfg: NotifConfig = cfgRaw ? JSON.parse(cfgRaw) : {};

	const allNewItems: Array<NormalizedSale & { platform: string }> = [];
	for (const r of results) {
		const plat = String(r.platform || "");
		const items = Array.isArray(r.new_items) ? (r.new_items as NormalizedSale[]) : [];
		for (const it of items) {
			allNewItems.push({ ...it, platform: plat });
		}
		delete r.new_items;
	}

	const anyNew = allNewItems.length > 0;
	if (anyNew) {
		await sendNewSaleNotifications(db, cfg, allNewItems);
	}

	// Progressive exponential backoff: floor 20 min, scaling up to maxMin (default 360 min = 6h)
	const minMin = Math.max(Number(cfg.active_sync_interval_minutes || 20), 20);
	const maxMin = Math.max(Number(cfg.idle_sync_interval_minutes || 360), minMin);

	let hoursSinceLast = 0;
	if (!anyNew) {
		const [lastRow] = await db.query<{ last_sold: string | null }>(
			"SELECT MAX(sold_at) AS last_sold FROM sales WHERE is_demo = 0 AND platform IN ('lumepic', 'momentia') AND status IN ('completed', 'approved', 'paid')",
		);
		if (lastRow?.last_sold) {
			const lastMs = new Date(`${lastRow.last_sold}-03:00`).getTime();
			hoursSinceLast = Number.isFinite(lastMs) ? Math.max(0, (Date.now() - lastMs) / 3600_000) : 999;
		} else {
			hoursSinceLast = 999;
		}
	}

	let mode = "active";
	let baseMin = minMin;
	if (hoursSinceLast >= 48) {
		mode = "deep_idle";
		baseMin = maxMin;
	} else if (hoursSinceLast >= 18) {
		mode = "idle";
		baseMin = Math.min(Math.round(minMin * 9), maxMin);
	} else if (hoursSinceLast >= 6) {
		mode = "cooling";
		baseMin = Math.min(Math.round(minMin * 4.5), maxMin);
	} else if (hoursSinceLast >= 2) {
		mode = "warm";
		baseMin = Math.min(Math.round(minMin * 2.25), maxMin);
	}

	// Night slowdown between 01:00 and 07:59 Argentina time when no recent sales
	const arHour = new Date(Date.now() - 3 * 3600_000).getUTCHours();
	if (!anyNew && hoursSinceLast >= 2 && arHour >= 1 && arHour < 8) {
		baseMin = Math.max(baseMin, Math.min(180, maxMin));
	}

	// ±10% human-like jitter while strictly respecting the 20m floor
	const jittered = Math.round(baseMin * (0.9 + Math.random() * 0.2));
	const delayMin = Math.min(Math.max(jittered, minMin), maxMin);
	const nextSync = toArgentinaIso(new Date(Date.now() + delayMin * 60_000).toISOString());
	await db.kvSet("scheduler_state", JSON.stringify({ mode, interval_minutes: delayMin, next_sync_at: nextSync }));

	return results;
}

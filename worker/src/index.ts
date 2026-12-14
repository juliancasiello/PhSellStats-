import { handleLogin, SESSION_COOKIE_NAME, verifySession } from "./auth.ts";
import { D1Client, type Env } from "./db.ts";
import { autoPairEvents, loginLumepic, loginMomentia, sendTestNotification, syncAllPlatforms } from "./sync.ts";
import { getOrCreateVapidKeys } from "./webpush.ts";

function arNow(): Date {
	return new Date(Date.now() - 3 * 3600 * 1000);
}

function buildSalesFilter(params: URLSearchParams, alias = ""): { where: string; args: unknown[] } {
	const p = alias ? `${alias}.` : "";
	const platform = params.get("platform") || "all";
	const eventName = params.get("event_name") || "all";
	const days = Number(params.get("days") || "30");
	const month = params.get("month") || "all";
	const dateMode = params.get("date_mode") || "sale_date";

	const clauses: string[] = [`${p}status IN ('completed', 'approved', 'paid')`];
	const args: unknown[] = [];

	if (platform !== "all") {
		clauses.push(`${p}platform = ?`);
		args.push(platform);
	}
	if (eventName !== "all") {
		clauses.push(`(${p}event_name = ? OR ${p}event_id IN (SELECT id FROM events WHERE canonical_name = ?))`);
		args.push(eventName, eventName);
	}
	if (month && month !== "all") {
		if (dateMode === "event_date") {
			clauses.push(`substr(COALESCE((SELECT event_date FROM events WHERE id = ${p}event_id), substr(${p}sold_at, 1, 10)), 1, 7) = ?`);
		} else {
			clauses.push(`substr(${p}sold_at, 1, 7) = ?`);
		}
		args.push(month);
	} else if (days > 0) {
		const cutoffDate = new Date(arNow().getTime() - days * 86400_000);
		if (dateMode === "event_date") {
			clauses.push(`COALESCE((SELECT event_date FROM events WHERE id = ${p}event_id), substr(${p}sold_at, 1, 10)) >= ?`);
			args.push(cutoffDate.toISOString().slice(0, 10));
		} else {
			clauses.push(`${p}sold_at >= ?`);
			args.push(cutoffDate.toISOString().slice(0, 19));
		}
	}

	return { where: clauses.join(" AND "), args };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === "/healthz") {
			return Response.json({ status: "ok", runtime: "cloudflare-d1" });
		}
		if (path === "/api/auth/login" && request.method === "POST") {
			return handleLogin(request, env);
		}
		if (path === "/api/auth/logout" && request.method === "POST") {
			return new Response(JSON.stringify({ ok: true }), {
				headers: {
					"Content-Type": "application/json",
					"Set-Cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
				},
			});
		}
		if (path === "/manifest.webmanifest") {
			const res = await env.ASSETS.fetch(request);
			const headers = new Headers(res.headers);
			headers.set("Content-Type", "application/manifest+json; charset=utf-8");
			headers.set("Cache-Control", "no-cache");
			return new Response(res.body, { status: res.status, headers });
		}
		if (path === "/sw.js") {
			const res = await env.ASSETS.fetch(request);
			const headers = new Headers(res.headers);
			headers.set("Content-Type", "application/javascript; charset=utf-8");
			headers.set("Service-Worker-Allowed", "/");
			headers.set("Cache-Control", "no-cache");
			return new Response(res.body, { status: res.status, headers });
		}
		if (path === "/login" || path.startsWith("/static/") || path.startsWith("/icons/")) {
			return env.ASSETS.fetch(request);
		}

		const authed = await verifySession(request, env);
		if (!authed) {
			if (path.startsWith("/api/")) {
				return Response.json({ detail: "No autenticado" }, { status: 401 });
			}
			return Response.redirect(new URL("/login", url.origin).toString(), 302);
		}

		if (!path.startsWith("/api/")) {
			return env.ASSETS.fetch(request);
		}

		const db = new D1Client(env.DB);
		await db.ensureSchema();

		if (path === "/api/months") {
			const rows = await db.query<{ m: string }>(
				`SELECT DISTINCT substr(sold_at, 1, 7) AS m FROM sales WHERE status IN ('completed', 'approved', 'paid')
				 UNION
				 SELECT DISTINCT substr(event_date, 1, 7) AS m FROM events WHERE event_date IS NOT NULL
				 ORDER BY m DESC`,
			);
			return Response.json({ months: rows.map((r) => r.m).filter(Boolean) });
		}

		if (path === "/api/summary") {
			const { where, args } = buildSalesFilter(url.searchParams);
			const opExpr = "CASE WHEN instr(external_id, '::') > 0 THEN substr(external_id, 1, instr(external_id, '::') - 1) ELSE external_id END";
			const [tot] = await db.query<Record<string, number>>(
				`SELECT COUNT(DISTINCT ${opExpr}) AS total_sales, COALESCE(SUM(amount), 0) AS total_revenue, COALESCE(SUM(items_count), 0) AS total_items FROM sales WHERE ${where}`,
				args,
			);
			const byPlatform = await db.query<Record<string, unknown>>(
				`SELECT platform, COUNT(DISTINCT ${opExpr}) AS sales_count, COALESCE(SUM(amount), 0) AS revenue, COALESCE(SUM(items_count), 0) AS items_count FROM sales WHERE ${where} GROUP BY platform`,
				args,
			);
			const c24 = new Date(arNow().getTime() - 24 * 3600_000).toISOString().slice(0, 19);
			const c1 = new Date(arNow().getTime() - 3600_000).toISOString().slice(0, 19);
			const velFilter = buildSalesFilter(new URLSearchParams({ platform: url.searchParams.get("platform") || "all", event_name: url.searchParams.get("event_name") || "all", days: "0" }));
			const [v24] = await db.query<{ cnt: number; rev: number }>(
				`SELECT COUNT(DISTINCT ${opExpr}) AS cnt, COALESCE(SUM(amount), 0) AS rev FROM sales WHERE ${velFilter.where} AND sold_at >= ?`,
				[...velFilter.args, c24],
			);
			const [v1] = await db.query<{ cnt: number }>(
				`SELECT COUNT(DISTINCT ${opExpr}) AS cnt FROM sales WHERE ${velFilter.where} AND sold_at >= ?`,
				[...velFilter.args, c1],
			);
			const totalSalesCount = Number(tot?.total_sales || 0);
			const totalRev = Number(tot?.total_revenue || 0);
			const avgTicket = totalSalesCount > 0 ? totalRev / totalSalesCount : 0;
			return Response.json({
				total_sales: totalSalesCount,
				total_revenue: Math.round(totalRev * 100) / 100,
				total_items: Number(tot?.total_items || 0),
				avg_ticket: Math.round(avgTicket * 100) / 100,
				velocity_24h_per_hour: Math.round((Number(v24?.cnt || 0) / 24) * 100) / 100,
				sales_last_24h: Number(v24?.cnt || 0),
				revenue_last_24h: Math.round(Number(v24?.rev || 0) * 100) / 100,
				sales_last_1h: Number(v1?.cnt || 0),
				has_demo_data: false,
				by_platform: byPlatform,
			});
		}

		if (path === "/api/timeseries") {
			const gran = url.searchParams.get("granularity") || "hour";
			const days = Number(url.searchParams.get("days") || "30");
			const month = url.searchParams.get("month") || "all";
			const fmt = gran === "hour" ? "%Y-%m-%d %H:00" : gran === "month" ? "%Y-%m" : "%Y-%m-%d";
			const { where, args } = buildSalesFilter(url.searchParams);
			const rows = await db.query<{ bucket: string; platform: string; sales_count: number; items_count: number; revenue: number }>(
				`SELECT strftime('${fmt}', sold_at) AS bucket, platform, COUNT(*) AS sales_count, COALESCE(SUM(items_count), 0) AS items_count, COALESCE(SUM(amount), 0) AS revenue FROM sales WHERE ${where} GROUP BY bucket, platform ORDER BY bucket ASC`,
				args,
			);

			const buckets = new Map<string, Record<string, unknown>>();
			for (const r of rows) {
				if (!buckets.has(r.bucket)) {
					buckets.set(r.bucket, {
						bucket: r.bucket,
						lumepic_sales: 0, lumepic_items: 0, lumepic_revenue: 0,
						momentia_sales: 0, momentia_items: 0, momentia_revenue: 0,
						total_sales: 0, total_items: 0, total_revenue: 0,
					});
				}
				const b = buckets.get(r.bucket)!;
				if (r.platform === "lumepic") {
					b.lumepic_sales = Number(b.lumepic_sales) + Number(r.sales_count);
					b.lumepic_items = Number(b.lumepic_items) + Number(r.items_count);
					b.lumepic_revenue = Math.round((Number(b.lumepic_revenue) + Number(r.revenue)) * 100) / 100;
				} else if (r.platform === "momentia") {
					b.momentia_sales = Number(b.momentia_sales) + Number(r.sales_count);
					b.momentia_items = Number(b.momentia_items) + Number(r.items_count);
					b.momentia_revenue = Math.round((Number(b.momentia_revenue) + Number(r.revenue)) * 100) / 100;
				}
				b.total_sales = Number(b.total_sales) + Number(r.sales_count);
				b.total_items = Number(b.total_items) + Number(r.items_count);
				b.total_revenue = Math.round((Number(b.total_revenue) + Number(r.revenue)) * 100) / 100;
			}

			const keys = Array.from(buckets.keys()).sort();
			if (gran === "month") {
				if (keys.length === 0) return Response.json([]);
				let [cy, cm] = keys[0].split("-").map(Number);
				const now = arNow();
				let ey = now.getUTCFullYear();
				let em = now.getUTCMonth() + 1;
				const [ly, lm] = keys[keys.length - 1].split("-").map(Number);
				if (ly > ey || (ly === ey && lm > em)) { ey = ly; em = lm; }
				const out = [];
				while (cy < ey || (cy === ey && cm <= em)) {
					const k = `${String(cy).padStart(4, "0")}-${String(cm).padStart(2, "0")}`;
					out.push(buckets.get(k) || { bucket: k, lumepic_sales: 0, lumepic_items: 0, lumepic_revenue: 0, momentia_sales: 0, momentia_items: 0, momentia_revenue: 0, total_sales: 0, total_items: 0, total_revenue: 0 });
					cm++;
					if (cm > 12) { cm = 1; cy++; }
				}
				return Response.json(out);
			}

			const stepMs = gran === "hour" ? 3600_000 : 86400_000;
			const now = arNow();
			if (gran === "hour") now.setUTCMinutes(0, 0, 0);
			else now.setUTCHours(0, 0, 0, 0);
			let endMs = now.getTime();
			let startMs: number;

			if (month && month !== "all") {
				const [my, mm] = month.split("-").map(Number);
				startMs = Date.UTC(my, mm - 1, 1, 0, 0, 0);
				const mEnd = Date.UTC(my, mm, 0, gran === "hour" ? 23 : 0, 0, 0);
				if (mEnd < endMs) endMs = mEnd;
			} else if (days > 0 && days < 365) {
				startMs = endMs - days * 86400_000 + (gran === "hour" ? 3600_000 : 0);
			} else if (keys.length > 0) {
				startMs = new Date(keys[0].replace(" ", "T") + (gran === "hour" ? ":00Z" : "T00:00:00Z")).getTime();
			} else {
				return Response.json([]);
			}

			const out = [];
			for (let t = startMs; t <= endMs; t += stepMs) {
				const iso = new Date(t).toISOString();
				const k = gran === "hour" ? `${iso.slice(0, 10)} ${iso.slice(11, 13)}:00` : iso.slice(0, 10);
				out.push(buckets.get(k) || { bucket: k, lumepic_sales: 0, lumepic_items: 0, lumepic_revenue: 0, momentia_sales: 0, momentia_items: 0, momentia_revenue: 0, total_sales: 0, total_items: 0, total_revenue: 0 });
			}
			return Response.json(out);
		}

		if (path === "/api/events") {
			const evParams = new URLSearchParams(url.searchParams);
			evParams.set("event_name", "all");
			const { where, args } = buildSalesFilter(evParams, "s");
			const rows = await db.query<{
				event_name: string; platform: string; sales_count: number;
				revenue: number; items_count: number; avg_ticket: number;
				first_sale: string; last_sale: string;
			}>(
				`SELECT COALESCE(e.canonical_name, s.event_name) AS event_name, s.platform, COUNT(*) AS sales_count,
				 COALESCE(SUM(s.amount), 0) AS revenue, COALESCE(SUM(s.items_count), 0) AS items_count,
				 COALESCE(AVG(s.amount), 0) AS avg_ticket, MIN(s.sold_at) AS first_sale, MAX(s.sold_at) AS last_sale
				 FROM sales s LEFT JOIN events e ON e.id = s.event_id
				 WHERE ${where} GROUP BY COALESCE(e.canonical_name, s.event_name), s.platform ORDER BY revenue DESC`,
				args,
			);
			const platsByEv = new Map<string, Set<string>>();
			for (const r of rows) {
				if (r.platform === "lumepic" || r.platform === "momentia") {
					const s = platsByEv.get(r.event_name) || new Set();
					s.add(r.platform);
					platsByEv.set(r.event_name, s);
				}
			}
			const events = rows.map((r) => {
				const t0 = new Date(r.first_sale).getTime();
				const t1 = new Date(r.last_sale).getTime();
				const hrs = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max((t1 - t0) / 3600_000, 1) : 1;
				return {
					...r,
					revenue: Math.round(Number(r.revenue) * 100) / 100,
					avg_ticket: Math.round(Number(r.avg_ticket) * 100) / 100,
					paired: (platsByEv.get(r.event_name)?.size || 0) > 1,
					velocity_per_hour: Math.round((Number(r.sales_count) / hrs) * 100) / 100,
				};
			});
			const event_names = Array.from(new Set(events.map((e) => e.event_name))).sort();
			return Response.json({ events, event_names });
		}

		if (path === "/api/sales" && request.method === "GET") {
			const limit = Math.min(Number(url.searchParams.get("limit") || "40"), 500);
			const fParams = new URLSearchParams(url.searchParams);
			fParams.set("days", "0");
			fParams.set("month", "all");
			const { where, args } = buildSalesFilter(fParams);
			const rows = await db.query(
				`SELECT id, platform, external_id, event_name, sold_at, amount, items_count, buyer_name, status, is_demo
				 FROM sales WHERE ${where} ORDER BY sold_at DESC LIMIT ?`,
				[...args, limit],
			);
			return Response.json(rows);
		}

		if (path === "/api/sales/manual" && request.method === "POST") {
			const body = (await request.json()) as { event_name: string; amount: number; sold_at?: string; notes?: string };
			const soldAt = body.sold_at || arNow().toISOString().slice(0, 19);
			const extId = `manual_${body.event_name.trim().toLowerCase().replace(/\s+/g, "_")}_${soldAt.slice(0, 10)}`;
			await db.execute(
				`INSERT INTO events (platform, external_id, name, event_date, is_demo) VALUES ('canon', ?, ?, ?, 0)
				 ON CONFLICT(platform, external_id) DO UPDATE SET name = excluded.name`,
				[extId, body.event_name.trim(), soldAt.slice(0, 10)],
			);
			const [ev] = await db.query<{ id: number }>("SELECT id FROM events WHERE platform = 'canon' AND external_id = ?", [extId]);
			await db.execute(
				`INSERT INTO sales (platform, external_id, event_id, event_name, sold_at, amount, items_count, buyer_name, status, is_demo)
				 VALUES ('canon', ?, ?, ?, ?, ?, 1, ?, 'completed', 0)
				 ON CONFLICT(platform, external_id) DO UPDATE SET amount = excluded.amount`,
				[extId, ev?.id ?? null, body.event_name.trim(), soldAt, Number(body.amount), body.notes || "Canon fijo"],
			);
			await autoPairEvents(db);
			return Response.json({ ok: true });
		}

		if (path === "/api/sync/status") {
			const lumeSess = await db.kvGet("session:lumepic");
			const momSess = await db.kvGet("session:momentia");
			const lumeCreds = await db.kvGet("creds:lumepic");
			const momCreds = await db.kvGet("creds:momentia");
			const lumeConnected = Boolean(lumeSess || lumeCreds);
			const momConnected = Boolean(momSess || momCreds);
			const lumeHealth = lumeConnected ? (await db.kvGet("session_status:lumepic")) || "valid" : "disconnected";
			const momHealth = momConnected ? (await db.kvGet("session_status:momentia")) || "valid" : "disconnected";
			const schedRaw = await db.kvGet("scheduler_state");
			const cfgRaw = await db.kvGet("app_config");
			const logs = await db.query("SELECT * FROM sync_logs ORDER BY id DESC LIMIT 20");
			const [pushRow] = await db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM push_subscriptions");
			const cfg = {
				auto_sync_enabled: true,
				active_sync_interval_minutes: 20,
				idle_sync_interval_minutes: 360,
				currency: "ARS",
				ntfy_topic: "",
				telegram_bot_token: "",
				telegram_chat_id: "",
				...(cfgRaw ? JSON.parse(cfgRaw) : {}),
			};
			return Response.json({
				config: cfg,
				scheduler: schedRaw ? JSON.parse(schedRaw) : { mode: "active", interval_minutes: 20, next_sync_at: null },
				sessions: { lumepic: lumeConnected, momentia: momConnected },
				session_health: { lumepic: lumeHealth, momentia: momHealth },
				push_subscriptions_count: Number(pushRow?.cnt || 0),
				logs,
			});
		}

		if (path === "/api/sync/now" && request.method === "POST") {
			const target = url.searchParams.get("platform");
			const results = await syncAllPlatforms(db, target);
			return Response.json({ results });
		}

		if (path.startsWith("/api/connect/") && request.method === "POST") {
			const plat = path.split("/").pop() || "";
			const body = (await request.json().catch(() => ({}))) as { email?: string; password?: string };
			if (!body.email || !body.password) {
				return Response.json({ detail: "Ingresá tu email y contraseña." }, { status: 400 });
			}
			const res = plat === "lumepic"
				? await loginLumepic(db, body.email, body.password, true)
				: plat === "momentia"
					? await loginMomentia(db, body.email, body.password, true)
					: { ok: false, message: "Plataforma inválida." };
			if (!res.ok) {
				return Response.json({ detail: res.message }, { status: 400 });
			}
			return Response.json({ ok: true, platform: plat, connected: true, message: res.message });
		}

		if (path.startsWith("/api/session/import/") && request.method === "POST") {
			const plat = path.split("/").pop() || "";
			if (plat !== "lumepic" && plat !== "momentia") {
				return Response.json({ detail: "Plataforma inválida." }, { status: 400 });
			}
			const body = (await request.json()) as { state_json: string };
			const parsed = JSON.parse(body.state_json);
			if (!parsed || (!parsed.cookies && !parsed.origins)) {
				return Response.json({ detail: "JSON de sesión inválido." }, { status: 400 });
			}
			await db.kvSet(`session:${plat}`, JSON.stringify(parsed));
			await db.kvSet(`session_status:${plat}`, "valid");
			return Response.json({ ok: true, platform: plat, message: `Sesión de ${plat} importada.` });
		}

		if (path.startsWith("/api/disconnect/") && request.method === "POST") {
			const plat = path.split("/").pop() || "";
			await db.kvDelete(`session:${plat}`);
			await db.kvDelete(`creds:${plat}`);
			await db.kvDelete(`session_status:${plat}`);
			return Response.json({ platform: plat, connected: false });
		}

		if (path === "/api/config" && request.method === "POST") {
			const body = await request.json();
			const prevRaw = await db.kvGet("app_config");
			const merged = { ...(prevRaw ? JSON.parse(prevRaw) : {}), ...(body as Record<string, unknown>) };
			await db.kvSet("app_config", JSON.stringify(merged));
			return Response.json({ ok: true, config: merged });
		}

		if (path === "/api/push/vapid-public-key" && request.method === "GET") {
			const vapid = await getOrCreateVapidKeys(db);
			const [pushRow] = await db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM push_subscriptions");
			return Response.json({ publicKey: vapid.publicKey, subscribed_count: Number(pushRow?.cnt || 0) });
		}

		if (path === "/api/push/subscribe" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as {
				endpoint?: string;
				keys?: { p256dh?: string; auth?: string };
				device_label?: string;
			};
			const endpoint = String(body.endpoint || "").trim();
			const p256dh = String(body.keys?.p256dh || "").trim();
			const auth = String(body.keys?.auth || "").trim();
			if (!endpoint || !p256dh || !auth) {
				return Response.json({ detail: "Suscripción push inválida." }, { status: 400 });
			}
			await db.execute(
				`INSERT INTO push_subscriptions (endpoint, p256dh, auth, device_label)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(endpoint) DO UPDATE SET
				   p256dh = excluded.p256dh,
				   auth = excluded.auth,
				   device_label = COALESCE(excluded.device_label, push_subscriptions.device_label)`,
				[endpoint, p256dh, auth, body.device_label ? String(body.device_label).slice(0, 80) : null],
			);
			const [pushRow] = await db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM push_subscriptions");
			return Response.json({ ok: true, count: Number(pushRow?.cnt || 0) });
		}

		if (path === "/api/push/unsubscribe" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { endpoint?: string };
			const endpoint = String(body.endpoint || "").trim();
			if (endpoint) {
				await db.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint]);
			}
			const [pushRow] = await db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM push_subscriptions");
			return Response.json({ ok: true, count: Number(pushRow?.cnt || 0) });
		}

		if (path === "/api/notifications/test" && request.method === "POST") {
			const { sent } = await sendTestNotification(db);
			if (sent.length === 0) {
				return Response.json(
					{ detail: "Activá las notificaciones de la app (PWA) en este dispositivo (o configurá ntfy/Telegram) antes de probar." },
					{ status: 400 },
				);
			}
			return Response.json({ ok: true, sent });
		}

		if (path === "/api/admin/import-dump" && request.method === "POST") {
			const body = (await request.json()) as {
				events: Array<Record<string, unknown>>;
				sales: Array<Record<string, unknown>>;
				kv?: Array<Record<string, unknown>>;
			};
			const idMap = new Map<number, number>();
			for (const ev of body.events || []) {
				await db.execute(
					`INSERT INTO events (platform, external_id, name, canonical_name, event_date, is_demo, created_at)
					 VALUES (?, ?, ?, ?, ?, 0, ?)
					 ON CONFLICT(platform, external_id) DO UPDATE SET
					   name = excluded.name,
					   canonical_name = COALESCE(excluded.canonical_name, events.canonical_name),
					   event_date = COALESCE(excluded.event_date, events.event_date)`,
					[ev.platform, ev.external_id, ev.name, ev.canonical_name, ev.event_date, ev.created_at],
				);
				const [row] = await db.query<{ id: number }>(
					"SELECT id FROM events WHERE platform = ? AND external_id = ?",
					[ev.platform, ev.external_id],
				);
				if (row) idMap.set(Number(ev.id), row.id);
			}

			const stmts = (body.sales || []).map((s) => ({
				sql: `INSERT INTO sales (platform, external_id, event_id, event_name, sold_at, amount, items_count, buyer_name, status, is_demo, raw_json, synced_at)
					  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
					  ON CONFLICT(platform, external_id) DO UPDATE SET
					    amount = excluded.amount,
					    items_count = excluded.items_count,
					    sold_at = excluded.sold_at,
					    event_id = excluded.event_id,
					    event_name = excluded.event_name`,
				params: [
					s.platform, s.external_id, idMap.get(Number(s.event_id)) ?? null, s.event_name,
					s.sold_at, s.amount, s.items_count, s.buyer_name,
					s.status || "completed", s.raw_json, s.synced_at,
				],
			}));
			await db.rawBatch(stmts);
			await autoPairEvents(db);
			for (const k of body.kv || []) {
				await db.kvSet(String(k.key), String(k.value));
			}
			return Response.json({ ok: true, imported_events: body.events?.length || 0, imported_sales: body.sales?.length || 0 });
		}

		return Response.json({ detail: "Not found" }, { status: 404 });
	},

	async scheduled(_event: unknown, env: Env): Promise<void> {
		const db = new D1Client(env.DB);
		await db.ensureSchema();
		const cfgRaw = await db.kvGet("app_config");
		const cfg = cfgRaw ? (JSON.parse(cfgRaw) as { auto_sync_enabled?: boolean }) : {};
		if (cfg.auto_sync_enabled === false) {
			return;
		}
		const schedRaw = await db.kvGet("scheduler_state");
		if (schedRaw) {
			const sched = JSON.parse(schedRaw) as { next_sync_at?: string };
			if (sched.next_sync_at) {
				const nextMs = new Date(sched.next_sync_at + "Z").getTime() + 3 * 3600_000;
				if (Date.now() + 60_000 < nextMs) {
					return;
				}
			}
		}
		await syncAllPlatforms(db);
	},
};

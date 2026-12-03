import type { Env } from "./turso.ts";

export const SESSION_COOKIE_NAME = "phsellstats_session";
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 300_000;
const loginAttempts = new Map<string, { fails: number; lockedUntil: number }>();

function getPin(env: Env): string {
	return (env.APP_PIN || "4571").trim();
}

function getSecret(env: Env): string {
	return `phsell_${getPin(env)}_${(env.TURSO_AUTH_TOKEN || "").slice(0, 16)}`;
}

async function hmacSign(secret: string, payload: string): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
	return Array.from(new Uint8Array(sig))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export function getCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie") || "";
	for (const part of header.split(";")) {
		const [k, ...rest] = part.trim().split("=");
		if (k === name) return rest.join("=");
	}
	return null;
}

export async function verifySession(request: Request, env: Env): Promise<boolean> {
	const val = getCookie(request, SESSION_COOKIE_NAME);
	if (!val || !val.includes(".")) return false;
	const [ts, sig] = val.split(".", 2);
	const expected = await hmacSign(getSecret(env), ts);
	if (sig.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < sig.length; i++) {
		diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
	}
	if (diff !== 0) return false;
	const ageSec = Math.floor(Date.now() / 1000) - Number(ts);
	return Number.isFinite(ageSec) && ageSec >= 0 && ageSec <= 60 * 60 * 24 * 30;
}

export async function handleLogin(request: Request, env: Env): Promise<Response> {
	const ip = request.headers.get("CF-Connecting-IP") || "unknown";
	const now = Date.now();
	const rec = loginAttempts.get(ip) || { fails: 0, lockedUntil: 0 };

	if (rec.lockedUntil > now) {
		const remaining = Math.ceil((rec.lockedUntil - now) / 1000);
		return Response.json(
			{ detail: `Demasiados intentos fallidos. Esperá ${remaining} segundos.` },
			{ status: 429 },
		);
	}

	let pin = "";
	try {
		const body = (await request.json()) as { pin?: string };
		pin = String(body.pin || "").trim();
	} catch {
		return Response.json({ detail: "Solicitud inválida." }, { status: 400 });
	}

	if (pin === getPin(env)) {
		loginAttempts.delete(ip);
		const ts = String(Math.floor(now / 1000));
		const token = `${ts}.${await hmacSign(getSecret(env), ts)}`;
		return new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: {
				"Content-Type": "application/json",
				"Set-Cookie": `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 30}`,
			},
		});
	}

	await new Promise((r) => setTimeout(r, 400));
	const fails = rec.fails + 1;
	if (fails >= MAX_ATTEMPTS) {
		loginAttempts.set(ip, { fails: 0, lockedUntil: now + LOCKOUT_MS });
		return Response.json(
			{ detail: "Demasiados intentos fallidos. Bloqueado por 5 minutos." },
			{ status: 429 },
		);
	}
	loginAttempts.set(ip, { fails, lockedUntil: 0 });
	return Response.json(
		{ detail: `PIN incorrecto. Quedan ${MAX_ATTEMPTS - fails} intento(s) antes del bloqueo.` },
		{ status: 401 },
	);
}

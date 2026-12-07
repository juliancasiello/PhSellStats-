import type { D1Client } from "./db.ts";

export interface PushSubscriptionRecord {
	endpoint: string;
	p256dh: string;
	auth: string;
	device_label?: string | null;
}

export interface VapidKeys {
	publicKey: string;
	privateKeyJwk: JsonWebKey;
}

export interface WebPushPayload {
	title: string;
	body: string;
	url?: string;
	tag?: string;
}

const TE = new TextEncoder();

export function b64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
	const norm = str.replace(/-/g, "+").replace(/_/g, "/");
	const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
	const binary = atob(norm + pad);
	const out = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (const p of parts) total += p.length;
	const out = new Uint8Array(new ArrayBuffer(total));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
	const encoded = TE.encode(text);
	const out = new Uint8Array(new ArrayBuffer(encoded.length));
	out.set(encoded);
	return out;
}

async function hkdfDerive(
	salt: Uint8Array<ArrayBuffer>,
	ikmBytes: Uint8Array<ArrayBuffer>,
	info: Uint8Array<ArrayBuffer>,
	lengthBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", ikmBytes, "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt,
			info,
		},
		key,
		lengthBytes * 8,
	);
	return new Uint8Array(bits);
}

/**
 * Encrypt a Web Push payload per RFC 8291 (aes128gcm content coding).
 */
export async function encryptWebPushPayload(
	plaintext: Uint8Array,
	uaPublicBytes: Uint8Array<ArrayBuffer>,
	authSecretBytes: Uint8Array<ArrayBuffer>,
	options?: { salt?: Uint8Array<ArrayBuffer>; asKeyPair?: CryptoKeyPair },
): Promise<Uint8Array<ArrayBuffer>> {
	const salt = options?.salt ?? crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
	const asKeyPair =
		options?.asKeyPair ??
		(await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));

	const uaPublicKey = await crypto.subtle.importKey(
		"raw",
		uaPublicBytes,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);

	const ecdhBits = await crypto.subtle.deriveBits(
		{ name: "ECDH", public: uaPublicKey },
		asKeyPair.privateKey,
		256,
	);
	const ecdhSecret = new Uint8Array(ecdhBits);
	const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));

	const keyInfo = concatBytes(utf8("WebPush: info\0"), uaPublicBytes, asPublicBytes);
	const ikm = await hkdfDerive(authSecretBytes, ecdhSecret, keyInfo, 32);

	const cek = await hkdfDerive(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdfDerive(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);

	const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
	const paddedRecord = concatBytes(plaintext, new Uint8Array([0x02]));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, paddedRecord),
	);

	const rs = new Uint8Array(new ArrayBuffer(4));
	new DataView(rs.buffer).setUint32(0, 4096, false);

	return concatBytes(salt, rs, new Uint8Array([asPublicBytes.length]), asPublicBytes, ciphertext);
}

/**
 * Build an RFC 8292 VAPID Authorization header using ES256 JWT.
 */
export async function buildVapidAuthHeader(
	endpoint: string,
	vapid: VapidKeys,
	subject = "mailto:phsellstats@cadenxia.workers.dev",
): Promise<string> {
	const aud = new URL(endpoint).origin;
	const header = b64UrlEncode(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const payload = b64UrlEncode(
		utf8(
			JSON.stringify({
				aud,
				exp: Math.floor(Date.now() / 1000) + 12 * 3600,
				sub: subject,
			}),
		),
	);
	const signingInput = `${header}.${payload}`;

	const privKey = await crypto.subtle.importKey(
		"jwk",
		vapid.privateKeyJwk,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const sig = new Uint8Array(
		await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privKey, utf8(signingInput)),
	);
	const jwt = `${signingInput}.${b64UrlEncode(sig)}`;
	return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

export async function getOrCreateVapidKeys(db: D1Client): Promise<VapidKeys> {
	const existing = await db.kvGet("vapid_keys");
	if (existing) {
		try {
			const parsed = JSON.parse(existing) as VapidKeys;
			if (parsed?.publicKey && parsed?.privateKeyJwk) {
				return parsed;
			}
		} catch {
			// Regenerate if corrupt
		}
	}

	const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
	const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
	const keys: VapidKeys = {
		publicKey: b64UrlEncode(pubRaw),
		privateKeyJwk: privJwk,
	};
	await db.kvSet("vapid_keys", JSON.stringify(keys));
	return keys;
}

export async function sendWebPush(
	sub: PushSubscriptionRecord,
	payload: WebPushPayload,
	vapid: VapidKeys,
): Promise<{ ok: boolean; status: number; gone: boolean }> {
	const uaPublic = b64UrlDecode(sub.p256dh);
	const authSecret = b64UrlDecode(sub.auth);
	const bodyBytes = await encryptWebPushPayload(utf8(JSON.stringify(payload)), uaPublic, authSecret);
	const authorization = await buildVapidAuthHeader(sub.endpoint, vapid);

	const res = await fetch(sub.endpoint, {
		method: "POST",
		headers: {
			Authorization: authorization,
			"Content-Encoding": "aes128gcm",
			"Content-Type": "application/octet-stream",
			TTL: "86400",
			Urgency: "high",
		},
		body: bodyBytes,
	});

	return {
		ok: res.ok,
		status: res.status,
		gone: res.status === 404 || res.status === 410,
	};
}

export async function sendWebPushToAll(
	db: D1Client,
	payload: WebPushPayload,
): Promise<{ delivered: number; total: number; removed: number }> {
	const subs = await db.query<PushSubscriptionRecord>(
		"SELECT endpoint, p256dh, auth, device_label FROM push_subscriptions",
	);
	if (subs.length === 0) {
		return { delivered: 0, total: 0, removed: 0 };
	}

	const vapid = await getOrCreateVapidKeys(db);
	const results = await Promise.all(
		subs.map(async (sub) => {
			try {
				const r = await sendWebPush(sub, payload, vapid);
				return { sub, ...r };
			} catch {
				return { sub, ok: false, status: 0, gone: false };
			}
		}),
	);

	let delivered = 0;
	let removed = 0;
	for (const r of results) {
		if (r.ok) delivered++;
		if (r.gone) {
			await db.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [r.sub.endpoint]);
			removed++;
		}
	}

	return { delivered, total: subs.length, removed };
}

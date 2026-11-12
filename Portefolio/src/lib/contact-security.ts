export const contactSecurity = {
	challengeLifetimeMs: 5 * 60_000,
	maxNumber: 50_000,
	challengeWindowMs: 15 * 60_000,
	challengesPerWindow: 12,
	globalChallengesPerHour: 2000,
	failureWindowMs: 15 * 60_000,
	maxFailures: 5,
	blockDurationMs: 30 * 60_000,
	ipPerHour: 3,
	ipPerDay: 10,
	emailPerDay: 3,
	minimumSendIntervalMs: 60_000,
} as const;

export const securityMessage = 'Vous avez effectué trop de tentatives. Veuillez réessayer ultérieurement.';
export const securityJson = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), {
	status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
		...(status === 429 ? { 'Retry-After': '1800' } : {}) },
});
export const sha256 = async (text: string) => Array.from(new Uint8Array(
	await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
)).map((byte) => byte.toString(16).padStart(2, '0')).join('');

interface Client { challenges: number[]; failures: number[]; blockedUntil: number; sends: number[] }
interface Challenge { ip: string; salt: string; target: string; expires: number }
interface State {
	clients: Record<string, Client>;
	emails: Record<string, number[]>;
	challenges: Record<string, Challenge>;
	globalChallenges: number[];
}
export interface SecurityStore { transaction<T>(callback: (state: State) => T): T }
export const emptySecurityState = (): State => ({ clients: {}, emails: {}, challenges: {}, globalChallenges: [] });
const day = 86_400_000;

// The callback must run in a persistent atomic transaction, never in browser storage.
export class ContactSecurity {
	constructor(private store: SecurityStore, private clock = Date.now) {}
	private update<T>(ip: string, callback: (state: State, client: Client, now: number) => T): T {
		return this.store.transaction((state) => {
			const now = this.clock();
			for (const [key, client] of Object.entries(state.clients)) {
				client.challenges = client.challenges.filter((time) => time > now - contactSecurity.challengeWindowMs);
				client.failures = client.failures.filter((time) => time > now - contactSecurity.failureWindowMs);
				client.sends = client.sends.filter((time) => time > now - day);
				if (!client.challenges.length && !client.failures.length && !client.sends.length && client.blockedUntil <= now) delete state.clients[key];
			}
			for (const [key, times] of Object.entries(state.emails)) {
				state.emails[key] = times.filter((time) => time > now - day);
				if (!state.emails[key].length) delete state.emails[key];
			}
			for (const [id, challenge] of Object.entries(state.challenges)) if (challenge.expires <= now) delete state.challenges[id];
			state.globalChallenges = state.globalChallenges.filter((time) => time > now - 3_600_000);
			const client = state.clients[ip] ??= { challenges: [], failures: [], blockedUntil: 0, sends: [] };
			return callback(state, client, now);
		});
	}
	async challenge(ip: string) {
		const salt = crypto.randomUUID();
		const number = crypto.getRandomValues(new Uint32Array(1))[0] % (contactSecurity.maxNumber + 1);
		const target = await sha256(`${salt}:${number}`);
		return this.update(ip, (state, client, now) => {
			if (client.blockedUntil > now || client.challenges.length >= contactSecurity.challengesPerWindow || state.globalChallenges.length >= contactSecurity.globalChallengesPerHour) return null;
			client.challenges.push(now);
			state.globalChallenges.push(now);
			const id = crypto.randomUUID();
			const expires = now + contactSecurity.challengeLifetimeMs;
			state.challenges[id] = { ip, salt, target, expires };
			return { id, salt, target, expires, maxNumber: contactSecurity.maxNumber };
		});
	}
	async reserve(ip: string, email: string, proof: unknown): Promise<200 | 403 | 429> {
		const input = proof && typeof proof === 'object' ? proof as Record<string, unknown> : {};
		const id = typeof input.id === 'string' && input.id.length <= 64 ? input.id : '';
		const number = input.number;
		// Read only; the challenge is checked again and consumed atomically below.
		const challenge = this.store.transaction((state) => state.challenges[id]);
		const digest = challenge && Number.isInteger(number) && Number(number) >= 0 && Number(number) <= contactSecurity.maxNumber
			? await sha256(`${challenge.salt}:${number}`) : '';
		return this.update(ip, (state, client, now) => {
			if (client.blockedUntil > now) return 429;
			const current = state.challenges[id];
			if (!current || current.ip !== ip || current.expires <= now || digest !== current.target) {
				client.failures.push(now);
				if (client.failures.length >= contactSecurity.maxFailures) { client.blockedUntil = now + contactSecurity.blockDurationMs; return 429; }
				return 403;
			}
			delete state.challenges[id];
			const emailSends = state.emails[email] ?? [];
			if (client.sends.filter((time) => time > now - 3_600_000).length >= contactSecurity.ipPerHour ||
				client.sends.length >= contactSecurity.ipPerDay || emailSends.length >= contactSecurity.emailPerDay ||
				client.sends.some((time) => time > now - contactSecurity.minimumSendIntervalMs)) return 429;
			// Reserve before network I/O. An ambiguous email-provider failure remains counted.
			client.sends.push(now);
			state.emails[email] = [...emailSends, now];
			return 200;
		});
	}
}

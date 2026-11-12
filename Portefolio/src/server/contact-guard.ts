import { ContactSecurity, emptySecurityState, securityJson, securityMessage, sha256 } from '../lib/contact-security';
import { validateContactForm } from '../lib/contact-form';
import contactConfig from '../data/contact.json';

// One object coordinates IP and email quotas together; a single transaction covers both.
export class ContactGuard {
	private security: ContactSecurity;
	private salt: string;
	constructor(private ctx: DurableObjectState, private env: { RESEND_API_KEY?: string }) {
		ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS security (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
		ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, salt TEXT NOT NULL)');
		ctx.storage.sql.exec('INSERT OR IGNORE INTO identity VALUES (1, ?)', crypto.randomUUID());
		this.salt = ctx.storage.sql.exec<{ salt: string }>('SELECT salt FROM identity WHERE id=1').one().salt;
		this.security = new ContactSecurity({ transaction: (callback) => ctx.storage.transactionSync(() => {
			const row = ctx.storage.sql.exec<{ data: string }>('SELECT data FROM security WHERE id=1').toArray()[0];
			const state = row ? JSON.parse(row.data) : emptySecurityState();
			const result = callback(state);
			ctx.storage.sql.exec('INSERT OR REPLACE INTO security VALUES (1, ?)', JSON.stringify(state));
			return result;
		}) });
	}
	async fetch(request: Request): Promise<Response> {
		const input = await request.json() as { ip: string; payload?: unknown; proof?: unknown };
		const ip = await sha256(`${this.salt}:ip:${input.ip}`);
		if (new URL(request.url).pathname === '/challenge') {
			const challenge = await this.security.challenge(ip);
			return challenge ? securityJson(200, { success: true, challenge }) : securityJson(429, { success: false, message: securityMessage });
		}
		const payload = validateContactForm(input.payload);
		if (!payload || payload.website) return securityJson(400, { success: false });
		const code = await this.security.reserve(ip, await sha256(`${this.salt}:email:${payload.email}`), input.proof);
		if (code !== 200) return securityJson(code, { success: false, message: code === 429 ? securityMessage : 'Vérification invalide ou expirée. Veuillez recommencer.' });
		if (!this.env.RESEND_API_KEY || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactConfig.formRecipient)) return securityJson(503, { success: false });
		try {
			const result = await fetch('https://api.resend.com/emails', {
				method: 'POST', signal: AbortSignal.timeout(10_000),
				headers: { Authorization: `Bearer ${this.env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
					'Idempotency-Key': `contact-${(input.proof as { id: string }).id}` },
				body: JSON.stringify({ from: 'Tabatah Lux <contact@tabatah-lux.fr>', to: [contactConfig.formRecipient.trim()],
					reply_to: payload.email, subject: `[Portfolio Tabatah] ${payload.subject}`,
					text: `Nouveau message depuis tabatah-lux.fr\n\nNom :\n${payload.name}\n\nEmail :\n${payload.email}\n\nSujet :\n${payload.subject}\n\nMessage :\n${payload.message}` }),
			});
			return securityJson(result.ok ? 200 : 502, { success: result.ok });
		} catch { return securityJson(502, { success: false }); }
	}
}

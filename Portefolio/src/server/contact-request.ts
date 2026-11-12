import { env } from 'cloudflare:workers';
import { contactFormLimits, validateContactForm } from '../lib/contact-form';
import { securityJson } from '../lib/contact-security';

async function boundedJson(request: Request): Promise<unknown> {
	if (!request.headers.get('content-type')?.startsWith('application/json')) throw new Error('format');
	const reader = request.body?.getReader();
	if (!reader) throw new Error('body');
	const chunks: Uint8Array[] = [];
	let length = 0;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > contactFormLimits.request) { await reader.cancel(); throw new Error('size'); }
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
	return JSON.parse(new TextDecoder().decode(bytes));
}

export async function handleContactRequest(request: Request, challenge: boolean): Promise<Response> {
	const url = new URL(request.url);
	if (request.headers.get('origin') !== url.origin || request.headers.get('sec-fetch-site') === 'cross-site') return securityJson(403, { success: false });
	let input: unknown;
	try { input = await boundedJson(request); } catch { return securityJson(400, { success: false, message: 'Données de formulaire invalides.' }); }
	const payload = challenge ? undefined : validateContactForm(input);
	if (!challenge && (!payload || payload.website)) return securityJson(400, { success: false, message: 'Données de formulaire invalides.' });
	const ip = request.headers.get('cf-connecting-ip') ?? (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'local' : null);
	if (!ip) return securityJson(503, { success: false });
	try {
		const bindings = env as unknown as { CONTACT_GUARD: DurableObjectNamespace };
		const guard = bindings.CONTACT_GUARD.get(bindings.CONTACT_GUARD.idFromName('contact-security-v1'));
		return await guard.fetch(`https://contact.internal/${challenge ? 'challenge' : 'send'}`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ip, payload, proof: (input as Record<string, unknown>)?.proof }),
		});
	} catch { return securityJson(503, { success: false, message: 'Une erreur est survenue. Veuillez réessayer.' }); }
}

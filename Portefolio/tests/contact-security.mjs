import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
try {
	const { ContactSecurity, emptySecurityState, sha256, contactSecurity: limits } = await server.ssrLoadModule('/src/lib/contact-security.ts');
	const { ContactGuard } = await server.ssrLoadModule('/src/server/contact-guard.ts');
	const { validateContactForm } = await server.ssrLoadModule('/src/lib/contact-form.ts');
	const payload = { name: 'Visiteur', email: 'visitor@example.test', subject: 'Projet', message: 'Bonjour', website: '' };
	assert.ok(validateContactForm(payload));
	assert.equal(validateContactForm({ ...payload, message: ' '.repeat(6000) }), null);
	let now = Date.now();
	let state = emptySecurityState();
	const store = { transaction(fn) { const copy = structuredClone(state); const result = fn(copy); state = copy; return result; } };
	let engine = new ContactSecurity(store, () => now);
	async function proof(ip) {
		const challenge = await engine.challenge(ip);
		assert.ok(challenge);
		for (let number = 0; number <= challenge.maxNumber; number++) {
			if (await sha256(`${challenge.salt}:${number}`) === challenge.target) return { id: challenge.id, number };
		}
		throw new Error('No solution');
	}
	assert.equal(await engine.reserve('missing', 'email', undefined), 403);
	const valid = await proof('ip');
	assert.equal(await engine.reserve('other-ip', 'email', valid), 403);
	assert.equal(await engine.reserve('ip', 'email', valid), 200);
	assert.equal(await engine.reserve('ip', 'email', valid), 403);
	assert.equal(await engine.reserve('ip', 'email', await proof('ip')), 429);
	now += 60_001;
	assert.equal(await engine.reserve('ip', 'email', await proof('ip')), 200);
	now += 60_001;
	assert.equal(await engine.reserve('ip', 'email', await proof('ip')), 200);
	now += 60_001;
	assert.equal(await engine.reserve('ip', 'new-email', await proof('ip')), 429);
	assert.equal(await engine.reserve('another-ip', 'email', await proof('another-ip')), 429);
	// A new engine instance simulates reload/eviction; durable counters must survive.
	engine = new ContactSecurity(store, () => now);
	assert.equal(await engine.reserve('ip', 'new-email', await proof('ip')), 429);
	const expired = await proof('expired');
	now += limits.challengeLifetimeMs + 1;
	assert.equal(await engine.reserve('expired', 'email', expired), 403);
	for (let i = 0; i < 4; i++) assert.equal(await engine.reserve('blocked', 'email', {}), 403);
	assert.equal(await engine.reserve('blocked', 'email', {}), 429);
	assert.equal(await engine.challenge('blocked'), null);
	now += limits.blockDurationMs + 1;
	assert.ok(await engine.challenge('blocked'));
	for (let i = 0; i < limits.challengesPerWindow; i++) assert.ok(await engine.challenge('generation'));
	assert.equal(await engine.challenge('generation'), null);
	const simultaneous = await proof('parallel');
	assert.deepEqual((await Promise.all(Array.from({ length: 4 }, () => engine.reserve('parallel', 'parallel-email', simultaneous)))).sort(), [200, 403, 403, 403]);
	const distinct = await Promise.all([proof('parallel-2'), proof('parallel-2')]);
	assert.deepEqual((await Promise.all(distinct.map(p => engine.reserve('parallel-2', 'parallel-2-email', p)))).sort(), [200, 429]);
	for (let i = 0; i < 10; i++) {
		now += 3_600_001;
		assert.equal(await engine.reserve('daily', `daily-${i}`, await proof('daily')), 200);
	}
	now += 3_600_001;
	assert.equal(await engine.reserve('daily', 'daily-11', await proof('daily')), 429);
	console.log('OK: validation, absent/invalid/expired proof, IP binding, replay, hourly/daily/email quotas, interval, blocking, generation limits, persistence, simultaneous requests');
	// Exercise the real Durable Object adapter against SQLite and a stubbed email provider.
	const db = new DatabaseSync(':memory:');
	const ctx = { storage: {
		sql: { exec(query, ...args) { const statement = db.prepare(query); const rows = statement.columns().length ? statement.all(...args) : (statement.run(...args), []); return { toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]; } }; } },
		transactionSync(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } },
	} };
	const guard = new ContactGuard(ctx, { RESEND_API_KEY: 'test-only' });
	const call = (path, body) => guard.fetch(new Request(`https://internal/${path}`, { method: 'POST', body: JSON.stringify(body) }));
	const challenge = (await (await call('challenge', { ip: 'test' })).json()).challenge;
	let number = 0;
	while (await sha256(`${challenge.salt}:${number}`) !== challenge.target) number++;
	let sent = 0;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (_url, options) => { sent++; const email = JSON.parse(options.body); assert.equal(email.reply_to, payload.email); assert.ok(options.headers['Idempotency-Key']); return new Response('{}'); };
	try {
		const body = { ip: 'test', payload, proof: { id: challenge.id, number } };
		assert.equal((await call('send', { ip: 'test', payload })).status, 403);
		const responses = await Promise.all([call('send', body), call('send', body)]);
		assert.deepEqual(responses.map(r => r.status).sort(), [200, 403]);
		assert.equal(sent, 1);
		assert.equal((await call('send', { ...body, payload: { ...payload, website: 'spam' } })).status, 400);
		assert.equal(sent, 1);
	} finally { globalThis.fetch = originalFetch; db.close(); }
	console.log('OK: real SQLite adapter, successful verified send (Resend stub), idempotency header, concurrent replay, honeypot, no duplicate email');
} finally { await server.close(); }

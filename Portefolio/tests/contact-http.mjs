import assert from 'node:assert/strict';
const origin = 'http://127.0.0.1:4321';
const payload = { name: 'Test', email: 'visitor@example.test', subject: 'Test', message: 'Test', website: '' };
for (const [label, path, body, originHeader, method, expected] of [
	['direct sans preuve', 'contact', payload, origin, 'POST', 403],
	['origine externe', 'contact', payload, 'https://example.test', 'POST', 403],
	['honeypot', 'contact', { ...payload, website: 'spam' }, origin, 'POST', 400],
	['corps trop long', 'contact', { ...payload, message: 'x'.repeat(13000) }, origin, 'POST', 400],
	['méthode GET', 'contact', null, origin, 'GET', 405],
]) {
	const response = await fetch(`${origin}/api/${path}`, { method, headers: { Origin: originHeader, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
	assert.equal(response.status, expected, label);
	console.log(`OK: ${label} (${response.status})`);
}
const response = await fetch(`${origin}/api/contact-challenge`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
assert.equal(response.status, 200);
const result = await response.json();
assert.ok(result.challenge?.target && result.challenge?.salt && result.challenge?.expires);
console.log('OK: défi créé par le vrai Durable Object local');
// Deliberately never submit a valid proof here: no real email may be sent.

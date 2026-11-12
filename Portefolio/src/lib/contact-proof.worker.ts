/// <reference lib="webworker" />
import { sha256 } from './contact-security';

self.onmessage = async (event: MessageEvent<{ salt: string; target: string; maxNumber: number; expires: number }>) => {
	const challenge = event.data;
	try {
		for (let number = 0; number <= challenge.maxNumber; number++) {
			if (number % 1000 === 0 && Date.now() >= challenge.expires) throw new Error('expired');
			if (await sha256(`${challenge.salt}:${number}`) === challenge.target) { self.postMessage({ number }); return; }
		}
		throw new Error('proof');
	} catch { self.postMessage({ error: true }); }
};

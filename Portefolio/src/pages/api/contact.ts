import type { APIRoute } from 'astro';
import { handleContactRequest } from '../../server/contact-request';
export const prerender = false;
export const POST: APIRoute = ({ request }) => handleContactRequest(request, false);
export const ALL: APIRoute = () => new Response(null, { status: 405, headers: { Allow: 'POST' } });

import { WorkerEntrypoint, cache } from "cloudflare:workers";
import astro from "./dist/server/entry.mjs";

const CACHE_TAG = /^[!-~]{1,128}$/;

/**
 * Worker entrypoint is uploaded unbundled — no bare npm imports.
 * Accept only primitive strings that match Cloudflare cache-tag grammar.
 */
function isCacheTag(tag) {
	// Strict equality rejects boxed strings and other values that only coerce to one.
	return tag === String(tag) && CACHE_TAG.test(tag);
}

/**
 * The shop is closed. Every page shows /closed/ with a 503. Build assets, public
 * files, the API proxy, and payment and order pages stay up so paid orders finish.
 */
const OPEN_PATH = /^\/(?:_astro|_image|trpc|pay|payment|order|og)(?:\/|$)|\.[a-z0-9]+$/i;

export default class Storefront extends WorkerEntrypoint {
	async fetch(request) {
		if (OPEN_PATH.test(new URL(request.url).pathname)) {
			return astro.fetch(request, this.env, this.ctx);
		}
		const page = await this.env.ASSETS.fetch(new URL("/closed/", request.url));
		return new Response(page.body, {
			headers: {
				"Cache-Control": "no-store",
				"Cloudflare-CDN-Cache-Control": "no-store",
				"Content-Type": "text/html; charset=utf-8",
				"Retry-After": "86400",
			},
			status: 503,
		});
	}

	async purgeCache(tags) {
		if (
			!Array.isArray(tags) ||
			tags.length === 0 ||
			tags.length > 64 ||
			tags.some((tag) => !isCacheTag(tag))
		) {
			throw new TypeError("Invalid cache tags");
		}
		await cache.purge({ tags: [...new Set(tags)] });
	}
}

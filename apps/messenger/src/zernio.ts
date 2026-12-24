import * as v from "valibot";
import type { Env } from "./env";
import { zernioBaseUrl } from "./env";
import { errorFields, log, logError } from "./log";

export type ZernioSendBody = {
	accountId: string;
	attachmentType?: "image";
	attachmentUrl?: string;
	buttons?: Array<{ payload?: string; title: string; type: "url" | "postback"; url?: string }>;
	message?: string;
	quickReplies?: Array<{ payload: string; title: string }>;
	template?: {
		elements: Array<{
			buttons?: Array<{ payload?: string; title: string; type: "url" | "postback"; url?: string }>;
			imageUrl?: string;
			subtitle?: string;
			title: string;
		}>;
		imageAspectRatio?: "horizontal" | "square";
		type: "generic";
	};
};

const sendResponseSchema = v.looseObject({
	data: v.optional(v.looseObject({ messageId: v.optional(v.string()) })),
});

const listedMessageSchema = v.looseObject({
	messages: v.optional(
		v.array(
			v.looseObject({
				attachments: v.optional(
					v.array(
						v.looseObject({
							payload: v.optional(
								v.union([
									v.string(),
									v.pipe(
										v.looseObject({ url: v.optional(v.string()) }),
										v.transform((p) => p.url),
									),
								]),
							),
							subject: v.optional(v.string()),
							type: v.optional(v.string()),
							url: v.optional(v.nullable(v.string())),
						}),
					),
				),
				createdAt: v.optional(v.string()),
				direction: v.optional(v.string()),
				id: v.optional(v.string()),
				message: v.optional(v.string()),
				senderName: v.optional(v.string()),
				// "api" for our sends; null for Meta's own apps (a person typing
				// in the page inbox), "human" for the Zernio dashboard.
				sentVia: v.optional(v.nullable(v.string())),
			}),
		),
	),
});

const SEND_TIMEOUT_MS = 30_000;
// Reconcile accepts sends that landed just before we started looking.
const RECONCILE_SKEW_MS = 5000;
const MAX_SEND_ATTEMPTS = 3;
// 409 can hold the idempotency key while the in-flight send settles.
const MAX_CONFLICT_WAITS = 3;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// 429 and 409 honor Retry-After capped at 5s; everything else waits 1s.
const retryDelayMs = (response: Response): number => {
	if (response.status !== 429 && response.status !== 409) {
		return 1000;
	}
	const retryAfter = Number(response.headers.get("retry-after"));
	return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 5) * 1000 : 1000;
};

export type ListedMessage = v.InferOutput<typeof listedMessageSchema>["messages"] extends
	| Array<infer M>
	| undefined
	? M
	: never;

export const listMessages = async (
	env: Env,
	conversationId: string,
	accountId: string,
	limit = 100,
	signal?: AbortSignal,
): Promise<Array<ListedMessage>> => {
	const url =
		`${zernioBaseUrl(env)}/v1/inbox/conversations/${encodeURIComponent(conversationId)}/messages` +
		`?accountId=${encodeURIComponent(accountId)}&sortOrder=desc&limit=${limit}`;
	const response = await fetch(url, {
		headers: { authorization: `Bearer ${env.ZERNIO_API_KEY}` },
		signal: signal ?? AbortSignal.timeout(SEND_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Zernio list messages failed: ${response.status}`);
	}
	const parsed = v.safeParse(listedMessageSchema, await response.json().catch(() => undefined));
	return parsed.success ? (parsed.output.messages ?? []) : [];
};

// Does this listed outgoing message carry the same content we tried to send?
// Text compares exactly; a template send has no `message` string, so match an
// attachment payload/subject on the first element title.
const matchesSend = (listed: ListedMessage, body: ZernioSendBody): boolean => {
	if (body.message !== undefined) {
		return listed.message === body.message;
	}
	if (body.attachmentUrl !== undefined) {
		return (listed.attachments ?? []).length > 0;
	}
	const title = body.template?.elements[0]?.title;
	if (title === undefined) {
		return false;
	}
	return (listed.attachments ?? []).some(
		(a) => a.payload?.includes(title) === true || a.subject?.includes(title) === true,
	);
};

// Idempotency-Key only replays 2xx at Zernio: after a 5xx or network failure
// the key is released, so a blind retry can double-send. List the recent
// conversation messages first; an outgoing one created at/after the first
// attempt with matching content means the original send landed.
const wasDelivered = async (
	env: Env,
	conversationId: string,
	body: ZernioSendBody,
	firstAttemptAt: number,
): Promise<{ found: boolean; id: string | null }> => {
	try {
		const url =
			`${zernioBaseUrl(env)}/v1/inbox/conversations/${encodeURIComponent(conversationId)}/messages` +
			`?accountId=${encodeURIComponent(body.accountId)}&sortOrder=desc&limit=20`;
		const response = await fetch(url, {
			headers: { authorization: `Bearer ${env.ZERNIO_API_KEY}` },
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
		if (!response.ok) {
			return { found: false, id: null };
		}
		const parsed = v.safeParse(listedMessageSchema, await response.json().catch(() => undefined));
		if (!parsed.success) {
			return { found: false, id: null };
		}
		const match = (parsed.output.messages ?? []).find(
			(m) =>
				m.direction === "outgoing" &&
				m.createdAt !== undefined &&
				Date.parse(m.createdAt) >= firstAttemptAt - RECONCILE_SKEW_MS &&
				matchesSend(m, body),
		);
		return { found: match !== undefined, id: match?.id ?? null };
	} catch {
		return { found: false, id: null };
	}
};

// One POST attempt, classified. "reconcile" means the request may have landed
// (5xx or network failure release the idempotency key): check the recent
// messages list before retrying.
type SendAttempt =
	| { error: unknown; kind: "reconcile" }
	| { delayMs: number; errorText: string; kind: "conflict" | "ratelimit"; status: number }
	| { errorText: string; kind: "other"; status: number }
	| { errorText: string; kind: "reconcile"; status: number }
	| { kind: "ok"; messageId: string | null };

const attemptSend = async (
	env: Env,
	url: string,
	body: ZernioSendBody,
	key: string,
): Promise<SendAttempt> => {
	let response: Response;
	try {
		response = await fetch(url, {
			body: JSON.stringify(body),
			headers: {
				authorization: `Bearer ${env.ZERNIO_API_KEY}`,
				"content-type": "application/json",
				"idempotency-key": key,
			},
			method: "POST",
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
	} catch (error) {
		return { error, kind: "reconcile" };
	}
	if (response.ok) {
		const parsed = v.safeParse(sendResponseSchema, await response.json().catch(() => undefined));
		return {
			kind: "ok",
			messageId: parsed.success ? (parsed.output.data?.messageId ?? null) : null,
		};
	}
	const errorText = await response.text();
	const status = response.status;
	if (status === 409) {
		return { delayMs: retryDelayMs(response), errorText, kind: "conflict", status };
	}
	if (status === 429) {
		return { delayMs: retryDelayMs(response), errorText, kind: "ratelimit", status };
	}
	if (status >= 500) {
		return { errorText, kind: "reconcile", status };
	}
	return { errorText, kind: "other", status };
};

// The single outbound choke point. The caller generates `key` once per logical
// send part (e.g. `${turnId}:text`) and it is reused across retries, so a
// slow-but-delivered send can't double-post. On network error, timeout or 5xx
// the recent-messages list is checked for the send before retrying. A 409
// means the key's earlier send is still in flight: wait Retry-After and ask
// again. 429 retries while attempts remain. Other 4xx throw. Returns the
// Zernio messageId, or null when the response doesn't carry one.
export const send = async (
	env: Env,
	conversationId: string,
	body: ZernioSendBody,
	key: string,
): Promise<string | null> => {
	const url = `${zernioBaseUrl(env)}/v1/inbox/conversations/${encodeURIComponent(conversationId)}/messages`;
	const firstAttemptAt = Date.now();
	const reconcile = async (): Promise<string | null | undefined> => {
		const delivered = await wasDelivered(env, conversationId, body, firstAttemptAt);
		return delivered.found ? delivered.id : undefined;
	};
	const eventFields = (attempts: number) => ({
		attempts,
		conversation: conversationId,
		key,
		ms: Date.now() - firstAttemptAt,
		text: body.message?.slice(0, 700),
		thread: `zernio:${body.accountId}:${conversationId}`,
	});

	let status = 0;
	let errorText = "";
	let conflicts = 0;
	let attempts = 0;
	try {
		for (let attempt = 0; attempt < MAX_SEND_ATTEMPTS; attempt++) {
			attempts += 1;
			const last = attempt === MAX_SEND_ATTEMPTS - 1;
			const r = await attemptSend(env, url, body, key);
			if (r.kind === "ok") {
				log({
					...eventFields(attempts),
					event: "send",
					message_id: r.messageId,
					outcome: "sent",
				});
				return r.messageId;
			}
			if (r.kind === "conflict") {
				if (conflicts++ < MAX_CONFLICT_WAITS) {
					attempt -= 1;
					await sleep(r.delayMs);
					continue;
				}
				status = r.status;
				errorText = r.errorText;
				break;
			}
			if (r.kind === "ratelimit") {
				status = r.status;
				errorText = r.errorText;
				if (!last) {
					await sleep(r.delayMs);
					continue;
				}
				break;
			}
			if (r.kind === "reconcile") {
				const delivered = await reconcile();
				if (delivered !== undefined) {
					log({
						...eventFields(attempts),
						event: "send",
						message_id: delivered,
						outcome: "reconciled",
					});
					return delivered;
				}
				if ("error" in r) {
					if (last) {
						throw r.error;
					}
					await sleep(1000);
					continue;
				}
				status = r.status;
				errorText = r.errorText;
				if (!last) {
					await sleep(1000);
					continue;
				}
				break;
			}
			status = r.status;
			errorText = r.errorText;
			break;
		}
		throw new Error(`Zernio send failed: ${status} ${errorText}`);
	} catch (error) {
		logError({
			...eventFields(attempts),
			error: errorFields(error),
			event: "send",
			outcome: "failed",
			status: status === 0 ? undefined : status,
		});
		throw error;
	}
};

// Best-effort typing indicator (Zernio has no "typing off"; it clears on the
// next send). Cosmetic: never fail a turn over one.
export const typing = async (
	env: Env,
	conversationId: string,
	accountId: string,
): Promise<void> => {
	try {
		await fetch(
			`${zernioBaseUrl(env)}/v1/inbox/conversations/${encodeURIComponent(conversationId)}/typing`,
			{
				body: JSON.stringify({ accountId }),
				headers: {
					authorization: `Bearer ${env.ZERNIO_API_KEY}`,
					"content-type": "application/json",
				},
				method: "POST",
			},
		);
	} catch {
		// ignore
	}
};

const adCreativeSchema = v.looseObject({
	creativeId: v.optional(v.string()),
	effectiveObjectStoryId: v.optional(v.string()),
	id: v.optional(v.string()),
	name: v.optional(v.string()),
});

const adEntrySchema = v.looseObject({
	creative: v.optional(v.nullable(adCreativeSchema)),
	name: v.string(),
	platformAdId: v.string(),
});

const adTreeSchema = v.looseObject({
	campaigns: v.array(
		v.looseObject({
			adSets: v.array(
				v.looseObject({
					ads: v.array(adEntrySchema),
				}),
			),
		}),
	),
});

const fetchAdTree = async (env: Env, search?: string) => {
	const query = search ? `?search=${encodeURIComponent(search)}` : "";
	const response = await fetch(`${zernioBaseUrl(env)}/v1/ads/tree${query}`, {
		headers: { authorization: `Bearer ${env.ZERNIO_API_KEY}` },
		// The customer is waiting on this turn.
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) {
		throw new Error(`Zernio ad lookup failed: ${response.status}`);
	}
	const tree = v.parse(adTreeSchema, await response.json());
	return tree.campaigns.flatMap((c) => c.adSets).flatMap((s) => s.ads);
};

const matchesAdId = (ad: v.InferOutput<typeof adEntrySchema>, adId: string): boolean => {
	if (ad.platformAdId === adId) {
		return true;
	}
	const creative = ad.creative;
	if (!creative) {
		return false;
	}
	return (
		creative.id === adId ||
		creative.creativeId === adId ||
		creative.effectiveObjectStoryId === adId ||
		(creative.effectiveObjectStoryId?.endsWith(`_${adId}`) ?? false)
	);
};

// Ads name the products they advertise with `#p<id>` tags ("x-receipt #p6994"),
// so a chat opened from an ad can lead with that product. Check platformAdId
// first via filtered search, then fall back to the full tree for creative/post IDs.
export const adProductIds = async (env: Env, adId: string) => {
	let ads = await fetchAdTree(env, adId);
	let match = ads.find((ad) => matchesAdId(ad, adId));
	if (match === undefined) {
		ads = await fetchAdTree(env);
		match = ads.find((ad) => matchesAdId(ad, adId));
	}
	if (match === undefined) {
		return [];
	}
	const text = `${match.name} ${match.creative?.name ?? ""}`;
	return [...new Set([...text.matchAll(/#p(\d+)/g)].map((m) => Number(m[1])))];
};

import * as v from "valibot";
import type { Env } from "./env";
import { zernioBaseUrl } from "./env";

// Sends one purchase to the Facebook Page's dataset, through Zernio. Only the
// order total and the buyer's page-scoped id leave this worker.

const SEND_TIMEOUT_MS = 20_000;

export type PurchaseConfig = {
	accountId: string;
	apiKey: string;
	datasetId: string;
	pageId: string;
	profileId: string;
	since: number;
};

export type PurchaseEvent = { orderedAt: number; orderNumber: string; psid: string; value: number };

export type SendOutcome =
	| { kind: "rejected"; reason: string }
	| { kind: "retry"; maybeTaken: boolean; reason: string }
	| { kind: "sent"; reason: string | null };

export const purchaseConfig = (env: Env): PurchaseConfig | undefined => {
	const since = Date.parse(env.META_PURCHASES_SINCE?.trim() ?? "");
	const accountId = env.META_PAGE_ACCOUNT_ID?.trim();
	const apiKey = env.ZERNIO_CONVERSIONS_API_KEY?.trim();
	const datasetId = env.META_PAGE_DATASET_ID?.trim();
	const pageId = env.META_PAGE_ID?.trim();
	const profileId = env.ZERNIO_PROFILE_ID?.trim();
	if (!Number.isFinite(since) || !accountId || !apiKey || !datasetId || !pageId || !profileId) {
		return undefined;
	}
	return { accountId, apiKey, datasetId, pageId, profileId, since };
};

const eventsResponseSchema = v.object({
	destinations: v.pipe(
		v.array(
			v.object({
				drops: v.optional(v.array(v.object({ reason: v.optional(v.string()) }))),
				error: v.optional(v.nullable(v.string())),
				eventsDropped: v.optional(v.number(), 0),
				eventsSent: v.optional(v.number(), 0),
				eventsSkipped: v.optional(v.number(), 0),
				failures: v.optional(
					v.array(
						v.object({
							message: v.optional(v.string()),
							transient: v.optional(v.boolean()),
						}),
					),
				),
				retrying: v.optional(v.boolean()),
				retryingEventIds: v.optional(v.array(v.string())),
			}),
		),
		v.minLength(1),
	),
});

type Destination = v.InferOutput<typeof eventsResponseSchema>["destinations"][number];

// Long digit runs can be a buyer or page id; keep them out of logs.
const cleanReason = (text: string): string => text.replaceAll(/\d{8,}/g, "#").slice(0, 200);

const eventBody = (config: PurchaseConfig, event: PurchaseEvent) => ({
	destinations: [{ accountId: config.accountId, destinationId: config.datasetId }],
	events: [
		{
			actionSource: "business_messaging",
			currency: "MNT",
			eventId: `purchase:${event.orderNumber}`,
			eventName: "Purchase",
			eventTime: Math.floor(event.orderedAt / 1000),
			messaging: {
				channel: "messenger",
				pageId: config.pageId,
				pageScopedUserId: event.psid,
			},
			user: {},
			value: event.value,
		},
	],
	mode: "sync",
	profileId: config.profileId,
});

const destinationOutcome = (destination: Destination): SendOutcome => {
	if (destination.eventsSent > 0) {
		return { kind: "sent", reason: null };
	}
	if (destination.eventsSkipped > 0) {
		return { kind: "sent", reason: "already_accepted" };
	}
	if (destination.retrying === true || (destination.retryingEventIds ?? []).length > 0) {
		return { kind: "retry", maybeTaken: true, reason: "zernio_retrying" };
	}
	if (destination.eventsDropped > 0) {
		const reason = destination.drops?.[0]?.reason ?? "unknown";
		return { kind: "rejected", reason: `dropped: ${reason}` };
	}
	const failure = destination.failures?.[0];
	if (failure !== undefined) {
		const reason = cleanReason(failure.message ?? "refused");
		return failure.transient === true
			? { kind: "retry", maybeTaken: true, reason }
			: { kind: "rejected", reason };
	}
	return {
		kind: "retry",
		maybeTaken: true,
		reason: cleanReason(destination.error ?? "unknown_answer"),
	};
};

const statusOutcome = (status: number): SendOutcome => {
	const reason = `http_${status}`;
	if (status === 400 || status === 413 || status === 422) {
		return { kind: "rejected", reason };
	}
	return { kind: "retry", maybeTaken: status === 409 || status >= 500, reason };
};

export const sendPurchase = async (
	env: Env,
	config: PurchaseConfig,
	event: PurchaseEvent,
): Promise<SendOutcome> => {
	try {
		const res = await fetch(`${zernioBaseUrl(env)}/v1/events`, {
			body: JSON.stringify(eventBody(config, event)),
			headers: {
				authorization: `Bearer ${config.apiKey}`,
				"content-type": "application/json",
			},
			method: "POST",
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
		if (!res.ok) {
			return statusOutcome(res.status);
		}
		const parsed = v.safeParse(eventsResponseSchema, await res.json());
		const destination = parsed.success ? parsed.output.destinations[0] : undefined;
		return destination === undefined
			? { kind: "retry", maybeTaken: true, reason: "unknown_answer" }
			: destinationOutcome(destination);
	} catch (error) {
		return {
			kind: "retry",
			maybeTaken: true,
			reason: error instanceof Error ? error.name : "network",
		};
	}
};

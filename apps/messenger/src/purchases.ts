import type { Agent } from "agents";
import { getStoreBackend } from "./backend";
import type { Env } from "./env";
import { log } from "./log";
import type { DispatchableOrder } from "./ops";
import {
	type PurchaseEvent,
	purchaseConfig,
	type SendOutcome,
	sendPurchase,
} from "./purchase-events";
import { withTimeout } from "./store";

// Reports chat orders to Meta as purchases, through Zernio, so Messenger ads
// can aim for buyers. Off until META_PURCHASES_SINCE and every id below is set.
// Only the order total and the buyer's page-scoped id leave this worker.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Most swaps and cancellations happen in the first hour, so wait it out.
const SETTLE_MS = HOUR_MS;
// Meta takes events up to 7 days old; the hour covers a slow send.
const META_WINDOW_MS = 7 * DAY_MS - HOUR_MS;
// Meta does not remove duplicates here, and a swap can arrive as a new order,
// so a buyer counts once in 7 days.
const BUYER_REPEAT_MS = 7 * DAY_MS;
// An order Mom typed belongs to a chat only when that chat was active lately.
const CHAT_RECENT_MS = 3 * DAY_MS;
// Zernio drops an event id it already delivered for 48 hours. Past that a retry
// could count twice, so an unanswered send stops there.
const ZERNIO_DEDUPE_MS = 47 * HOUR_MS;
const SENDING_STALE_MS = 10 * MINUTE_MS;
const MAX_RETRY_WAIT_MS = 6 * HOUR_MS;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_SENDS_PER_TICK = 20;

const PSID_RE = /^\d{10,20}$/;

// Website orders are reported by the website. "admin" is what Mom types in and
// what OrderBridge imports; the rest are amerik-vitamin's names.
const CHAT_SOURCES = new Set(["admin", "messenger", "messenger_bot", "messenger_human", "phone"]);

export type PurchaseChat = {
	accountId: string;
	adId?: string;
	// The order was made in this chat, not matched to it by phone.
	direct: boolean;
	lastAt?: number;
	psid?: string;
};

type PurchaseRow = {
	attempts: number;
	claimed_at: number | null;
	order_number: string;
	ordered_at: number;
	psid: string | null;
	reason: string | null;
	value: number | null;
};

type Decision =
	| { event: PurchaseEvent; kind: "send" }
	| { kind: "finish"; reason: string; state: "failed" | "skipped" };

export class PurchaseStore {
	private readonly agent: Pick<Agent<Env>, "sql">;

	constructor(agent: Pick<Agent<Env>, "sql">) {
		this.agent = agent;
	}

	// claimed_at is set while Meta may already have the event.
	migrate(): void {
		void this.agent.sql`
			CREATE TABLE IF NOT EXISTS purchase_events (
				order_number TEXT PRIMARY KEY,
				ordered_at INTEGER NOT NULL,
				state TEXT NOT NULL DEFAULT 'pending',
				reason TEXT,
				psid TEXT,
				ad_id TEXT,
				value INTEGER,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_at INTEGER NOT NULL,
				claimed_at INTEGER,
				finished_at INTEGER
			)`;
	}

	note(orderNumber: string, orderedAt: number): void {
		void this.agent.sql`
			INSERT INTO purchase_events (order_number, ordered_at, next_at)
			VALUES (${orderNumber}, ${orderedAt}, ${orderedAt + SETTLE_MS})
			ON CONFLICT (order_number) DO NOTHING`;
	}

	due(now: number): Array<PurchaseRow> {
		return this.agent.sql<PurchaseRow>`
			SELECT order_number, ordered_at, psid, value, attempts, claimed_at, reason
			FROM purchase_events
			WHERE state IN ('pending', 'sending') AND next_at <= ${now}
			ORDER BY ordered_at ASC LIMIT ${MAX_SENDS_PER_TICK}`;
	}

	buyerCounted(psid: string, orderNumber: string, orderedAt: number): boolean {
		return (
			this.agent.sql<{ order_number: string }>`
				SELECT order_number FROM purchase_events
				WHERE psid = ${psid} AND order_number <> ${orderNumber} AND claimed_at IS NOT NULL
					AND ABS(ordered_at - ${orderedAt}) < ${BUYER_REPEAT_MS}
				LIMIT 1`.length > 0
		);
	}

	claim(event: PurchaseEvent, now: number): void {
		void this.agent.sql`
			UPDATE purchase_events
			SET state = 'sending', psid = ${event.psid}, value = ${event.value},
				attempts = attempts + 1, claimed_at = COALESCE(claimed_at, ${now}),
				next_at = ${now + SENDING_STALE_MS}
			WHERE order_number = ${event.orderNumber}`;
	}

	setAd(orderNumber: string, adId: string): void {
		void this.agent.sql`
			UPDATE purchase_events SET ad_id = ${adId} WHERE order_number = ${orderNumber}`;
	}

	retry(row: PurchaseRow, outcome: { maybeTaken: boolean; reason: string }, now: number): void {
		const wait = Math.min(MAX_RETRY_WAIT_MS, SENDING_STALE_MS * 2 ** row.attempts);
		void this.agent.sql`
			UPDATE purchase_events
			SET state = 'pending', reason = ${outcome.reason}, next_at = ${now + wait}
			WHERE order_number = ${row.order_number}`;
		if (!outcome.maybeTaken) {
			this.restoreClaim(row);
		}
	}

	finish(
		orderNumber: string,
		state: "failed" | "sent" | "skipped",
		reason: string | null,
		now: number,
	): void {
		void this.agent.sql`
			UPDATE purchase_events
			SET state = ${state}, reason = ${reason}, finished_at = ${now}
			WHERE order_number = ${orderNumber}`;
	}

	// This attempt certainly did not reach Meta; an earlier one still might have.
	restoreClaim(row: PurchaseRow): void {
		void this.agent.sql`
			UPDATE purchase_events SET claimed_at = ${row.claimed_at}
			WHERE order_number = ${row.order_number}`;
	}

	status() {
		return {
			counts: this.agent.sql<{ n: number; reason: string | null; state: string }>`
				SELECT state, reason, COUNT(*) AS n FROM purchase_events
				GROUP BY state, reason ORDER BY n DESC`,
			recent: this.agent.sql<{
				ad_id: string | null;
				attempts: number;
				finished_at: number | null;
				order_number: string;
				ordered_at: number;
				reason: string | null;
				state: string;
				value: number | null;
			}>`
				SELECT order_number, ordered_at, state, reason, ad_id, value, attempts, finished_at
				FROM purchase_events ORDER BY ordered_at DESC LIMIT 50`,
		};
	}
}

// ─── Deciding ────────────────────────────────────────────────────────────────

const skip = (reason: string): Decision => ({ kind: "finish", reason, state: "skipped" });
const fail = (reason: string): Decision => ({ kind: "finish", reason, state: "failed" });

const expired = (row: PurchaseRow, now: number): Decision | undefined => {
	if (row.claimed_at !== null && now - row.claimed_at > ZERNIO_DEDUPE_MS) {
		return fail(`unconfirmed: ${row.reason ?? "no_answer"}`);
	}
	if (now - row.ordered_at > META_WINDOW_MS) {
		return row.attempts > 0 ? fail(`too_old: ${row.reason ?? "no_answer"}`) : skip("too_old");
	}
	return undefined;
};

// The buyer's page-scoped id, or why this order has none we may use. A retry
// keeps the buyer it was first sent with.
const findBuyer = (
	row: PurchaseRow,
	chat: PurchaseChat | undefined,
	pageAccountId: string,
): { problem: string } | { psid: string } => {
	if (row.claimed_at !== null && row.psid !== null) {
		return { psid: row.psid };
	}
	if (chat === undefined) {
		return { problem: "no_chat" };
	}
	if (chat.accountId !== pageAccountId) {
		return { problem: "other_page" };
	}
	if (!chat.direct && (chat.lastAt ?? 0) < row.ordered_at - CHAT_RECENT_MS) {
		return { problem: "stale_chat" };
	}
	return chat.psid !== undefined && PSID_RE.test(chat.psid)
		? { psid: chat.psid }
		: { problem: "no_buyer_id" };
};

const decide = (input: {
	chat: PurchaseChat | undefined;
	counted: (psid: string) => boolean;
	now: number;
	order: DispatchableOrder | undefined;
	pageAccountId: string;
	row: PurchaseRow;
}): Decision => {
	const { order, row } = input;
	const late = expired(row, input.now);
	if (late !== undefined) {
		return late;
	}
	if (order === undefined) {
		return row.claimed_at === null ? skip("deleted") : fail("deleted_unconfirmed");
	}
	if (order.status === "cancelled" || order.status === "refunded") {
		return row.claimed_at === null ? skip("cancelled") : fail("cancelled_unconfirmed");
	}
	const buyer = findBuyer(row, input.chat, input.pageAccountId);
	if ("problem" in buyer) {
		return skip(buyer.problem);
	}
	const { psid } = buyer;
	// A retry repeats the first body, so an edit in between changes nothing.
	const value = row.value ?? order.total;
	if (value <= 0) {
		return skip("no_value");
	}
	if (input.counted(psid)) {
		return skip("buyer_already_counted");
	}
	return {
		event: { orderedAt: row.ordered_at, orderNumber: row.order_number, psid, value },
		kind: "send",
	};
};

// ─── The 5-minute pass ───────────────────────────────────────────────────────

const listOrdersSince = async (
	env: Env,
	since: number,
): Promise<Map<string, DispatchableOrder>> => {
	const orders = new Map<string, DispatchableOrder>();
	for (let page = 1; page <= MAX_PAGES; page++) {
		const batch = await getStoreBackend(env).listOrders(
			{ createdAfter: new Date(since), includeAllStatuses: true, page, pageSize: PAGE_SIZE },
			{ signal: withTimeout() },
		);
		// The v2 backend answers every page with the same list, so a page that
		// brings nothing new is the end.
		const before = orders.size;
		for (const order of batch) {
			if (new Date(order.createdAt).getTime() >= since) {
				orders.set(order.orderNumber, order);
			}
		}
		if (batch.length < PAGE_SIZE || orders.size === before) {
			return orders;
		}
	}
	throw new Error("purchase_order_list_too_long");
};

const applyOutcome = (
	store: PurchaseStore,
	row: PurchaseRow,
	outcome: SendOutcome,
	now: number,
): void => {
	if (outcome.kind === "retry") {
		store.retry(row, outcome, now);
		return;
	}
	if (outcome.kind === "rejected") {
		store.finish(row.order_number, "failed", outcome.reason, now);
		store.restoreClaim(row);
		return;
	}
	store.finish(row.order_number, "sent", outcome.reason, now);
};

export const purchaseTick = async (input: {
	chatOf: (order: DispatchableOrder) => PurchaseChat | undefined;
	env: Env;
	store: PurchaseStore;
}): Promise<void> => {
	const { env, store } = input;
	const config = purchaseConfig(env);
	if (config === undefined) {
		return;
	}
	const startedAt = Date.now();
	const orders = await listOrdersSince(env, Math.max(config.since, startedAt - 7 * DAY_MS));
	for (const order of orders.values()) {
		if (CHAT_SOURCES.has(order.source ?? "")) {
			store.note(order.orderNumber, new Date(order.createdAt).getTime());
		}
	}
	for (const row of store.due(startedAt)) {
		const now = Date.now();
		const order = orders.get(row.order_number);
		const chat = order === undefined ? undefined : input.chatOf(order);
		if (chat?.adId !== undefined) {
			store.setAd(row.order_number, chat.adId);
		}
		const decision = decide({
			chat,
			counted: (psid) => store.buyerCounted(psid, row.order_number, row.ordered_at),
			now,
			order,
			pageAccountId: config.accountId,
			row,
		});
		if (decision.kind === "finish") {
			store.finish(row.order_number, decision.state, decision.reason, now);
			log({
				event: "purchase",
				order_number: row.order_number,
				outcome: decision.state,
				reason: decision.reason,
			});
			continue;
		}
		store.claim(decision.event, now);
		const outcome = await sendPurchase(env, config, decision.event);
		applyOutcome(store, row, outcome, Date.now());
		log({
			ad_id: chat?.adId,
			event: "purchase",
			order_number: row.order_number,
			outcome: outcome.kind,
			reason: outcome.reason ?? undefined,
		});
	}
};

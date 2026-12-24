import { createOpenAI } from "@ai-sdk/openai";
import { Agent, getAgentByName } from "agents";
import * as v from "valibot";
import { isIgnoredConversation } from "../admit";
import { normalizePhone, PHONE_RE, phonesInText } from "../cart";
import { amountMatchesOrder } from "../conversation-payments";
import { accountIds, type Env, zernioBaseUrl } from "../env";
import { errorFields, log, logError } from "../log";
import { botClient, withTimeout } from "../store";
import { mnt } from "../copy";
import { type ChatSaleStats, ubClock } from "../ops";
import { sendTelegramOpsNote } from "../telegram";
import {
	createDraftOrder,
	DRAFT_PROBLEM_LABELS,
	draftAgreedTotal,
	draftBankAmount,
	type DraftProblem,
	draftProblem,
} from "./drafts";
import {
	type CatalogProduct,
	type ChatMessage,
	type ExtractedOrder,
	extractOrders,
	type KnownCustomerProfile,
} from "./extract";

const MAX_CHATS_PER_TICK = 8;
const MAX_PHOTOS_PER_CHAT = 16;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const CATALOG_TTL_MS = 10 * 60_000;
const INITIAL_LOOKBACK_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;

const conversationListSchema = v.looseObject({
	data: v.array(
		v.looseObject({
			id: v.string(),
			participantName: v.optional(v.nullable(v.string())),
			updatedTime: v.string(),
		}),
	),
});

const messageListSchema = v.looseObject({
	messages: v.array(
		v.looseObject({
			attachments: v.optional(
				v.array(v.looseObject({ type: v.optional(v.string()), url: v.optional(v.string()) })),
			),
			createdAt: v.string(),
			direction: v.picklist(["incoming", "outgoing"]),
			id: v.string(),
			message: v.optional(v.string()),
			senderName: v.optional(v.nullable(v.string())),
			sentVia: v.optional(v.nullable(v.string())),
		}),
	),
});

const META_AUTO_GREET_RE = /Bid tanii asuultand udahgui|Tanid yuugaar tuslah/i;
const CLAIM_STALE_MS = 2 * 60_000;
const PAYMENT_CLOCK_SKEW_MS = 10 * 60_000;
const PAID_ORDER_BEFORE_WINDOW_MS = 30 * 60_000;
const PAID_ORDER_AFTER_WINDOW_MS = 2 * 60 * 60_000;
const MAX_RECONCILE_ATTEMPTS = 12;
const MAX_NO_MATCH_ATTEMPTS = 6;
const SCHEDULE_DEBOUNCE_SECONDS = 45;
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60_000;
const SEVENTY_TWO_HOURS_MS = 72 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;
// Long enough for the admin's next messages to settle most sales by themselves.
const STUCK_DRAFT_MS = 2 * 60 * 60_000;
const MAX_STUCK_ALERTS_PER_TICK = 5;

export type CapturedDraftItem = {
	label: string;
	price: number;
	productId: number;
	qty: number;
};

export type CapturedDraft = {
	address: string;
	conversationId: string;
	createdAt: number;
	customerName: string;
	deliveryFee: number | null;
	draftKey: string;
	guessedLabels: Array<string>;
	hasUnmatchedItems: boolean;
	items: Array<CapturedDraftItem>;
	orderNumber: string | null;
	paymentSent: boolean;
	phone: string;
	pickup: boolean;
	problem: DraftProblem | null;
	quotedTotal: number | null;
	status: string;
	unknownLabels: Array<string>;
};

const capturedDraftItemsSchema = v.array(
	v.object({
		label: v.string(),
		price: v.number(),
		productId: v.number(),
		qty: v.number(),
	}),
);

const labelsSchema = v.fallback(
	v.pipe(v.string(), v.parseJson(), v.array(v.string())),
	(): Array<string> => [],
);
const draftProblemSchema = v.fallback(
	v.nullable(
		v.picklist([
			"create_failed",
			"no_address",
			"no_phone",
			"total_far_off",
			"unknown_product",
			"unsure_product",
		]),
	),
	null,
);

type CapturedDraftRow = {
	address: string;
	conversation_id: string;
	created_at: number;
	customer_name: string;
	delivery_fee: number | null;
	draft_key: string;
	guessed_labels: string | null;
	has_unmatched_items: number | null;
	items_json: string;
	order_number: string | null;
	payment_sent: number | null;
	phone: string;
	pickup: number | null;
	problem: string | null;
	quoted_total: number | null;
	status: string;
	unknown_labels: string | null;
};

const toCapturedDraft = (r: CapturedDraftRow): CapturedDraft => {
	const parsed = v.safeParse(capturedDraftItemsSchema, JSON.parse(r.items_json));
	return {
		address: r.address,
		conversationId: r.conversation_id,
		createdAt: r.created_at,
		customerName: r.customer_name,
		deliveryFee: r.delivery_fee,
		draftKey: r.draft_key,
		guessedLabels: v.parse(labelsSchema, r.guessed_labels),
		hasUnmatchedItems: r.has_unmatched_items === 1,
		items: parsed.success ? parsed.output : [],
		orderNumber: r.order_number,
		paymentSent: r.payment_sent === 1,
		phone: r.phone,
		pickup: r.pickup === 1,
		problem: v.parse(draftProblemSchema, r.problem),
		quotedTotal: r.quoted_total,
		status: r.status,
		unknownLabels: v.parse(labelsSchema, r.unknown_labels),
	};
};

type PriorCustomerHints = {
	priorPhone?: string;
	priorPhoneAtMs?: number;
	priorSnippets: Array<string>;
};

// Scans older incoming messages (already fetched in Zernio's 100-message window)
// for a repeat customer's prior 8-digit phone and nearby address snippets.
// Outgoing messages are ignored so shop/courier phone numbers never pollute it.
const extractPriorCustomerHints = (
	older: Array<{ createdAt: string; direction: "incoming" | "outgoing"; message?: string }>,
): PriorCustomerHints => {
	for (let i = older.length - 1; i >= 0; i--) {
		const msg = older[i];
		if (msg?.direction !== "incoming" || !msg.message) {
			continue;
		}
		const matches = phonesInText(msg.message);
		const priorPhone = matches.at(-1);
		if (priorPhone === undefined) {
			continue;
		}
		const parsedAt = Date.parse(msg.createdAt);
		const priorPhoneAtMs = Number.isFinite(parsedAt) ? parsedAt : undefined;
		const snippets: Array<string> = [];
		const start = Math.max(0, i - 2);
		const end = Math.min(older.length - 1, i + 2);
		for (let j = start; j <= end; j++) {
			const neighbor = older[j];
			const text = neighbor?.direction === "incoming" ? neighbor.message?.trim() : "";
			if (text) {
				snippets.push(text.slice(0, 200));
			}
		}
		return { priorPhone, priorPhoneAtMs, priorSnippets: snippets.slice(0, 3) };
	}
	return { priorSnippets: [] };
};

// Sold-out and hidden products count too: the admin sells from the shelf, and
// the store's status is often behind it.
const draftItems = (
	items: ExtractedOrder["items"],
	byId: Map<number, CatalogProduct>,
): Array<CapturedDraftItem> =>
	items.flatMap((item) => {
		const prod = item.productId === null ? undefined : byId.get(item.productId);
		return prod === undefined
			? []
			: [{ label: prod.name, price: prod.price, productId: prod.id, qty: Math.max(1, item.qty) }];
	});

const orderAnchorAt = (order: ExtractedOrder, messages: Array<ChatMessage>) => {
	const quotedAt = order.quotedAtMsg === null ? undefined : messages[order.quotedAtMsg]?.at;
	return quotedAt ?? messages[order.confirmedAtMsg]?.at;
};

const orderContact = (order: ExtractedOrder, knownCustomer?: KnownCustomerProfile) => ({
	address: order.address?.trim() || (order.pickup ? "" : (knownCustomer?.address?.trim() ?? "")),
	phone: normalizePhone(order.phone ?? "") || normalizePhone(knownCustomer?.phone ?? ""),
});

// A sale the admin agreed to in the last 72h. Missing details stay empty here;
// draftProblem decides whether the order can be created without them.
const draftFromOrder = (
	order: ExtractedOrder,
	messages: Array<ChatMessage>,
	byId: Map<number, CatalogProduct>,
	now: number,
	knownCustomer?: KnownCustomerProfile,
) => {
	const anchorAt = orderAnchorAt(order, messages);
	if (
		order.cancelled ||
		order.items.length === 0 ||
		anchorAt === undefined ||
		now - Date.parse(anchorAt) > SEVENTY_TWO_HOURS_MS
	) {
		return null;
	}
	const { address, phone } = orderContact(order, knownCustomer);
	const items = draftItems(order.items, byId);
	return {
		address: address.length < 6 ? "" : address,
		deliveryFee: order.deliveryFee,
		guessedLabels: order.items.filter((i) => i.guessed).map((i) => i.label),
		hasUnmatchedItems: items.length < order.items.length,
		items,
		paymentSent: order.paymentSent || order.adminConfirmedPayment,
		phone: PHONE_RE.test(phone) ? phone : "",
		pickup: order.pickup,
		quotedTotal: order.quotedTotal,
		unknownLabels: order.items
			.filter((i) => i.productId === null || !byId.has(i.productId))
			.map((i) => i.label),
	};
};

const detectMediaType = (buf: Uint8Array): string => {
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return "image/png";
	}
	if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) {
		return "image/webp";
	}
	if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
		return "image/gif";
	}
	return "image/jpeg";
};

type PendingPaymentReconcileRow = {
	attempts: number;
	confirmed_at_ms: number;
	conversation_id: string;
	created_at: number;
	evidence_key: string;
	last_error: string | null;
	observed_amount: number;
	order_confirmed_at_ms: number;
	phone: string;
	updated_at: number;
};

const toTimestampMs = (value: Date | string): number =>
	value instanceof Date ? value.getTime() : Date.parse(value);

const isPositiveAmount = (value: number | null): value is number =>
	value !== null && Number.isFinite(value) && value > 0;

const confirmedAdminMessage = (
	messages: Array<ChatMessage>,
	order: ExtractedOrder,
): ChatMessage | undefined => {
	if (!order.adminConfirmedPayment || order.adminConfirmedPaymentMsg === null || order.cancelled) {
		return undefined;
	}
	const msg = messages[order.adminConfirmedPaymentMsg];
	return msg?.direction === "outgoing" ? msg : undefined;
};

const hashOrders = async (orders: Array<ExtractedOrder>): Promise<string> => {
	const canonical = orders.map((o) => ({
		adminConfirmedPayment: o.adminConfirmedPayment,
		adminConfirmedPaymentMsg: o.adminConfirmedPaymentMsg,
		cancelled: o.cancelled,
		confirmedAtMsg: o.confirmedAtMsg,
		deliveryFee: o.deliveryFee,
		items: o.items.map((i) => ({ productId: i.productId, qty: i.qty })),
		paidAmount: o.paidAmount,
		paymentSent: o.paymentSent,
		phone: o.phone,
		pickup: o.pickup,
		quotedTotal: o.quotedTotal,
	}));
	const bytes = new TextEncoder().encode(JSON.stringify(canonical));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

const summarizeOrder = (o: ExtractedOrder) => ({
	adminConfirmedPayment: o.adminConfirmedPayment,
	cancelled: o.cancelled,
	confirmedAtMsg: o.confirmedAtMsg,
	deliveryFee: o.deliveryFee,
	itemCount: o.items.length,
	itemIds: o.items.map((i) => i.productId),
	paidAmount: o.paidAmount,
	paymentSent: o.paymentSent,
	phoneLast4: o.phone ? o.phone.slice(-4) : null,
	pickup: o.pickup,
	quotedTotal: o.quotedTotal,
});

const createBridgeModel = (env: Env) => {
	const llm = env.LLM;
	const fetcher: typeof fetch | undefined =
		llm === undefined ? undefined : (input, init) => llm.fetch(input, init);
	const modelId = env.BRIDGE_MODEL?.trim() || "gpt-6.1-terra";
	return {
		model: createOpenAI({
			apiKey: env.OPENAI_API_KEY,
			baseURL: env.OPENAI_BASE_URL,
			fetch: fetcher,
		}).chat(modelId),
		modelId,
	};
};

const downloadPhoto = async (
	url: string,
): Promise<{ data: Uint8Array; mediaType: string } | null> => {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		if (!res.ok) {
			return null;
		}
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) {
			return null;
		}
		return { data: bytes, mediaType: detectMediaType(bytes) };
	} catch {
		return null;
	}
};

// Polls the Facebook page on a 5-minute cron and runs extractOrders over chats
// answered by hand. Each fresh order becomes a draft; drafts whose catalog
// total matches the quoted total go straight into the DB, and the rest wait in
// /courier. No customer is ever messaged from here.
export class OrderBridge extends Agent<Env> {
	private catalogCache?: { at: number; products: Array<CatalogProduct> };

	onStart() {
		void this.sql`
			CREATE TABLE IF NOT EXISTS bridge_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS bridge_chats (
				conversation_id TEXT PRIMARY KEY,
				updated_time TEXT NOT NULL,
				last_msg_id TEXT,
				last_order_hash TEXT,
				last_order_count INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS captured_drafts (
				draft_key TEXT PRIMARY KEY,
				conversation_id TEXT NOT NULL,
				customer_name TEXT NOT NULL,
				phone TEXT NOT NULL,
				address TEXT NOT NULL,
				items_json TEXT NOT NULL,
				quoted_total INTEGER,
				status TEXT NOT NULL DEFAULT 'pending',
				order_number TEXT,
				created_at INTEGER NOT NULL,
				delivery_fee INTEGER,
				decided_at INTEGER,
				claimed_at INTEGER,
				payment_sent INTEGER NOT NULL DEFAULT 0
			)`;
		// Columns added after captured_drafts first shipped.
		const columns = new Set(
			this.sql<{ name: string }>`PRAGMA table_info(captured_drafts)`.map((c) => c.name),
		);
		if (!columns.has("delivery_fee")) {
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN delivery_fee INTEGER`;
		}
		if (!columns.has("decided_at")) {
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN decided_at INTEGER`;
		}
		if (!columns.has("claimed_at")) {
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN claimed_at INTEGER`;
		}
		if (!columns.has("payment_sent")) {
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN payment_sent INTEGER NOT NULL DEFAULT 0`;
		}
		if (!columns.has("has_unmatched_items")) {
			void this
				.sql`ALTER TABLE captured_drafts ADD COLUMN has_unmatched_items INTEGER NOT NULL DEFAULT 0`;
		}
		if (!columns.has("problem")) {
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN problem TEXT`;
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN pickup INTEGER NOT NULL DEFAULT 0`;
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN guessed_labels TEXT`;
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN unknown_labels TEXT`;
			void this.sql`ALTER TABLE captured_drafts ADD COLUMN alerted_at INTEGER`;
		}
		void this.sql`
			CREATE TABLE IF NOT EXISTS orphan_credits (
				credit_id INTEGER PRIMARY KEY,
				amount INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS reconciled_payments (
				evidence_key TEXT PRIMARY KEY,
				conversation_id TEXT NOT NULL,
				order_number TEXT NOT NULL,
				payment_number TEXT NOT NULL,
				reconciled_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS pending_payment_reconciles (
				evidence_key TEXT PRIMARY KEY,
				conversation_id TEXT NOT NULL,
				phone TEXT NOT NULL,
				observed_amount INTEGER NOT NULL,
				confirmed_at_ms INTEGER NOT NULL,
				order_confirmed_at_ms INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS scheduled_extracts (
				conversation_id TEXT PRIMARY KEY,
				scheduled_at INTEGER NOT NULL
			)`;
	}

	// Debounced per-chat wakeup triggered from live Messenger/bot events so
	// human-closed COD orders land in Postgres within ~45s instead of waiting
	// for the 5-minute cron.
	async scheduleExtract(input: {
		accountId: string;
		conversationId: string;
		customerName?: string;
	}): Promise<void> {
		const mode = this.env.BRIDGE_MODE?.trim() ?? "off";
		if (
			mode !== "drafts" ||
			isIgnoredConversation(this.env, input.conversationId, input.customerName)
		) {
			return;
		}
		const scheduledAt = Date.now();
		void this.sql`
			INSERT INTO scheduled_extracts (conversation_id, scheduled_at)
			VALUES (${input.conversationId}, ${scheduledAt})
			ON CONFLICT (conversation_id) DO UPDATE SET scheduled_at = excluded.scheduled_at`;
		await this.schedule(SCHEDULE_DEBOUNCE_SECONDS, "runScheduledExtract", {
			accountId: input.accountId,
			conversationId: input.conversationId,
			customerName: input.customerName?.trim() || "Хэрэглэгч",
			scheduledAt,
		});
	}

	async runScheduledExtract(payload: {
		accountId: string;
		conversationId: string;
		customerName: string;
		scheduledAt: number;
	}): Promise<void> {
		const [pending] = this.sql<{ scheduled_at: number }>`
			SELECT scheduled_at FROM scheduled_extracts WHERE conversation_id = ${payload.conversationId}`;
		if (pending?.scheduled_at !== payload.scheduledAt) {
			return;
		}
		void this.sql`DELETE FROM scheduled_extracts WHERE conversation_id = ${payload.conversationId}`;
		await this.extractOneConversation({
			accountId: payload.accountId,
			bypassHumanGate: false,
			conversationId: payload.conversationId,
			customerName: payload.customerName,
			forceExtract: false,
			where: "order_bridge_scheduled",
		});
	}

	// Real-time wakeup when an unmatched Khan Bank credit SMS arrives with a
	// customer's 8-digit phone: extracts that thread immediately (bypassing the
	// recent-human gate and last_msg_id dedupe) so next-day transfers still
	// produce a DB order and auto-confirm against the waiting credit.
	async reconcilePhoneCredit(input: {
		accountId: string;
		amount: number;
		conversationId: string;
		customerName?: string;
		phone?: string;
	}): Promise<{ changed: boolean; extracted: boolean }> {
		const mode = this.env.BRIDGE_MODE?.trim() ?? "off";
		if (
			mode !== "drafts" ||
			isIgnoredConversation(this.env, input.conversationId, input.customerName)
		) {
			return { changed: false, extracted: false };
		}
		return this.extractOneConversation({
			accountId: input.accountId,
			bankAmount: input.amount,
			bankPhone: input.phone,
			bypassHumanGate: true,
			conversationId: input.conversationId,
			customerName: input.customerName?.trim() || "Хэрэглэгч",
			forceExtract: true,
			where: "order_bridge_khan_sms",
		});
	}

	private async extractOneConversation(input: {
		accountId: string;
		bankAmount?: number;
		bankPhone?: string;
		bypassHumanGate: boolean;
		conversationId: string;
		customerName: string;
		forceExtract: boolean;
		where: string;
	}): Promise<{ changed: boolean; extracted: boolean }> {
		const managedByBot = accountIds(this.env).includes(input.accountId);
		try {
			const catalog = await this.loadCatalog();
			const { model, modelId } = createBridgeModel(this.env);
			const result = await this.processConversation({
				accountId: input.accountId,
				bankAmount: input.bankAmount,
				bankPhone: input.bankPhone,
				bypassHumanGate: input.bypassHumanGate,
				catalog,
				conversationId: input.conversationId,
				customerName: input.customerName,
				forceExtract: input.forceExtract,
				managedByBot,
				model,
				modelId,
				updatedTime: new Date().toISOString(),
			});
			if (managedByBot) {
				await this.retryPendingPaymentReconciles(input.conversationId);
			}
			return result;
		} catch (error) {
			logError({
				error: errorFields(error),
				event: "error",
				thread: `zernio:${input.accountId}:${input.conversationId}`,
				where: input.where,
			});
			return { changed: false, extracted: false };
		}
	}

	async tick(): Promise<{
		changed: number;
		checked: number;
		errors: number;
		extracted: number;
		skipped?: string;
		watermark?: string;
	}> {
		const startedAt = Date.now();
		const mode = this.env.BRIDGE_MODE?.trim() ?? "off";
		const accountId = this.env.BRIDGE_ACCOUNT_ID?.trim() ?? "";
		if (mode !== "drafts" || !accountId) {
			return { changed: 0, checked: 0, errors: 0, extracted: 0, skipped: "disabled" };
		}
		const managedByBot = accountIds(this.env).includes(accountId);

		let watermark = this.ensureWatermark();
		const watermarkMs = Date.parse(watermark);

		const conversations = (await this.listChangedConversations(accountId, watermarkMs)).filter(
			(c) => !isIgnoredConversation(this.env, c.id, c.participantName),
		);
		let checked = 0;
		let extracted = 0;
		let changed = 0;
		let errors = 0;

		if (conversations.length > 0) {
			const catalog = await this.loadCatalog();
			const { model, modelId } = createBridgeModel(this.env);
			for (const conv of conversations) {
				checked++;
				try {
					const result = await this.processConversation({
						accountId,
						catalog,
						conversationId: conv.id,
						customerName: conv.participantName?.trim() || "Хэрэглэгч",
						managedByBot,
						model,
						modelId,
						updatedTime: conv.updatedTime,
					});
					if (result.extracted) {
						extracted++;
					}
					if (result.changed) {
						changed++;
					}
					watermark = conv.updatedTime;
					this.setMeta("watermark", watermark);
				} catch (error) {
					errors++;
					logError({
						error: errorFields(error),
						event: "error",
						thread: `zernio:${accountId}:${conv.id}`,
						where: "order_bridge_tick",
					});
					// Stop advancing watermark past a failed chat so the next tick retries it.
					break;
				}
			}
		}

		if (managedByBot) {
			await this.retryPendingPaymentReconciles();
		}
		await this.alertStuckDrafts().catch((error) => {
			logError({ error: errorFields(error), event: "error", where: "order_bridge_stuck_alert" });
		});

		log({
			changed,
			checked,
			errors,
			event: "bridge_tick",
			extracted,
			ms: Date.now() - startedAt,
			watermark,
		});
		return { changed, checked, errors, extracted, watermark };
	}

	listCapturedDrafts(): Array<CapturedDraft> {
		const now = Date.now();
		this.releaseStaleClaims(now);
		const cutoff = now - FORTY_EIGHT_HOURS_MS;
		return this.sql<CapturedDraftRow>`
			SELECT * FROM captured_drafts
			WHERE status = 'pending' AND created_at >= ${cutoff}
			ORDER BY created_at DESC`.map(toCapturedDraft);
	}

	// Tells the owner once about a sale that still isn't an order after two hours.
	// Nobody has to answer: a later chat message or the payment can still create it.
	private async alertStuckDrafts(): Promise<void> {
		const now = Date.now();
		const stuck = this.sql<CapturedDraftRow>`
			SELECT * FROM captured_drafts
			WHERE status = 'pending' AND problem IS NOT NULL AND alerted_at IS NULL
				AND created_at < ${now - STUCK_DRAFT_MS} AND created_at > ${now - FORTY_EIGHT_HOURS_MS}
			ORDER BY created_at ASC LIMIT ${MAX_STUCK_ALERTS_PER_TICK}`.map(toCapturedDraft);
		for (const draft of stuck) {
			const lines = [
				"🟠 Чатын борлуулалт бүртгэгдээгүй",
				`👤 ${draft.customerName}${draft.phone ? ` · ${draft.phone}` : ""}`,
				`📌 ${DRAFT_PROBLEM_LABELS[draft.problem ?? "create_failed"]}`,
				...draft.items.map((i) => `• ${i.label.slice(0, 70)} ×${i.qty}`),
				...draft.unknownLabels.map((label) => `• ❓ ${label.slice(0, 70)}`),
				...(draft.quotedTotal === null ? [] : [`Чатад хэлсэн дүн: ${mnt(draft.quotedTotal)}`]),
			];
			const sent = await sendTelegramOpsNote(this.env, lines.join("\n"));
			if (sent.ok) {
				void this
					.sql`UPDATE captured_drafts SET alerted_at = ${now} WHERE draft_key = ${draft.draftKey}`;
			}
		}
	}

	// A bank transfer that names a customer but pays no order, even after their
	// chat was re-read. Reported once per transfer.
	async reportOrphanCredit(input: {
		amount: number;
		creditId: number;
		customerName?: string;
		phones: Array<string>;
	}): Promise<void> {
		const [known] = this.sql<{ credit_id: number }>`
			SELECT credit_id FROM orphan_credits WHERE credit_id = ${input.creditId}`;
		if (known !== undefined) {
			return;
		}
		void this.sql`
			INSERT INTO orphan_credits (credit_id, amount, created_at)
			VALUES (${input.creditId}, ${input.amount}, ${Date.now()})`;
		const who = [input.customerName, input.phones.join(", ")].filter(Boolean).join(" · ");
		await sendTelegramOpsNote(
			this.env,
			[
				`💸 ${mnt(input.amount)} орсон, таарах захиалга алга`,
				`👤 ${who || "Тодорхойгүй"}`,
				"Захиалга бүртгэгдээгүй эсвэл дүн нь зөрсөн байна.",
			].join("\n"),
		);
	}

	// Today's score for the evening Telegram summary.
	todayStats(): ChatSaleStats {
		const since = Date.parse(`${ubClock().date}T00:00:00+08:00`);
		const [drafts] = this.sql<{ imported: number; waiting: number }>`
			SELECT COALESCE(SUM(status = 'imported'), 0) AS imported,
				COALESCE(SUM(status = 'pending'), 0) AS waiting
			FROM captured_drafts WHERE created_at >= ${since}`;
		const [credits] = this.sql<{ n: number; total: number }>`
			SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total
			FROM orphan_credits WHERE created_at >= ${since}`;
		return {
			imported: drafts?.imported ?? 0,
			orphanCredits: credits?.n ?? 0,
			orphanTotal: credits?.total ?? 0,
			waiting: drafts?.waiting ?? 0,
		};
	}

	getCapturedDraft(draftKey: string): CapturedDraft | undefined {
		const [row] = this.sql<CapturedDraftRow>`
			SELECT * FROM captured_drafts WHERE draft_key = ${draftKey} LIMIT 1`;
		return row === undefined ? undefined : toCapturedDraft(row);
	}

	// Takes a pending draft for import. The DO runs this without awaiting, so two
	// taps can't both get it. Stale claims from a crashed worker expire after CLAIM_STALE_MS.
	claimCapturedDraft(draftKey: string): CapturedDraft | undefined {
		const now = Date.now();
		this.releaseStaleClaims(now);
		const draft = this.getCapturedDraft(draftKey);
		if (draft?.status !== "pending") {
			return undefined;
		}
		void this.sql`
			UPDATE captured_drafts
			SET status = 'importing', claimed_at = ${now}
			WHERE draft_key = ${draftKey}`;
		return draft;
	}

	markCapturedDraft(
		draftKey: string,
		status: "dismissed" | "imported" | "pending",
		orderNumber?: string,
	): void {
		const decidedAt = status === "pending" ? null : Date.now();
		void this.sql`
			UPDATE captured_drafts
			SET status = ${status},
				order_number = COALESCE(${orderNumber ?? null}, order_number),
				decided_at = ${decidedAt},
				claimed_at = NULL
			WHERE draft_key = ${draftKey}`;
	}

	private releaseStaleClaims(now: number): void {
		const staleBefore = now - CLAIM_STALE_MS;
		void this.sql`
			UPDATE captured_drafts
			SET status = 'pending', claimed_at = NULL
			WHERE status = 'importing' AND (claimed_at IS NULL OR claimed_at < ${staleBefore})`;
	}

	adminStatus() {
		const [countRow] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM bridge_chats`;
		const recent = this.sql<{
			conversation_id: string;
			last_order_count: number;
			updated_at: number;
			updated_time: string;
		}>`
			SELECT conversation_id, last_order_count, updated_at, updated_time
			FROM bridge_chats ORDER BY updated_at DESC LIMIT 20`;
		return {
			accountId: this.env.BRIDGE_ACCOUNT_ID ?? null,
			mode: this.env.BRIDGE_MODE ?? "off",
			model: this.env.BRIDGE_MODEL ?? "gpt-6.1-terra",
			recent,
			trackedChats: countRow?.n ?? 0,
			watermark: this.getMeta("watermark"),
		};
	}

	private ensureWatermark(): string {
		const existing = this.getMeta("watermark");
		if (existing !== null) {
			return existing;
		}
		const initial = new Date(Date.now() - INITIAL_LOOKBACK_MS).toISOString();
		this.setMeta("watermark", initial);
		return initial;
	}

	private getMeta(key: string): string | null {
		const [row] = this.sql<{ value: string }>`SELECT value FROM bridge_meta WHERE key = ${key}`;
		return row?.value ?? null;
	}

	private setMeta(key: string, value: string): void {
		void this.sql`
			INSERT INTO bridge_meta (key, value) VALUES (${key}, ${value})
			ON CONFLICT (key) DO UPDATE SET value = ${value}`;
	}

	private async listChangedConversations(accountId: string, watermarkMs: number) {
		const url = `${zernioBaseUrl(this.env)}/v1/inbox/conversations?accountId=${encodeURIComponent(accountId)}&limit=50`;
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${this.env.ZERNIO_API_KEY}` },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) {
			throw new Error(`Zernio list conversations failed: ${res.status}`);
		}
		const parsed = v.parse(conversationListSchema, await res.json());
		return parsed.data
			.filter((c) => Date.parse(c.updatedTime) > watermarkMs)
			.toSorted((a, b) => Date.parse(a.updatedTime) - Date.parse(b.updatedTime))
			.slice(0, MAX_CHATS_PER_TICK);
	}

	private async loadCatalog(): Promise<Array<CatalogProduct>> {
		if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) {
			return this.catalogCache.products;
		}
		const client = botClient(this.env);
		if (!client) {
			throw new Error("ADMIN_BOT_TOKEN is required to load catalog for OrderBridge");
		}
		const [products, brands] = await Promise.all([
			client.product.getAllProducts.query(),
			client.brands.getAllBrands.query(),
		]);
		const brandNameById = new Map(brands.map((b) => [b.id, b.name]));
		const catalog: Array<CatalogProduct> = products.map((p) => ({
			amount: p.amount,
			brand: brandNameById.get(p.brandId) ?? "",
			compare_at_price: p.compareAtPrice,
			id: p.id,
			name: p.name,
			name_mn: p.name_mn,
			potency: p.potency,
			price: p.price,
			status: p.status,
		}));
		this.catalogCache = { at: Date.now(), products: catalog };
		return catalog;
	}

	private async fetchChatMessages(
		accountId: string,
		conversationId: string,
		requireRecentHuman: boolean,
		since: number,
	): Promise<{
		latestMsgId: string | null;
		messages: Array<ChatMessage>;
		priorPhone?: string;
		priorPhoneAtMs?: number;
		priorSnippets: Array<string>;
		skippedHuman?: boolean;
	}> {
		const url =
			`${zernioBaseUrl(this.env)}/v1/inbox/conversations/${encodeURIComponent(conversationId)}/messages` +
			`?accountId=${encodeURIComponent(accountId)}&sortOrder=desc&limit=100`;
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${this.env.ZERNIO_API_KEY}` },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) {
			throw new Error(`Zernio list messages failed: ${res.status}`);
		}
		const parsed = v.parse(messageListSchema, await res.json());
		const all = parsed.messages.toSorted(
			(a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
		);
		const latestMsgId = all.at(-1)?.id ?? null;
		const older = all.filter((m) => Date.parse(m.createdAt) <= since);
		const sorted = all.filter((m) => Date.parse(m.createdAt) > since);
		const { priorPhone, priorPhoneAtMs, priorSnippets } = extractPriorCustomerHints(older);
		if (requireRecentHuman) {
			const cutoff = Date.now() - SEVENTY_TWO_HOURS_MS;
			const hasHuman = sorted.some((m) => {
				if (m.direction !== "outgoing" || Date.parse(m.createdAt) < cutoff) {
					return false;
				}
				if (m.message && META_AUTO_GREET_RE.test(m.message)) {
					return false;
				}
				return m.sentVia === "human" || (m.sentVia === null && m.senderName === "You");
			});
			if (!hasHuman) {
				return {
					latestMsgId,
					messages: [],
					priorPhone,
					priorPhoneAtMs,
					priorSnippets,
					skippedHuman: true,
				};
			}
		}
		// Keep the newest MAX_PHOTOS_PER_CHAT non-sticker images so long repeat-buyer
		// threads never spend their photo budget on old months and miss today's receipt.
		const photoCandidates: Array<{ msgIndex: number; url: string }> = [];
		for (const [msgIndex, m] of sorted.entries()) {
			for (const a of m.attachments ?? []) {
				if (a.type === "image" && a.url && !a.url.includes("/t39.1997-6/")) {
					photoCandidates.push({ msgIndex, url: a.url });
				}
			}
		}
		const selectedPhotos = photoCandidates.slice(-MAX_PHOTOS_PER_CHAT);
		const photosByMsg = new Map<number, ChatMessage["photos"]>();
		for (const candidate of selectedPhotos) {
			const photo = await downloadPhoto(candidate.url);
			if (photo) {
				const list = photosByMsg.get(candidate.msgIndex);
				if (list) {
					list.push(photo);
				} else {
					photosByMsg.set(candidate.msgIndex, [photo]);
				}
			}
		}
		const messages: Array<ChatMessage> = sorted.map((m, msgIndex) => ({
			at: m.createdAt,
			direction: m.direction,
			id: m.id,
			photos: photosByMsg.get(msgIndex) ?? [],
			text: (m.message ?? "").trim(),
		}));
		return { latestMsgId, messages, priorPhone, priorPhoneAtMs, priorSnippets };
	}

	private async resolveKnownCustomer(input: {
		accountId: string;
		bankPhone?: string;
		conversationId: string;
		customerName: string;
		priorPhone?: string;
		priorPhoneAtMs?: number;
		priorSnippets: Array<string>;
	}): Promise<KnownCustomerProfile | undefined> {
		const ingress = await getAgentByName(this.env.Ingress, "default");
		const phone =
			input.bankPhone ??
			input.priorPhone ??
			(await ingress.resolveConversationPhone(input.conversationId));
		if (!phone || !PHONE_RE.test(phone)) {
			return undefined;
		}
		if (input.priorPhone) {
			await ingress
				.recordPhoneConversation({
					accountId: input.accountId,
					conversationId: input.conversationId,
					customerName: input.customerName,
					phone: input.priorPhone,
					updatedAt: input.priorPhoneAtMs ?? 0,
				})
				.catch(() => {});
		}
		const client = botClient(this.env);
		const saved =
			client === undefined
				? undefined
				: await client.customer.getCustomerByPhone
						.query({ phone: Number(phone) }, { signal: withTimeout() })
						.catch(() => undefined);
		const address = saved?.address?.trim() || undefined;
		return {
			address,
			phone,
			priorSnippets: address ? undefined : input.priorSnippets,
		};
	}

	private async syncCustomerAddress(phone: string, address: string): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined || !PHONE_RE.test(phone) || address.trim().length < 6) {
			return;
		}
		const phoneNum = Number(phone);
		const existing = await client.customer.getCustomerByPhone
			.query({ phone: phoneNum }, { signal: withTimeout() })
			.catch(() => undefined);
		if (existing === undefined) {
			await client.customer.addUser
				.mutate({ address: address.trim(), phone: phoneNum }, { signal: withTimeout() })
				.catch(() => {});
		} else if (!existing.address || existing.address.trim().length < 6) {
			await client.customer.updateCustomer
				.mutate({ address: address.trim(), phone: phoneNum }, { signal: withTimeout() })
				.catch(() => {});
		}
	}

	// Keeps one pending draft per (chat, phone, agreed total) for sales from the
	// last 72h that the DB doesn't already have. Pending drafts the latest read no
	// longer supports (cancelled, re-quoted, or since entered in the DB) are superseded.
	private async saveManualDrafts(
		conversationId: string,
		customerName: string,
		catalog: Array<CatalogProduct>,
		messages: Array<ChatMessage>,
		orders: Array<ExtractedOrder>,
		creditAmount?: number,
		knownCustomer?: KnownCustomerProfile,
	): Promise<Map<ExtractedOrder, string>> {
		const byId = new Map(catalog.map((p) => [p.id, p]));
		const now = Date.now();
		this.releaseStaleClaims(now);
		const keep = new Set<string>();
		const imported = new Map<ExtractedOrder, string>();
		for (const order of orders) {
			const draft = draftFromOrder(order, messages, byId, now, knownCustomer);
			if (draft === null) {
				continue;
			}
			const bankAmount = draftBankAmount(draft, creditAmount);
			if (await this.alreadyInStore(draft, now, bankAmount)) {
				continue;
			}
			if (draft.address !== knownCustomer?.address) {
				await this.syncCustomerAddress(draft.phone, draft.address);
			}
			const draftKey = `${conversationId}:${draft.phone}:${draftAgreedTotal(draft)}`;
			const itemsJson = JSON.stringify(draft.items);
			const paymentSentInt = draft.paymentSent ? 1 : 0;
			const unmatchedInt = draft.hasUnmatchedItems ? 1 : 0;
			const pickupInt = draft.pickup ? 1 : 0;
			const problem = draftProblem(draft, bankAmount) ?? null;
			const guessedJson = JSON.stringify(draft.guessedLabels);
			const unknownJson = JSON.stringify(draft.unknownLabels);
			keep.add(draftKey);
			void this.sql`
				INSERT INTO captured_drafts (
					draft_key, conversation_id, customer_name, phone, address, items_json,
					quoted_total, delivery_fee, payment_sent, has_unmatched_items, pickup, problem,
					guessed_labels, unknown_labels, status, created_at
				) VALUES (
					${draftKey}, ${conversationId}, ${customerName}, ${draft.phone}, ${draft.address},
					${itemsJson}, ${draft.quotedTotal}, ${draft.deliveryFee}, ${paymentSentInt}, ${unmatchedInt},
					${pickupInt}, ${problem}, ${guessedJson}, ${unknownJson}, 'pending', ${now}
				)
				ON CONFLICT (draft_key) DO UPDATE SET
					customer_name = ${customerName},
					address = ${draft.address},
					items_json = ${itemsJson},
					delivery_fee = ${draft.deliveryFee},
					payment_sent = ${paymentSentInt},
					has_unmatched_items = ${unmatchedInt},
					pickup = ${pickupInt},
					problem = ${problem},
					guessed_labels = ${guessedJson},
					unknown_labels = ${unknownJson},
					status = 'pending'
				WHERE status IN ('pending', 'superseded')`;
			const orderNumber = await this.autoImport(draftKey, bankAmount);
			if (orderNumber !== undefined) {
				imported.set(order, orderNumber);
			}
		}
		const pending = this.sql<{ draft_key: string }>`
			SELECT draft_key FROM captured_drafts
			WHERE conversation_id = ${conversationId} AND status = 'pending'`;
		for (const { draft_key } of pending) {
			if (!keep.has(draft_key)) {
				void this
					.sql`UPDATE captured_drafts SET status = 'superseded' WHERE draft_key = ${draft_key}`;
			}
		}
		return imported;
	}

	// Creates an unpaid COD order in Postgres (status: pending, ready for the
	// admin dashboard to send to TU Delivery). If a matching Khan Bank credit
	// already arrived, addOrder retroactively confirms payment on creation;
	// otherwise the order stays pending until the bank SMS arrives. Drafts with
	// a problem wait for the chat to settle it, and show in /courier meanwhile.
	private async autoImport(draftKey: string, bankAmount?: number): Promise<string | undefined> {
		const draft = this.getCapturedDraft(draftKey);
		if (draft?.status !== "pending") {
			return undefined;
		}
		const fields = {
			agreed_total: draftAgreedTotal(draft, bankAmount),
			conversation: draft.conversationId,
			event: "bridge_draft" as const,
			quoted_total: draft.quotedTotal,
		};
		const problem = draftProblem(draft, bankAmount);
		if (problem !== undefined) {
			log({ ...fields, outcome: problem });
			return undefined;
		}
		if (this.claimCapturedDraft(draftKey) === undefined) {
			return undefined;
		}
		try {
			const orderNumber = await createDraftOrder(this.env, draft, "auto", bankAmount);
			this.markCapturedDraft(draftKey, "imported", orderNumber);
			log({ ...fields, order_number: orderNumber, outcome: "auto_imported" });
			return orderNumber;
		} catch (error) {
			this.markCapturedDraft(draftKey, "pending");
			void this
				.sql`UPDATE captured_drafts SET problem = 'create_failed' WHERE draft_key = ${draftKey}`;
			logError({ ...fields, error: errorFields(error), outcome: "error" });
			return undefined;
		}
	}

	// Whether the store already has this sale from the last 3 days: same phone, and
	// a shared product or the same total. A different order by the same customer is
	// a new sale. A sale with no known product can't be told apart, so any order counts.
	private async alreadyInStore(
		draft: Pick<CapturedDraft, "deliveryFee" | "items" | "phone" | "pickup" | "quotedTotal">,
		now: number,
		bankAmount?: number,
	): Promise<boolean> {
		const client = botClient(this.env);
		if (client === undefined || draft.phone === "") {
			return false;
		}
		const productIds = new Set(draft.items.map((i) => i.productId));
		const total = draftAgreedTotal(draft, bankAmount);
		const existing = await client.order.getPaginatedOrders
			.query(
				{
					createdAfter: new Date(now - SEVENTY_TWO_HOURS_MS),
					includeAllStatuses: true,
					page: 1,
					pageSize: 10,
					searchTerm: draft.phone,
				},
				{ signal: withTimeout() },
			)
			.catch(() => undefined);
		return (
			existing?.orders.some(
				(o) =>
					String(o.customerPhone) === draft.phone &&
					o.status !== "cancelled" &&
					(productIds.size === 0 ||
						amountMatchesOrder(total, o.total) ||
						o.products.some((p) => productIds.has(p.productId))),
			) ?? false
		);
	}

	// When Mom explicitly confirms payment in chat (outgoing ADMIN reply after receipt),
	// enqueue durable reconciliation evidence so transient API failures retry on later
	// ticks and an already-paid order's evidence can never confirm a newer unpaid order.
	private async reconcilePaidOrders(
		conversationId: string,
		messages: Array<ChatMessage>,
		orders: Array<ExtractedOrder>,
		importedOrders: Map<ExtractedOrder, string>,
		knownCustomer?: KnownCustomerProfile,
	): Promise<void> {
		const now = Date.now();
		const keepKeys = new Set<string>();
		for (const order of orders) {
			const candidate = this.extractPaymentEvidence(conversationId, messages, order, knownCustomer);
			if (candidate === undefined || this.isEvidenceReconciled(candidate.evidenceKey)) {
				continue;
			}
			const importedOrderNumber = importedOrders.get(order);
			if (importedOrderNumber !== undefined) {
				const handled = await this.reconcileJustImportedOrder(
					conversationId,
					importedOrderNumber,
					candidate,
					now,
				);
				if (handled) {
					continue;
				}
			}
			keepKeys.add(candidate.evidenceKey);
			void this.sql`
				INSERT INTO pending_payment_reconciles (
					evidence_key, conversation_id, phone, observed_amount,
					confirmed_at_ms, order_confirmed_at_ms, attempts, last_error, created_at, updated_at
				) VALUES (
					${candidate.evidenceKey}, ${conversationId}, ${candidate.phone}, ${candidate.observedAmount},
					${candidate.confirmedAtMs}, ${candidate.orderConfirmedAtMs}, 0, NULL, ${now}, ${now}
				)
				ON CONFLICT (evidence_key) DO UPDATE SET
					phone = ${candidate.phone},
					observed_amount = ${candidate.observedAmount},
					confirmed_at_ms = ${candidate.confirmedAtMs},
					order_confirmed_at_ms = ${candidate.orderConfirmedAtMs},
					updated_at = ${now}`;
		}
		const existingPending = this.sql<{ evidence_key: string }>`
			SELECT evidence_key FROM pending_payment_reconciles
			WHERE conversation_id = ${conversationId}`;
		for (const { evidence_key } of existingPending) {
			if (!keepKeys.has(evidence_key)) {
				void this.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${evidence_key}`;
			}
		}
		await this.retryPendingPaymentReconciles(conversationId);
	}

	// Ties a delayed auto-imported order directly to its own admin payment
	// acknowledgement without weakening PAYMENT_CLOCK_SKEW_MS for unrelated orders.
	private async reconcileJustImportedOrder(
		conversationId: string,
		orderNumber: string,
		candidate: {
			confirmedAtMs: number;
			evidenceKey: string;
			observedAmount: number;
			orderConfirmedAtMs: number;
			phone: string;
		},
		now: number,
	): Promise<boolean> {
		const client = botClient(this.env);
		if (client === undefined) {
			return false;
		}
		const res = await client.order.getPaginatedOrders
			.query(
				{
					includeAllStatuses: true,
					page: 1,
					pageSize: 5,
					searchTerm: orderNumber,
				},
				{ signal: withTimeout() },
			)
			.catch(() => undefined);
		const order = res?.orders.find((o) => o.orderNumber === orderNumber);
		if (
			order === undefined ||
			order.paymentNumber === null ||
			!amountMatchesOrder(candidate.observedAmount, order.total)
		) {
			return false;
		}
		if (order.paymentStatus === "success") {
			await this.syncPaidThreadSilently(orderNumber, candidate.phone);
			this.markEvidenceReconciled(
				candidate.evidenceKey,
				conversationId,
				orderNumber,
				order.paymentNumber,
				now,
			);
			return true;
		}
		await this.confirmMatchedPayment(
			client,
			{
				attempts: 0,
				confirmed_at_ms: candidate.confirmedAtMs,
				conversation_id: conversationId,
				created_at: now,
				evidence_key: candidate.evidenceKey,
				last_error: null,
				observed_amount: candidate.observedAmount,
				order_confirmed_at_ms: candidate.orderConfirmedAtMs,
				phone: candidate.phone,
				updated_at: now,
			},
			{ orderNumber, paymentNumber: order.paymentNumber, total: order.total },
			now,
		);
		return this.isEvidenceReconciled(candidate.evidenceKey);
	}

	private extractPaymentEvidence(
		conversationId: string,
		messages: Array<ChatMessage>,
		order: ExtractedOrder,
		knownCustomer?: KnownCustomerProfile,
	):
		| {
				confirmedAtMs: number;
				evidenceKey: string;
				observedAmount: number;
				orderConfirmedAtMs: number;
				phone: string;
		  }
		| undefined {
		const confirmedMsg = confirmedAdminMessage(messages, order);
		if (confirmedMsg === undefined) {
			return undefined;
		}
		const phone = normalizePhone(order.phone ?? "") || normalizePhone(knownCustomer?.phone ?? "");
		const observedAmount = order.paidAmount ?? order.quotedTotal;
		if (!PHONE_RE.test(phone) || !isPositiveAmount(observedAmount)) {
			return undefined;
		}
		const confirmedAtMs = Date.parse(confirmedMsg.at);
		const orderConfirmedAtMs = Date.parse(messages[order.confirmedAtMsg]?.at ?? confirmedMsg.at);
		if (!Number.isFinite(confirmedAtMs) || !Number.isFinite(orderConfirmedAtMs)) {
			return undefined;
		}
		return {
			confirmedAtMs,
			evidenceKey: `${conversationId}:${confirmedMsg.id ?? confirmedMsg.at}`,
			observedAmount: Math.round(observedAmount),
			orderConfirmedAtMs,
			phone,
		};
	}

	private isEvidenceReconciled(evidenceKey: string): boolean {
		const [row] = this.sql<{ evidence_key: string }>`
			SELECT evidence_key FROM reconciled_payments WHERE evidence_key = ${evidenceKey} LIMIT 1`;
		return row !== undefined;
	}

	private markEvidenceReconciled(
		evidenceKey: string,
		conversationId: string,
		orderNumber: string,
		paymentNumber: string,
		now: number,
	): void {
		void this.sql`
			INSERT INTO reconciled_payments (
				evidence_key, conversation_id, order_number, payment_number, reconciled_at
			) VALUES (${evidenceKey}, ${conversationId}, ${orderNumber}, ${paymentNumber}, ${now})
			ON CONFLICT (evidence_key) DO NOTHING`;
		void this.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${evidenceKey}`;
	}

	private async retryPendingPaymentReconciles(conversationId?: string): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			return;
		}
		const now = Date.now();
		const rows =
			conversationId === undefined
				? this.sql<PendingPaymentReconcileRow>`
					SELECT * FROM pending_payment_reconciles ORDER BY created_at ASC LIMIT 20`
				: this.sql<PendingPaymentReconcileRow>`
					SELECT * FROM pending_payment_reconciles
					WHERE conversation_id = ${conversationId} ORDER BY created_at ASC LIMIT 20`;
		for (const row of rows) {
			await this.processPendingPaymentReconcile(client, row, now);
		}
	}

	private async processPendingPaymentReconcile(
		client: NonNullable<ReturnType<typeof botClient>>,
		row: PendingPaymentReconcileRow,
		now: number,
	): Promise<void> {
		if (
			this.isEvidenceReconciled(row.evidence_key) ||
			now - row.created_at > SEVENTY_TWO_HOURS_MS ||
			row.attempts >= MAX_RECONCILE_ATTEMPTS
		) {
			void this
				.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${row.evidence_key}`;
			return;
		}
		const lookup = await this.findOrderForPaymentEvidence(client, row, now);
		if (lookup.kind === "match") {
			await this.confirmMatchedPayment(client, row, lookup.match, now);
			return;
		}
		await this.handleNonMatchLookup(row, lookup, now);
	}

	private async handleNonMatchLookup(
		row: PendingPaymentReconcileRow,
		lookup:
			| { error: unknown; kind: "error" }
			| { kind: "already_paid_match"; orderNumber: string; paymentNumber: string }
			| { kind: "ambiguous" }
			| { kind: "none" }
			| { kind: "stale_evidence"; orderNumber: string },
		now: number,
	): Promise<void> {
		if (lookup.kind === "error") {
			const err = errorFields(lookup.error);
			this.bumpPendingReconcile(row, err.message, now);
			logError({
				conversation: row.conversation_id,
				error: err,
				event: "bridge_paid",
				outcome: "error",
			});
			return;
		}
		if (lookup.kind === "already_paid_match") {
			try {
				await this.syncPaidThreadSilently(lookup.orderNumber, row.phone);
				this.markEvidenceReconciled(
					row.evidence_key,
					row.conversation_id,
					lookup.orderNumber,
					lookup.paymentNumber,
					now,
				);
				log({
					conversation: row.conversation_id,
					event: "bridge_paid",
					order_number: lookup.orderNumber,
					outcome: "already_paid_match",
					payment_number: lookup.paymentNumber,
				});
			} catch (error) {
				const err = errorFields(error);
				this.bumpPendingReconcile(row, err.message, now);
				logError({
					conversation: row.conversation_id,
					error: err,
					event: "bridge_paid",
					order_number: lookup.orderNumber,
					outcome: "error",
					payment_number: lookup.paymentNumber,
				});
			}
			return;
		}
		if (lookup.kind === "stale_evidence") {
			void this
				.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${row.evidence_key}`;
			log({
				conversation: row.conversation_id,
				event: "bridge_paid",
				order_number: lookup.orderNumber,
				outcome: "stale_evidence",
			});
			return;
		}
		if (lookup.kind === "ambiguous") {
			log({ conversation: row.conversation_id, event: "bridge_paid", outcome: "ambiguous" });
		}
		if (row.attempts + 1 >= MAX_NO_MATCH_ATTEMPTS) {
			void this
				.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${row.evidence_key}`;
		} else {
			this.bumpPendingReconcile(row, lookup.kind, now);
		}
	}

	private async confirmMatchedPayment(
		client: NonNullable<ReturnType<typeof botClient>>,
		row: PendingPaymentReconcileRow,
		match: { orderNumber: string; paymentNumber: string; total: number },
		now: number,
	): Promise<void> {
		if (!amountMatchesOrder(row.observed_amount, match.total)) {
			void this
				.sql`DELETE FROM pending_payment_reconciles WHERE evidence_key = ${row.evidence_key}`;
			log({
				conversation: row.conversation_id,
				event: "bridge_paid",
				order_number: match.orderNumber,
				outcome: "amount_mismatch",
				payment_number: match.paymentNumber,
				total: match.total,
			});
			return;
		}
		try {
			await client.payment.confirmTransferPayment.mutate(
				{ paymentNumber: match.paymentNumber },
				{ signal: withTimeout() },
			);
			await this.syncPaidThreadSilently(match.orderNumber, row.phone);
			this.markEvidenceReconciled(
				row.evidence_key,
				row.conversation_id,
				match.orderNumber,
				match.paymentNumber,
				now,
			);
			log({
				conversation: row.conversation_id,
				event: "bridge_paid",
				order_number: match.orderNumber,
				outcome: "confirmed",
				payment_number: match.paymentNumber,
				total: match.total,
			});
		} catch (error) {
			const err = errorFields(error);
			this.bumpPendingReconcile(row, err.message, now);
			logError({
				conversation: row.conversation_id,
				error: err,
				event: "bridge_paid",
				order_number: match.orderNumber,
				outcome: "error",
				payment_number: match.paymentNumber,
				total: match.total,
			});
		}
	}

	private bumpPendingReconcile(row: PendingPaymentReconcileRow, reason: string, now: number): void {
		void this.sql`
			UPDATE pending_payment_reconciles
			SET attempts = attempts + 1, last_error = ${reason.slice(0, 300)}, updated_at = ${now}
			WHERE evidence_key = ${row.evidence_key}`;
	}

	private async findOrderForPaymentEvidence(
		client: NonNullable<ReturnType<typeof botClient>>,
		row: PendingPaymentReconcileRow,
		now: number,
	): Promise<
		| { error: unknown; kind: "error" }
		| { kind: "already_paid_match"; orderNumber: string; paymentNumber: string }
		| { kind: "ambiguous" }
		| {
				kind: "match";
				match: { orderNumber: string; paymentNumber: string; total: number };
		  }
		| { kind: "none" }
		| { kind: "stale_evidence"; orderNumber: string }
	> {
		let res: Awaited<ReturnType<typeof client.order.getPaginatedOrders.query>>;
		try {
			res = await client.order.getPaginatedOrders.query(
				{
					createdAfter: new Date(now - SEVEN_DAYS_MS),
					includeAllStatuses: true,
					page: 1,
					pageSize: 10,
					searchTerm: row.phone,
				},
				{ signal: withTimeout() },
			);
		} catch (error) {
			return { error, kind: "error" };
		}
		const active = res.orders.filter(
			(o) =>
				String(o.customerPhone) === row.phone &&
				o.status !== "cancelled" &&
				o.status !== "refunded",
		);
		const alreadyPaid = active.find((o) => {
			if (o.paymentStatus !== "success" || !amountMatchesOrder(row.observed_amount, o.total)) {
				return false;
			}
			const createdMs = toTimestampMs(o.createdAt);
			return (
				createdMs >= row.order_confirmed_at_ms - PAID_ORDER_BEFORE_WINDOW_MS &&
				createdMs <= row.order_confirmed_at_ms + PAID_ORDER_AFTER_WINDOW_MS &&
				createdMs <= row.confirmed_at_ms + PAYMENT_CLOCK_SKEW_MS
			);
		});
		const unpaid = active.filter(
			(o) =>
				o.paymentProvider === "transfer" &&
				o.paymentStatus !== "success" &&
				o.paymentNumber !== null,
		);
		const eligible = unpaid.filter(
			(o) => toTimestampMs(o.createdAt) <= row.confirmed_at_ms + PAYMENT_CLOCK_SKEW_MS,
		);
		if (alreadyPaid !== undefined) {
			if (eligible.length > 0) {
				return { kind: "ambiguous" };
			}
			return {
				kind: "already_paid_match",
				orderNumber: alreadyPaid.orderNumber,
				paymentNumber: alreadyPaid.paymentNumber ?? "",
			};
		}
		if (eligible.length === 0) {
			const newer = unpaid[0];
			return newer === undefined
				? { kind: "none" }
				: { kind: "stale_evidence", orderNumber: newer.orderNumber };
		}
		const first = eligible[0];
		if (eligible.length > 1 || first === undefined || first.paymentNumber === null) {
			return { kind: "ambiguous" };
		}
		return {
			kind: "match",
			match: {
				orderNumber: first.orderNumber,
				paymentNumber: first.paymentNumber,
				total: first.total,
			},
		};
	}

	private async syncPaidThreadSilently(orderNumber: string, phone: string): Promise<void> {
		const ingress = await getAgentByName(this.env.Ingress, "default");
		const threadId = await ingress.resolveOrderThread(orderNumber, phone);
		if (threadId !== undefined) {
			const conv = await getAgentByName(this.env.Conversation, threadId);
			await conv.notifyOrderPaid({ orderNumber, silent: true });
		}
	}

	// The model reads only the last 3 days, and nothing from before a dismissed
	// draft, so dismissed orders aren't re-created while imported orders remain
	// visible within the 72h window for evening payment reconciliation.
	private extractSince(conversationId: string): number {
		const [row] = this.sql<{ at: number | null }>`
			SELECT MAX(decided_at) AS at FROM captured_drafts
			WHERE conversation_id = ${conversationId} AND status = 'dismissed'`;
		return Math.max(Date.now() - SEVENTY_TWO_HOURS_MS, row?.at ?? 0);
	}

	private recordBridgeChat(input: {
		conversationId: string;
		latestMsgId: string | null;
		now: number;
		orderCount: number;
		orderHash: string;
		updatedTime: string;
	}): void {
		void this.sql`
			INSERT INTO bridge_chats (
				conversation_id, updated_time, last_msg_id, last_order_hash, last_order_count, updated_at
			) VALUES (
				${input.conversationId}, ${input.updatedTime}, ${input.latestMsgId},
				${input.orderHash}, ${input.orderCount}, ${input.now}
			)
			ON CONFLICT (conversation_id) DO UPDATE SET
				updated_time = ${input.updatedTime},
				last_msg_id = ${input.latestMsgId},
				last_order_hash = ${input.orderHash},
				last_order_count = ${input.orderCount},
				updated_at = ${input.now}`;
	}

	private logBridgeShadow(input: {
		conversationId: string;
		messages: Array<ChatMessage>;
		modelId: string;
		ms: number;
		orders: Array<ExtractedOrder>;
		usage: {
			inputTokenDetails?: { cacheReadTokens?: number };
			inputTokens?: number;
			outputTokens?: number;
		};
	}): void {
		log({
			conversation: input.conversationId,
			event: "bridge_shadow",
			messages: input.messages.length,
			model: input.modelId,
			ms: input.ms,
			order_summaries: input.orders.map(summarizeOrder),
			orders: input.orders.length,
			photos: input.messages.reduce((sum, m) => sum + m.photos.length, 0),
			tokens_cached: input.usage.inputTokenDetails?.cacheReadTokens ?? 0,
			tokens_in: input.usage.inputTokens ?? 0,
			tokens_out: input.usage.outputTokens ?? 0,
		});
	}

	private async processConversation(input: {
		accountId: string;
		bankAmount?: number;
		bankPhone?: string;
		bypassHumanGate?: boolean;
		catalog: Array<CatalogProduct>;
		conversationId: string;
		customerName: string;
		forceExtract?: boolean;
		managedByBot: boolean;
		model: ReturnType<typeof createBridgeModel>["model"];
		modelId: string;
		updatedTime: string;
	}): Promise<{ changed: boolean; extracted: boolean }> {
		const [prev] = this.sql<{
			last_msg_id: string | null;
			last_order_hash: string | null;
		}>`
			SELECT last_msg_id, last_order_hash FROM bridge_chats
			WHERE conversation_id = ${input.conversationId}`;

		const requireRecentHuman = input.managedByBot && input.bypassHumanGate !== true;
		const { latestMsgId, messages, priorPhone, priorPhoneAtMs, priorSnippets, skippedHuman } =
			await this.fetchChatMessages(
				input.accountId,
				input.conversationId,
				requireRecentHuman,
				this.extractSince(input.conversationId),
			);
		const unchangedMsg =
			!input.forceExtract && latestMsgId !== null && prev?.last_msg_id === latestMsgId;
		if (skippedHuman || messages.length === 0 || unchangedMsg) {
			return { changed: false, extracted: false };
		}

		const knownCustomer = await this.resolveKnownCustomer({
			accountId: input.accountId,
			bankPhone: input.bankPhone,
			conversationId: input.conversationId,
			customerName: input.customerName,
			priorPhone,
			priorPhoneAtMs,
			priorSnippets,
		});
		const t0 = Date.now();
		const { orders, usage } = await extractOrders({
			catalog: input.catalog,
			knownCustomer,
			messages,
			model: input.model,
			reasoningEffort: "low",
		});
		const orderHash = await hashOrders(orders);
		const changed =
			orders.length > 0 && (input.forceExtract === true || orderHash !== prev?.last_order_hash);
		this.recordBridgeChat({
			conversationId: input.conversationId,
			latestMsgId,
			now: Date.now(),
			orderCount: orders.length,
			orderHash,
			updatedTime: input.updatedTime,
		});

		if (changed) {
			await this.recordExtractedPhones(
				input.accountId,
				input.conversationId,
				input.customerName,
				messages,
				orders,
			);
			if (input.managedByBot) {
				const importedOrders = await this.saveManualDrafts(
					input.conversationId,
					input.customerName,
					input.catalog,
					messages,
					orders,
					input.bankAmount,
					knownCustomer,
				);
				await this.reconcilePaidOrders(
					input.conversationId,
					messages,
					orders,
					importedOrders,
					knownCustomer,
				);
			}
			this.logBridgeShadow({
				conversationId: input.conversationId,
				messages,
				modelId: input.modelId,
				ms: Date.now() - t0,
				orders,
				usage,
			});
		}
		return { changed, extracted: true };
	}

	private async recordExtractedPhones(
		accountId: string,
		conversationId: string,
		customerName: string,
		messages: Array<ChatMessage>,
		orders: Array<ExtractedOrder>,
	): Promise<void> {
		const phoneTimestamps = new Map<string, number>();
		const bump = (phone: string, atMs: number) => {
			if (!PHONE_RE.test(phone) || !Number.isFinite(atMs) || atMs <= 0) {
				return;
			}
			const prev = phoneTimestamps.get(phone);
			if (prev === undefined || atMs > prev) {
				phoneTimestamps.set(phone, Math.trunc(atMs));
			}
		};
		for (const msg of messages) {
			if (msg.direction !== "incoming") {
				continue;
			}
			const atMs = Date.parse(msg.at);
			for (const phone of phonesInText(msg.text)) {
				bump(phone, atMs);
			}
		}
		for (const order of orders) {
			const phone = normalizePhone(order.phone ?? "");
			if (!PHONE_RE.test(phone) || phoneTimestamps.has(phone)) {
				continue;
			}
			const anchorAt = orderAnchorAt(order, messages);
			if (anchorAt !== undefined) {
				bump(phone, Date.parse(anchorAt));
			}
		}
		if (phoneTimestamps.size === 0) {
			return;
		}
		const ingress = await getAgentByName(this.env.Ingress, "default");
		for (const [phone, updatedAt] of phoneTimestamps) {
			await ingress
				.recordPhoneConversation({ accountId, conversationId, customerName, phone, updatedAt })
				.catch(() => {});
		}
	}
}

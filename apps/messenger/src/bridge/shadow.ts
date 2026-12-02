import { createOpenAI } from "@ai-sdk/openai";
import { Agent, getAgentByName } from "agents";
import * as v from "valibot";
import { normalizePhone, PHONE_RE } from "../cart";
import { amountMatchesOrder } from "../conversation-payments";
import { accountIds, type Env, zernioBaseUrl } from "../env";
import { errorFields, log, logError } from "../log";
import { TSOGZOLMAA_CONVERSATION_ID } from "../ops";
import { botClient, withTimeout } from "../store";
import { createDraftOrder, draftCatalogTotal, draftMatchesQuote } from "./drafts";
import {
	type CatalogProduct,
	type ChatMessage,
	type ExtractedOrder,
	extractOrders,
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
const TWELVE_HOURS_MS = 12 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60_000;
const SEVENTY_TWO_HOURS_MS = 72 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;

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
	items: Array<CapturedDraftItem>;
	orderNumber: string | null;
	paymentSent: boolean;
	phone: string;
	quotedTotal: number | null;
	status: string;
};

const capturedDraftItemsSchema = v.array(
	v.object({
		label: v.string(),
		price: v.number(),
		productId: v.number(),
		qty: v.number(),
	}),
);

type CapturedDraftRow = {
	address: string;
	conversation_id: string;
	created_at: number;
	customer_name: string;
	delivery_fee: number | null;
	draft_key: string;
	items_json: string;
	order_number: string | null;
	payment_sent: number | null;
	phone: string;
	quoted_total: number | null;
	status: string;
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
		items: parsed.success ? parsed.output : [],
		orderNumber: r.order_number,
		paymentSent: r.payment_sent === 1,
		phone: r.phone,
		quotedTotal: r.quoted_total,
		status: r.status,
	};
};

// An order Mom quoted in the last day, with a valid phone, an address and at least
// one active catalog item. Anything else stays out of the review list.
const draftFromOrder = (
	order: ExtractedOrder,
	messages: Array<ChatMessage>,
	byId: Map<number, CatalogProduct>,
	now: number,
) => {
	const quotedAt = order.quotedAtMsg === null ? undefined : messages[order.quotedAtMsg]?.at;
	if (
		order.cancelled ||
		order.quotedTotal === null ||
		quotedAt === undefined ||
		now - Date.parse(quotedAt) > DAY_MS
	) {
		return null;
	}
	const phone = normalizePhone(order.phone ?? "");
	const address = order.address?.trim() ?? "";
	const items: Array<CapturedDraftItem> = order.items.flatMap((item) => {
		const prod = item.productId === null ? undefined : byId.get(item.productId);
		return prod?.status === "active"
			? [{ label: prod.name, price: prod.price, productId: prod.id, qty: Math.max(1, item.qty) }]
			: [];
	});
	if (!PHONE_RE.test(phone) || address.length < 6 || items.length === 0) {
		return null;
	}
	return {
		address,
		deliveryFee: order.deliveryFee,
		items,
		paymentSent: order.paymentSent,
		phone,
		quotedTotal: order.quotedTotal,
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

const hashOrders = async (orders: Array<ExtractedOrder>): Promise<string> => {
	const canonical = orders.map((o) => ({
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

// Polls Mom's Facebook page on a 5-minute cron and runs extractOrders over chats
// she answered by hand. Each fresh order becomes a draft. Drafts whose catalog
// total matches Mom's quote go straight into the DB, recorded as already sent to
// Tsogzolmaa because Mom forwards those herself. The rest wait in /courier. No
// customer is ever messaged from here.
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

		let watermark = this.getMeta("watermark");
		if (watermark === null) {
			watermark = new Date(Date.now() - INITIAL_LOOKBACK_MS).toISOString();
			this.setMeta("watermark", watermark);
		}
		const watermarkMs = Date.parse(watermark);

		const conversations = (await this.listChangedConversations(accountId, watermarkMs)).filter(
			(c) => c.id !== TSOGZOLMAA_CONVERSATION_ID,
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
	): Promise<{ latestMsgId: string | null; messages: Array<ChatMessage>; skippedHuman?: boolean }> {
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
		const sorted = all.filter((m) => Date.parse(m.createdAt) > since);
		if (requireRecentHuman) {
			const cutoff = Date.now() - TWELVE_HOURS_MS;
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
				return { latestMsgId, messages: [], skippedHuman: true };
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
			photos: photosByMsg.get(msgIndex) ?? [],
			text: (m.message ?? "").trim(),
		}));
		return { latestMsgId, messages };
	}

	// Keeps one pending draft per (chat, phone, quoted total) for orders Mom quoted in
	// the last day that the DB doesn't already have. Pending drafts the latest read no
	// longer supports (cancelled, re-quoted, or since entered in the DB) are superseded.
	private async saveManualDrafts(
		conversationId: string,
		customerName: string,
		catalog: Array<CatalogProduct>,
		messages: Array<ChatMessage>,
		orders: Array<ExtractedOrder>,
	): Promise<void> {
		const byId = new Map(catalog.map((p) => [p.id, p]));
		const now = Date.now();
		this.releaseStaleClaims(now);
		const keep = new Set<string>();
		for (const order of orders) {
			const draft = draftFromOrder(order, messages, byId, now);
			if (draft === null || (await this.phoneHasRecentOrder(draft.phone, now))) {
				continue;
			}
			const draftKey = `${conversationId}:${draft.phone}:${draft.quotedTotal}`;
			const itemsJson = JSON.stringify(draft.items);
			const paymentSentInt = draft.paymentSent ? 1 : 0;
			keep.add(draftKey);
			void this.sql`
				INSERT INTO captured_drafts (
					draft_key, conversation_id, customer_name, phone, address, items_json,
					quoted_total, delivery_fee, payment_sent, status, created_at
				) VALUES (
					${draftKey}, ${conversationId}, ${customerName}, ${draft.phone}, ${draft.address},
					${itemsJson}, ${draft.quotedTotal}, ${draft.deliveryFee}, ${paymentSentInt}, 'pending', ${now}
				)
				ON CONFLICT (draft_key) DO UPDATE SET
					customer_name = ${customerName},
					address = ${draft.address},
					items_json = ${itemsJson},
					delivery_fee = ${draft.deliveryFee},
					payment_sent = ${paymentSentInt},
					status = 'pending'
				WHERE status IN ('pending', 'superseded')`;
			await this.autoImport(draftKey);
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
	}

	// Puts the draft in the DB with nobody tapping anything, when the catalog
	// subtotal plus an accepted delivery fee (5k or 7k) equals Mom's exact quote
	// and the order hasn't already been paid in chat. Already-paid chats stay in
	// /courier so we never create a fake unpaid order on /courier?tab=payments.
	private async autoImport(draftKey: string): Promise<void> {
		const draft = this.getCapturedDraft(draftKey);
		if (draft?.status !== "pending") {
			return;
		}
		const catalogTotal = draftCatalogTotal(draft);
		const fields = {
			catalog_total: catalogTotal,
			conversation: draft.conversationId,
			event: "bridge_draft" as const,
			quoted_total: draft.quotedTotal,
		};
		if (draft.paymentSent) {
			log({ ...fields, outcome: "already_paid" });
			return;
		}
		if (!draftMatchesQuote(draft)) {
			log({ ...fields, outcome: "total_mismatch" });
			return;
		}
		if (this.claimCapturedDraft(draftKey) === undefined) {
			return;
		}
		try {
			const orderNumber = await createDraftOrder(this.env, draft, "auto");
			this.markCapturedDraft(draftKey, "imported", orderNumber);
			log({ ...fields, order_number: orderNumber, outcome: "auto_imported" });
		} catch (error) {
			this.markCapturedDraft(draftKey, "pending");
			logError({ ...fields, error: errorFields(error), outcome: "error" });
		}
	}

	// A bot order or an earlier import for this phone in the last 3 days means the
	// chat's order is already in the DB.
	private async phoneHasRecentOrder(phone: string, now: number): Promise<boolean> {
		const client = botClient(this.env);
		if (client === undefined) {
			return false;
		}
		const existing = await client.order.getPaginatedOrders
			.query(
				{
					createdAfter: new Date(now - SEVENTY_TWO_HOURS_MS),
					includeAllStatuses: true,
					page: 1,
					pageSize: 5,
					searchTerm: phone,
				},
				{ signal: withTimeout() },
			)
			.catch(() => undefined);
		return (
			existing?.orders.some((o) => String(o.customerPhone) === phone && o.status !== "cancelled") ??
			false
		);
	}

	// When Mom confirms payment in chat (receipt + "Za bayarlalaa", etc.),
	// extractOrders marks paymentSent = true. Reconcile that against the
	// customer's single open unpaid transfer order in Postgres silently so DB
	// stock and sales stay accurate without sending a duplicate bot reply.
	private async reconcilePaidOrders(
		conversationId: string,
		orders: Array<ExtractedOrder>,
	): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			return;
		}
		const now = Date.now();
		for (const order of orders) {
			if (order.paymentSent && !order.cancelled && order.phone !== null) {
				await this.reconcilePaidOrder(client, conversationId, order, now);
			}
		}
	}

	private async reconcilePaidOrder(
		client: NonNullable<ReturnType<typeof botClient>>,
		conversationId: string,
		order: ExtractedOrder,
		now: number,
	): Promise<void> {
		const phone = normalizePhone(order.phone ?? "");
		if (!PHONE_RE.test(phone)) {
			return;
		}
		const match = await this.findSingleUnpaidTransfer(client, phone, now, conversationId);
		if (match === undefined) {
			return;
		}
		const observedAmount = order.paidAmount ?? order.quotedTotal;
		if (!amountMatchesOrder(observedAmount, match.total)) {
			log({
				conversation: conversationId,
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
			await this.syncPaidThreadSilently(match.orderNumber, phone);
			log({
				conversation: conversationId,
				event: "bridge_paid",
				order_number: match.orderNumber,
				outcome: "confirmed",
				payment_number: match.paymentNumber,
				total: match.total,
			});
		} catch (error) {
			logError({
				conversation: conversationId,
				error: errorFields(error),
				event: "bridge_paid",
				order_number: match.orderNumber,
				outcome: "error",
				payment_number: match.paymentNumber,
				total: match.total,
			});
		}
	}

	private async findSingleUnpaidTransfer(
		client: NonNullable<ReturnType<typeof botClient>>,
		phone: string,
		now: number,
		conversationId: string,
	): Promise<{ orderNumber: string; paymentNumber: string; total: number } | undefined> {
		const res = await client.order.getPaginatedOrders
			.query(
				{
					createdAfter: new Date(now - SEVEN_DAYS_MS),
					includeAllStatuses: true,
					page: 1,
					pageSize: 10,
					searchTerm: phone,
				},
				{ signal: withTimeout() },
			)
			.catch(() => undefined);
		const unpaid = (res?.orders ?? []).filter(
			(o) =>
				String(o.customerPhone) === phone &&
				o.status !== "cancelled" &&
				o.status !== "refunded" &&
				o.paymentProvider === "transfer" &&
				o.paymentStatus !== "success" &&
				o.paymentNumber !== null,
		);
		if (unpaid.length === 0) {
			return undefined;
		}
		const first = unpaid[0];
		if (unpaid.length > 1 || first === undefined || first.paymentNumber === null) {
			log({ conversation: conversationId, event: "bridge_paid", outcome: "ambiguous" });
			return undefined;
		}
		return {
			orderNumber: first.orderNumber,
			paymentNumber: first.paymentNumber,
			total: first.total,
		};
	}

	private async syncPaidThreadSilently(orderNumber: string, phone: string): Promise<void> {
		const ingress = await getAgentByName(this.env.Ingress, "default");
		const threadId = await ingress.resolveOrderThread(orderNumber, phone);
		if (threadId !== undefined) {
			const conv = await getAgentByName(this.env.Conversation, threadId);
			await conv.notifyOrderPaid({ orderNumber, silent: true }).catch(() => {});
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

	private async processConversation(input: {
		accountId: string;
		catalog: Array<CatalogProduct>;
		conversationId: string;
		customerName: string;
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

		const { latestMsgId, messages, skippedHuman } = await this.fetchChatMessages(
			input.accountId,
			input.conversationId,
			input.managedByBot,
			this.extractSince(input.conversationId),
		);
		if (
			skippedHuman ||
			messages.length === 0 ||
			(latestMsgId !== null && prev?.last_msg_id === latestMsgId)
		) {
			return { changed: false, extracted: false };
		}

		const t0 = Date.now();
		const { orders, usage } = await extractOrders({
			catalog: input.catalog,
			messages,
			model: input.model,
			reasoningEffort: "low",
		});
		const orderHash = await hashOrders(orders);
		const changed = orders.length > 0 && orderHash !== prev?.last_order_hash;
		const now = Date.now();

		void this.sql`
			INSERT INTO bridge_chats (
				conversation_id, updated_time, last_msg_id, last_order_hash, last_order_count, updated_at
			) VALUES (
				${input.conversationId}, ${input.updatedTime}, ${latestMsgId}, ${orderHash}, ${orders.length}, ${now}
			)
			ON CONFLICT (conversation_id) DO UPDATE SET
				updated_time = ${input.updatedTime},
				last_msg_id = ${latestMsgId},
				last_order_hash = ${orderHash},
				last_order_count = ${orders.length},
				updated_at = ${now}`;

		if (changed) {
			if (input.managedByBot) {
				await this.saveManualDrafts(
					input.conversationId,
					input.customerName,
					input.catalog,
					messages,
					orders,
				);
				await this.reconcilePaidOrders(input.conversationId, orders);
			}
			log({
				conversation: input.conversationId,
				event: "bridge_shadow",
				messages: messages.length,
				model: input.modelId,
				ms: Date.now() - t0,
				order_summaries: orders.map(summarizeOrder),
				orders: orders.length,
				photos: messages.reduce((sum, m) => sum + m.photos.length, 0),
				tokens_cached: usage.inputTokenDetails?.cacheReadTokens ?? 0,
				tokens_in: usage.inputTokens ?? 0,
				tokens_out: usage.outputTokens ?? 0,
			});
		}
		return { changed, extracted: true };
	}
}

import { createZernioAdapter } from "@zernio/chat-sdk-adapter";
import { Agent, getAgentByName } from "agents";
import { createChatSdkState } from "agents/chat-sdk";
import { Chat, type Message } from "chat";
import { admit, type ZernioMessageEvent } from "./admit";
import { phonesInText } from "./cart";
import type { Conversation } from "./conversation";
import { type InboundItem, normalizeInboundItem } from "./conversation";
import type { Env } from "./env";
import { zernioBaseUrl } from "./env";
import { errorFields, log, logError } from "./log";
import {
	type ActiveHandoffRow,
	type DispatchableOrder,
	dueDigestSlot,
	fetchTodayOrders,
	formatDailySummary,
	SUMMARY_INLINE_BUTTONS,
} from "./ops";
import { purchaseConfig } from "./purchase-events";
import { type PurchaseChat, PurchaseStore, purchaseTick } from "./purchases";
import { sendTelegramOpsNote } from "./telegram";
import { typing } from "./zernio";

export type ResolvedThread = {
	customerName?: string;
	platformConversationId?: string;
	threadId?: string;
};

export type ResolvedPhoneConversation = {
	accountId: string;
	conversationId: string;
	customerName?: string;
	threadId: string;
};

export type SeedPhoneEntry = {
	accountId: string;
	conversationId: string;
	customerName?: string;
	phone: string;
	updatedAt: number;
};

const parseThreadParts = (
	threadId: string,
): { accountId: string; conversationId: string } | null => {
	const parts = threadId.split(":");
	if (parts.length < 3 || parts[0] !== "zernio") {
		return null;
	}
	const accountId = parts[1];
	const conversationId = parts.slice(2).join(":");
	return accountId && conversationId ? { accountId, conversationId } : null;
};

const referralAdId = (event: ZernioMessageEvent): string | null =>
	event.metadata?.referral?.ad_id?.trim() || null;

// Chat SDK Message -> plain serializable item for the Conversation DO. `raw`
// is the Zernio message object with the envelope's top-level `metadata` merged
// in by the adapter, so taps (postbackPayload) and platformMessageId survive.
const toEvent = (message: Message): InboundItem =>
	normalizeInboundItem({
		attachments: message.attachments.map((a) => ({ type: a.type, url: a.url })),
		id: message.id,
		raw: message.raw,
		text: message.text,
	});

// One shared ingress DO: admits (signature + filters) before Chat SDK, records
// every admitted event in the conversation's inbox, then hands the raw request
// to the Zernio adapter so Chat SDK burst handling runs unchanged.
export class Ingress extends Agent<Env> {
	private bot?: Chat<{ zernio: ReturnType<typeof createZernioAdapter> }>;
	private readonly purchases = new PurchaseStore(this);
	private purchasesRunning = false;

	onStart() {
		const zernio = createZernioAdapter({
			apiKey: this.env.ZERNIO_API_KEY,
			baseUrl: zernioBaseUrl(this.env),
			botName: "Америк Витамин",
			webhookSecret: this.env.ZERNIO_WEBHOOK_SECRET,
		});
		const bot = new Chat({
			adapters: { zernio },
			concurrency: {
				debounceMs: 2500,
				maxQueueSize: 30,
				onQueueFull: "drop-newest",
				strategy: "burst",
			},
			state: createChatSdkState(),
			userName: "amerik-vitamin",
		});
		bot.registerSingleton();
		// chat@4.41.0 never stamps `threadId` onto the Message before enqueueing
		// it, and the Zernio adapter leaves it as ""; the burst drain then fails
		// decoding "" back into a thread id. Stamp it on the produced message.
		const baseProcessMessage = bot.processMessage.bind(bot);
		bot.processMessage = (adapter, threadId, messageOrFactory, options) =>
			baseProcessMessage(
				adapter,
				threadId,
				async () => {
					// The adapter passes a factory that awaits parseMessage; other
					// adapters may pass a concrete Message. `raw` exists only on
					// Message, so the `in` check narrows both branches.
					const message = "raw" in messageOrFactory ? messageOrFactory : await messageOrFactory();
					return Object.assign(message, { threadId });
				},
				options,
			);
		bot.onDirectMessage(async (thread, message, _channel, ctx) => {
			const conversation = await this.conversation(thread.id);
			await conversation.process([...(ctx?.skipped ?? []), message].map(toEvent));
		});
		this.bot = bot;

		void this.sql`
			CREATE TABLE IF NOT EXISTS threads (
				thread_id TEXT PRIMARY KEY,
				last_at INTEGER NOT NULL,
				customer_name TEXT
			)`;
		const threadCols = new Set(
			this.sql<{ name: string }>`SELECT name FROM pragma_table_info('threads')`.map((c) => c.name),
		);
		if (!threadCols.has("customer_name")) {
			void this.sql`ALTER TABLE threads ADD COLUMN customer_name TEXT`;
		}
		if (!threadCols.has("platform_conversation_id")) {
			void this.sql`ALTER TABLE threads ADD COLUMN platform_conversation_id TEXT`;
		}
		if (!threadCols.has("ad_id")) {
			void this.sql`ALTER TABLE threads ADD COLUMN ad_id TEXT`;
		}
		void this.sql`
			CREATE TABLE IF NOT EXISTS phone_threads (
				phone TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				conversation_id TEXT NOT NULL,
				platform_conversation_id TEXT,
				customer_name TEXT,
				updated_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS dispatched_orders (
				order_number TEXT PRIMARY KEY,
				ub_date TEXT NOT NULL,
				seq INTEGER NOT NULL,
				total INTEGER NOT NULL,
				paid INTEGER NOT NULL,
				dispatched_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS active_handoffs (
				thread_id TEXT PRIMARY KEY,
				customer_name TEXT NOT NULL,
				reason TEXT NOT NULL,
				summary TEXT NOT NULL,
				at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS ops_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS order_threads (
				order_number TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				phone TEXT,
				created_at INTEGER NOT NULL
			)`;
		const orderThreadCols = new Set(
			this.sql<{ name: string }>`SELECT name FROM pragma_table_info('order_threads')`.map(
				(c) => c.name,
			),
		);
		if (!orderThreadCols.has("ad_id")) {
			void this.sql`ALTER TABLE order_threads ADD COLUMN ad_id TEXT`;
		}
		this.purchases.migrate();
		void this.sql`
			CREATE TABLE IF NOT EXISTS courier_marks (
				order_number TEXT PRIMARY KEY,
				state TEXT NOT NULL,
				note TEXT,
				updated_at INTEGER NOT NULL
			)`;
	}

	async onRequest(request: Request): Promise<Response> {
		const bot = this.bot;
		if (bot === undefined) {
			return new Response("not initialized", { status: 503 });
		}
		const raw = await request.text();
		const admission = await admit(request, this.env, raw);
		if (!admission.ok) {
			return admission.response;
		}
		const { conversationId, event, threadId } = admission;

		const conversation = await this.conversation(threadId);
		// Durable commit point: the event is in `inbox` (pending) before Chat
		// SDK sees it, so a crash mid-turn can resume instead of losing it.
		const { inserted } = await conversation.noteInbound({ eventId: event.id, payload: event });
		this.logInbound(threadId, event, inserted);
		this.ctx.waitUntil(typing(this.env, conversationId, event.account.id));
		this.touchThread(threadId, event);

		const forwarded = new Request(request.url, {
			body: raw,
			headers: request.headers,
			method: request.method,
		});
		return bot.webhooks.zernio(forwarded, {
			waitUntil: (task: Promise<unknown>) => this.ctx.waitUntil(task),
		});
	}

	private logInbound(threadId: string, event: ZernioMessageEvent, inserted: boolean): void {
		const attachments = event.message.attachments ?? [];
		const tap =
			event.metadata?.postbackPayload !== undefined ||
			event.metadata?.quickReplyPayload !== undefined;
		log({
			ad_id: event.metadata?.referral?.ad_id,
			event: "inbound",
			event_id: event.id,
			inserted,
			kind: tap ? "tap" : attachments.some((a) => a.type === "image") ? "photo" : "text",
			text_len: event.message.text?.length ?? 0,
			thread: threadId,
		});
	}

	private touchThread(threadId: string, event: ZernioMessageEvent): void {
		const customerName =
			event.conversation.participantName?.trim() || event.message.sender?.name?.trim() || null;
		// On Messenger this is the customer's page-scoped id.
		const platformConversationId = event.conversation.platformConversationId?.trim() || null;
		const adId = referralAdId(event);
		const conversationId = event.message.conversationId ?? event.conversation.id;
		const now = Date.now();
		void this.sql`
			INSERT INTO threads (thread_id, last_at, customer_name, platform_conversation_id, ad_id)
			VALUES (${threadId}, ${now}, ${customerName}, ${platformConversationId}, ${adId})
			ON CONFLICT (thread_id) DO UPDATE SET
				last_at = ${now},
				ad_id = COALESCE(${adId}, threads.ad_id),
				customer_name = COALESCE(${customerName}, threads.customer_name),
				platform_conversation_id = COALESCE(${platformConversationId}, threads.platform_conversation_id)`;
		const phoneCount = this.indexMessagePhones({
			conversationId,
			customerName,
			now,
			platformConversationId,
			text: event.message.text ?? "",
			threadId,
		});
		this.maybeScheduleBridgeExtract({
			accountId: event.account.id,
			conversationId: platformConversationId ?? conversationId,
			customerName: customerName ?? undefined,
			event,
			phoneCount,
			threadId,
		});
	}

	private indexMessagePhones(input: {
		conversationId: string;
		customerName: string | null;
		now: number;
		platformConversationId: string | null;
		text: string;
		threadId: string;
	}): number {
		const phones = new Set(phonesInText(input.text));
		for (const phone of phones) {
			void this.sql`
				INSERT INTO phone_threads (
					phone, thread_id, conversation_id, platform_conversation_id, customer_name, updated_at
				) VALUES (
					${phone}, ${input.threadId}, ${input.conversationId},
					${input.platformConversationId}, ${input.customerName}, ${input.now}
				)
				ON CONFLICT (phone) DO UPDATE SET
					thread_id = excluded.thread_id,
					conversation_id = excluded.conversation_id,
					platform_conversation_id = CASE
						WHEN phone_threads.thread_id = excluded.thread_id
							THEN COALESCE(excluded.platform_conversation_id, phone_threads.platform_conversation_id)
						ELSE excluded.platform_conversation_id
					END,
					customer_name = COALESCE(excluded.customer_name, phone_threads.customer_name),
					updated_at = excluded.updated_at`;
		}
		return phones.size;
	}

	private maybeScheduleBridgeExtract(input: {
		accountId: string;
		conversationId: string;
		customerName?: string;
		event: ZernioMessageEvent;
		phoneCount: number;
		threadId: string;
	}): void {
		const bridgeAccount = this.env.BRIDGE_ACCOUNT_ID?.trim();
		if (!bridgeAccount || input.accountId !== bridgeAccount) {
			return;
		}
		const hasPhoto = (input.event.message.attachments ?? []).some((a) => a.type === "image");
		const hasHandoff =
			this.sql<{ thread_id: string }>`
				SELECT thread_id FROM active_handoffs WHERE thread_id = ${input.threadId} LIMIT 1`.length >
			0;
		if (input.phoneCount > 0 || hasPhoto || hasHandoff) {
			this.ctx.waitUntil(
				this.scheduleBridgeExtract(input.accountId, input.conversationId, input.customerName),
			);
		}
	}

	private async scheduleBridgeExtract(
		accountId: string,
		conversationId: string,
		customerName?: string,
	): Promise<void> {
		try {
			const bridge = await getAgentByName(this.env.OrderBridge, "default");
			await bridge.scheduleExtract({ accountId, conversationId, customerName });
		} catch (error) {
			logError({
				error: errorFields(error),
				event: "error",
				thread: `zernio:${accountId}:${conversationId}`,
				where: "ingress_schedule_bridge",
			});
		}
	}

	adminList(since = 0) {
		return this.sql<{ last_at: number; thread_id: string }>`
			SELECT thread_id, last_at FROM threads
			WHERE last_at >= ${since} ORDER BY last_at DESC LIMIT 1000`;
	}

	// ─── Admin Ops: handoff registry & daily summary ─────────────────────────

	recordHandoff(input: {
		customerName: string;
		reason: string;
		summary: string;
		threadId: string;
	}): void {
		const name =
			input.customerName.trim() || this.threadCustomerName(input.threadId) || "Нэр тодорхойгүй";
		void this.sql`
			INSERT INTO active_handoffs (thread_id, customer_name, reason, summary, at)
			VALUES (${input.threadId}, ${name}, ${input.reason}, ${input.summary.slice(0, 120)}, ${Date.now()})
			ON CONFLICT (thread_id) DO UPDATE SET
				customer_name = excluded.customer_name,
				reason = excluded.reason,
				summary = excluded.summary,
				at = excluded.at`;
	}

	clearHandoff(threadId: string): void {
		void this.sql`DELETE FROM active_handoffs WHERE thread_id = ${threadId}`;
	}

	listActiveHandoffs(): Array<ActiveHandoffRow> {
		return this.sql<ActiveHandoffRow>`
			SELECT thread_id, customer_name, reason, summary, at
			FROM active_handoffs
			ORDER BY at ASC
			LIMIT 20`;
	}

	findThreadsByQuery(
		query: string,
	): Array<{ customerName: string; lastAt: number; threadId: string }> {
		const trimmed = query.trim();
		if (trimmed.length === 0) {
			return [];
		}
		const results: Array<{ customerName: string; lastAt: number; threadId: string }> = [];
		const seen = new Set<string>();
		const push = (row: { customer_name: string | null; last_at: number; thread_id: string }) => {
			if (seen.has(row.thread_id)) {
				return;
			}
			seen.add(row.thread_id);
			results.push({
				customerName: row.customer_name ?? "",
				lastAt: row.last_at,
				threadId: row.thread_id,
			});
		};
		const resolved = this.resolveThread(trimmed);
		if (resolved.threadId !== undefined) {
			push({
				customer_name: resolved.customerName ?? null,
				last_at: Date.now(),
				thread_id: resolved.threadId,
			});
		}
		const digits = trimmed.replaceAll(/\D/g, "");
		const orderMatch = this.resolveOrderThread(
			trimmed.toUpperCase(),
			digits.length === 8 ? digits : undefined,
		);
		if (orderMatch !== undefined) {
			const row = this.sql<{ customer_name: string | null; last_at: number; thread_id: string }>`
				SELECT thread_id, customer_name, last_at FROM threads WHERE thread_id = ${orderMatch} LIMIT 1`[0];
			if (row !== undefined) {
				push(row);
			}
		}
		const needle = trimmed.toLowerCase();
		const handoffs = this.sql<{ at: number; customer_name: string; thread_id: string }>`
			SELECT thread_id, customer_name, at FROM active_handoffs ORDER BY at DESC LIMIT 100`;
		for (const row of handoffs) {
			if (
				row.customer_name.toLowerCase().includes(needle) ||
				row.thread_id.toLowerCase().includes(needle)
			) {
				push({ customer_name: row.customer_name, last_at: row.at, thread_id: row.thread_id });
			}
		}
		const recent = this.sql<{ customer_name: string | null; last_at: number; thread_id: string }>`
			SELECT thread_id, customer_name, last_at FROM threads ORDER BY last_at DESC LIMIT 500`;
		for (const row of recent) {
			if (results.length >= 5) {
				break;
			}
			const name = (row.customer_name ?? "").toLowerCase();
			if (name.includes(needle) || row.thread_id.toLowerCase().includes(needle)) {
				push(row);
			}
		}
		return results.slice(0, 5);
	}

	resolveThread(key: string): ResolvedThread {
		const exact = this.sql<{
			customer_name: string | null;
			platform_conversation_id: string | null;
			thread_id: string;
		}>`
			SELECT thread_id, customer_name, platform_conversation_id FROM threads
			WHERE thread_id = ${key} OR platform_conversation_id = ${key}
			ORDER BY last_at DESC LIMIT 1`[0];
		if (exact !== undefined) {
			return {
				customerName: exact.customer_name ?? undefined,
				platformConversationId: exact.platform_conversation_id ?? undefined,
				threadId: exact.thread_id,
			};
		}
		const suffix = `:${key}`;
		const handoff = this.sql<{ customer_name: string; thread_id: string }>`
			SELECT thread_id, customer_name FROM active_handoffs
			WHERE thread_id LIKE ${`%${suffix}`} LIMIT 1`[0];
		if (handoff !== undefined) {
			return { customerName: handoff.customer_name, threadId: handoff.thread_id };
		}
		const row = this.sql<{
			customer_name: string | null;
			platform_conversation_id: string | null;
			thread_id: string;
		}>`
			SELECT thread_id, customer_name, platform_conversation_id FROM threads
			WHERE thread_id LIKE ${`%${suffix}`} ORDER BY last_at DESC LIMIT 1`[0];
		return row === undefined
			? {}
			: {
					customerName: row.customer_name ?? undefined,
					platformConversationId: row.platform_conversation_id ?? undefined,
					threadId: row.thread_id,
				};
	}

	resolvePhoneConversation(phone: string): ResolvedPhoneConversation | undefined {
		const direct = this.sql<{
			conversation_id: string;
			customer_name: string | null;
			platform_conversation_id: string | null;
			thread_id: string;
		}>`
			SELECT thread_id, conversation_id, platform_conversation_id, customer_name
			FROM phone_threads WHERE phone = ${phone} LIMIT 1`[0];
		if (direct !== undefined) {
			const parsed = parseThreadParts(direct.thread_id);
			if (parsed !== null) {
				return {
					accountId: parsed.accountId,
					conversationId: direct.platform_conversation_id ?? direct.conversation_id,
					customerName: direct.customer_name ?? undefined,
					threadId: direct.thread_id,
				};
			}
		}
		const fromOrder = this.sql<{
			customer_name: string | null;
			platform_conversation_id: string | null;
			thread_id: string;
		}>`
			SELECT ot.thread_id, t.customer_name, t.platform_conversation_id
			FROM order_threads ot
			LEFT JOIN threads t ON t.thread_id = ot.thread_id
			WHERE ot.phone = ${phone}
			ORDER BY ot.created_at DESC LIMIT 1`[0];
		if (fromOrder !== undefined) {
			const parsed = parseThreadParts(fromOrder.thread_id);
			if (parsed !== null) {
				return {
					accountId: parsed.accountId,
					conversationId: fromOrder.platform_conversation_id ?? parsed.conversationId,
					customerName: fromOrder.customer_name ?? undefined,
					threadId: fromOrder.thread_id,
				};
			}
		}
		return undefined;
	}

	resolveConversationPhone(conversationId: string): string | undefined {
		const row = this.sql<{ phone: string }>`
			SELECT phone FROM phone_threads
			WHERE platform_conversation_id = ${conversationId} OR conversation_id = ${conversationId}
			ORDER BY updated_at DESC LIMIT 1`[0];
		return row?.phone;
	}

	recordPhoneConversation(input: {
		accountId: string;
		conversationId: string;
		customerName?: string;
		phone: string;
		updatedAt?: number;
	}): void {
		if (!/^[6-9]\d{7}$/.test(input.phone)) {
			return;
		}
		const resolved = this.resolveThread(input.conversationId);
		const threadId = resolved.threadId ?? `zernio:${input.accountId}:${input.conversationId}`;
		const parsed = parseThreadParts(threadId);
		const conversationId = parsed?.conversationId ?? input.conversationId;
		const platformConversationId =
			resolved.platformConversationId ??
			(/^\d+$/.test(input.conversationId) ? input.conversationId : null);
		const customerName = input.customerName?.trim() || resolved.customerName || null;
		const updatedAt = input.updatedAt ?? Date.now();
		void this.sql`
			INSERT INTO phone_threads (
				phone, thread_id, conversation_id, platform_conversation_id, customer_name, updated_at
			) VALUES (
				${input.phone}, ${threadId}, ${conversationId},
				${platformConversationId}, ${customerName}, ${updatedAt}
			)
			ON CONFLICT (phone) DO UPDATE SET
				thread_id = excluded.thread_id,
				conversation_id = excluded.conversation_id,
				platform_conversation_id = CASE
					WHEN phone_threads.thread_id = excluded.thread_id
						THEN COALESCE(excluded.platform_conversation_id, phone_threads.platform_conversation_id)
					ELSE excluded.platform_conversation_id
				END,
				customer_name = COALESCE(excluded.customer_name, phone_threads.customer_name),
				updated_at = excluded.updated_at
			WHERE excluded.updated_at >= phone_threads.updated_at`;
	}

	seedPhones(entries: Array<SeedPhoneEntry>) {
		let seeded = 0;
		for (const entry of entries) {
			if (!/^[6-9]\d{7}$/.test(entry.phone)) {
				continue;
			}
			this.recordPhoneConversation(entry);
			seeded++;
		}
		return { seeded };
	}

	recordOrderThread(input: {
		adId?: string;
		orderNumber: string;
		phone?: string;
		threadId: string;
	}): void {
		const now = Date.now();
		const adId = this.threadAdId(input.threadId) ?? input.adId ?? null;
		void this.sql`
			INSERT INTO order_threads (order_number, thread_id, phone, created_at, ad_id)
			VALUES (${input.orderNumber}, ${input.threadId}, ${input.phone ?? null}, ${now}, ${adId})
			ON CONFLICT (order_number) DO UPDATE SET
				ad_id = COALESCE(order_threads.ad_id, excluded.ad_id),
				thread_id = excluded.thread_id,
				phone = COALESCE(excluded.phone, order_threads.phone)`;
		if (input.phone) {
			const parsed = parseThreadParts(input.threadId);
			const threadRow = this.sql<{
				customer_name: string | null;
				platform_conversation_id: string | null;
			}>`SELECT customer_name, platform_conversation_id FROM threads WHERE thread_id = ${input.threadId} LIMIT 1`[0];
			if (parsed !== null) {
				void this.sql`
					INSERT INTO phone_threads (
						phone, thread_id, conversation_id, platform_conversation_id, customer_name, updated_at
					) VALUES (
						${input.phone}, ${input.threadId}, ${parsed.conversationId},
						${threadRow?.platform_conversation_id ?? null}, ${threadRow?.customer_name ?? null}, ${now}
					)
					ON CONFLICT (phone) DO UPDATE SET
						thread_id = excluded.thread_id,
						conversation_id = excluded.conversation_id,
						platform_conversation_id = CASE
							WHEN phone_threads.thread_id = excluded.thread_id
								THEN COALESCE(excluded.platform_conversation_id, phone_threads.platform_conversation_id)
							ELSE excluded.platform_conversation_id
						END,
						customer_name = COALESCE(excluded.customer_name, phone_threads.customer_name),
						updated_at = excluded.updated_at`;
			}
		}
	}

	resolveOrderThread(orderNumber: string, phone?: string): string | undefined {
		const direct = this.sql<{ thread_id: string }>`
			SELECT thread_id FROM order_threads WHERE order_number = ${orderNumber} LIMIT 1`[0];
		if (direct !== undefined) {
			return direct.thread_id;
		}
		if (phone) {
			const byPhone = this.sql<{ thread_id: string }>`
				SELECT thread_id FROM order_threads
				WHERE phone = ${phone} ORDER BY created_at DESC LIMIT 1`[0];
			if (byPhone !== undefined) {
				return byPhone.thread_id;
			}
		}
		return undefined;
	}

	listDispatchedByDate(ubDate: string): Array<{
		dispatchedAt: number;
		orderNumber: string;
		paid: boolean;
		seq: number;
		total: number;
	}> {
		return this.sql<{
			dispatched_at: number;
			order_number: string;
			paid: number;
			seq: number;
			total: number;
		}>`
			SELECT order_number, seq, total, paid, dispatched_at
			FROM dispatched_orders
			WHERE ub_date = ${ubDate}
			ORDER BY seq ASC`.map((r) => ({
			dispatchedAt: r.dispatched_at,
			orderNumber: r.order_number,
			paid: r.paid === 1,
			seq: r.seq,
			total: r.total,
		}));
	}

	listCourierMarks(): Array<{
		note: string | null;
		orderNumber: string;
		state: string;
		updatedAt: number;
	}> {
		const cutoff = Date.now() - 4 * 24 * 60 * 60_000;
		return this.sql<{
			note: string | null;
			order_number: string;
			state: string;
			updated_at: number;
		}>`
			SELECT order_number, state, note, updated_at
			FROM courier_marks
			WHERE updated_at >= ${cutoff}
			ORDER BY updated_at DESC`.map((r) => ({
			note: r.note,
			orderNumber: r.order_number,
			state: r.state,
			updatedAt: r.updated_at,
		}));
	}

	setCourierMark(orderNumber: string, state: "delivered" | "postponed", note?: string): void {
		void this.sql`
			INSERT INTO courier_marks (order_number, state, note, updated_at)
			VALUES (${orderNumber}, ${state}, ${note ?? null}, ${Date.now()})
			ON CONFLICT (order_number) DO UPDATE SET
				state = excluded.state,
				note = COALESCE(excluded.note, courier_marks.note),
				updated_at = excluded.updated_at`;
	}

	aliasDispatchedOrder(input: {
		orderNumber: string;
		seq: number;
		total: number;
		ubDate: string;
	}): void {
		void this.sql`
			INSERT OR IGNORE INTO dispatched_orders (order_number, ub_date, seq, total, paid, dispatched_at)
			VALUES (${input.orderNumber}, ${input.ubDate}, ${input.seq}, ${input.total}, 0, ${Date.now()})`;
	}

	async buildDailySummary(): Promise<string> {
		const now = Date.now();
		const orders = await fetchTodayOrders(this.env).catch((): Array<DispatchableOrder> => []);
		const handoffs = this.sql<ActiveHandoffRow>`
			SELECT thread_id, customer_name, reason, summary, at FROM active_handoffs
			ORDER BY at ASC`;
		const orderBridge = await getAgentByName(this.env.OrderBridge, "default");
		const bridge = await orderBridge.todayStats().catch(() => undefined);
		return formatDailySummary({
			bridge,
			handoffs,
			now,
			orders,
		});
	}

	async opsTick(): Promise<void> {
		const slot = dueDigestSlot();
		if (slot === undefined || this.getOpsMeta("last_digest_slot") === slot) {
			return;
		}
		const summary = await this.buildDailySummary().catch(() => undefined);
		if (summary === undefined) {
			return;
		}
		const sent = await sendTelegramOpsNote(this.env, summary, SUMMARY_INLINE_BUTTONS, {
			silent: true,
		}).catch(() => undefined);
		if (sent?.ok) {
			this.setOpsMeta("last_digest_slot", slot);
		}
	}

	// ─── Purchases for Meta ads ──────────────────────────────────────────────

	async reportPurchases(): Promise<void> {
		if (this.purchasesRunning) {
			return;
		}
		this.purchasesRunning = true;
		try {
			await purchaseTick({
				chatOf: (order) => this.purchaseChat(order),
				env: this.env,
				store: this.purchases,
			});
		} catch (error) {
			logError({ error: errorFields(error), event: "error", where: "report_purchases" });
		} finally {
			this.purchasesRunning = false;
		}
	}

	purchaseStatus() {
		return { on: purchaseConfig(this.env) !== undefined, ...this.purchases.status() };
	}

	// Orders made in a chat carry their thread. Orders Mom typed are matched by
	// the phone the customer gave in a chat.
	private purchaseChat(order: DispatchableOrder): PurchaseChat | undefined {
		const own = this.sql<{ ad_id: string | null; thread_id: string }>`
			SELECT thread_id, ad_id FROM order_threads WHERE order_number = ${order.orderNumber}`[0];
		const threadId =
			own?.thread_id ??
			(order.customerPhone
				? this.resolvePhoneConversation(order.customerPhone)?.threadId
				: undefined);
		const parsed = threadId === undefined ? null : parseThreadParts(threadId);
		if (threadId === undefined || parsed === null) {
			return undefined;
		}
		const thread = this.sql<{ last_at: number; platform_conversation_id: string | null }>`
			SELECT last_at, platform_conversation_id FROM threads WHERE thread_id = ${threadId}`[0];
		return {
			accountId: parsed.accountId,
			adId: own?.ad_id ?? this.threadAdId(threadId),
			direct: own !== undefined,
			lastAt: thread?.last_at,
			psid: thread?.platform_conversation_id ?? parsed.conversationId,
		};
	}

	private threadAdId(threadId: string): string | undefined {
		return (
			this.sql<{ ad_id: string | null }>`
				SELECT ad_id FROM threads WHERE thread_id = ${threadId}`[0]?.ad_id ?? undefined
		);
	}

	private threadCustomerName(threadId: string): string | undefined {
		return (
			this.sql<{ customer_name: string | null }>`
				SELECT customer_name FROM threads WHERE thread_id = ${threadId}`[0]?.customer_name ??
			undefined
		);
	}

	private getOpsMeta(key: string): string | undefined {
		return this.sql<{ value: string }>`SELECT value FROM ops_meta WHERE key = ${key}`[0]?.value;
	}

	private setOpsMeta(key: string, value: string): void {
		void this.sql`INSERT OR REPLACE INTO ops_meta (key, value) VALUES (${key}, ${value})`;
	}

	private conversation(threadId: string) {
		return getAgentByName<Env, Conversation>(this.env.Conversation, threadId);
	}
}

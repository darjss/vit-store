import { generateText, hasToolCall, isStepCount, type ModelMessage, type ToolSet } from "ai";
import { Agent, getAgentByName } from "agents";
import * as v from "valibot";

import { zernioMessageEventSchema } from "./admit";
import { isAffirmativeConfirm, listingKey, parseTransferDonePayload, phonesInText } from "./cart";
import {
	HUMAN_IDLE_RESET_MS,
	PHOTO_ONLY_WAIT_MS,
	transition,
	withoutFollowupThrottleUpdate,
	type ControlEffect,
	type ThreadControl,
} from "./control";
import { cartReplace, confirmOrder, handleTap, sendConfirmOrNeed } from "./conversation-checkout";
import {
	attachQuotedContext,
	buildUserMessages,
	extractPaymentAction,
	inboundItemsSchema,
	inboundRawSchema,
	incomingPhones,
	lastToolCallInput,
	messageText,
	normalizeInboundItem,
	pendingAttachmentsSchema,
	quotedMessageIdOf,
	segmentClaimed,
	toSeedModelMessages,
	turnIdFor,
	type AttachmentItem,
	isStickerAttachment,
	type InboundItem,
} from "./conversation-helpers";
import {
	createConversationIO,
	type ConversationIO,
	type HandoffAlertOptions,
} from "./conversation-io";
import { executeModifyOrder } from "./conversation-orders";
import {
	claimTransfer,
	computeReminderDelaySeconds,
	confirmOrderPaidInThread,
	deliverOrderPaymentPrompt,
	dispatchPaymentAction,
	paymentTick,
	runScheduledDeliveryReminder,
	type PaymentTickResult,
} from "./conversation-payments";
import { ConversationStore, type InboxRow, type TurnOutcome } from "./conversation-store";
import {
	formatExternalBankDetails,
	HANDOFF,
	IMAGE_UNREADABLE,
	mnt,
	pickupInfo,
	STOREPAY_LINK,
} from "./copy";
import type { Env } from "./env";
import { errorFields, log, logError, turnFailedLog, turnLog } from "./log";
import { createModel, modelName, providerOptions } from "./model";
import type { FetchedPhoto } from "./photos";
import { stateNote, systemPrompt } from "./prompt";
import { renderTurn } from "./render";
import { getStoreBackend } from "./backend";
import { withTimeout } from "./store";
import { sendTelegramAlert } from "./telegram";
import {
	createTools,
	handoffInputSchema,
	resolveBankAsk,
	replyInputSchema,
	type AdProduct,
	type PaymentAction,
	type ReplyResult,
	type SearchHit,
	type ToolDeps,
} from "./tools";
import { adProductIds, listMessages, type ListedMessage } from "./zernio";

export { normalizeInboundItem, type InboundItem } from "./conversation-helpers";
export type { PaymentTickResult } from "./conversation-payments";

const noteInboundSchema = v.object({
	eventId: v.pipe(v.string(), v.minLength(1)),
	payload: zernioMessageEventSchema,
});

const HISTORY_TURNS = 20;
const MAX_STEPS = 5;
const MAX_ATTEMPTS = 3;
const REPROCESS_MAX_AGE_MS = 10 * 60_000;
const FALLBACK_TEXT = "Шалгаад хэлье.";
const HUMAN_SETTLE_MS = 15_000;
const DUP_REPLY_WINDOW_MS = 15_000;
const PHOTO_RETURN_MARGIN_MS = 60_000;
const ADMIN_PHOTO_LIMIT = 4;
const lastReplySigSchema = v.object({ at: v.number(), sig: v.string() });
// Meta Page Instant Reply echoes back as outgoing with sentVia=null; never treat it as a human reply.
const META_AUTO_REPLIES = new Set([
	"sain baina uu? bid tanii asuultand udahgui tun udahgui hariulna.",
]);
const isMetaAutoReply = (text: string | undefined): boolean =>
	text !== undefined && META_AUTO_REPLIES.has(text.trim().toLowerCase());

const isHumanOutgoing = (m: ListedMessage, floorAt: number, now: number): number | undefined => {
	if (m.direction !== "outgoing" || isMetaAutoReply(m.message)) {
		return undefined;
	}
	const at = Date.parse(m.createdAt ?? "");
	if (!Number.isFinite(at) || at <= floorAt) {
		return undefined;
	}
	return m.sentVia === "human" ||
		(m.sentVia === null && (m.senderName === "You" || now - at > HUMAN_SETTLE_MS))
		? at
		: undefined;
};

// The photos in a message that holds nothing else. Text or a thumbs-up sticker
// means the admin answered, so that message gives none.
const photosOnly = (m: ListedMessage): Array<AttachmentItem> => {
	const attachments = (m.attachments ?? []).map((a) => ({ type: a.type ?? "", url: a.url }));
	return (m.message ?? "").trim().length > 0 || attachments.some(isStickerAttachment)
		? []
		: attachments.filter((a) => a.type === "image" && Boolean(a.url));
};

const latestHumanOutgoingAt = (
	messages: Array<ListedMessage>,
	floorAt: number,
	now: number,
): number | undefined => {
	let latest: number | undefined;
	for (const m of messages) {
		const at = isHumanOutgoing(m, floorAt, now);
		if (at !== undefined && (latest === undefined || at > latest)) {
			latest = at;
		}
	}
	return latest;
};

const compatPausedUntil = (control: ThreadControl): string | null =>
	control.state === "human_active"
		? String(Math.max(control.lastHumanAt, control.lastCustomerAt) + HUMAN_IDLE_RESET_MS)
		: null;

const parseTapPayload = (item: InboundItem): string | undefined => {
	const raw = v.safeParse(inboundRawSchema, item.raw ?? {});
	const metadata = raw.success ? raw.output.metadata : undefined;
	return metadata?.postbackPayload ?? metadata?.quickReplyPayload;
};

const followupPayload = (
	item: InboundItem | undefined,
): { photoUrl?: string; text: string } | undefined => {
	if (item === undefined) {
		return undefined;
	}
	const photoUrl = (item.attachments ?? []).find((a) => a.type === "image" && a.url)?.url;
	const text = item.text.trim();
	return photoUrl || text.length > 0 ? { photoUrl: photoUrl ?? undefined, text } : undefined;
};

const replySignature = (reply: ReplyResult | undefined): string => {
	const text = (reply?.text ?? FALLBACK_TEXT).trim().toLowerCase();
	const ids = (reply?.productIds ?? []).join(",");
	return `${text}|${ids}|${reply?.action ?? ""}`;
};

type RowAction =
	| { kind: "affirmative_confirm" }
	| { kind: "claim"; paymentNumber: string }
	| { item: InboundItem; kind: "model" }
	| { kind: "none" }
	| { kind: "tap"; payload: string };

// Durable Object orchestrator for one Messenger conversation.
export class Conversation extends Agent<Env> {
	private readonly store = new ConversationStore(this);
	private ioCache?: ConversationIO;
	private processing = false;

	private io(): ConversationIO {
		this.ioCache ??= createConversationIO({
			adProducts: () => this.adProducts(),
			env: this.env,
			handoffToAdmin: (reason, sendKey, extraLines, alertOpts) =>
				this.handoffToAdmin(reason, sendKey, extraLines, alertOpts),
			recordOrderThread: (orderNumber, phone) => {
				const threadId = this.name ?? "";
				if (!threadId) {
					return;
				}
				const adId = this.store.getMeta("ad_id");
				this.ctx.waitUntil(
					getAgentByName(this.env.Ingress, "default")
						.then((ingress) => ingress.recordOrderThread({ adId, orderNumber, phone, threadId }))
						.catch(() => {}),
				);
			},
			store: this.store,
			thread: this.name ?? "",
		});
		return this.ioCache;
	}

	onStart(): void {
		this.store.migrate();
		const pending = this.store.pendingInboxRows();
		if (pending.length > 0) {
			this.ctx.waitUntil(this.processItems(pending));
		}
	}

	async noteInbound(input: {
		eventId: string;
		payload: v.InferOutput<typeof zernioMessageEventSchema>;
	}): Promise<{ inserted: boolean }> {
		const parsed = v.safeParse(noteInboundSchema, input);
		if (!parsed.success) {
			throw new Error("noteInbound: bad input");
		}
		const adId = parsed.output.payload.metadata?.referral?.ad_id;
		if (adId && this.store.getMeta("ad_id") === undefined) {
			this.store.setMeta("ad_id", adId);
		}
		const participantName =
			parsed.output.payload.conversation.participantName?.trim() ||
			parsed.output.payload.message.sender?.name?.trim();
		if (participantName) {
			this.store.setMeta("customer_name", participantName);
		}
		const inserted = this.store.insertInbox(
			parsed.output.eventId,
			JSON.stringify(parsed.output.payload),
		);
		if (!inserted) {
			return { inserted: false };
		}
		await this.armRecovery();
		return { inserted: true };
	}

	async process(items: Array<InboundItem>): Promise<void> {
		const parsed = v.safeParse(inboundItemsSchema, items);
		if (!parsed.success) {
			logError({
				event: "error",
				issues: parsed.issues
					.map((i) => i.message)
					.join("; ")
					.slice(0, 300),
				thread: this.name ?? "",
				where: "process_items",
			});
			return;
		}
		const rows = parsed.output.flatMap((item) => {
			const row = this.findPendingRow(item);
			return row === undefined ? [] : [row];
		});
		await this.processItems(rows);
	}

	async paymentTick(paymentNumber: string): Promise<PaymentTickResult> {
		return paymentTick(this.io(), paymentNumber);
	}

	async recoverInbox(): Promise<void> {
		const rows = this.store.pendingInboxRows();
		if (rows.length > 0) {
			log({ event: "recover", rows: rows.length, thread: this.name ?? "" });
			await this.processItems(rows);
		}
		if (this.store.hasUnfinishedInbox()) {
			for (const s of this.getSchedules().filter((x) => x.callback === "recoverInbox")) {
				await this.cancelSchedule(s.id);
			}
			await this.schedule(this.recoverSeconds(), "recoverInbox", {});
		}
	}

	// ─── Admin RPCs ──────────────────────────────────────────────────────────

	adminSnapshot() {
		const control = this.store.controlState();
		return {
			cart: this.store.cartLines(),
			checkout: this.store.checkout(),
			control,
			inbox: this.store
				.allInboxRows()
				.map(({ at, attempts, claimed_at, event_id, seq, status, turn_id }) => ({
					at,
					attempts,
					claimed_at,
					event_id,
					seq,
					status,
					turn_id,
				})),
			messages: this.store.allMessages().map((row) => ({
				role: row.role,
				text: messageText(row.content),
			})),
			paused_until: compatPausedUntil(control),
			payments: this.store.allPayments(),
			recentCustomerMessages: this.store.recentCustomerTexts(10).reverse(),
		};
	}

	adminResume() {
		const now = Date.now();
		const current = this.store.controlState(now);
		const { effects, next } = transition(current, { kind: "admin_return_to_bot" }, now);
		this.store.setControlState(next);
		this.applyIngressEffects(effects);
		if (current.state !== next.state) {
			log({
				event: "control_transition",
				from: current.state,
				reason: "admin_resume",
				thread: this.name ?? "",
				to: next.state,
			});
		}
		return { control: next, resumed: true };
	}

	async adminSendReply(input: { resumeBot?: boolean; text: string }) {
		const message = input.text.trim();
		if (message.length === 0) {
			return { ok: false as const, reason: "empty_message" as const };
		}
		const now = Date.now();
		if (!this.store.within23h(now)) {
			return { ok: false as const, reason: "outside_23h" as const };
		}
		const current = this.store.controlState(now);
		const preSend = transition(current, { at: now, kind: "human_replied" }, now);
		// Claim human control before awaiting delivery so an in-flight bot turn
		// cannot race and double-answer the customer.
		this.store.setControlState(preSend.next);
		const key = `tg_reply:${now}`;
		try {
			await this.io().sendPart(key, { message });
		} catch (error) {
			this.store.setControlState(current);
			throw error;
		}
		this.store.appendHumanReply(key, message, now);
		const finalTransition =
			input.resumeBot === true
				? transition(preSend.next, { kind: "admin_return_to_bot" }, now)
				: preSend;
		this.store.setControlState(finalTransition.next);
		this.applyIngressEffects(finalTransition.effects);
		this.clearHandoffInIngress();
		if (current.state !== finalTransition.next.state) {
			log({
				event: "control_transition",
				from: current.state,
				reason: input.resumeBot === true ? "admin_reply_resume" : "admin_reply",
				thread: this.name ?? "",
				to: finalTransition.next.state,
			});
		}
		return { control: finalTransition.next, ok: true as const };
	}

	async notifyOrderDelivered(input: {
		fallback?: {
			items: Array<{ name: string; price: number; qty: number }>;
			phone: string;
			total: number;
		};
		force?: boolean;
		orderNumber: string;
	}) {
		const io = this.io();
		const res = await deliverOrderPaymentPrompt(io, input.orderNumber, input.fallback, input.force);
		if (res.outcome === "delivered_sent" && res.paymentNumber !== undefined) {
			const delaySec = computeReminderDelaySeconds(io);
			if (delaySec !== null) {
				await this.schedule(delaySec, "sendDeliveryReminder", {
					paymentNumber: res.paymentNumber,
				});
			}
		}
		return res;
	}

	async sendDeliveryReminder(payload: { paymentNumber: string }) {
		return runScheduledDeliveryReminder(this.io(), payload.paymentNumber);
	}

	async notifyOrderPaid(input: { countryside?: boolean; orderNumber: string; silent?: boolean }) {
		return confirmOrderPaidInThread(this.io(), input.orderNumber, input.countryside, input.silent);
	}

	adminTranscript() {
		const inbox = this.store.allInboxRows().map((row) => {
			const parsed = v.safeParse(zernioMessageEventSchema, JSON.parse(row.payload));
			return {
				at: row.at,
				attempts: row.attempts,
				claimed_at: row.claimed_at,
				event_id: row.event_id,
				payload: parsed.success ? parsed.output : row.payload,
				seq: row.seq,
				status: row.status,
				turn_id: row.turn_id,
			};
		});
		return {
			cart: this.store.cartLines(),
			checkout: this.store.checkout(),
			control: this.store.controlState(),
			inbox,
			messages: this.store.allMessages(),
			meta: this.store.allMeta(),
			outbox: this.store.allOutbox(),
			payments: this.store.allPayments(),
			thread: this.name,
			turns: this.store.allTurns(),
		};
	}

	// ─── Inbox processing ────────────────────────────────────────────────────

	private async processItems(rows: Array<InboxRow>): Promise<void> {
		if (this.processing) {
			return;
		}
		this.processing = true;
		try {
			const claimed = this.store.claimInboxRows(rows);
			if (claimed.length === 0) {
				return;
			}
			await this.armRecovery();
			try {
				await this.runClaimed(claimed);
			} catch (error) {
				turnFailedLog({
					attempts: Math.max(...claimed.map((r) => r.attempts)),
					error: errorFields(error),
					event_ids: claimed.map((r) => r.event_id),
					thread: this.name ?? "",
					turn_ids: this.store.resetProcessingInbox(claimed),
				});
			}
		} finally {
			this.processing = false;
			const leftover = this.store.pendingInboxRows().filter((r) => r.attempts === 0);
			if (leftover.length > 0) {
				void this.processItems(leftover);
			}
		}
	}

	private async runClaimed(claimed: Array<InboxRow>): Promise<void> {
		const seqAtStart = this.store.latestSeq();
		const zernioSync = await this.syncControlFromZernio();
		const recentMessages = zernioSync.messages;

		let items: Array<InboundItem> = [];
		let modelRows: Array<InboxRow> = [];
		let handedOff = false;

		const flush = async (): Promise<void> => {
			if (items.length === 0) {
				return;
			}
			const turnId = await turnIdFor(modelRows);
			this.store.tagInboxTurn(modelRows, turnId);
			await this.respond({ items, recentMessages, rows: modelRows, seqAtStart, turnId });
			items = [];
			modelRows = [];
		};

		for (const seg of segmentClaimed(claimed, Date.now() - REPROCESS_MAX_AGE_MS, MAX_ATTEMPTS)) {
			if (seg.kind === "dead") {
				await flush();
				this.store.markInboxFailed(seg.row.event_id);
				if (!handedOff) {
					handedOff = true;
					await this.handoffToAdmin("bot_failed", `bot_failed:${seg.row.event_id}`);
				}
				continue;
			}
			if (seg.kind === "replay") {
				await flush();
				const replayItems = seg.rows.flatMap((r) => {
					const item = this.itemFromRow(r);
					return item === undefined ? [] : [item];
				});
				await this.respond({ items: replayItems, rows: seg.rows, seqAtStart, turnId: seg.turnId });
				continue;
			}

			const action = await this.routeInboundRow(
				seg.row,
				items.length === 0,
				recentMessages,
				zernioSync.ok,
			);
			if (action.kind === "model") {
				items.push(action.item);
				modelRows.push(seg.row);
				continue;
			}
			await flush();
			if (action.kind === "claim" || !this.store.isPaused()) {
				await this.runRowAction(seg.row, action);
			}
			this.store.markInboxDone(seg.row.event_id);
		}
		await flush();
		await this.armPhotoOnlyReturn();
	}

	// The admin often drops a product photo and leaves. When the customer answers
	// it and the admin stays quiet, the bot takes the chat back.
	private async armPhotoOnlyReturn(waitMs = PHOTO_ONLY_WAIT_MS): Promise<void> {
		const control = this.store.controlState();
		if (
			control.state !== "human_active" ||
			control.origin !== "manual" ||
			this.store.droppedInboxRows(control.lastHumanAt).length === 0 ||
			this.getSchedules().some((s) => s.callback === "returnAfterPhotoOnly")
		) {
			return;
		}
		await this.schedule(Math.ceil(waitMs / 1000), "returnAfterPhotoOnly", {});
	}

	async returnAfterPhotoOnly(): Promise<void> {
		const { messages, ok } = await this.syncControlFromZernio();
		const now = Date.now();
		const control = this.store.controlState(now);
		if (!ok || control.state !== "human_active" || control.origin !== "manual") {
			return;
		}
		const fromAdmin = messages.filter(
			(m) => isHumanOutgoing(m, control.startedAt - 1, now) !== undefined,
		);
		const photos = fromAdmin
			.toSorted((a, b) => Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? ""))
			.map(photosOnly);
		if (photos.length === 0 || photos.some((sent) => sent.length === 0)) {
			return;
		}
		// Older rows would be read as failed messages and alert the admin.
		const waiting = this.store
			.droppedInboxRows(control.lastHumanAt)
			.filter((row) => now - row.at < REPROCESS_MAX_AGE_MS - PHOTO_RETURN_MARGIN_MS);
		const oldest = waiting[0];
		if (oldest === undefined) {
			return;
		}
		const waited = now - oldest.at;
		if (waited < PHOTO_ONLY_WAIT_MS) {
			await this.schedule(
				Math.ceil((PHOTO_ONLY_WAIT_MS - waited) / 1000),
				"returnAfterPhotoOnly",
				{},
			);
			return;
		}
		const { effects, next } = transition(control, { kind: "photo_only_timeout" }, now);
		this.store.setControlState(next);
		this.applyIngressEffects(effects);
		log({
			event: "control_transition",
			from: control.state,
			reason: "photo_only",
			thread: this.name ?? "",
			to: next.state,
		});
		this.store.setMeta("admin_photos", JSON.stringify(photos.flat().slice(-ADMIN_PHOTO_LIMIT)));
		this.store.requeueInbox(waiting);
		await this.processItems(this.store.pendingInboxRows());
	}

	private async routeInboundRow(
		row: InboxRow,
		queueEmpty: boolean,
		recentMessages: Array<ListedMessage>,
		allowIdleReset: boolean,
	): Promise<RowAction> {
		const item = this.itemFromRow(row);
		if (item === undefined) {
			return { kind: "none" };
		}
		const tapPayload = parseTapPayload(item);
		if (tapPayload !== undefined) {
			const done = parseTransferDonePayload(tapPayload);
			if (done !== undefined) {
				return { kind: "claim", paymentNumber: done };
			}
		}
		const allowBotTurn = await this.handleCustomerControlEvent(
			row,
			item,
			recentMessages,
			allowIdleReset,
		);
		if (!allowBotTurn) {
			return { kind: "none" };
		}
		if (tapPayload !== undefined) {
			return { kind: "tap", payload: tapPayload };
		}
		if (this.shouldAffirmativeConfirm(item, queueEmpty, row)) {
			return { kind: "affirmative_confirm" };
		}
		this.store.clearLastOutbound();
		return { item, kind: "model" };
	}

	private async handleCustomerControlEvent(
		row: InboxRow,
		item: InboundItem,
		recentMessages: Array<ListedMessage>,
		allowIdleReset: boolean,
	): Promise<boolean> {
		const now = Date.now();
		const current = this.store.controlState(now);
		const hasPhoto = (item.attachments ?? []).some((a) => a.type === "image" && Boolean(a.url));
		const { effects, next } = transition(
			current,
			{ allowIdleReset, hasPhoto, kind: "customer_message", text: item.text },
			now,
		);
		const hasFollowupAlert = effects.some(
			(e) => e.kind === "send_followup_alert" || e.kind === "answer_bank_ask",
		);
		if (!hasFollowupAlert && next !== current) {
			this.store.setControlState(next);
		}
		if (current.state !== next.state) {
			log({
				event: "control_transition",
				from: current.state,
				reason: next.state === "bot_active" ? next.resumedBy : undefined,
				thread: this.name ?? "",
				to: next.state,
			});
		}
		const { alertFailed, runBotTurn } = await this.executeCustomerEffects(
			effects,
			row,
			item,
			recentMessages,
			now,
		);
		if (hasFollowupAlert) {
			const persisted = alertFailed ? withoutFollowupThrottleUpdate(current, next) : next;
			if (persisted !== current) {
				this.store.setControlState(persisted);
			}
		}
		return runBotTurn;
	}

	private async executeCustomerEffects(
		effects: Array<ControlEffect>,
		row: InboxRow,
		item: InboundItem,
		recentMessages: Array<ListedMessage>,
		now: number,
	): Promise<{ alertFailed: boolean; runBotTurn: boolean }> {
		let runBotTurn = false;
		let alertFailed = false;
		for (const effect of effects) {
			if (effect.kind === "run_bot_turn") {
				runBotTurn = true;
			} else if (effect.kind === "clear_handoff_in_ingress") {
				this.clearHandoffInIngress();
			} else if (effect.kind === "record_handoff_in_ingress") {
				this.recordHandoffInIngress(effect.reason, effect.summary);
			} else if (effect.kind === "sync_human_messages") {
				this.syncHumanReplies(recentMessages, this.cutoverAt(), now);
			} else if (effect.kind === "send_followup_alert") {
				const sent = await this.sendFollowupAlert(row, item, effect.reason);
				if (!sent) {
					alertFailed = true;
				}
			} else if (effect.kind === "answer_bank_ask") {
				const sent = await this.answerBankAsk(row, item, recentMessages);
				// Marks the row as answered, so a later return to the bot skips it.
				this.store.tagInboxTurn([row], `bank_ask:${row.event_id}`);
				if (!sent) {
					alertFailed = true;
				}
			}
		}
		return { alertFailed, runBotTurn };
	}

	// Sends the bank account in a chat the admin runs. With one unpaid DB order for
	// the customer's phone it also lists the items and total, with no alert.
	// Otherwise the customer gets the account and the admin is asked for the amount.
	private async answerBankAsk(
		row: InboxRow,
		item: InboundItem,
		recentMessages: Array<ListedMessage>,
	): Promise<boolean> {
		const io = this.io();
		const saved = this.store.checkout().phone;
		const phone = saved ?? incomingPhones(recentMessages)[0];
		const order = phone === undefined ? undefined : await resolveBankAsk(this.env, phone);
		log({
			event: "bank_ask",
			order_number: order?.orderNumber,
			outcome: order === undefined ? "account_only" : "order_total",
			thread: this.name ?? "",
		});
		if (order !== undefined) {
			await dispatchPaymentAction(io, `bank_ask:${row.event_id}`, order);
			return true;
		}
		await io.sendPart(`bank_ask:${row.event_id}:account`, {
			message: formatExternalBankDetails(phone),
		});
		return this.sendFollowupAlert(row, item, "human_pause_bank_sent");
	}

	private shouldAffirmativeConfirm(item: InboundItem, queueEmpty: boolean, row: InboxRow): boolean {
		return (
			queueEmpty &&
			(item.attachments ?? []).length === 0 &&
			this.store.isConfirmationQuote(quotedMessageIdOf(item)) &&
			isAffirmativeConfirm(item.text) &&
			this.store.canConfirm(row)
		);
	}

	private async runRowAction(row: InboxRow, action: RowAction): Promise<void> {
		const io = this.io();
		if (action.kind === "tap") {
			await handleTap(io, row, action.payload);
		} else if (action.kind === "claim") {
			await claimTransfer(io, row.event_id, action.paymentNumber);
		} else if (action.kind === "affirmative_confirm") {
			await confirmOrder(io, row, this.store.checkout().revision, "text");
		}
	}

	// ─── Model turn ──────────────────────────────────────────────────────────

	private async respond(opts: {
		items: Array<InboundItem>;
		recentMessages?: Array<ListedMessage>;
		rows: Array<InboxRow>;
		seqAtStart: number;
		turnId: string;
	}): Promise<void> {
		const { items, recentMessages = [], rows, seqAtStart, turnId } = opts;
		const started = Date.now();
		const attempt = Math.max(...rows.map((r) => r.attempts));

		const saved = this.store.turnOutcome(turnId);
		if (saved !== undefined) {
			await this.replaySavedTurn({ attempt, inputs: items.length, rows, saved, started, turnId });
			return;
		}

		await this.prefillFromHistory();
		const resolvedItems = await this.resolveQuotedItems(items, recentMessages);
		const carriedAttachments = this.readAttachments("pending_attachments");
		const effectiveItems: Array<InboundItem> =
			carriedAttachments.length > 0
				? [{ attachments: carriedAttachments, id: "carried", text: "" }, ...resolvedItems]
				: resolvedItems;
		const turnAttachments = effectiveItems
			.flatMap((i) => i.attachments ?? [])
			.filter(
				(a) => a.type === "image" && a.url !== undefined && a.url !== null && a.url.length > 0,
			);
		const {
			firstPhoto,
			firstPhotoUrl,
			hadPhotos,
			persistedUserMessage,
			photoCount,
			text,
			userMessage,
		} = await buildUserMessages(this.env, effectiveItems);

		if (text.length === 0 && hadPhotos && photoCount === 0) {
			this.store.deleteMeta("pending_attachments");
			this.store.persistTurn(turnId, persistedUserMessage, [], false);
			await this.io().sendPart(`${turnId}:text`, { message: IMAGE_UNREADABLE });
			this.finishTurn(rows);
			this.logTurn({
				attempt,
				inputs: items.length,
				outcome: "image_unreadable",
				reply_text: IMAGE_UNREADABLE,
				started,
				turnId,
			});
			return;
		}

		const adProducts = await this.adProducts();
		const { result, stepMs } = await this.runModel(
			[
				...this.store.historyByTurns(HISTORY_TURNS),
				this.stateMessage(adProducts),
				...(await this.adminPhotoMessage()),
				userMessage,
			],
			adProducts,
		);
		await this.completeModelTurn({
			attempt,
			firstPhoto,
			firstPhotoUrl,
			inputs: items.length,
			persistedUserMessage,
			photoCount,
			result,
			rows,
			seqAtStart,
			started,
			stepMs,
			turnAttachments,
			turnId,
		});
	}

	// Kept apart from the customer's own photos, which can be payment receipts.
	private async adminPhotoMessage(): Promise<Array<ModelMessage>> {
		const attachments = this.readAttachments("admin_photos");
		if (attachments.length === 0) {
			return [];
		}
		const { photoCount, userMessage } = await buildUserMessages(this.env, [
			{
				attachments,
				id: "admin_photos",
				text: "[Дэлгүүрийн админ энэ зургийг харилцагчид явуулсан. Харилцагчийн дараагийн мессеж үүнд хариулж байж магадгүй. Төлбөрийн баримт биш.]",
			},
		]);
		return photoCount === 0 ? [] : [userMessage];
	}

	private readAttachments(key: "admin_photos" | "pending_attachments"): Array<AttachmentItem> {
		const raw = this.store.getMeta(key);
		if (raw === undefined) {
			return [];
		}
		try {
			const parsed = v.safeParse(pendingAttachmentsSchema, JSON.parse(raw));
			return parsed.success ? parsed.output : [];
		} catch {
			return [];
		}
	}

	// Preserve photo attachments across superseded turns so the follow-up turn
	// still sees the actual image instead of only "[зураг]".
	private syncPendingAttachments(superseded: boolean, attachments: Array<AttachmentItem>): void {
		if (superseded && attachments.length > 0) {
			this.store.setMeta("pending_attachments", JSON.stringify(attachments.slice(0, 6)));
		} else if (!superseded) {
			this.store.deleteMeta("pending_attachments");
		}
		if (!superseded) {
			this.store.deleteMeta("admin_photos");
		}
	}

	private async replaySavedTurn(opts: {
		attempt: number;
		inputs: number;
		rows: Array<InboxRow>;
		saved: TurnOutcome;
		started: number;
		turnId: string;
	}): Promise<void> {
		const { attempt, inputs, rows, saved, started, turnId } = opts;
		const outcome = await this.dispatchTurn({
			handoffNote: saved.handoffNote,
			handoffReason: saved.handoff,
			paymentAction: saved.payment,
			reply: saved.reply,
			superseded: saved.superseded ?? false,
			turnId,
		});
		this.finishTurn(rows);
		this.logTurn({
			action: saved.reply?.action,
			attempt,
			handoff: saved.handoff !== undefined,
			inputs,
			outcome,
			payment_action: saved.payment?.kind,
			product_ids: saved.reply?.productIds ?? [],
			replayed: true,
			reply_text: saved.reply?.text,
			started,
			turnId,
		});
	}

	private async completeModelTurn(opts: {
		attempt: number;
		firstPhoto: FetchedPhoto | undefined;
		firstPhotoUrl: string | undefined;
		inputs: number;
		persistedUserMessage: ModelMessage;
		photoCount: number;
		result: Awaited<ReturnType<Conversation["runModel"]>>["result"];
		rows: Array<InboxRow>;
		seqAtStart: number;
		started: number;
		stepMs: Array<number>;
		turnAttachments: Array<AttachmentItem>;
		turnId: string;
	}): Promise<void> {
		const {
			attempt,
			firstPhoto,
			firstPhotoUrl,
			inputs,
			persistedUserMessage,
			photoCount,
			result,
			rows,
			seqAtStart,
			started,
			stepMs,
			turnAttachments,
			turnId,
		} = opts;
		const reply = lastToolCallInput(result.steps, "reply", replyInputSchema);
		const handoff = lastToolCallInput(result.steps, "handoff", handoffInputSchema);
		const paymentAction = extractPaymentAction(result.steps);
		const superseded = this.store.latestSeq() > seqAtStart;
		this.syncPendingAttachments(superseded, turnAttachments);

		this.store.saveTurnOutcome(turnId, {
			handoff: handoff?.reason,
			handoffNote: handoff?.note,
			payment: paymentAction,
			reply,
			superseded,
		});
		// ai@7: responseMessages is cumulative across all steps (response.messages is last step only).
		this.store.persistTurn(turnId, persistedUserMessage, result.responseMessages, superseded);

		const outcome = await this.dispatchTurn({
			handoffNote: handoff?.note,
			handoffReason: handoff?.reason,
			paymentAction,
			receiptPhoto: firstPhoto,
			receiptUrl: firstPhotoUrl,
			reply,
			superseded,
			turnId,
		});
		this.finishTurn(rows);

		this.logTurn({
			action: reply?.action,
			attempt,
			handoff: handoff !== undefined,
			inputs,
			outcome,
			payment_action: paymentAction?.kind,
			photos: photoCount,
			product_ids: reply?.productIds ?? [],
			reply_text: reply?.text,
			started,
			step_ms: stepMs,
			steps: result.steps.length,
			tokens_cached: result.usage.inputTokenDetails?.cacheReadTokens ?? 0,
			tokens_in: result.usage.inputTokens ?? 0,
			tokens_out: result.usage.outputTokens ?? 0,
			tool_calls: result.steps.flatMap((s) =>
				s.toolCalls.map((c) => ({ input: c.input, name: c.toolName })),
			),
			tools: result.steps.flatMap((s) => s.toolCalls.map((c) => c.toolName)),
			turnId,
		});
	}

	private async runModel(messages: Array<ModelMessage>, adProducts: Array<AdProduct>) {
		const io = this.io();
		const toolDeps: ToolDeps = {
			cartLines: () => this.store.cartLines(),
			cartReplace: (nextItems) => cartReplace(io, nextItems),
			checkout: () => this.store.checkout(),
			latestPayment: () => this.store.latestPayment(),
			markSeen: (ids) => this.store.markSeen(ids),
			modifyOrder: (input) => executeModifyOrder(io, input),
			onSearch: (hits) => this.detectAdPivot(adProducts, hits),
			pendingPayments: () => this.store.pendingPayments(),
			recentCustomerTexts: () => this.store.recentCustomerTexts(25),
			saveDelivery: (patch) => this.store.saveDelivery(patch),
		};
		const tools = createTools(this.env, toolDeps, adProducts) satisfies ToolSet;
		const stepMs: Array<number> = [];
		let lastStepAt = Date.now();
		const result = await generateText({
			instructions: systemPrompt(adProducts.length > 0),
			messages,
			model: createModel(this.env),
			onStepFinish: () => {
				const now = Date.now();
				stepMs.push(now - lastStepAt);
				lastStepAt = now;
			},
			prepareStep: ({ stepNumber }) =>
				stepNumber === MAX_STEPS - 1
					? { activeTools: ["reply", "handoff", "payment"], toolChoice: "required" as const }
					: undefined,
			providerOptions,
			stopWhen: [
				hasToolCall("reply"),
				hasToolCall("handoff"),
				({ steps }) => extractPaymentAction(steps) !== undefined,
				isStepCount(MAX_STEPS),
			],
			toolChoice: "required",
			tools,
		});
		return { result, stepMs };
	}

	private logTurn(opts: {
		action?: string;
		attempt: number;
		handoff?: boolean;
		inputs: number;
		outcome: string;
		payment_action?: string;
		photos?: number;
		product_ids?: Array<number>;
		replayed?: boolean;
		reply_text?: string;
		started: number;
		step_ms?: Array<number>;
		steps?: number;
		tokens_cached?: number;
		tokens_in?: number;
		tokens_out?: number;
		tool_calls?: Array<{ input: unknown; name: string }>;
		tools?: Array<string>;
		turnId: string;
	}): void {
		turnLog({
			action: opts.action,
			ad_id: this.store.getMeta("ad_id"),
			attempt: opts.attempt,
			conversation: this.io().conversationId,
			handoff: opts.handoff ?? false,
			inputs: opts.inputs,
			model: modelName(this.env),
			outcome: opts.outcome,
			payment_action: opts.payment_action,
			photos: opts.photos ?? 0,
			product_ids: opts.product_ids ?? [],
			replayed: opts.replayed,
			reply_text: opts.reply_text,
			step_ms: opts.step_ms ?? [],
			steps: opts.steps ?? 0,
			thread: this.name ?? "",
			tokens_cached: opts.tokens_cached ?? 0,
			tokens_in: opts.tokens_in ?? 0,
			tokens_out: opts.tokens_out ?? 0,
			tool_calls: opts.tool_calls ?? [],
			tools: opts.tools ?? [],
			total_ms: Date.now() - opts.started,
			turn_id: opts.turnId,
		});
	}

	private async dispatchTurn(opts: {
		handoffNote?: string;
		handoffReason: string | undefined;
		paymentAction: PaymentAction | undefined;
		receiptPhoto?: FetchedPhoto;
		receiptUrl?: string;
		reply: ReplyResult | undefined;
		superseded: boolean;
		turnId: string;
	}): Promise<string> {
		const {
			handoffNote,
			handoffReason,
			paymentAction,
			receiptPhoto,
			receiptUrl,
			reply,
			superseded,
			turnId,
		} = opts;
		const io = this.io();
		if (superseded) {
			return "superseded";
		}
		if (this.store.isPaused()) {
			return "paused_drop";
		}
		if (handoffReason !== undefined) {
			await this.dispatchHandoff(turnId, handoffReason, handoffNote);
			return "handoff";
		}
		if (paymentAction !== undefined) {
			this.store.clearLastOutbound();
			return dispatchPaymentAction(io, turnId, paymentAction, receiptUrl, receiptPhoto);
		}
		if (reply?.action !== "confirm" && this.isRecentDuplicateReply(reply)) {
			return "duplicate_suppressed";
		}
		const shown = await renderTurn({
			accountId: io.accountId,
			conversationId: io.conversationId,
			env: this.env,
			hasSent: (key) => this.store.outboxHas(key),
			markSent: (key) => this.store.markOutbox(key),
			reply: reply ?? { text: FALLBACK_TEXT },
			turnId,
		});
		this.recordReplySignature(reply);
		if (shown.length > 0) {
			this.store.markSeen(shown);
		}
		if (reply?.action === "confirm" && this.shouldSendSummary(reply, shown)) {
			await sendConfirmOrNeed(io, `${turnId}:confirm`);
		} else {
			this.store.clearLastOutbound();
		}
		return reply === undefined ? "no_reply" : "sent";
	}

	private shouldSendSummary(reply: ReplyResult, shown: Array<number>) {
		const lines = this.store.cartLines();
		if (shown.length > 0) {
			return shown.every((id) => lines.some((line) => line.productId === id));
		}
		return lines.length > 0 || !reply.text?.trim();
	}

	private isRecentDuplicateReply(reply: ReplyResult | undefined): boolean {
		const raw = this.store.getMeta("last_reply_sig");
		if (raw === undefined) {
			return false;
		}
		try {
			const parsed = v.safeParse(lastReplySigSchema, JSON.parse(raw));
			return (
				parsed.success &&
				Date.now() - parsed.output.at < DUP_REPLY_WINDOW_MS &&
				parsed.output.sig === replySignature(reply)
			);
		} catch {
			return false;
		}
	}

	private recordReplySignature(reply: ReplyResult | undefined): void {
		this.store.setMeta(
			"last_reply_sig",
			JSON.stringify({ at: Date.now(), sig: replySignature(reply) }),
		);
	}

	// ─── Shared helpers ──────────────────────────────────────────────────────

	private async sendHandoffAlert(
		reason: string,
		alertKey: string,
		extraLines?: Array<string>,
		opts?: HandoffAlertOptions,
	): Promise<{
		alert: "already_sent" | "failed" | "not_configured" | "sent";
		alertStatus?: number;
	}> {
		if (this.store.outboxHas(alertKey)) {
			return { alert: "already_sent" };
		}
		const result = await sendTelegramAlert(this.env, {
			buttons: opts?.buttons,
			customerName: this.store.getMeta("customer_name"),
			extraLines,
			photo: opts?.photo,
			photoUrl: opts?.photoUrl,
			reason,
			recentTexts: this.store.recentCustomerTexts(10),
			threadId: this.name ?? "",
		}).catch(() => undefined);
		if (result === undefined) {
			return { alert: "failed" };
		}
		if (!result.ok) {
			return {
				alert: result.status === undefined ? "not_configured" : "failed",
				alertStatus: result.status,
			};
		}
		this.store.markOutbox(alertKey);
		return { alert: "sent" };
	}

	private async handoffToAdmin(
		reason: string,
		sendKey: string,
		extraLines?: Array<string>,
		opts?: HandoffAlertOptions,
		message = HANDOFF,
	): Promise<void> {
		this.store.clearLastOutbound();
		await this.io().sendPart(sendKey, { message });
		const { alert, alertStatus } = await this.sendHandoffAlert(
			reason,
			`${sendKey}:alert`,
			extraLines,
			opts,
		);
		const now = Date.now();
		const summary = extraLines?.[0] ?? this.store.recentCustomerTexts(1)[0] ?? "";
		const current = this.store.controlState(now);
		const { effects, next } = transition(current, { kind: "bot_escalated", reason, summary }, now);
		this.store.setControlState(next);
		this.applyIngressEffects(effects);
		if (current.state !== next.state) {
			log({
				event: "control_transition",
				from: current.state,
				reason,
				thread: this.name ?? "",
				to: next.state,
			});
		}
		const fields = {
			alert,
			alert_status: alertStatus,
			event: "handoff" as const,
			key: sendKey,
			reason,
			thread: this.name ?? "",
		};
		if (alert === "failed") {
			logError(fields);
		} else {
			log(fields);
		}
	}

	private async dispatchHandoff(turnId: string, reason: string, note?: string): Promise<void> {
		if (reason === "storepay_insist") {
			await this.io().sendPart(`${turnId}:handoff_msg`, { message: STOREPAY_LINK });
		}
		const trimmedNote = note?.trim();
		const extraLines = trimmedNote ? [`Тайлбар: ${trimmedNote}`] : undefined;
		const address = this.env.PICKUP_ADDRESS?.trim();
		const message = reason === "pickup" && address ? pickupInfo(address) : HANDOFF;
		await this.handoffToAdmin(reason, `${turnId}:handoff`, extraLines, undefined, message);
	}

	private async sendFollowupAlert(
		row: InboxRow,
		item: InboundItem,
		reason: string,
	): Promise<boolean> {
		const alertKey = `followup:${row.event_id}`;
		if (this.store.outboxHas(alertKey)) {
			return true;
		}
		const payload = followupPayload(item);
		if (payload === undefined) {
			return false;
		}
		const recentTexts = this.store.recentCustomerTexts(6);
		const latest = this.store.latestPayment();
		const phone =
			latest?.phone ??
			this.store.checkout().phone ??
			recentTexts.flatMap((t) => phonesInText(t))[0];
		const extraLines: Array<string> = [];
		if (latest !== undefined && latest.status === "pending") {
			extraLines.push(`Захиалга: №${latest.orderNumber} · ${mnt(latest.total)}`);
		}
		if (phone) {
			extraLines.push(`Утас: ${phone}`);
		}
		if (payload.text) {
			extraLines.push(`Шинэ мессеж: ${payload.text.slice(0, 300)}`);
		}
		const res = await sendTelegramAlert(this.env, {
			customerName: this.store.getMeta("customer_name"),
			extraLines,
			photoUrl: payload.photoUrl,
			reason,
			recentTexts,
			threadId: this.name ?? "",
		}).catch(() => undefined);
		if (res?.ok) {
			this.store.markOutbox(alertKey);
			return true;
		}
		return false;
	}

	private recordHandoffInIngress(reason: string, summary: string): void {
		const threadId = this.name ?? "";
		if (!threadId) {
			return;
		}
		const customerName = this.store.getMeta("customer_name") ?? "";
		this.ctx.waitUntil(
			getAgentByName(this.env.Ingress, "default")
				.then((ingress) => ingress.recordHandoff({ customerName, reason, summary, threadId }))
				.catch(() => {}),
		);
	}

	private clearHandoffInIngress(): void {
		const threadId = this.name ?? "";
		if (!threadId) {
			return;
		}
		this.ctx.waitUntil(
			getAgentByName(this.env.Ingress, "default")
				.then((ingress) => ingress.clearHandoff(threadId))
				.catch(() => {}),
		);
	}

	private cutoverAt(): number {
		const raw = this.env.CUTOVER_AT ? Date.parse(this.env.CUTOVER_AT) : 0;
		return Number.isFinite(raw) ? raw : 0;
	}

	private humanReplyFloor(control: ThreadControl): number {
		const cutover = this.cutoverAt();
		if (control.state === "human_required") {
			return Math.max(control.since, cutover);
		}
		if (control.state === "human_active") {
			return Math.max(control.lastHumanAt, cutover);
		}
		return Math.max(control.resumedAt ?? 0, cutover);
	}

	private applyIngressEffects(effects: Array<ControlEffect>): void {
		for (const effect of effects) {
			if (effect.kind === "clear_handoff_in_ingress") {
				this.clearHandoffInIngress();
			} else if (effect.kind === "record_handoff_in_ingress") {
				this.recordHandoffInIngress(effect.reason, effect.summary);
			}
		}
	}

	// Sync human replies from Zernio into the control FSM and DO history so the
	// bot yields while a human is active and never contradicts prior human replies.
	private async syncControlFromZernio(): Promise<{
		messages: Array<ListedMessage>;
		ok: boolean;
	}> {
		const now = Date.now();
		const current = this.store.controlState(now);
		const floorAt = this.humanReplyFloor(current);
		const io = this.io();
		try {
			const messages = await listMessages(
				this.env,
				io.conversationId,
				io.accountId,
				30,
				AbortSignal.timeout(3000),
			);
			const humanAt = latestHumanOutgoingAt(messages, floorAt, now);
			if (humanAt !== undefined) {
				const { effects, next } = transition(current, { at: humanAt, kind: "human_replied" }, now);
				this.store.setControlState(next);
				this.applyIngressEffects(effects);
				if (effects.some((e) => e.kind === "sync_human_messages")) {
					this.syncHumanReplies(messages, this.cutoverAt(), now);
				}
				if (current.state !== next.state) {
					log({
						event: "control_transition",
						from: current.state,
						reason: "human_replied",
						thread: this.name ?? "",
						to: next.state,
					});
					log({
						event: "human_pause",
						human_at: new Date(humanAt).toISOString(),
						thread: this.name ?? "",
					});
				}
			} else if (current.state === "bot_active") {
				this.syncHumanReplies(messages, this.cutoverAt(), now);
			}
			return { messages, ok: true };
		} catch (error) {
			logError({
				error: errorFields(error),
				event: "error",
				thread: this.name ?? "",
				where: "human_pause",
			});
			return { messages: [], ok: false };
		}
	}

	private async resolveQuotedItems(
		items: Array<InboundItem>,
		recentMessages: Array<ListedMessage>,
	): Promise<Array<InboundItem>> {
		const quotedIds = items.map(quotedMessageIdOf).filter((id): id is string => id !== undefined);
		if (quotedIds.length === 0) {
			return items;
		}
		let pool = recentMessages;
		const known = new Set(pool.map((m) => m.id).filter((id): id is string => id !== undefined));
		if (quotedIds.some((id) => !known.has(id))) {
			const io = this.io();
			pool = await listMessages(
				this.env,
				io.conversationId,
				io.accountId,
				60,
				AbortSignal.timeout(3000),
			).catch(() => recentMessages);
		}
		return attachQuotedContext(items, pool);
	}

	private syncHumanReplies(messages: Array<ListedMessage>, floorAt: number, now: number): void {
		if (!this.store.hasMessages()) {
			return;
		}
		const prevSync = Number(this.store.getMeta("human_synced_at") ?? "0");
		const since = Math.max(floorAt, Number.isFinite(prevSync) ? prevSync : 0);
		let maxAt = since;
		for (const m of [...messages].reverse()) {
			const at = isHumanOutgoing(m, since, now);
			if (at === undefined) {
				continue;
			}
			const text = m.message?.trim() || ((m.attachments ?? []).length > 0 ? "[зураг]" : "");
			if (text.length > 0) {
				this.store.appendHumanReply(m.id ?? String(at), text, at);
			}
			if (at > maxAt) {
				maxAt = at;
			}
		}
		if (maxAt > since) {
			this.store.setMeta("human_synced_at", String(maxAt));
		}
	}

	// Once per conversation, pull recent Zernio history to:
	// 1) seed up to 20 recent messages into empty DO history (no post-cutover amnesia)
	// 2) prefill saved customer phone + address from the Store API.
	private async prefillFromHistory(): Promise<void> {
		if (this.store.getMeta("history_seeded_v2") !== undefined) {
			return;
		}
		const io = this.io();
		try {
			const budget = AbortSignal.timeout(4000);
			const messages = await listMessages(this.env, io.conversationId, io.accountId, 100, budget);
			this.store.setMeta("history_seeded_v2", "1");
			if (!this.store.hasMessages() && messages.length > 0) {
				this.store.seedZernioHistory(toSeedModelMessages(messages));
			}
			if (this.store.checkout().phone !== undefined) {
				log({ event: "history_prefill", outcome: "seeded_only", thread: this.name ?? "" });
				return;
			}
			const backend = getStoreBackend(this.env);
			for (const phone of incomingPhones(messages)) {
				try {
					const customer = await backend.findCustomer(phone, { signal: budget });
					if (customer?.address) {
						this.store.saveDelivery({ address: customer.address, phone });
						log({ event: "history_prefill", outcome: "found", thread: this.name ?? "" });
						return;
					}
				} catch {
					// Try next candidate.
				}
			}
			log({ event: "history_prefill", outcome: "none", thread: this.name ?? "" });
		} catch {
			log({ event: "history_prefill", outcome: "error", thread: this.name ?? "" });
		}
	}

	private async adProducts(): Promise<Array<AdProduct>> {
		if (this.store.getMeta("ad_pivoted") === "1") {
			return [];
		}
		const adId = this.store.getMeta("ad_id");
		if (adId === undefined) {
			return [];
		}
		try {
			let cached = this.store.getMeta("ad_product_ids");
			if (cached === undefined) {
				cached = (await adProductIds(this.env, adId)).join(",");
				this.store.setMeta("ad_product_ids", cached);
			}
			const ids = cached
				.split(",")
				.filter((id) => id.length > 0)
				.map(Number);
			if (ids.length === 0) {
				return [];
			}
			const products = await getStoreBackend(this.env).getProductsByIds(ids, {
				signal: withTimeout(),
			});
			const inStock = products.filter((p) => p.stockStatus !== "out_of_stock");
			if (inStock.length > 0) {
				this.store.markSeen(inStock.map((p) => p.id));
			}
			return inStock;
		} catch (error) {
			logError({
				error: errorFields(error),
				event: "error",
				thread: this.name ?? "",
				where: "ad_products",
			});
			return [];
		}
	}

	private detectAdPivot(adProducts: Array<AdProduct>, hits: Array<SearchHit>): void {
		if (adProducts.length === 0 || hits.length === 0) {
			return;
		}
		const adKeys = new Set(adProducts.map((p) => listingKey(p.name)));
		if (!hits.some((h) => adKeys.has(listingKey(h.name)))) {
			this.store.setMeta("ad_pivoted", "1");
		}
	}

	private stateMessage(adProducts: Array<AdProduct>): ModelMessage {
		const checkout = this.store.checkout();
		const payment = this.store.latestPayment();
		return {
			content: stateNote({
				address: checkout.address,
				adProducts,
				cartLines: this.store.cartLines().map((l) => ({ name: l.name, qty: l.qty })),
				countryside: checkout.countryside,
				note: checkout.note,
				orderNumber: payment?.orderNumber,
				paymentStatus: payment?.status,
				phone: checkout.phone,
			}),
			role: "user",
		};
	}

	private findPendingRow(item: InboundItem): InboxRow | undefined {
		const raw = v.safeParse(inboundRawSchema, item.raw ?? {});
		const zernioId = raw.success ? raw.output.id : undefined;
		for (const row of this.store.strictPendingInboxRows()) {
			const envelope = v.safeParse(zernioMessageEventSchema, JSON.parse(row.payload));
			if (!envelope.success) {
				continue;
			}
			const message = envelope.output.message;
			if (
				(zernioId !== undefined && message.id === zernioId) ||
				message.platformMessageId === item.id
			) {
				return row;
			}
		}
		return undefined;
	}

	private itemFromRow(row: InboxRow): InboundItem | undefined {
		const envelope = v.safeParse(zernioMessageEventSchema, JSON.parse(row.payload));
		if (!envelope.success) {
			return undefined;
		}
		const { message, metadata } = envelope.output;
		return normalizeInboundItem({
			attachments: message.attachments,
			id: message.platformMessageId ?? message.id ?? row.event_id,
			raw: { ...message, metadata: metadata ?? null },
			text: message.text ?? "",
		});
	}

	private finishTurn(rows: Array<InboxRow>): void {
		for (const row of rows) {
			this.store.markInboxDone(row.event_id);
		}
	}

	private async armRecovery(): Promise<void> {
		if (this.getSchedules().some((s) => s.callback === "recoverInbox")) {
			return;
		}
		await this.schedule(this.recoverSeconds(), "recoverInbox", {});
	}

	private recoverSeconds(): number {
		const raw = Number(this.env.INBOX_RECOVER_SECONDS ?? "120");
		return Number.isFinite(raw) && raw > 0 ? raw : 120;
	}
}

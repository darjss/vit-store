import * as v from "valibot";

import type { ConversationIO } from "./conversation-io";
import { PAYMENT_WATCH_END_MS, type Payment } from "./conversation-store";
import {
	ALREADY_PAID,
	CLAIM_ACK,
	formatBankDue,
	formatExternalBankDetails,
	formatPaid,
	formatReminder,
	MESSENGER_BANK_TRANSFER,
	mnt,
	RECEIPT_ACK,
	TRANSFER_PROMPT,
} from "./copy";
import { errorFields, log, logError } from "./log";
import type { FetchedPhoto } from "./photos";
import { botClient, storeClient, withTimeout } from "./store";
import {
	paymentActionButtons,
	sendTelegramAlert,
	sendTelegramOpsNote,
	sendTelegramOpsNudge,
	type TelegramInlineButton,
} from "./telegram";
import type { PaymentAction } from "./tools";

const checkPaymentSchema = v.object({ paymentNumber: v.pipe(v.string(), v.minLength(1)) });

export const PAYMENT_DEADLINE_MS = 2 * 60 * 60_000;
const LONG_WATCH_CUTOFF_MS = 48 * 60 * 60_000;
const UB_REMINDER_DELAY_MS = 6 * 60 * 60_000;
const UB_SHIPPED_FALLBACK_MS = 8 * 60 * 60_000;
const COUNTRYSIDE_REMINDER_DELAY_MS = 4 * 60 * 60_000;
const RECON_FAIL_STATES = new Set(["timeout", "ambiguous", "failed", "auth_required"]);
const PAYMENT_TERMINAL_FAIL = "failed";

export type PaymentTickResult =
	| { action: "failed" | "gone" | "paid_sent" | "window_end"; done: true }
	| {
			action:
				| "delivered_sent"
				| "handoff"
				| "ops_nudged"
				| "paid_send_failed"
				| "reminder_sent"
				| "wait";
			done: false;
			nextInSeconds: number;
	  };

// Quiet hours in Ulaanbaatar (UTC+8): 21:30–08:59.
const isQuietHoursUB = (now: number): boolean => {
	const date = new Date(now + 8 * 60 * 60_000);
	const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
	return minutes >= 21 * 60 + 30 || minutes < 9 * 60;
};

// Step-count-safe cadence across 7 days (~272 total steps, well below CF Workflows' 1024 cap):
// 0-2h: 60s (or env), 2-48h: 1800s (30m, or env), 48h-7d: 7200s (2h).
const nextWatchSeconds = (io: ConversationIO, row: Payment, now = Date.now()): number => {
	const fast = Number(io.env.PAYMENT_WATCH_SECONDS ?? "60");
	const slow = Number(io.env.PAYMENT_WATCH_SLOW_SECONDS ?? "1800");
	const fastSec = Number.isFinite(fast) && fast > 0 ? fast : 60;
	const slowSec = Number.isFinite(slow) && slow > 0 ? slow : 1800;
	if (now < row.deadline) {
		return fastSec;
	}
	return now < row.createdAt + LONG_WATCH_CUTOFF_MS ? slowSec : Math.max(slowSec, 7200);
};

const fetchLiveStatus = async (
	io: ConversationIO,
	row: Payment,
): Promise<{ orderStatus?: string; status: string }> => {
	try {
		const res = await storeClient(io.env).payment.getPaymentStatus.query(
			{ checkoutToken: row.checkoutToken, paymentNumber: row.paymentNumber },
			{ signal: withTimeout() },
		);
		return { orderStatus: res.orderStatus, status: res.status };
	} catch {
		return { status: "error" };
	}
};

const reconciliationStatus = async (
	io: ConversationIO,
	row: Payment,
): Promise<string | undefined> => {
	try {
		const res = await storeClient(io.env).payment.getTransferReconciliationStatus.query(
			{ checkoutToken: row.checkoutToken, paymentNumber: row.paymentNumber },
			{ signal: withTimeout() },
		);
		return res === null ? undefined : res.status;
	} catch {
		return undefined;
	}
};

const nudgeOps = async (io: ConversationIO, row: Payment, reason: string): Promise<boolean> => {
	const alertKey = `pay_${row.paymentNumber}:ops_nudge`;
	if (io.store.outboxHas(alertKey)) {
		return false;
	}
	const res = await sendTelegramOpsNudge(io.env, {
		customerName: io.customerName(),
		orderNumber: row.orderNumber,
		paymentNumber: row.paymentNumber,
		phone: row.phone,
		reason,
		threadId: io.thread,
		total: row.total,
	}).catch(() => undefined);
	if (res?.ok) {
		io.store.markOutbox(alertKey);
		return true;
	}
	return false;
};

const notifyMomPaidOnce = async (io: ConversationIO, row: Payment): Promise<void> => {
	const key = `pay_${row.paymentNumber}:mom_paid`;
	if (io.store.outboxHas(key)) {
		return;
	}
	const name = io.customerName();
	const lines = [
		"💰 Төлбөр орлоо (Хаан банк)",
		...(name ? [`👤 ${name}`] : []),
		`№${row.orderNumber} · ${Math.round(row.total).toLocaleString("en-US")}₮ · Утас: ${row.phone}`,
	];
	const res = await sendTelegramOpsNote(io.env, lines.join("\n"), undefined, {
		silent: true,
	}).catch(() => undefined);
	if (res?.ok) {
		io.store.markOutbox(key);
	}
};

const handlePaid = async (io: ConversationIO, row: Payment, status: string): Promise<boolean> => {
	const paidKey = `pay_${row.paymentNumber}:paid`;
	io.store.markPaymentStatus(row.paymentNumber, "success");
	await notifyMomPaidOnce(io, row);
	io.triggerOrderDispatch(row.orderNumber);
	// Past Meta's 23h window, mark skipped in outbox instead of failing with error 10.
	if (!io.store.within23h()) {
		io.store.markOutbox(paidKey);
		log({
			action: "paid_sent",
			claimed: row.claimed ? 1 : 0,
			event: "payment",
			payment_number: row.paymentNumber,
			status,
			thread: io.thread,
		});
		return true;
	}
	try {
		await io.sendPart(paidKey, { message: formatPaid(row.countryside) });
	} catch (error) {
		logError({
			action: "paid_send_failed",
			claimed: row.claimed ? 1 : 0,
			error: errorFields(error),
			event: "payment",
			payment_number: row.paymentNumber,
			status,
			thread: io.thread,
		});
		return false;
	}
	log({
		action: "paid_sent",
		claimed: row.claimed ? 1 : 0,
		event: "payment",
		payment_number: row.paymentNumber,
		status,
		thread: io.thread,
	});
	return true;
};

const handleDelivered = async (
	io: ConversationIO,
	row: Payment,
	now: number,
): Promise<"delivered_sent" | "ops_nudged" | undefined> => {
	const deliveredKey = `pay_${row.paymentNumber}:delivered`;
	io.store.markPaymentDeliveredAt(row.paymentNumber, now);
	if (row.claimed || io.store.outboxHas(deliveredKey) || io.store.isPaused()) {
		return undefined;
	}
	if (io.store.within23h(now)) {
		try {
			await sendBankDetails(io, deliveredKey, row.paymentNumber, true);
			io.store.markOutbox(deliveredKey);
			log({
				action: "delivered_sent",
				claimed: 0,
				event: "payment",
				payment_number: row.paymentNumber,
				status: row.status,
				thread: io.thread,
			});
			return "delivered_sent";
		} catch {
			return undefined;
		}
	}
	if (await nudgeOps(io, row, "Хүргэгдсэн (23ц хэтэрсэн, төлбөр хүлээгдэж байна)")) {
		io.store.markOutbox(deliveredKey);
		log({
			action: "ops_nudged",
			claimed: 0,
			event: "payment",
			payment_number: row.paymentNumber,
			status: row.status,
			thread: io.thread,
		});
		return "ops_nudged";
	}
	return undefined;
};

const shippedAtFor = (io: ConversationIO, paymentNumber: string, now: number): number => {
	const key = `pay_${paymentNumber}:shipped_at`;
	const existing = Number(io.store.getMeta(key) ?? "0");
	if (Number.isFinite(existing) && existing > 0) {
		return existing;
	}
	io.store.setMeta(key, String(now));
	return now;
};

const maybeSendReminder = async (
	io: ConversationIO,
	row: Payment,
	orderStatus: string | undefined,
	now: number,
): Promise<"ops_nudged" | "reminder_sent" | undefined> => {
	const reminderKey = `pay_${row.paymentNumber}:reminder`;
	const reminderDoneKey = `${reminderKey}:done`;
	if (
		row.claimed ||
		io.store.outboxHas(reminderDoneKey) ||
		io.store.isPaused() ||
		isQuietHoursUB(now)
	) {
		return undefined;
	}
	const ubDeliveredDue =
		row.deliveredAt !== undefined && now >= row.deliveredAt + UB_REMINDER_DELAY_MS;
	const ubShippedFallbackDue =
		!row.countryside &&
		orderStatus === "shipped" &&
		now >= shippedAtFor(io, row.paymentNumber, now) + UB_SHIPPED_FALLBACK_MS;
	const due = row.countryside
		? now >= row.createdAt + COUNTRYSIDE_REMINDER_DELAY_MS
		: ubDeliveredDue || ubShippedFallbackDue;
	if (!due) {
		return undefined;
	}

	if (io.store.within23h(now)) {
		try {
			await io.sendPart(`${reminderKey}:text`, {
				message: formatReminder({
					accountNumber: row.accountNumber,
					orderNumber: row.orderNumber,
					phone: row.phone,
					total: row.total,
				}),
			});
			await io.sendPart(`${reminderKey}:btn`, {
				buttons: [
					{
						payload: `transfer_done:${row.paymentNumber}`,
						title: "Шилжүүлсэн",
						type: "postback",
					},
				],
				message: TRANSFER_PROMPT,
			});
			io.store.markOutbox(reminderDoneKey);
			log({
				action: "reminder_sent",
				claimed: 0,
				event: "payment",
				payment_number: row.paymentNumber,
				status: row.status,
				thread: io.thread,
			});
			return "reminder_sent";
		} catch {
			return undefined;
		}
	}

	if (await nudgeOps(io, row, "Төлбөр ороогүй (23ц хэтэрсэн)")) {
		io.store.markOutbox(reminderDoneKey);
		log({
			action: "ops_nudged",
			claimed: 0,
			event: "payment",
			payment_number: row.paymentNumber,
			status: row.status,
			thread: io.thread,
		});
		return "ops_nudged";
	}
	return undefined;
};

const maybeHandoffUnmatched = async (
	io: ConversationIO,
	row: Payment,
): Promise<{ handedOff: boolean; recon?: string }> => {
	const handoffKey = `pay_${row.paymentNumber}:handoff`;
	if (!row.claimed || io.store.outboxHas(handoffKey) || io.store.isPaused()) {
		return { handedOff: false };
	}
	const recon = await reconciliationStatus(io, row);
	if (recon === undefined || !RECON_FAIL_STATES.has(recon)) {
		return { handedOff: false, recon };
	}
	const extra: Array<string> = [`Захиалга: №${row.orderNumber} · ${mnt(row.total)} · ${row.phone}`];
	if (row.receiptAmount !== undefined) {
		extra.push(`Баримтын дүн: ${mnt(row.receiptAmount)}`);
	}
	await io.handoffToAdmin("payment_unmatched", handoffKey, extra, {
		buttons: paymentActionButtons(row.paymentNumber, row.orderNumber),
		photoUrl: row.receiptUrl,
	});
	return { handedOff: true, recon };
};

const tickPendingPayment = async (
	io: ConversationIO,
	row: Payment,
	live: { orderStatus?: string; status: string },
	now: number,
): Promise<PaymentTickResult> => {
	const nextSec = nextWatchSeconds(io, row, now);

	if (!row.countryside && live.orderStatus === "delivered") {
		const deliveredAction = await handleDelivered(io, row, now);
		if (deliveredAction !== undefined) {
			return { action: deliveredAction, done: false, nextInSeconds: nextSec };
		}
	}

	const reminderAction = await maybeSendReminder(io, row, live.orderStatus, now);
	if (reminderAction !== undefined) {
		return { action: reminderAction, done: false, nextInSeconds: nextSec };
	}

	const { handedOff, recon } = await maybeHandoffUnmatched(io, row);
	const action = handedOff ? "handoff" : "wait";
	log({
		action,
		claimed: row.claimed ? 1 : 0,
		event: "payment",
		payment_number: row.paymentNumber,
		recon,
		status: live.status,
		thread: io.thread,
	});
	return { action, done: false, nextInSeconds: nextSec };
};

export const paymentTick = async (
	io: ConversationIO,
	paymentNumber: string,
): Promise<PaymentTickResult> => {
	const parsed = v.safeParse(checkPaymentSchema, { paymentNumber });
	const row = io.store.paymentByNumber(paymentNumber);
	if (
		!parsed.success ||
		row === undefined ||
		row.accountNumber === MESSENGER_BANK_TRANSFER.accountNumber ||
		io.store.outboxHas(`pay_${paymentNumber}:paid`)
	) {
		log({
			action: "gone",
			claimed: row?.claimed ? 1 : 0,
			event: "payment",
			payment_number: paymentNumber,
			thread: io.thread,
		});
		return { action: "gone", done: true };
	}

	const live = await fetchLiveStatus(io, row);
	if (live.status === "success") {
		const sent = await handlePaid(io, row, live.status);
		return sent
			? { action: "paid_sent", done: true }
			: { action: "paid_send_failed", done: false, nextInSeconds: nextWatchSeconds(io, row) };
	}
	if (live.status === PAYMENT_TERMINAL_FAIL) {
		io.store.markPaymentStatus(paymentNumber, "failed");
		log({
			action: "failed",
			claimed: row.claimed ? 1 : 0,
			event: "payment",
			payment_number: paymentNumber,
			status: live.status,
			thread: io.thread,
		});
		return { action: "failed", done: true };
	}

	const now = Date.now();
	if (now > row.createdAt + PAYMENT_WATCH_END_MS) {
		io.store.markPaymentStatus(paymentNumber, "expired");
		log({
			action: "window_end",
			claimed: row.claimed ? 1 : 0,
			event: "payment",
			payment_number: paymentNumber,
			status: "expired",
			thread: io.thread,
		});
		return { action: "window_end", done: true };
	}

	return tickPendingPayment(io, row, live, now);
};

// Covers Mom's 5k vs 7k delivery fee delta while still rejecting partial deposits
// and missing/unreadable amounts.
export const PAYMENT_AMOUNT_TOLERANCE = 5000;

export const amountMatchesOrder = (
	observedAmount: number | null | undefined,
	orderTotal: number,
): boolean =>
	observedAmount !== null &&
	observedAmount !== undefined &&
	Number.isFinite(observedAmount) &&
	Math.abs(observedAmount - orderTotal) <= PAYMENT_AMOUNT_TOLERANCE;

const tryConfirmTransferPayment = async (
	io: ConversationIO,
	paymentNumber: string,
): Promise<boolean> => {
	const client = botClient(io.env);
	if (client === undefined) {
		return false;
	}
	try {
		await client.payment.confirmTransferPayment.mutate(
			{ paymentNumber },
			{ signal: withTimeout() },
		);
		return true;
	} catch {
		return false;
	}
};

const tryAutoConfirmReceipt = async (
	io: ConversationIO,
	input: {
		paymentNumber?: string;
		receiptAmount?: number;
		receiptUrl?: string;
		receiptVerified?: boolean;
		total?: number;
	},
): Promise<boolean> => {
	if (
		input.receiptVerified !== true ||
		input.paymentNumber === undefined ||
		input.receiptUrl === undefined ||
		input.receiptAmount === undefined ||
		input.total === undefined ||
		!amountMatchesOrder(input.receiptAmount, input.total)
	) {
		return false;
	}
	return tryConfirmTransferPayment(io, input.paymentNumber);
};

const buildClaimAlertLines = (input: {
	orderNumber?: string;
	phone?: string;
	receiptAmount?: number;
	total?: number;
}): Array<string> => [
	...(input.orderNumber && input.total !== undefined
		? [`Захиалга: №${input.orderNumber} · ${mnt(input.total)}`]
		: []),
	...(input.phone ? [`Утас: ${input.phone}`] : []),
	...(input.receiptAmount ? [`Баримтын дүн: ${mnt(input.receiptAmount)}`] : []),
];

type ClaimReceiptInput = {
	amount?: number;
	photo?: FetchedPhoto;
	url?: string;
	verified?: boolean;
};

const handleAlreadyPaidClaim = async (
	io: ConversationIO,
	key: string,
	row: NonNullable<ReturnType<ConversationIO["store"]["paymentByNumber"]>>,
	alertLines: Array<string>,
	receipt?: ClaimReceiptInput,
): Promise<boolean> => {
	const sameTurnReceipt =
		receipt?.url !== undefined && row.receiptUrl !== undefined && row.receiptUrl === receipt.url;
	await io.sendPart(`${key}:claim`, {
		message: sameTurnReceipt ? RECEIPT_ACK : ALREADY_PAID,
	});
	if (receipt !== undefined && !io.store.outboxHas(`${key}:claim_alert`)) {
		await sendExternalPaymentAlert(io, `${key}:claim_alert`, "receipt_auto_confirmed", alertLines, {
			photo: receipt.photo,
			photoUrl: receipt.url ?? row.receiptUrl,
			required: true,
			silent: true,
		});
	}
	io.tapLog("transfer_done", "already_paid", row.paymentNumber);
	return false;
};

const persistClaimOutcome = async (
	io: ConversationIO,
	row: NonNullable<ReturnType<ConversationIO["store"]["paymentByNumber"]>>,
	confirmed: boolean,
	receipt?: { amount?: number; url?: string; verified?: boolean },
): Promise<void> => {
	if (confirmed) {
		io.store.markPaymentClaimed(row.paymentNumber, receipt);
		io.store.markPaymentStatus(row.paymentNumber, "success");
		io.store.markOutbox(`pay_${row.paymentNumber}:paid`);
		io.triggerOrderDispatch(row.orderNumber);
		return;
	}
	const store = storeClient(io.env);
	const ref = { checkoutToken: row.checkoutToken, paymentNumber: row.paymentNumber };
	await store.payment.claimTransferPaid.mutate(ref, { signal: withTimeout() }).catch(() => {});
	io.store.markPaymentClaimed(row.paymentNumber, receipt);
};

const notifyClaimOutcome = async (
	io: ConversationIO,
	key: string,
	row: NonNullable<ReturnType<ConversationIO["store"]["paymentByNumber"]>>,
	alertLines: Array<string>,
	confirmed: boolean,
	receipt?: ClaimReceiptInput,
): Promise<void> => {
	await io.sendPart(`${key}:claim`, { message: confirmed ? RECEIPT_ACK : CLAIM_ACK });
	await sendExternalPaymentAlert(
		io,
		`${key}:claim_alert`,
		confirmed ? "receipt_auto_confirmed" : "transfer_claim",
		alertLines,
		{
			buttons: confirmed ? undefined : paymentActionButtons(row.paymentNumber, row.orderNumber),
			photo: receipt?.photo,
			photoUrl: receipt?.url ?? row.receiptUrl,
			required: true,
			silent: confirmed,
		},
	);
	const action = confirmed ? "receipt_confirmed" : "claimed";
	io.tapLog("transfer_done", action, row.paymentNumber);
	log({
		action,
		claimed: 1,
		event: "payment",
		payment_number: row.paymentNumber,
		status: confirmed ? "success" : undefined,
		thread: io.thread,
	});
};

export const claimTransfer = async (
	io: ConversationIO,
	key: string,
	paymentNumber: string,
	receipt?: ClaimReceiptInput,
): Promise<boolean> => {
	const row = io.store.paymentByNumber(paymentNumber);
	if (row === undefined) {
		io.tapLog("transfer_done", "no_pending", paymentNumber);
		return false;
	}
	const alertLines = buildClaimAlertLines({
		orderNumber: row.orderNumber,
		phone: row.phone,
		receiptAmount: receipt?.amount ?? row.receiptAmount,
		total: row.total,
	});
	if (row.status === "success") {
		return handleAlreadyPaidClaim(io, key, row, alertLines, receipt);
	}
	if (row.status !== "pending") {
		io.tapLog("transfer_done", "not_pending", paymentNumber);
		return false;
	}
	const confirmed = await tryAutoConfirmReceipt(io, {
		paymentNumber,
		receiptAmount: receipt?.amount,
		receiptUrl: receipt?.url,
		receiptVerified: receipt?.verified,
		total: row.total,
	});
	await persistClaimOutcome(io, row, confirmed, receipt);
	await notifyClaimOutcome(io, key, row, alertLines, confirmed, receipt);
	return true;
};

const BANK_DEDUPE_MS = 2 * 60_000;
const AUTO_REMINDER_DELAY_MS = 18 * 60 * 60_000;

const recentlySentBank = (io: ConversationIO, now = Date.now()): boolean => {
	const last = Number(io.store.getMeta("last_bank_sent_at") ?? "0");
	return Number.isFinite(last) && last > 0 && now - last < BANK_DEDUPE_MS;
};

const markBankSent = (io: ConversationIO, now = Date.now()): void => {
	io.store.setMeta("last_bank_sent_at", String(now));
};

// Computes the delay in seconds until the 1x polite post-delivery reminder,
// staying strictly inside Meta's 23h window and outside UB quiet hours (21:30-08:59).
export const computeReminderDelaySeconds = (
	io: ConversationIO,
	now = Date.now(),
): number | null => {
	const lastInbound = Number(io.store.getMeta("last_inbound_at") ?? "0");
	if (!Number.isFinite(lastInbound) || lastInbound <= 0) {
		return null;
	}
	const windowClosesAt = lastInbound + 22.5 * 60 * 60_000;
	let target = Math.min(now + AUTO_REMINDER_DELAY_MS, windowClosesAt);
	if (target <= now + 5 * 60_000) {
		return null;
	}
	if (isQuietHoursUB(target)) {
		const ub = new Date(target + 8 * 60 * 60_000);
		const hour = ub.getUTCHours();
		const nextMorningUb = new Date(ub.getTime());
		if (hour >= 21) {
			nextMorningUb.setUTCDate(nextMorningUb.getUTCDate() + 1);
		}
		nextMorningUb.setUTCHours(9, 5, 0, 0);
		const candidate = nextMorningUb.getTime() - 8 * 60 * 60_000;
		if (candidate < windowClosesAt && candidate > now + 5 * 60_000) {
			target = candidate;
		} else {
			return null;
		}
	}
	return Math.max(300, Math.round((target - now) / 1000));
};

export const deliverOrderPaymentPrompt = async (
	io: ConversationIO,
	orderNumber: string,
	fallback?: {
		items: Array<{ name: string; price: number; qty: number }>;
		phone: string;
		total: number;
	},
	force = false,
): Promise<{
	outcome: "already_paid" | "delivered_sent" | "not_found" | "ops_nudged" | "skipped";
	paymentNumber?: string;
}> => {
	const now = Date.now();
	const row = io.store.paymentByOrderNumber(orderNumber);
	const key = `order_${orderNumber}:delivered`;
	if (row !== undefined) {
		io.store.markPaymentDeliveredAt(row.paymentNumber, now);
		if (row.status === "success") {
			return { outcome: "already_paid", paymentNumber: row.paymentNumber };
		}
		if (!force && (row.claimed || io.store.outboxHas(key))) {
			return { outcome: "skipped", paymentNumber: row.paymentNumber };
		}
		if (!io.store.within23h(now)) {
			await nudgeOps(io, row, "Хүргэгдсэн (23ц хэтэрсэн, төлбөр хүлээгдэж байна)");
			return { outcome: "ops_nudged", paymentNumber: row.paymentNumber };
		}
		await sendBankDetails(io, force ? `${key}:${now}` : key, row.paymentNumber, true, true);
		io.store.markOutbox(key);
		log({
			action: "delivered_sent",
			claimed: row.claimed ? 1 : 0,
			event: "payment",
			payment_number: row.paymentNumber,
			status: row.status,
			thread: io.thread,
		});
		return { outcome: "delivered_sent", paymentNumber: row.paymentNumber };
	}
	if (fallback === undefined) {
		return { outcome: "not_found" };
	}
	if (!force && io.store.outboxHas(key)) {
		return { outcome: "skipped" };
	}
	if (!io.store.within23h(now)) {
		return { outcome: "ops_nudged" };
	}
	await io.sendPart(force ? `${key}:${now}` : key, {
		message: formatBankDue({
			accountName: MESSENGER_BANK_TRANSFER.accountName,
			accountNumber: MESSENGER_BANK_TRANSFER.accountNumber,
			delivered: true,
			items: fallback.items,
			phone: fallback.phone,
			total: fallback.total,
		}),
	});
	io.store.markOutbox(key);
	markBankSent(io, now);
	return { outcome: "delivered_sent" };
};

export const runScheduledDeliveryReminder = async (
	io: ConversationIO,
	paymentNumber: string,
): Promise<"ops_nudged" | "reminder_sent" | "skipped"> => {
	const now = Date.now();
	const row = io.store.paymentByNumber(paymentNumber);
	const reminderKey = `pay_${paymentNumber}:auto_reminder`;
	const doneKey = `${reminderKey}:done`;
	if (
		row === undefined ||
		row.status !== "pending" ||
		row.claimed ||
		io.store.outboxHas(doneKey) ||
		isQuietHoursUB(now)
	) {
		return "skipped";
	}
	const live = await fetchLiveStatus(io, row);
	if (live.status === "success" || live.status === "customer_claimed_paid") {
		if (live.status === "success") {
			io.store.markPaymentStatus(paymentNumber, "success");
		}
		return "skipped";
	}
	if (!io.store.within23h(now)) {
		if (await nudgeOps(io, row, "Төлбөр ороогүй (23ц хэтэрсэн)")) {
			io.store.markOutbox(doneKey);
			return "ops_nudged";
		}
		return "skipped";
	}
	await io.sendPart(`${reminderKey}:text`, {
		message: formatReminder({
			accountNumber: row.accountNumber,
			orderNumber: row.orderNumber,
			phone: row.phone,
			total: row.total,
		}),
	});
	await io.sendPart(`${reminderKey}:btn`, {
		buttons: [
			{
				payload: `transfer_done:${row.paymentNumber}`,
				title: "Шилжүүлсэн",
				type: "postback",
			},
		],
		message: TRANSFER_PROMPT,
	});
	io.store.markOutbox(doneKey);
	log({
		action: "reminder_sent",
		claimed: 0,
		event: "payment",
		payment_number: row.paymentNumber,
		status: row.status,
		thread: io.thread,
	});
	return "reminder_sent";
};

export const confirmOrderPaidInThread = async (
	io: ConversationIO,
	orderNumber: string,
	countryside = false,
	silent = false,
): Promise<{ sent: boolean }> => {
	const row = io.store.paymentByOrderNumber(orderNumber);
	const key = row ? `pay_${row.paymentNumber}:paid` : `order_${orderNumber}:paid`;
	if (row !== undefined) {
		io.store.markPaymentStatus(row.paymentNumber, "success");
	}
	if (silent || io.store.outboxHas(key) || !io.store.within23h()) {
		io.store.markOutbox(key);
		return { sent: false };
	}
	await io.sendPart(key, { message: formatPaid(row?.countryside ?? countryside) });
	if (row !== undefined) {
		log({
			action: "paid_sent",
			claimed: row.claimed ? 1 : 0,
			event: "payment",
			payment_number: row.paymentNumber,
			status: "success",
			thread: io.thread,
		});
	}
	return { sent: true };
};

export const sendBankDetails = async (
	io: ConversationIO,
	key: string,
	paymentNumber: string,
	delivered = false,
	skipDedupe = false,
): Promise<void> => {
	const row = io.store.paymentByNumber(paymentNumber);
	if (row === undefined) {
		return;
	}
	if (row.status === "success") {
		await io.sendPart(`${key}:bank`, { message: ALREADY_PAID });
		return;
	}
	if (!skipDedupe && recentlySentBank(io)) {
		return;
	}
	await io.sendPart(`${key}:bank`, {
		message: formatBankDue({
			accountName: MESSENGER_BANK_TRANSFER.accountName,
			accountNumber: MESSENGER_BANK_TRANSFER.accountNumber,
			delivered,
			includePrompt: false,
			items: row.items,
			phone: row.phone,
			total: row.total,
		}),
	});
	await io.sendPart(`${key}:bank_btn`, {
		buttons: [
			{
				payload: `transfer_done:${paymentNumber}`,
				title: "Шилжүүлсэн",
				type: "postback",
			},
		],
		message: TRANSFER_PROMPT,
	});
	markBankSent(io);
};

const sendExternalPaymentAlert = async (
	io: ConversationIO,
	alertKey: string,
	reason: string,
	extraLines: Array<string>,
	opts: {
		buttons?: Array<Array<TelegramInlineButton>>;
		photo?: FetchedPhoto;
		photoUrl?: string;
		required?: boolean;
		silent?: boolean;
	} = {},
): Promise<void> => {
	if (io.store.outboxHas(alertKey)) {
		return;
	}
	const res = await sendTelegramAlert(io.env, {
		buttons: opts.buttons,
		customerName: io.customerName(),
		extraLines,
		photo: opts.photo,
		photoUrl: opts.photoUrl,
		reason,
		recentTexts: io.store.recentCustomerTexts(6),
		silent: opts.silent,
		tag: "payment",
		threadId: io.thread,
	}).catch(() => undefined);
	if (res?.ok) {
		io.store.markOutbox(alertKey);
		return;
	}
	if (opts.required) {
		throw new Error(`Telegram payment alert failed (${reason})`);
	}
};

const handleExternalClaim = async (
	io: ConversationIO,
	turnId: string,
	opts: {
		orderNumber?: string;
		paymentNumber?: string;
		phone?: string;
		receiptAmount?: number;
		receiptPhoto?: FetchedPhoto;
		receiptUrl?: string;
		receiptVerified?: boolean;
		replyText?: string;
		total?: number;
	},
): Promise<string> => {
	const confirmedKey = `${turnId}:ext_confirmed`;
	const confirmed = io.store.outboxHas(confirmedKey) || (await tryAutoConfirmReceipt(io, opts));
	if (confirmed) {
		io.store.markOutbox(confirmedKey);
	}
	const phone = opts.phone ?? io.store.checkout().phone;
	await io.sendPart(`${turnId}:ext_claim`, { message: confirmed ? RECEIPT_ACK : CLAIM_ACK });
	if (opts.replyText) {
		await io.sendPart(`${turnId}:claim_reply`, { message: opts.replyText });
	}
	await sendExternalPaymentAlert(
		io,
		`${turnId}:ext_claim_alert`,
		confirmed ? "receipt_auto_confirmed" : "external_transfer_claim",
		buildClaimAlertLines({ ...opts, phone }),
		{
			buttons:
				!confirmed && opts.paymentNumber
					? paymentActionButtons(opts.paymentNumber, opts.orderNumber)
					: undefined,
			photo: opts.receiptPhoto,
			photoUrl: opts.receiptUrl,
			required: true,
			silent: confirmed,
		},
	);
	if (confirmed && opts.paymentNumber !== undefined) {
		log({
			action: "receipt_confirmed",
			claimed: 1,
			event: "payment",
			payment_number: opts.paymentNumber,
			status: "success",
			thread: io.thread,
		});
		return "payment_external_confirmed";
	}
	return "payment_external_claimed";
};

const handleDbOrderDetails = async (
	io: ConversationIO,
	turnId: string,
	action: Extract<PaymentAction, { kind: "db_order_details" }>,
): Promise<string> => {
	if (recentlySentBank(io)) {
		return "payment_db_order_details_deduped";
	}
	await io.sendPart(`${turnId}:db_bank`, {
		message: formatBankDue({
			accountName: MESSENGER_BANK_TRANSFER.accountName,
			accountNumber: MESSENGER_BANK_TRANSFER.accountNumber,
			delivered: false,
			items: action.items,
			phone: action.phone,
			total: action.total,
		}),
	});
	markBankSent(io);
	return "payment_db_order_details";
};

const handleCatalogDetails = async (
	io: ConversationIO,
	turnId: string,
	action: Extract<PaymentAction, { kind: "catalog_details" }>,
): Promise<string> => {
	if (recentlySentBank(io)) {
		return "payment_catalog_details_deduped";
	}
	const phone = action.phone ?? io.store.checkout().phone;
	await io.sendPart(`${turnId}:cat_bank`, {
		message: formatBankDue({
			accountName: MESSENGER_BANK_TRANSFER.accountName,
			accountNumber: MESSENGER_BANK_TRANSFER.accountNumber,
			delivered: false,
			items: action.items,
			phone,
			total: action.total,
		}),
	});
	markBankSent(io);
	return "payment_catalog_details";
};

const handleExternalDetails = async (
	io: ConversationIO,
	turnId: string,
	phone?: string,
): Promise<string> => {
	const resolvedPhone = phone ?? io.store.checkout().phone;
	await io.sendPart(`${turnId}:ext_bank`, {
		message: formatExternalBankDetails(resolvedPhone),
	});
	return "payment_external_details";
};

export const dispatchPaymentAction = async (
	io: ConversationIO,
	turnId: string,
	action: PaymentAction,
	receiptUrl?: string,
	receiptPhoto?: FetchedPhoto,
): Promise<string> => {
	if (action.kind === "already_paid") {
		await io.sendPart(`${turnId}:payment`, { message: ALREADY_PAID });
		return "payment_already_paid";
	}
	if (action.kind === "ambiguous") {
		await io.handoffToAdmin("payment_ambiguous", `${turnId}:ambiguous`);
		return "handoff";
	}
	if (action.kind === "total_unknown") {
		const phone = action.phone ?? io.store.checkout().phone;
		await io.handoffToAdmin(
			"payment_total_unknown",
			`${turnId}:total_unknown`,
			phone ? [`Утас: ${phone}`] : undefined,
		);
		return "handoff";
	}
	if (action.kind === "db_order_details") {
		return handleDbOrderDetails(io, turnId, action);
	}
	if (action.kind === "catalog_details") {
		return handleCatalogDetails(io, turnId, action);
	}
	if (action.kind === "external_details") {
		return handleExternalDetails(io, turnId, action.phone);
	}
	if (action.kind === "external_claim") {
		return handleExternalClaim(io, turnId, {
			orderNumber: action.orderNumber,
			paymentNumber: action.paymentNumber,
			phone: action.phone,
			receiptAmount: action.receiptAmount,
			receiptPhoto,
			receiptUrl,
			receiptVerified: action.receiptVerified,
			replyText: action.replyText,
			total: action.total,
		});
	}
	if (action.kind === "claim") {
		await claimTransfer(io, turnId, action.paymentNumber, {
			amount: action.receiptAmount,
			photo: receiptPhoto,
			url: receiptUrl,
			verified: action.receiptVerified,
		});
		if (action.replyText) {
			await io.sendPart(`${turnId}:claim_reply`, { message: action.replyText });
		}
		return "payment_claimed";
	}
	await sendBankDetails(io, turnId, action.paymentNumber, false);
	return "payment_details";
};

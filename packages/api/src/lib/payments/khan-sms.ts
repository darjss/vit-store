import { bankTransfer } from "@vit/shared/constants";
import {
	khanCreditFingerprint,
	khanCreditReferences,
	parseKhanCreditSms,
	pickKhanCreditPayment,
} from "~/lib/payments/khan-credit";
import { confirmPaymentAndNotify } from "~/lib/payments/transfer-confirmation";
import { paymentQueries } from "~/queries/payments";

const CANDIDATE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const SPLIT_TRANSFER_WINDOW_MS = 24 * 60 * 60_000;

export type KhanSmsResult =
	| { orderNumber: string; paymentNumber: string; phone: string; status: "confirmed" }
	| { status: "duplicate" | "ignored" | "no_reference" | "unmatched" | "unparsed" };

const confirmedResult = async (paymentNumber: string): Promise<KhanSmsResult> => {
	const payment = await paymentQueries.store.getPaymentInfoByNumber(paymentNumber);
	return payment
		? {
				orderNumber: payment.order.orderNumber,
				paymentNumber,
				phone: String(payment.order.customerPhone),
				status: "confirmed",
			}
		: { status: "duplicate" };
};

// Entry point for one SMS forwarded from the admin's iPhone (ADR 0013).
// Stores the credit, then confirms the payment it pays through the canonical
// confirm path. A repeated SMS returns the earlier result so the caller can
// safely retry its customer notification.
export async function ingestKhanCreditSms(text: string): Promise<KhanSmsResult> {
	const credit = parseKhanCreditSms(text);
	if (!credit) {
		return { status: /ORLOGO/i.test(text) ? "unparsed" : "ignored" };
	}
	if (!bankTransfer.accountNumber.endsWith(credit.accountLast4)) {
		return { status: "ignored" };
	}
	// Credits that name no phone or payment number are the admin's own money
	// or sales we can't tie to an order. They are not stored.
	const refs = khanCreditReferences(credit.reference);
	if (refs.phones.length === 0 && refs.paymentNumbers.length === 0) {
		return { status: "no_reference" };
	}

	const q = paymentQueries.store;
	const fingerprint = await khanCreditFingerprint(credit);
	const inserted = await q.insertKhanCredit({
		amount: credit.amount,
		fingerprint,
		reference: credit.reference,
	});
	// A repeated SMS for a credit that already paid returns that result. One
	// still unmatched, say because the first attempt failed, is matched again.
	const existing = inserted === null ? await q.getKhanCreditByFingerprint(fingerprint) : null;
	if (existing?.paymentNumber) {
		return confirmedResult(existing.paymentNumber);
	}
	const id = inserted ?? existing?.id;
	if (id === undefined) {
		return { status: "duplicate" };
	}

	const now = Date.now();
	const [candidates, unmatched] = await Promise.all([
		q.getKhanCreditCandidates({ ...refs, since: new Date(now - CANDIDATE_WINDOW_MS) }),
		q.getUnmatchedKhanCredits(new Date(now - SPLIT_TRANSFER_WINDOW_MS)),
	]);
	const match = pickKhanCreditPayment({
		candidates,
		credit: { amount: credit.amount, id, reference: credit.reference },
		unmatched,
	});
	if (!match) {
		return { status: "unmatched" };
	}

	const result = await confirmPaymentAndNotify({
		khanCreditIds: match.creditIds,
		paymentNumber: match.paymentNumber,
		provider: "transfer",
		source: "khan_sms",
	});
	return result.confirmed ? confirmedResult(match.paymentNumber) : { status: "unmatched" };
}

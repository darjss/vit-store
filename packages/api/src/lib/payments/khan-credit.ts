import { PAYMENT_AMOUNT_TOLERANCE } from "@vit/shared/constants";

// Parsing and matching for Khan Bank credit SMS (ADR 0013). Pure, so the
// queries layer can import the error class without pulling in the DB.

export class KhanCreditAlreadyUsedError extends Error {
	constructor() {
		super("Khan credit already pays another payment");
		this.name = "KhanCreditAlreadyUsedError";
	}
}

export type KhanCredit = {
	accountLast4: string;
	amount: number;
	balance: string;
	reference: string;
};

// "Tany 5***4145 dansand ORLOGO:227,000.00MNT orj ULDEGDEL:227,015.88MNT bolloo.Utga:88489496"
const CREDIT_SMS =
	/^\s*Tany\s+\d\*+(\d{4})\s+dansand\s+ORLOGO:\s*([\d,]+(?:\.\d+)?)\s*MNT\s+orj\s+ULDEGDEL:\s*(-?[\d,]+(?:\.\d+)?)\s*MNT\s+bolloo\.\s*Utga:\s*(.*?)\s*$/is;

const toAmount = (raw: string) => Math.round(Number(raw.replaceAll(",", "")));

export function parseKhanCreditSms(text: string): KhanCredit | null {
	const match = CREDIT_SMS.exec(text);
	if (!match) {
		return null;
	}
	const [, accountLast4 = "", amountRaw = "", balance = "", reference = ""] = match;
	const amount = toAmount(amountRaw);
	if (!Number.isFinite(amount) || amount <= 0) {
		return null;
	}
	return { accountLast4, amount, balance, reference };
}

export type KhanCreditReferences = { paymentNumbers: Array<string>; phones: Array<string> };

// Customers write their phone in Utga; storefront orders may also carry the
// 10-character payment number. Payment numbers need a letter so a 10-digit
// account number is never read as one.
export function khanCreditReferences(reference: string): KhanCreditReferences {
	const phones = reference.match(/(?<!\d)\d{8}(?!\d)/g) ?? [];
	const paymentNumbers = (
		reference.toUpperCase().match(/(?<![A-Z0-9])[A-Z0-9]{10}(?![A-Z0-9])/g) ?? []
	).filter((token) => /[A-Z]/.test(token));
	return { paymentNumbers: [...new Set(paymentNumbers)], phones: [...new Set(phones)] };
}

// The balance after the credit changes with every account movement, so two
// real transfers with the same amount and Utga still differ, while a repeated
// SMS or a double-fired shortcut hashes the same.
export async function khanCreditFingerprint(credit: KhanCredit) {
	const identity = ["sms:v1", credit.accountLast4, credit.amount, credit.balance, credit.reference];
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(identity.join("|")),
	);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type KhanCreditCandidate = {
	amount: number;
	createdAt: Date;
	paymentNumber: string;
	phone: string;
};

type PooledCredit = { amount: number; id: number; reference: string };

const refersTo = (refs: KhanCreditReferences, candidate: KhanCreditCandidate) =>
	refs.paymentNumbers.includes(candidate.paymentNumber) || refs.phones.includes(candidate.phone);

// Closest amount wins, then the newest payment. Every candidate already names
// this customer, so a tie is a repeated order by the same person.
const closestPayment = (total: number, candidates: Array<KhanCreditCandidate>) =>
	candidates
		.filter((candidate) => Math.abs(total - candidate.amount) <= PAYMENT_AMOUNT_TOLERANCE)
		.toSorted(
			(a, b) =>
				Math.abs(total - a.amount) - Math.abs(total - b.amount) ||
				b.createdAt.getTime() - a.createdAt.getTime(),
		)[0];

const MAX_POOLED_CREDITS = 8;

// The smallest group of earlier credits that, with the new one, lands within
// the tolerance of the payment. An unrelated earlier credit for the same phone
// is left out instead of spoiling the sum.
const bestCreditGroup = (amount: number, target: number, pooled: Array<PooledCredit>) => {
	let best: { diff: number; ids: Array<number> } | null = null;
	for (let mask = 1; mask < 1 << pooled.length; mask++) {
		const group = pooled.filter((_, index) => (mask & (1 << index)) !== 0);
		const diff = Math.abs(group.reduce((sum, credit) => sum + credit.amount, amount) - target);
		const better =
			best === null || diff < best.diff || (diff === best.diff && group.length < best.ids.length);
		if (diff <= PAYMENT_AMOUNT_TOLERANCE && better) {
			best = { diff, ids: group.map((credit) => credit.id) };
		}
	}
	return best?.ids ?? null;
};

// Picks the payment a credit pays. A credit alone pays a payment within the
// tolerance. Otherwise it joins earlier unmatched credits that name the same
// payment, which covers a customer splitting one order into two transfers.
// Never matches on amount alone: the account also receives unrelated money.
export function pickKhanCreditPayment(input: {
	candidates: Array<KhanCreditCandidate>;
	credit: { amount: number; id: number; reference: string };
	unmatched: Array<PooledCredit>;
}): { creditIds: Array<number>; paymentNumber: string } | null {
	const refs = khanCreditReferences(input.credit.reference);
	const candidates = input.candidates.filter((candidate) => refersTo(refs, candidate));
	const single = closestPayment(input.credit.amount, candidates);
	if (single) {
		return { creditIds: [input.credit.id], paymentNumber: single.paymentNumber };
	}
	const newestFirst = candidates.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
	for (const candidate of newestFirst) {
		const pooled = input.unmatched
			.filter(
				(credit) =>
					credit.id !== input.credit.id &&
					refersTo(khanCreditReferences(credit.reference), candidate),
			)
			.toSorted((a, b) => b.id - a.id)
			.slice(0, MAX_POOLED_CREDITS);
		const group = bestCreditGroup(input.credit.amount, candidate.amount, pooled);
		if (group) {
			return { creditIds: [input.credit.id, ...group], paymentNumber: candidate.paymentNumber };
		}
	}
	return null;
}

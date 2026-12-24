import { getAgentByName } from "agents";
import { deliveryFee, PAYMENT_AMOUNT_TOLERANCE } from "@vit/shared/constants";
import { isCountrysideAddress } from "../cart";
import { mnt } from "../copy";
import type { Env } from "../env";
import { log } from "../log";
import { ubClock } from "../ops";
import { getStoreBackend } from "../backend";
import { withTimeout } from "../store";
import type { CapturedDraft } from "./shadow";

// Hand-answered orders still frequently use Mom's legacy 5,000₮ delivery fee
// alongside the current 7,000₮ storefront fee.
const ACCEPTED_DELIVERY_FEES = [5000, deliveryFee] as const;

export const draftSubtotal = (draft: Pick<CapturedDraft, "items">) =>
	draft.items.reduce((sum, i) => sum + i.price * i.qty, 0);

// What addOrder will charge: catalog prices plus the flat delivery fee.
export const draftCatalogTotal = (draft: Pick<CapturedDraft, "items">) =>
	draftSubtotal(draft) + deliveryFee;

export const draftMatchesQuote = (draft: Pick<CapturedDraft, "items" | "quotedTotal">) =>
	draft.quotedTotal !== null &&
	ACCEPTED_DELIVERY_FEES.some((fee) => draftSubtotal(draft) + fee === draft.quotedTotal);

const draftMatchesAmount = (draft: Pick<CapturedDraft, "items">, amount: number) =>
	ACCEPTED_DELIVERY_FEES.some(
		(fee) => Math.abs(draftSubtotal(draft) + fee - amount) <= PAYMENT_AMOUNT_TOLERANCE,
	);

type PricedDraft = Pick<CapturedDraft, "deliveryFee" | "items" | "pickup" | "quotedTotal">;

// The bank credit when it pays this sale, by its quote or its catalog total. A
// deposit, or money for another sale in the same chat, says nothing about it.
export const draftBankAmount = (
	draft: Pick<CapturedDraft, "items" | "quotedTotal">,
	bankAmount: number | undefined,
): number | undefined =>
	bankAmount !== undefined &&
	((draft.quotedTotal !== null &&
		Math.abs(draft.quotedTotal - bankAmount) <= PAYMENT_AMOUNT_TOLERANCE) ||
		draftMatchesAmount(draft, bankAmount))
		? bankAmount
		: undefined;

// What the customer owes. The admin's own total wins over the catalog, because
// she sells at Facebook prices and adds the StorePay fee herself. Before she
// mentions delivery, a quote equal to the bare product price gets the usual
// chat delivery fee, which keeps later payments within the bank tolerance.
export const draftAgreedTotal = (draft: PricedDraft, bankAmount?: number): number => {
	const subtotal = draftSubtotal(draft);
	if (draft.quotedTotal === null) {
		return draft.pickup ? subtotal : draftCatalogTotal(draft);
	}
	if (
		bankAmount !== undefined &&
		Math.abs(draft.quotedTotal - bankAmount) > PAYMENT_AMOUNT_TOLERANCE &&
		draftMatchesAmount(draft, bankAmount)
	) {
		return bankAmount;
	}
	return draft.quotedTotal === subtotal && draft.deliveryFee === null && !draft.pickup
		? subtotal + ACCEPTED_DELIVERY_FEES[0]
		: draft.quotedTotal;
};

// Beyond this the products are probably wrong, not the price. Price changes
// and the 11% StorePay fee stay well inside it.
const MAX_TOTAL_DRIFT = 0.2;

export const DRAFT_PROBLEM_LABELS = {
	create_failed: "Захиалга үүсгэхэд алдаа гарсан",
	no_address: "Хаяг алга",
	no_phone: "Утасны дугаар алга",
	total_far_off: "Чатад хэлсэн дүн барааны үнээс хол зөрсөн",
	unknown_product: "Бараа дэлгүүрт олдсонгүй",
	unsure_product: "Аль бараа болох нь тодорхойгүй",
} as const;

export type DraftProblem = keyof typeof DRAFT_PROBLEM_LABELS;

// Why a chat sale can't become an order yet, or undefined when it can. Later
// messages in the chat re-read the sale, so most of these clear on their own.
// Once the customer has paid, the sale is certain: an order with a guessed
// product or no address, both written in its notes, beats no order at all.
export const draftProblem = (
	draft: Pick<
		CapturedDraft,
		| "address"
		| "deliveryFee"
		| "guessedLabels"
		| "hasUnmatchedItems"
		| "items"
		| "paymentSent"
		| "phone"
		| "pickup"
		| "quotedTotal"
	>,
	bankAmount?: number,
): DraftProblem | undefined => {
	const paid = draft.paymentSent || bankAmount !== undefined;
	const catalogTotal = draftSubtotal(draft) + (draft.pickup ? 0 : deliveryFee);
	const drift = Math.abs(draftAgreedTotal(draft, bankAmount) - catalogTotal) / catalogTotal;
	const checks: Array<[DraftProblem, boolean]> = [
		["unknown_product", draft.hasUnmatchedItems || draft.items.length === 0],
		["no_phone", draft.phone === ""],
		["total_far_off", drift > MAX_TOTAL_DRIFT],
		["no_address", draft.address === "" && !draft.pickup && !paid],
		["unsure_product", draft.guessedLabels.length > 0 && !paid],
	];
	return checks.find(([, failed]) => failed)?.[0];
};

const draftOrderNotes = (draft: CapturedDraft, agreedTotal: number): string | undefined => {
	const parts: Array<string> = [];
	if (agreedTotal !== draftCatalogTotal(draft)) {
		parts.push(`Чатад хэлсэн дүн: ${mnt(agreedTotal)}`);
	}
	if (draft.guessedLabels.length > 0) {
		parts.push(`Барааг таамагласан, шалгаарай: ${draft.guessedLabels.join(", ")}`);
	}
	if (draft.paymentSent) {
		parts.push("Чатад төлбөр илгээсэн");
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
};

const draftAddress = (draft: CapturedDraft): string =>
	draft.address || (draft.pickup ? "Очиж авна" : "Хаяг чатад байхгүй");

// Creates the DB order for a hand-closed draft and records it with seq 0.
export const createDraftOrder = async (
	env: Env,
	draft: CapturedDraft,
	source: "auto" | "courier",
	bankAmount?: number,
) => {
	const countryside = isCountrysideAddress(draft.address);
	const agreedTotal = draftAgreedTotal(draft, bankAmount);
	const notes = draftOrderNotes(draft, agreedTotal);
	const { orderNumber } = await getStoreBackend(env).placeOrder(
		{
			address: draftAddress(draft),
			agreedTotal,
			fulfillment: draft.pickup ? "pickup" : "courier",
			lines: draft.items.map((i) => ({ productId: i.productId, quantity: i.qty })),
			notes,
			phone: draft.phone,
			source: "messenger_human",
			terms: countryside ? "prepay" : "cod",
		},
		{ signal: withTimeout() },
	);
	const ingress = await getAgentByName(env.Ingress, "default");
	await ingress.aliasDispatchedOrder({
		orderNumber,
		seq: 0,
		total: agreedTotal,
		ubDate: ubClock().date,
	});
	const resolved = await ingress.resolveThread(draft.conversationId);
	if (resolved.threadId !== undefined) {
		await ingress.recordOrderThread({
			orderNumber,
			phone: draft.phone,
			threadId: resolved.threadId,
		});
	}
	log({
		action: "draft_imported",
		event: "courier_action",
		order_number: orderNumber,
		source,
		thread: resolved.threadId,
	});
	return orderNumber;
};

// The /courier import button.
export const importCapturedDraft = async (env: Env, draftKey: string) => {
	const bridge = await getAgentByName(env.OrderBridge, "default");
	// The claim moves the draft out of "pending", so a double tap can't create
	// the same order twice.
	const draft = await bridge.claimCapturedDraft(draftKey);
	if (draft === undefined) {
		return { message: "Ноорог олдсонгүй эсвэл аль хэдийн шийдсэн", ok: false };
	}
	if (draft.phone === "" || draft.items.length === 0) {
		await bridge.markCapturedDraft(draftKey, "pending");
		return { message: "Утас эсвэл бараа дутуу тул админаас гараар бүртгэнэ үү", ok: false };
	}
	let orderNumber: string;
	try {
		orderNumber = await createDraftOrder(env, draft, "courier");
	} catch (error) {
		await bridge.markCapturedDraft(draftKey, "pending");
		throw error;
	}
	await bridge.markCapturedDraft(draftKey, "imported", orderNumber);
	return { message: `№${orderNumber} бүртгэлээ`, ok: true };
};

export const dismissCapturedDraft = async (env: Env, draftKey: string) => {
	const bridge = await getAgentByName(env.OrderBridge, "default");
	await bridge.markCapturedDraft(draftKey, "dismissed");
	log({ action: "draft_dismissed", event: "courier_action", order_number: draftKey });
	return { message: "Алгаслаа", ok: true };
};

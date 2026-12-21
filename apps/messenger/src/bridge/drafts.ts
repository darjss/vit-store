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

export const draftMatchesAmount = (draft: Pick<CapturedDraft, "items">, amount: number) =>
	ACCEPTED_DELIVERY_FEES.some(
		(fee) => Math.abs(draftSubtotal(draft) + fee - amount) <= PAYMENT_AMOUNT_TOLERANCE,
	);

// Auto-import into Postgres as an unpaid COD order (ready for Admin -> Send to TU)
// whenever every extracted item matched an active catalog product and either:
// (a) no total was typed (e.g. thumbs-up confirmation),
// (b) the quoted total matches catalog + accepted delivery fee, or
// (c) a verified bank credit matches catalog + accepted delivery fee.
// Orders with unmatched/inactive items or quote mismatches still park in /courier
// so missing items aren't shipped blindly.
export const draftAutoImportable = (
	draft: Pick<CapturedDraft, "hasUnmatchedItems" | "items" | "quotedTotal">,
	bankAmount?: number,
) => {
	if (draft.hasUnmatchedItems) {
		return false;
	}
	if (draft.quotedTotal === null || draftMatchesQuote(draft)) {
		return true;
	}
	return bankAmount !== undefined && draftMatchesAmount(draft, bankAmount);
};

const draftOrderNotes = (draft: CapturedDraft, catalogTotal: number): string | undefined => {
	const parts: Array<string> = [];
	if (draft.quotedTotal !== null && draft.quotedTotal !== catalogTotal) {
		parts.push(`Чатад хэлсэн дүн: ${mnt(draft.quotedTotal)}`);
	}
	if (draft.paymentSent) {
		parts.push("Чатад төлбөр илгээсэн");
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
};

// Creates the DB order for a hand-closed draft and records it with seq 0.
export const createDraftOrder = async (
	env: Env,
	draft: CapturedDraft,
	source: "auto" | "courier",
) => {
	const countryside = isCountrysideAddress(draft.address);
	const catalogTotal = draftCatalogTotal(draft);
	const notes = draftOrderNotes(draft, catalogTotal);
	const { orderNumber } = await getStoreBackend(env).placeOrder(
		{
			address: draft.address,
			fulfillment: "courier",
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
		total: catalogTotal,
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

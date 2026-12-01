import { getAgentByName } from "agents";
import { deliveryFee } from "@vit/shared/constants";
import { isCountrysideAddress } from "../cart";
import type { Env } from "../env";
import { log } from "../log";
import { ubClock } from "../ops";
import { storeClient, withTimeout } from "../store";
import type { CapturedDraft } from "./shadow";

// What addOrder will charge: catalog prices plus the flat delivery fee.
export const draftCatalogTotal = (draft: Pick<CapturedDraft, "items">) =>
	draft.items.reduce((sum, i) => sum + i.price * i.qty, 0) + deliveryFee;

// Creates the DB order for a hand-closed draft. Mom already forwards these to
// Tsogzolmaa herself, so the order is recorded as dispatched with seq 0 and the
// ops cron never sends it a second time.
export const createDraftOrder = async (
	env: Env,
	draft: CapturedDraft,
	source: "auto" | "courier",
) => {
	const countryside = isCountrysideAddress(draft.address);
	const { orderNumber } = await storeClient(env).order.addOrder.mutate(
		{
			address: draft.address,
			payAfterDelivery: !countryside,
			paymentProvider: "transfer",
			phoneNumber: draft.phone,
			products: draft.items.map((i) => ({ productId: i.productId, quantity: i.qty })),
		},
		{ signal: withTimeout() },
	);
	const ingress = await getAgentByName(env.Ingress, "default");
	await ingress.aliasDispatchedOrder({
		orderNumber,
		seq: 0,
		total: draftCatalogTotal(draft),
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

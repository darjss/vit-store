import { getAgentByName } from "agents";
import { deliveryFee } from "@vit/shared/constants";
import { isCountrysideAddress } from "../cart";
import { mnt } from "../copy";
import type { Env } from "../env";
import { log } from "../log";
import { storeClient, withTimeout } from "../store";
import type { TelegramInlineButton } from "../telegram";
import type { CapturedDraft } from "./shadow";

// Telegram callback_data prefixes for the draft card buttons. Keys are
// `<conversationId>:<phone>:<total>`, about 40 bytes, inside Telegram's 64.
export const DRAFT_IMPORT_PREFIX = "bd_ok:";
export const DRAFT_DISMISS_PREFIX = "bd_no:";

// retry: the import failed and the draft is pending again, so its buttons stay.
export type DraftActionResult = { message: string; ok: boolean; retry?: boolean };

type DraftLike = Pick<
	CapturedDraft,
	"address" | "customerName" | "items" | "phone" | "quotedTotal"
>;

// What addOrder will charge: catalog prices plus the flat delivery fee.
export const draftCatalogTotal = (draft: Pick<CapturedDraft, "items">) =>
	draft.items.reduce((sum, i) => sum + i.price * i.qty, 0) + deliveryFee;

export const formatDraftCard = (draft: DraftLike) => {
	const catalogTotal = draftCatalogTotal(draft);
	return [
		`📝 Гараар тохирсон захиалга · ${draft.customerName}`,
		...draft.items.map((i) => `• ${i.label} — ${i.qty}ш (${mnt(i.price * i.qty)})`),
		draft.quotedTotal === null ? "Нийт: хэлээгүй" : `Ээжийн хэлсэн нийт: ${mnt(draft.quotedTotal)}`,
		...(draft.quotedTotal === catalogTotal
			? []
			: [`⚠️ Системд ${mnt(catalogTotal)} болж бүртгэгдэнэ (каталогийн үнэ + хүргэлт)`]),
		`📍 ${draft.address}`,
		`📞 ${draft.phone}`,
	].join("\n");
};

export const draftButtons = (draftKey: string): Array<Array<TelegramInlineButton>> => [
	[
		{ callback_data: `${DRAFT_IMPORT_PREFIX}${draftKey}`, text: "✅ Бүртгэх" },
		{ callback_data: `${DRAFT_DISMISS_PREFIX}${draftKey}`, text: "❌ Алгасах" },
	],
];

// Creates the DB order for a pending draft. UB orders are cash on delivery, so
// the ops cron sends them to Tsogzolmaa 10 minutes later; countryside orders
// wait for the transfer like bot orders do.
export const importCapturedDraft = async (
	env: Env,
	draftKey: string,
): Promise<DraftActionResult> => {
	const bridge = await getAgentByName(env.OrderBridge, "default");
	// The claim moves the draft out of "pending", so a double tap or a second
	// admin can't create the same order twice.
	const draft = await bridge.claimCapturedDraft(draftKey);
	if (draft === undefined) {
		return { message: "Ноорог олдсонгүй эсвэл аль хэдийн шийдсэн", ok: false };
	}
	const countryside = isCountrysideAddress(draft.address);
	let orderNumber: string;
	try {
		({ orderNumber } = await storeClient(env).order.addOrder.mutate(
			{
				address: draft.address,
				payAfterDelivery: !countryside,
				paymentProvider: "transfer",
				phoneNumber: draft.phone,
				products: draft.items.map((i) => ({ productId: i.productId, quantity: i.qty })),
			},
			{ signal: withTimeout() },
		));
	} catch (error) {
		await bridge.markCapturedDraft(draftKey, "pending");
		throw error;
	}
	await bridge.markCapturedDraft(draftKey, "imported", orderNumber);
	const ingress = await getAgentByName(env.Ingress, "default");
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
		thread: resolved.threadId,
	});
	return {
		message: countryside
			? `№${orderNumber} бүртгэлээ. Хөдөөний захиалга тул төлбөр орсны дараа Цогзолмаа руу явна.`
			: `№${orderNumber} бүртгэлээ. 10 минутын дараа Цогзолмаа руу автоматаар явна, гараар бүү илгээгээрэй.`,
		ok: true,
	};
};

export const dismissCapturedDraft = async (env: Env, draftKey: string) => {
	const bridge = await getAgentByName(env.OrderBridge, "default");
	await bridge.markCapturedDraft(draftKey, "dismissed");
	log({ action: "draft_dismissed", event: "courier_action", order_number: draftKey });
	return { message: "Алгаслаа", ok: true };
};

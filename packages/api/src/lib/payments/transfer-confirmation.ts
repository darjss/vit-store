import { purgeCatalogCacheGlobal } from "~/lib/cache/workers-cache";
import { parseCaught } from "~/lib/logging";
import { persistMessengerNotificationFailure } from "~/lib/integrations/messenger/failed-notifications";
import {
	type DetailedOrderNotificationInput,
	sendDetailedOrderNotification,
} from "~/lib/integrations/admin-notifications";
import { sendTelegramText } from "~/lib/integrations/admin-notifications/telegram";
import { trackPaymentConfirmedServerSide } from "~/lib/integrations/posthog";
import { KhanCreditAlreadyUsedError } from "~/lib/payments/khan-credit";
import { paymentQueries } from "~/queries/payments";

// Canonical confirm + notify + analytics + cache-purge boundary (F2).
//
// Every payment confirm path — Khan credit SMS, messenger postback, admin
// manual transfer confirm, qpay checkout, qpay webhook — calls this. The Khan
// credit claim, customer notification, analytics, and storefront cache purge
// are all enforced here so they cannot be skipped or duplicated by a caller.
//
// `khanCreditIds` is only passed by the Khan SMS path: the credits it names
// are claimed for this payment in the same transaction as the confirm. Other
// transfer confirms claim the unmatched credits that name the payment.
//
// LBL-5: the cache purge lives here (lib), NOT in packages/api/src/queries.
// The query layer returns a plain boolean; this boundary derives the affected
// product ids from the post-confirm payment info and purges.
// lazily resolves `cloudflare:workers`, so importing it here does not couple
// the queries package to the Worker runtime.

export type ConfirmPaymentSource =
	| "admin"
	| "khan_sms"
	| "messenger"
	| "qpay_checkout"
	| "qpay_webhook";

export type ConfirmPaymentProvider = "transfer" | "qpay";

type ConfirmPaymentInput = {
	khanCreditIds?: Array<number>;
	paymentNumber: string;
	provider: ConfirmPaymentProvider;
	source: ConfirmPaymentSource;
};

export type ConfirmPaymentResult =
	| { confirmed: true; orderNumber?: string }
	| {
			confirmed: false;
			reason: "already_confirmed_or_not_pending" | "khan_credit_already_used";
	  };

/**
 * Admin paths that write a successful Payment directly (order create, order
 * edit, manual payment create) bypass confirmPaymentAndNotify, so they report
 * it here. Reads the row back so the event matches the other confirm paths.
 */
export async function trackAdminConfirmedPayment(paymentNumber: string) {
	const payment = await paymentQueries.store
		.getPaymentInfoByNumber(paymentNumber)
		.catch(() => null);
	if (payment) {
		trackPaymentConfirmedServerSide(payment, "admin");
	}
}

// Payment never waits for stock, so a wrong count shows up here instead of as
// a refused payment. The confirm has already committed; a failed alert must not undo it.
export const reportOversold = async (order: { id: number; orderNumber: string }) => {
	try {
		const lines = await paymentQueries.store.getNewlyOversoldLines(order.id);
		if (lines.length === 0) {
			return;
		}
		await sendTelegramText(
			[
				`⚠️ Үлдэгдэл хасах руу орлоо (№${order.orderNumber})`,
				...lines.map((line) => `• ${line.name.slice(0, 80)} (${line.productId}): ${line.stock}`),
				"Төлбөр бүртгэгдсэн. Тавиурын тоог шалгаж засаарай.",
			].join("\n"),
		);
	} catch {
		// The dashboard still shows the negative stock.
	}
};

export async function confirmPaymentAndNotify({
	khanCreditIds,
	paymentNumber,
	provider,
	source,
}: ConfirmPaymentInput): Promise<ConfirmPaymentResult> {
	const q = paymentQueries.store;
	let confirmed: boolean;
	try {
		confirmed = await q.confirmPaymentAndApplyStock(paymentNumber, provider, khanCreditIds);
	} catch (error) {
		if (error instanceof KhanCreditAlreadyUsedError) {
			return { confirmed: false, reason: "khan_credit_already_used" };
		}
		throw error;
	}

	if (!confirmed) {
		return { confirmed: false, reason: "already_confirmed_or_not_pending" };
	}

	const paymentInfo = await q.getPaymentInfoByNumber(paymentNumber);
	if (!paymentInfo) {
		return { confirmed: true };
	}

	// Purge storefront product cache for the affected products. The product ids
	// come from the post-confirm payment info (every order detail was stocked
	// on a successful confirm). Purging a few extra tags is harmless; missing
	// one would leave a stale price/stock on the storefront.
	const stockedProductIds = paymentInfo.order.orderDetails.map((detail) => detail.product.id);
	await purgeCatalogCacheGlobal(stockedProductIds);
	await reportOversold(paymentInfo.order);

	// Messenger bot orders already notify Telegram via apps/messenger and
	// auto-dispatch product cards to the packer; skip the duplicate server alert.
	if (paymentInfo.order.source !== "messenger") {
		const notificationPayload: DetailedOrderNotificationInput = {
			address: paymentInfo.order.address,
			customerPhone: paymentInfo.order.customerPhone,
			notes: paymentInfo.order.notes,
			orderNumber: paymentInfo.order.orderNumber,
			paymentNumber,
			products: paymentInfo.order.orderDetails.map((detail) => ({
				imageUrl: detail.product.images[0]?.url,
				name: detail.product.name,
				price: detail.product.price,
				quantity: detail.quantity,
			})),
			provider,
			total: paymentInfo.order.total,
		};

		try {
			await sendDetailedOrderNotification(notificationPayload);
		} catch (notificationError) {
			try {
				await persistMessengerNotificationFailure({
					error: parseCaught(notificationError),
					payload: notificationPayload,
					paymentNumber,
				});
			} catch {
				// Payment confirmation has already succeeded; notification storage must not roll it back.
			}
		}
	}

	trackPaymentConfirmedServerSide(paymentInfo, source);

	return {
		confirmed: true,
		orderNumber: paymentInfo.order.orderNumber,
	};
}

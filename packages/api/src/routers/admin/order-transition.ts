/**
 * Pure transition planner for order/payment-status changes.
 *
 * Invariant: stock and sales rows are held for an order IF AND ONLY IF:
 *   - the order is not soft-deleted,
 *   - the order status is not void ("cancelled" | "refunded"), and
 *   - the latest payment status is "success".
 *
 * Every mutation (`addOrder`, `updateOrder`, `updateOrderStatus`,
 * `patchOrderHeader`, `deleteOrder`, `restoreOrder`) evaluates transitions
 * against this single predicate inside a row-locked transaction so stock is
 * deducted once on activation, restored once on cancel/refund/delete, and
 * never double-restored on repeated calls or cancelled->refunded flips.
 */
const VOID_ORDER_STATUSES = new Set<string>(["cancelled", "refunded"]);

export function isVoidOrderStatus(orderStatus: string | undefined): boolean {
	return orderStatus !== undefined && VOID_ORDER_STATUSES.has(orderStatus);
}

export function isOrderHoldingStock(
	orderStatus: string | undefined,
	paymentStatus: string | undefined,
): boolean {
	return paymentStatus === "success" && !isVoidOrderStatus(orderStatus);
}

export type OrderStockTransitionPlan = {
	action: "adjust_diff" | "deduct_all" | "none" | "restore_all";
	transitionedToSuccess: boolean;
	wasHoldingStock: boolean;
	willHoldStock: boolean;
};

export function planOrderStockTransition(input: {
	newOrderStatus: string;
	newPaymentStatus: string;
	prevOrderStatus: string | undefined;
	prevPaymentStatus: string | undefined;
}): OrderStockTransitionPlan {
	const wasHoldingStock = isOrderHoldingStock(input.prevOrderStatus, input.prevPaymentStatus);
	const willHoldStock = isOrderHoldingStock(input.newOrderStatus, input.newPaymentStatus);
	const transitionedToSuccess =
		input.prevPaymentStatus !== "success" && input.newPaymentStatus === "success";

	if (!wasHoldingStock && willHoldStock) {
		return { action: "deduct_all", transitionedToSuccess, wasHoldingStock, willHoldStock };
	}
	if (wasHoldingStock && !willHoldStock) {
		return { action: "restore_all", transitionedToSuccess, wasHoldingStock, willHoldStock };
	}
	if (wasHoldingStock && willHoldStock) {
		return { action: "adjust_diff", transitionedToSuccess, wasHoldingStock, willHoldStock };
	}
	return { action: "none", transitionedToSuccess, wasHoldingStock, willHoldStock };
}

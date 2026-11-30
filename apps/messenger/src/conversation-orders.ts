import { getAgentByName } from "agents";

import { isCountrysideAddress, normalizePhone, PHONE_RE } from "./cart";
import type { ConversationIO } from "./conversation-io";
import { PAYMENT_DEADLINE_MS } from "./conversation-payments";
import type { Payment } from "./conversation-store";
import { cardTitle, MESSENGER_BANK_TRANSFER, mnt } from "./copy";
import { log } from "./log";
import { type DispatchableOrder, sendPackerUpdate, ubClock } from "./ops";
import { botClient, storeClient, withTimeout } from "./store";
import { sendTelegramOpsNote } from "./telegram";

export type ModifyOrderInput = {
	action: "cancel" | "swap_items" | "update_delivery";
	address?: string;
	items?: Array<{ productId: number; quantity: number }>;
	note?: string;
	phone?: string;
};

export type ModifyOrderResult = {
	applied: boolean;
	newOrderNumber?: string;
	newTotal?: number;
	orderNumber?: string;
	reason?: string;
};

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60_000;
// Before 12:00 UB, Tsogzolmaa's afternoon courier hasn't left yet, so unpaid
// same-day swaps/cancels can still be sent as a #seq correction ping.
const MORNING_CUTOFF_UB_HOUR = 12;

type DispatchInfo = {
	dispatched: boolean;
	dispatchedAt?: number;
	seq?: number;
	ubDate?: string;
};

const findTargetOrder = async (
	io: ConversationIO,
): Promise<{ dbOrder: DispatchableOrder; localPayment?: Payment } | undefined> => {
	const client = botClient(io.env);
	if (client === undefined) {
		return undefined;
	}
	const localPayment = io.store.latestPayment();
	const search = localPayment?.orderNumber ?? io.store.checkout().phone;
	if (!search) {
		return undefined;
	}
	const res = await client.order.getPaginatedOrders
		.query(
			{
				createdAfter: new Date(Date.now() - FOURTEEN_DAYS_MS),
				includeAllStatuses: true,
				page: 1,
				pageSize: 10,
				searchTerm: search,
			},
			{ signal: withTimeout() },
		)
		.catch(() => undefined);
	if (res === undefined) {
		return undefined;
	}
	const match = localPayment
		? res.orders.find((o) => o.orderNumber === localPayment.orderNumber)
		: res.orders.find((o) => o.status === "pending" || o.status === "created");
	return match === undefined ? undefined : { dbOrder: match, localPayment };
};

const getDispatchInfo = async (io: ConversationIO, orderNumber: string): Promise<DispatchInfo> => {
	try {
		const ingress = await getAgentByName(io.env.Ingress, "default");
		return await ingress.getDispatchInfo(orderNumber);
	} catch {
		return { dispatched: false };
	}
};

const canAutoMutateItems = (
	dbOrder: DispatchableOrder,
	localPayment: Payment | undefined,
	dispatch: DispatchInfo,
): { ok: true } | { ok: false; reason: string } => {
	if (dbOrder.status !== "pending" && dbOrder.status !== "created") {
		return { ok: false, reason: `order_${dbOrder.status}` };
	}
	if (
		dbOrder.paymentStatus === "success" ||
		dbOrder.paymentStatus === "customer_claimed_paid" ||
		localPayment?.claimed === true ||
		localPayment?.status === "success"
	) {
		return { ok: false, reason: "paid_requires_admin" };
	}
	if (!dispatch.dispatched) {
		return { ok: true };
	}
	const nowClock = ubClock();
	if (dispatch.ubDate === nowClock.date && nowClock.hour < MORNING_CUTOFF_UB_HOUR) {
		return { ok: true };
	}
	return { ok: false, reason: "dispatched_afternoon" };
};

type HeaderPatch = { address?: string; customerPhone?: string; id: number; notes?: string };

const buildHeaderPatch = (
	dbOrder: DispatchableOrder,
	input: ModifyOrderInput,
): {
	patch: HeaderPatch;
	summaryParts: Array<string>;
} | null => {
	const patch: HeaderPatch = {
		id: dbOrder.id,
	};
	const summaryParts: Array<string> = [];
	const address = input.address?.trim();
	if (address && address.length >= 10) {
		patch.address = address;
		summaryParts.push(`Хаяг: ${address}`);
	}
	if (input.phone) {
		const phone = normalizePhone(input.phone);
		if (PHONE_RE.test(phone)) {
			patch.customerPhone = phone;
			summaryParts.push(`Утас: ${phone}`);
		}
	}
	const note = input.note?.trim();
	if (note) {
		const merged = dbOrder.notes?.trim() ? `${dbOrder.notes.trim()} / ${note}` : note;
		patch.notes = merged;
		summaryParts.push(`Тэмдэглэл: ${note}`);
	}
	return summaryParts.length === 0 ? null : { patch, summaryParts };
};

const handleUpdateDelivery = async (
	io: ConversationIO,
	dbOrder: DispatchableOrder,
	dispatch: DispatchInfo,
	input: ModifyOrderInput,
): Promise<ModifyOrderResult> => {
	if (dbOrder.status !== "pending" && dbOrder.status !== "created") {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: `order_${dbOrder.status}` };
	}
	const built = buildHeaderPatch(dbOrder, input);
	const client = botClient(io.env);
	if (built === null || client === undefined) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: "no_valid_fields" };
	}
	await client.order.patchOrderHeader.mutate(built.patch, { signal: withTimeout() });
	io.store.saveDelivery({
		address: built.patch.address,
		note: input.note?.trim(),
		phone: built.patch.customerPhone,
	});
	if (dispatch.dispatched && dispatch.seq !== undefined) {
		await sendPackerUpdate(
			io.env,
			dbOrder.orderNumber,
			dispatch.seq,
			built.summaryParts.join(" · "),
			`note_${Date.now()}`,
		);
	}
	return { applied: true, orderNumber: dbOrder.orderNumber };
};

const handleCancelOrder = async (
	io: ConversationIO,
	dbOrder: DispatchableOrder,
	localPayment: Payment | undefined,
	dispatch: DispatchInfo,
): Promise<ModifyOrderResult> => {
	const guard = canAutoMutateItems(dbOrder, localPayment, dispatch);
	if (!guard.ok) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: guard.reason };
	}
	const client = botClient(io.env);
	if (client === undefined) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: "no_admin_client" };
	}
	await client.order.updateOrderStatus.mutate(
		{ id: dbOrder.id, status: "cancelled" },
		{ signal: withTimeout() },
	);
	if (localPayment !== undefined) {
		io.store.markPaymentStatus(localPayment.paymentNumber, "cancelled");
	}
	if (dispatch.dispatched && dispatch.seq !== undefined) {
		await sendPackerUpdate(
			io.env,
			dbOrder.orderNumber,
			dispatch.seq,
			"ЦУЦАЛСАН (харилцагч цуцаллаа)",
			"cancel",
		);
		await sendTelegramOpsNote(
			io.env,
			`🗑 #${dispatch.seq} №${dbOrder.orderNumber} автоматаар цуцлагдлаа (${mnt(dbOrder.total)} · ${dbOrder.customerPhone}). Цогзолмаа руу мэдэгдсэн.`,
		).catch(() => {});
	}
	return { applied: true, orderNumber: dbOrder.orderNumber };
};

const resolveSwapItems = async (
	io: ConversationIO,
	items: Array<{ productId: number; quantity: number }>,
) => {
	const uniqueIds = [...new Set(items.map((i) => i.productId))];
	if (uniqueIds.length === 0) {
		return null;
	}
	const products = await storeClient(io.env).product.getProductsByIdsForAssistant.query(
		{ ids: uniqueIds },
		{ signal: withTimeout() },
	);
	const byId = new Map(products.map((p) => [p.id, p]));
	const resolved: Array<{ name: string; price: number; productId: number; qty: number }> = [];
	for (const item of items) {
		const p = byId.get(item.productId);
		if (p === undefined || p.stockStatus === "out_of_stock") {
			return null;
		}
		resolved.push({ name: p.name, price: p.price, productId: p.id, qty: item.quantity });
	}
	return resolved;
};

const handleSwapItems = async (
	io: ConversationIO,
	dbOrder: DispatchableOrder,
	localPayment: Payment | undefined,
	dispatch: DispatchInfo,
	input: ModifyOrderInput,
): Promise<ModifyOrderResult> => {
	const guard = canAutoMutateItems(dbOrder, localPayment, dispatch);
	if (!guard.ok) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: guard.reason };
	}
	const client = botClient(io.env);
	if (client === undefined || !input.items || input.items.length === 0) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: "invalid_items" };
	}
	const resolved = await resolveSwapItems(io, input.items);
	if (resolved === null) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: "product_unavailable" };
	}
	const countryside = isCountrysideAddress(dbOrder.address);
	const newOrder = await storeClient(io.env).order.addOrder.mutate(
		{
			address: dbOrder.address,
			notes: input.note?.trim() || dbOrder.notes || undefined,
			payAfterDelivery: !countryside,
			paymentProvider: "transfer",
			phoneNumber: dbOrder.customerPhone,
			products: resolved.map((r) => ({ productId: r.productId, quantity: r.qty })),
		},
		{ signal: withTimeout() },
	);
	if (newOrder.paymentNumber === null) {
		return { applied: false, orderNumber: dbOrder.orderNumber, reason: "replace_failed" };
	}
	await client.order.updateOrderStatus.mutate(
		{ id: dbOrder.id, status: "cancelled" },
		{ signal: withTimeout() },
	);
	if (localPayment !== undefined) {
		io.store.markPaymentStatus(localPayment.paymentNumber, "cancelled");
	}
	const now = Date.now();
	io.store.saveDelivery({});
	const nextRevision = io.store.checkout().revision;
	io.store.upsertPayment({
		accountName: MESSENGER_BANK_TRANSFER.accountName,
		accountNumber: MESSENGER_BANK_TRANSFER.accountNumber,
		checkoutToken: newOrder.checkoutToken,
		countryside,
		createdAt: now,
		deadline: now + PAYMENT_DEADLINE_MS,
		items: resolved.map((r) => ({ name: r.name, price: r.price, qty: r.qty })),
		orderNumber: newOrder.orderNumber,
		paymentNumber: newOrder.paymentNumber,
		phone: dbOrder.customerPhone,
		revision: nextRevision,
		total: newOrder.total,
	});
	io.recordOrderThread(newOrder.orderNumber, dbOrder.customerPhone);
	if (dispatch.dispatched && dispatch.seq !== undefined) {
		const ingress = await getAgentByName(io.env.Ingress, "default").catch(() => undefined);
		if (ingress !== undefined) {
			await ingress
				.aliasDispatchedOrder({
					orderNumber: newOrder.orderNumber,
					seq: dispatch.seq,
					total: newOrder.total,
					ubDate: dispatch.ubDate ?? ubClock().date,
				})
				.catch(() => {});
		}
		const summary = resolved.map((r) => `${cardTitle(r.name)} ×${r.qty}`).join(", ");
		await sendPackerUpdate(
			io.env,
			dbOrder.orderNumber,
			dispatch.seq,
			`ЗАСВАР (шинэ №${newOrder.orderNumber}): ${summary} · Шинэ дүн: ${mnt(newOrder.total)}`,
			`swap_${newOrder.orderNumber}`,
		);
		await sendTelegramOpsNote(
			io.env,
			`✏️ #${dispatch.seq} №${dbOrder.orderNumber} → №${newOrder.orderNumber} бараа солигдлоо (${summary} · ${mnt(newOrder.total)}). Цогзолмаа руу мэдэгдсэн.`,
		).catch(() => {});
	}
	return {
		applied: true,
		newOrderNumber: newOrder.orderNumber,
		newTotal: newOrder.total,
		orderNumber: dbOrder.orderNumber,
	};
};

export const executeModifyOrder = async (
	io: ConversationIO,
	input: ModifyOrderInput,
): Promise<ModifyOrderResult> => {
	const found = await findTargetOrder(io);
	if (found === undefined) {
		log({
			action: input.action,
			applied: false,
			event: "order_modify",
			reason: "order_not_found",
			thread: io.thread,
		});
		return { applied: false, reason: "order_not_found" };
	}
	const { dbOrder, localPayment } = found;
	const dispatch = await getDispatchInfo(io, dbOrder.orderNumber);
	let result: ModifyOrderResult;
	try {
		if (input.action === "update_delivery") {
			result = await handleUpdateDelivery(io, dbOrder, dispatch, input);
		} else if (input.action === "cancel") {
			result = await handleCancelOrder(io, dbOrder, localPayment, dispatch);
		} else {
			result = await handleSwapItems(io, dbOrder, localPayment, dispatch, input);
		}
	} catch (error) {
		result = {
			applied: false,
			orderNumber: dbOrder.orderNumber,
			reason: error instanceof Error ? error.message : "modify_failed",
		};
	}
	log({
		action: input.action,
		applied: result.applied,
		event: "order_modify",
		order_number: result.newOrderNumber ?? result.orderNumber,
		reason: result.reason,
		thread: io.thread,
	});
	return result;
};

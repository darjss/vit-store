import { getAgentByName } from "agents";
import * as v from "valibot";

import { isCountrysideAddress } from "./cart";
import { type CourierOrderView, type CourierTab, renderCourierPage } from "./courier-html";
import type { Env } from "./env";
import { errorFields, log, logError } from "./log";
import { fetchRecentOrders, fetchTodayOrders, ubClock } from "./ops";
import { botClient, storeClient, withTimeout } from "./store";

const COOKIE_NAME = "vit_courier";
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

const actionSchema = v.object({
	action: v.picklist([
		"delivered",
		"dismiss_draft",
		"import_draft",
		"mark_paid",
		"postponed",
		"send_iban",
	]),
	draftKey: v.optional(v.string()),
	note: v.optional(v.string()),
	orderId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
	orderNumber: v.optional(v.string()),
	paymentNumber: v.optional(v.string()),
	phone: v.optional(v.string()),
});

const expectedCourierToken = async (env: Env): Promise<string | undefined> => {
	const explicit = env.COURIER_TOKEN?.trim();
	if (explicit) {
		return explicit;
	}
	const admin = env.ADMIN_TOKEN?.trim();
	if (!admin) {
		return undefined;
	}
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(admin),
		{ hash: "SHA-256", name: "HMAC" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("vit-courier-v1"));
	return Array.from(new Uint8Array(sig).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join(
		"",
	);
};

const timingSafeEqual = (a: string, b: string): boolean => {
	if (a.length !== b.length) {
		return false;
	}
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
};

const readCookie = (request: Request, name: string): string | undefined => {
	const header = request.headers.get("cookie") ?? "";
	for (const part of header.split(";")) {
		const [k, ...rest] = part.trim().split("=");
		if (k === name) {
			return decodeURIComponent(rest.join("="));
		}
	}
	return undefined;
};

const authorizeCourier = async (
	request: Request,
	env: Env,
	url: URL,
): Promise<{ ok: boolean; setCookie?: string }> => {
	const expected = await expectedCourierToken(env);
	if (expected === undefined) {
		return { ok: false };
	}
	const queryToken = url.searchParams.get("t")?.trim();
	if (queryToken && timingSafeEqual(queryToken, expected)) {
		return {
			ok: true,
			setCookie: `${COOKIE_NAME}=${encodeURIComponent(expected)}; Path=/courier; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
		};
	}
	const cookieToken = readCookie(request, COOKIE_NAME);
	if (cookieToken && timingSafeEqual(cookieToken, expected)) {
		return { ok: true };
	}
	const bearer = request.headers.get("authorization");
	if (bearer === `Bearer ${expected}`) {
		return { ok: true };
	}
	return { ok: false };
};

const buildOrderViews = async (env: Env) => {
	const ubDate = ubClock().date;
	const ingress = await getAgentByName(env.Ingress, "default");
	const bridge = await getAgentByName(env.OrderBridge, "default");
	const [todayOrders, recentOrders, dispatched, marks, drafts] = await Promise.all([
		fetchTodayOrders(env),
		fetchRecentOrders(env, 3),
		ingress.listDispatchedByDate(ubDate),
		ingress.listCourierMarks(),
		bridge.listCapturedDrafts(),
	]);

	const seqByOrder = new Map(dispatched.map((d) => [d.orderNumber, d.seq]));
	const markByOrder = new Map(marks.map((m) => [m.orderNumber, { note: m.note, state: m.state }]));

	const deliveries: Array<CourierOrderView> = todayOrders
		.filter(
			(o) =>
				o.status !== "cancelled" && o.status !== "refunded" && !isCountrysideAddress(o.address),
		)
		.map((order) => ({
			mark: markByOrder.get(order.orderNumber),
			order,
			seq: seqByOrder.get(order.orderNumber),
		}))
		.toSorted((a, b) => {
			const aDone = a.order.status === "delivered" || a.mark?.state === "delivered" ? 1 : 0;
			const bDone = b.order.status === "delivered" || b.mark?.state === "delivered" ? 1 : 0;
			if (aDone !== bDone) {
				return aDone - bDone;
			}
			return (a.seq ?? 999) - (b.seq ?? 999);
		});

	const payments: Array<CourierOrderView> = recentOrders
		.filter(
			(o) =>
				o.status !== "cancelled" &&
				o.status !== "refunded" &&
				o.paymentStatus !== "success" &&
				o.paymentProvider !== "qpay",
		)
		.map((order) => ({
			mark: markByOrder.get(order.orderNumber),
			order,
			seq: seqByOrder.get(order.orderNumber),
		}))
		.toSorted((a, b) => {
			const aClaim = a.order.paymentStatus === "customer_claimed_paid" ? 0 : 1;
			const bClaim = b.order.paymentStatus === "customer_claimed_paid" ? 0 : 1;
			return aClaim - bClaim;
		});

	return { deliveries, drafts, payments };
};

const handleDeliveredAction = async (
	env: Env,
	input: { force?: boolean; orderId?: number; orderNumber: string; phone?: string },
): Promise<{ message: string; ok: boolean }> => {
	const ingress = await getAgentByName(env.Ingress, "default");
	const client = botClient(env);
	if (!input.force) {
		if (input.orderId !== undefined && client !== undefined) {
			await client.order.updateOrderStatus.mutate(
				{ id: input.orderId, status: "delivered" },
				{ signal: withTimeout() },
			);
		}
		await ingress.setCourierMark(input.orderNumber, "delivered");
	}
	const threadId = await ingress.resolveOrderThread(input.orderNumber, input.phone);
	if (threadId === undefined) {
		log({
			action: input.force ? "iban_sent" : "delivered",
			event: "courier_action",
			order_number: input.orderNumber,
		});
		return {
			message: input.force
				? "Энэ захиалгын чат олдсонгүй (вэб эсвэл гар захиалга)"
				: "Хүргэсэн гэж тэмдэглэлээ (чат олдсонгүй)",
			ok: !input.force,
		};
	}
	const recent = await fetchRecentOrders(env, 4);
	const dbOrder = recent.find((o) => o.orderNumber === input.orderNumber);
	const conv = await getAgentByName(env.Conversation, threadId);
	const res = await conv.notifyOrderDelivered({
		fallback: dbOrder
			? {
					items: dbOrder.products.map((p) => ({ name: p.name, price: p.price, qty: p.quantity })),
					phone: dbOrder.customerPhone,
					total: dbOrder.total,
				}
			: undefined,
		force: input.force,
		orderNumber: input.orderNumber,
	});
	log({
		action: input.force ? "iban_sent" : "delivered",
		event: "courier_action",
		order_number: input.orderNumber,
		thread: threadId,
	});
	const suffix =
		res.outcome === "delivered_sent"
			? " · Данс явууллаа"
			: res.outcome === "already_paid"
				? " · Төлөгдсөн"
				: res.outcome === "ops_nudged"
					? " · 23ц хэтэрсэн"
					: "";
	return { message: `${input.force ? "Данс" : "Хүргэсэн"}${suffix}`, ok: true };
};

const handleMarkPaidAction = async (
	env: Env,
	input: { orderNumber: string; paymentNumber: string; phone?: string },
): Promise<{ message: string; ok: boolean }> => {
	const client = botClient(env);
	if (client === undefined) {
		return { message: "Admin client тохируулаагүй", ok: false };
	}
	await client.payment.confirmTransferPayment.mutate(
		{ paymentNumber: input.paymentNumber },
		{ signal: withTimeout() },
	);
	const ingress = await getAgentByName(env.Ingress, "default");
	const threadId = await ingress.resolveOrderThread(input.orderNumber, input.phone);
	let notified = false;
	if (threadId !== undefined) {
		const conv = await getAgentByName(env.Conversation, threadId);
		const res = await conv.notifyOrderPaid({ orderNumber: input.orderNumber });
		notified = res.sent;
	}
	log({
		action: "paid",
		event: "courier_action",
		order_number: input.orderNumber,
		thread: threadId,
	});
	return {
		message: notified ? "Төлбөр баталж харилцагчид мэдэгдлээ" : "Төлбөр баталлаа",
		ok: true,
	};
};

const handleImportDraftAction = async (
	env: Env,
	draftKey: string,
): Promise<{ message: string; ok: boolean }> => {
	const bridge = await getAgentByName(env.OrderBridge, "default");
	const draft = await bridge.getCapturedDraft(draftKey);
	if (draft === undefined || draft.status !== "pending") {
		return { message: "Ноорог олдсонгүй", ok: false };
	}
	const countryside = isCountrysideAddress(draft.address);
	const created = await storeClient(env).order.addOrder.mutate(
		{
			address: draft.address,
			payAfterDelivery: !countryside,
			paymentProvider: "transfer",
			phoneNumber: draft.phone,
			products: draft.items.map((i) => ({ productId: i.productId, quantity: i.qty })),
		},
		{ signal: withTimeout() },
	);
	await bridge.markCapturedDraft(draftKey, "imported", created.orderNumber);
	const ingress = await getAgentByName(env.Ingress, "default");
	const resolved = await ingress.resolveThread(draft.conversationId);
	if (resolved.threadId !== undefined) {
		await ingress.recordOrderThread({
			orderNumber: created.orderNumber,
			phone: draft.phone,
			threadId: resolved.threadId,
		});
	}
	log({
		action: "draft_imported",
		event: "courier_action",
		order_number: created.orderNumber,
		thread: resolved.threadId,
	});
	return { message: `№${created.orderNumber} бүртгэлээ`, ok: true };
};

const runAction = async (
	env: Env,
	input: v.InferOutput<typeof actionSchema>,
): Promise<{ message: string; ok: boolean }> => {
	if (input.action === "delivered" && input.orderNumber) {
		return handleDeliveredAction(env, {
			orderId: input.orderId,
			orderNumber: input.orderNumber,
			phone: input.phone,
		});
	}
	if (input.action === "send_iban" && input.orderNumber) {
		return handleDeliveredAction(env, {
			force: true,
			orderNumber: input.orderNumber,
			phone: input.phone,
		});
	}
	if (input.action === "postponed" && input.orderNumber) {
		const ingress = await getAgentByName(env.Ingress, "default");
		await ingress.setCourierMark(input.orderNumber, "postponed", input.note);
		log({ action: "postponed", event: "courier_action", order_number: input.orderNumber });
		return { message: "Аваагүй гэж тэмдэглэлээ", ok: true };
	}
	if (input.action === "mark_paid" && input.orderNumber && input.paymentNumber) {
		return handleMarkPaidAction(env, {
			orderNumber: input.orderNumber,
			paymentNumber: input.paymentNumber,
			phone: input.phone,
		});
	}
	if (input.action === "import_draft" && input.draftKey) {
		return handleImportDraftAction(env, input.draftKey);
	}
	if (input.action === "dismiss_draft" && input.draftKey) {
		const bridge = await getAgentByName(env.OrderBridge, "default");
		await bridge.markCapturedDraft(input.draftKey, "dismissed");
		log({ action: "draft_dismissed", event: "courier_action", order_number: input.draftKey });
		return { message: "Алгаслаа", ok: true };
	}
	return { message: "Мэдээлэл дутуу", ok: false };
};

export const handleCourierRoute = async (
	request: Request,
	env: Env,
	url: URL,
): Promise<Response> => {
	const auth = await authorizeCourier(request, env, url);
	if (!auth.ok) {
		return new Response("unauthorized", { status: 401 });
	}
	if (url.pathname === "/courier/action" && request.method === "POST") {
		const parsed = v.safeParse(actionSchema, await request.json().catch(() => null));
		if (!parsed.success) {
			return Response.json({ error: "bad request", ok: false }, { status: 400 });
		}
		try {
			const res = await runAction(env, parsed.output);
			return Response.json(res, { status: res.ok ? 200 : 400 });
		} catch (error) {
			logError({ error: errorFields(error), event: "error", where: "courier_action" });
			return Response.json(
				{ error: error instanceof Error ? error.message : "error", ok: false },
				{ status: 500 },
			);
		}
	}
	if (url.pathname === "/courier" && request.method === "GET") {
		const rawTab = url.searchParams.get("tab");
		const tab: CourierTab = rawTab === "payments" || rawTab === "drafts" ? rawTab : "deliveries";
		const views = await buildOrderViews(env);
		const html = renderCourierPage({
			dateLabel: `${ubClock().mmdd} · ${ubClock().time} UB`,
			deliveries: views.deliveries,
			drafts: views.drafts,
			payments: views.payments,
			tab,
		});
		const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
		if (auth.setCookie) {
			headers.set("set-cookie", auth.setCookie);
		}
		return new Response(html, { headers });
	}
	return new Response("not found", { status: 404 });
};

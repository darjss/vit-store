import { getAgentByName } from "agents";
import * as v from "valibot";
import type { Env } from "./env";
import { errorFields, log, logError } from "./log";
import { resolveBackendMode } from "./backend";
import { botClient, withTimeout } from "./store";

// The admin's iPhone forwards every Khan credit SMS here through a Shortcuts
// automation (ADR 0013). The store API parses, stores and confirms it; this
// route then tells the customer in their Messenger thread.

const bodySchema = v.object({ text: v.pipe(v.string(), v.maxLength(1000)) });

const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

// Hash both sides so the comparison runs on equal lengths in constant time.
const secretOk = async (given: string | null, secret: string | undefined) => {
	if (!given || !secret) {
		return false;
	}
	const [a, b] = await Promise.all([digest(given), digest(secret)]);
	return crypto.subtle.timingSafeEqual(a, b);
};

const notifyCustomer = async (env: Env, orderNumber: string, phone: string) => {
	const ingress = await getAgentByName(env.Ingress, "default");
	const threadId = await ingress.resolveOrderThread(orderNumber, phone);
	if (threadId === undefined) {
		return false;
	}
	const conversation = await getAgentByName(env.Conversation, threadId);
	const res = await conversation.notifyOrderPaid({ orderNumber });
	return res.sent;
};

const rereadChat = async (
	env: Env,
	amount: number,
	phones: Array<string>,
): Promise<string | undefined> => {
	const ingress = await getAgentByName(env.Ingress, "default");
	for (const phone of phones) {
		const target = await ingress.resolvePhoneConversation(phone);
		if (target === undefined) {
			continue;
		}
		const bridge = await getAgentByName(env.OrderBridge, "default");
		await bridge.reconcilePhoneCredit({
			accountId: target.accountId,
			amount,
			conversationId: target.conversationId,
			customerName: target.customerName,
			phone,
		});
		return target.customerName;
	}
	return undefined;
};

// Re-reads the customer's chat, which creates a missing order and lets it claim
// this credit. Recording the same SMS again only looks up that result. A credit
// that still pays nothing is reported to Telegram.
const reconcileUnmatchedCredit = async (
	env: Env,
	client: NonNullable<ReturnType<typeof botClient>>,
	text: string,
	credit: { amount: number; creditId: number; phones: Array<string> },
): Promise<void> => {
	const customerName = await rereadChat(env, credit.amount, credit.phones);
	const again = await client.payment.recordKhanCredit.mutate({ text }, { signal: withTimeout() });
	if (again.status !== "unmatched") {
		return;
	}
	const bridge = await getAgentByName(env.OrderBridge, "default");
	await bridge.reportOrphanCredit({ ...credit, customerName });
};

export const khanSmsWebhook = async (
	request: Request,
	env: Env,
	ctx?: ExecutionContext,
): Promise<Response> => {
	if (!(await secretOk(request.headers.get("x-khan-sms-secret"), env.KHAN_SMS_SECRET))) {
		return new Response("unauthorized", { status: 401 });
	}
	const parsed = v.safeParse(bodySchema, await request.json().catch(() => null));
	if (!parsed.success) {
		return new Response("bad request", { status: 400 });
	}
	// In v2 mode, Khan 7435 SMS credits are ingested directly by amerik-vitamin POST /khan-sms.
	if (resolveBackendMode(env) === "v2") {
		log({ event: "khan_sms", status: "delegated_to_v2" });
		return Response.json({ status: "delegated_to_v2" });
	}
	const client = botClient(env);
	if (client === undefined) {
		return new Response("store client not configured", { status: 503 });
	}
	try {
		const result = await client.payment.recordKhanCredit.mutate(
			{ text: parsed.output.text },
			{ signal: withTimeout() },
		);
		const notified =
			result.status === "confirmed"
				? await notifyCustomer(env, result.orderNumber, result.phone)
				: false;
		if (result.status === "unmatched") {
			const task = reconcileUnmatchedCredit(env, client, parsed.output.text, {
				amount: result.amount,
				creditId: result.creditId,
				phones: result.phones,
			}).catch((error) => {
				logError({
					error: errorFields(error),
					event: "khan_sms",
					status: "bridge_reconcile_error",
				});
			});
			if (ctx) {
				ctx.waitUntil(task);
			} else {
				await task;
			}
		}
		log({
			event: "khan_sms",
			notified,
			order_number: result.status === "confirmed" ? result.orderNumber : undefined,
			status: result.status,
		});
		return Response.json({ status: result.status });
	} catch (error) {
		logError({ error: errorFields(error), event: "khan_sms", status: "error" });
		return new Response("error", { status: 500 });
	}
};

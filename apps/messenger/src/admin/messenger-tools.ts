import { valibotSchema } from "@ai-sdk/valibot";
import { tool, type ToolSet } from "ai";
import { getAgentByName } from "agents";
import * as v from "valibot";
import type { Env } from "../env";
import { mnt } from "../copy";
import { humanReasonLabel, ubClock } from "../ops";
import { paymentActionButtons, resumeCallbackData, type TelegramInlineButton } from "../telegram";
import { createAdminBotClient } from "./admin-bot-client";

const resolveSingleThread = async (env: Env, query: string) => {
	const ingress = await getAgentByName(env.Ingress, "default");
	const matches = await ingress.findThreadsByQuery(query);
	if (matches.length === 0) {
		return { error: "Тохирох Messenger чат олдсонгүй.", ok: false as const };
	}
	const exact = matches.find((m) => m.threadId === query.trim());
	const match = exact ?? (matches.length === 1 ? matches[0] : undefined);
	if (match === undefined) {
		return {
			candidates: matches.map((m) => ({
				customerName: m.customerName || "Нэр тодорхойгүй",
				threadId: m.threadId,
			})),
			error: "Олон чат олдлоо — аль нэгийг нь тодруулна уу.",
			ok: false as const,
		};
	}
	return { ingress, match, ok: true as const };
};

export const buildMessengerAdminTools = (env: Env): ToolSet => ({
	list_handoffs: tool({
		description:
			"List active Messenger customer handoffs waiting for an admin response (name, reason, summary, time, threadId).",
		execute: async () => {
			const ingress = await getAgentByName(env.Ingress, "default");
			const rows = await ingress.listActiveHandoffs();
			return rows.map((row) => ({
				atUb: `${ubClock(row.at).mmdd} ${ubClock(row.at).time}`,
				customerName: row.customer_name || "Нэр тодорхойгүй",
				reason: humanReasonLabel(row.reason),
				summary: row.summary,
				threadId: row.thread_id,
			}));
		},
		inputSchema: valibotSchema(v.object({})),
	}),

	read_messenger_thread: tool({
		description:
			"Read a customer's Messenger thread (recent messages, checkout phone/address, payments, control state) by customer name, 8-digit phone, order number, or threadId.",
		execute: async ({ query }) => {
			const resolved = await resolveSingleThread(env, query);
			if (!resolved.ok) {
				return resolved;
			}
			const conversation = await getAgentByName(env.Conversation, resolved.match.threadId);
			const snapshot = await conversation.adminSnapshot();
			return {
				checkout: snapshot.checkout,
				control: snapshot.control,
				customerName: resolved.match.customerName || "Нэр тодорхойгүй",
				messages: snapshot.messages
					.filter((m) => m.text.trim().length > 0)
					.slice(-12)
					.map((m) => ({ role: m.role, text: m.text.slice(0, 300) })),
				ok: true,
				payments: snapshot.payments.slice(-3).map((p) => ({
					claimed: p.claimed,
					orderNumber: p.orderNumber,
					paymentNumber: p.paymentNumber,
					phone: p.phone,
					receiptAmount: p.receiptAmount,
					status: p.status,
					total: p.total,
				})),
				recentCustomerMessages: snapshot.recentCustomerMessages,
				threadId: resolved.match.threadId,
			};
		},
		inputSchema: valibotSchema(
			v.object({
				query: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
			}),
		),
	}),

	reply_messenger: tool({
		description:
			"Send a Messenger reply directly to a customer thread (found by name, phone, order number, or threadId). Clears any active handoff. Set resumeBot: true to return the thread to the bot after sending.",
		execute: async ({ query, resumeBot, text }) => {
			const resolved = await resolveSingleThread(env, query);
			if (!resolved.ok) {
				return resolved;
			}
			const conversation = await getAgentByName(env.Conversation, resolved.match.threadId);
			const result = await conversation.adminSendReply({ resumeBot, text });
			return {
				...result,
				customerName: resolved.match.customerName || "Нэр тодорхойгүй",
				threadId: resolved.match.threadId,
			};
		},
		inputSchema: valibotSchema(
			v.object({
				query: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
				resumeBot: v.optional(v.boolean()),
				text: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
			}),
		),
	}),

	resume_messenger_thread: tool({
		description:
			"Return a paused or handed-off Messenger customer thread back to the bot (by name, phone, order number, or threadId).",
		execute: async ({ query }) => {
			const resolved = await resolveSingleThread(env, query);
			if (!resolved.ok) {
				return resolved;
			}
			const conversation = await getAgentByName(env.Conversation, resolved.match.threadId);
			await conversation.adminResume();
			await resolved.ingress.clearHandoff(resolved.match.threadId);
			return {
				customerName: resolved.match.customerName || "Нэр тодорхойгүй",
				ok: true,
				resumed: true,
				threadId: resolved.match.threadId,
			};
		},
		inputSchema: valibotSchema(
			v.object({
				query: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
			}),
		),
	}),
});

export const buildHandoffsCommandReply = async (
	env: Env,
): Promise<{ buttons?: Array<Array<TelegramInlineButton>>; text: string }> => {
	const ingress = await getAgentByName(env.Ingress, "default");
	const rows = await ingress.listActiveHandoffs();
	if (rows.length === 0) {
		return { text: "✅ Ээжийн хариу хүлээж байгаа хүн алга." };
	}
	const lines = [`🔴 Ээжийн хариу хэрэгтэй (${rows.length}):`];
	const buttons: Array<Array<TelegramInlineButton>> = [];
	for (const [idx, row] of rows.slice(0, 10).entries()) {
		const clock = ubClock(row.at);
		const name = row.customer_name || "Нэр тодорхойгүй";
		const desc = row.summary
			? `${humanReasonLabel(row.reason)} — ${row.summary}`
			: humanReasonLabel(row.reason);
		lines.push(`${idx + 1}. 👤 ${name} (${clock.time}): ${desc.slice(0, 90)}`);
		if (idx < 6) {
			const cb = resumeCallbackData(row.thread_id);
			if (cb !== undefined) {
				buttons.push([{ callback_data: cb, text: `🤖 ${name.slice(0, 22)} → Bot` }]);
			}
		}
	}
	return { buttons: buttons.length > 0 ? buttons : undefined, text: lines.join("\n") };
};

export const buildUnpaidCommandReply = async (
	env: Env,
): Promise<{ buttons?: Array<Array<TelegramInlineButton>>; text: string }> => {
	const storeApiUrl = env.STORE_API_URL?.trim();
	const botToken = env.ADMIN_BOT_TOKEN?.trim();
	if (!storeApiUrl || !botToken) {
		return { text: "Серверийн тохиргоо дутуу байна (STORE_API_URL / ADMIN_BOT_TOKEN)." };
	}
	const claimed = await createAdminBotClient(
		storeApiUrl,
		botToken,
	).payment.getClaimedTransferPayments.query();
	if (claimed.length === 0) {
		return { text: "✅ Баталгаажуулах шилжүүлгийн мэдэгдэл алга." };
	}
	const lines = [`💳 Шалгах шилжүүлгүүд (${claimed.length}):`];
	const buttons: Array<Array<TelegramInlineButton>> = [];
	for (const [idx, item] of claimed.slice(0, 10).entries()) {
		lines.push(`${idx + 1}. №${item.orderNumber} · ${mnt(item.amount)} · ${item.customerPhone}`);
		if (idx < 5) {
			const [okBtn, noBtn] = paymentActionButtons(item.paymentNumber, item.orderNumber)?.[0] ?? [];
			if (okBtn !== undefined && noBtn !== undefined) {
				buttons.push([
					{ callback_data: okBtn.callback_data, text: `✅ №${item.orderNumber}` },
					{ callback_data: noBtn.callback_data, text: `❌ №${item.orderNumber}` },
				]);
			}
		}
	}
	return { buttons: buttons.length > 0 ? buttons : undefined, text: lines.join("\n") };
};

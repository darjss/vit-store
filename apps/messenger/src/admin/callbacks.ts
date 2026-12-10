import { getAgentByName } from "agents";
import type { Api } from "grammy";
import {
	parseTelegramCallbackData,
	TELEGRAM_CALLBACK_ACTIONS,
} from "@vit/api/lib/integrations/admin-notifications/telegram-callback-data";
import type { Env } from "../env";
import { SUMMARY_INLINE_BUTTONS } from "../ops";
import { createAdminBotClient } from "./admin-bot-client";
import { buildHandoffsCommandReply, buildUnpaidCommandReply } from "./messenger-tools";
import {
	type ResolveZoneFn,
	shipAllPaidPendingOrders,
	type ShipPaidOrdersResult,
	type YellowOrderPick,
} from "./ship-paid-orders";
import {
	adminApi,
	isAdminUser,
	type TelegramCallbackQuery,
	type TelegramMessage,
} from "./telegram";
import { withTelegramTyping } from "./telegram-typing";

export const TELEGRAM_CALLBACK = TELEGRAM_CALLBACK_ACTIONS;

const confirmMessages = {
	[TELEGRAM_CALLBACK.PRICE_NO]: (draftMessageId: number) =>
		`❌ Цуцаллаа (draft message ${draftMessageId}): үнийн өөрчлөлт.`,
	[TELEGRAM_CALLBACK.PRICE_OK]: (draftMessageId: number) =>
		`✅ Баталгаажууллаа (draft message ${draftMessageId}): үнийг шинэчилнэ.`,
	[TELEGRAM_CALLBACK.STOCK_NO]: (draftMessageId: number) =>
		`❌ Цуцаллаа (draft message ${draftMessageId}): нөөц шинэчлэл.`,
	[TELEGRAM_CALLBACK.STOCK_OK]: (draftMessageId: number) =>
		`✅ Баталгаажууллаа (draft message ${draftMessageId}): нөөц шинэчлэлийг хэрэгжүүлнэ.`,
} satisfies Record<string, (draftMessageId: number) => string>;

const formatShipAllResult = (result: ShipPaidOrdersResult) => {
	const lines = ["📦 Илгээлтийн үр дүн", ""];
	if (result.shipped.length > 0) {
		const autoByOrder = new Map(result.autoResolved.map((a) => [a.orderNumber, a.zoneName]));
		lines.push(
			`Илгээгдсэн (${result.shipped.length}):`,
			...result.shipped.map((n) => {
				const auto = autoByOrder.get(n);
				return auto === undefined ? `• ${n}` : `• ${n} (🟢 Авто: ${auto})`;
			}),
		);
	}
	if (result.skipped.length > 0) {
		if (result.shipped.length > 0) {
			lines.push("");
		}
		lines.push(
			`Алгассан (${result.skipped.length}):`,
			...result.skipped.map((s) => `• ${s.orderNumber}: ${s.reason}`),
		);
	}
	if (result.shipped.length === 0 && result.skipped.length === 0) {
		lines.push("Илгээх төлбөртэй захиалга алга.");
	}
	return lines.join("\n");
};

const sendYellowPickButtons = async (
	api: Api,
	chatId: number,
	picks: ReadonlyArray<YellowOrderPick>,
) => {
	for (const pick of picks.slice(0, 10)) {
		const pct = Math.round(pick.confidence * 100);
		const pinNote = pick.pinName !== null ? `\n📍 Pin: ${pick.pinName}` : "";
		const text = `🟡 #${pick.orderNumber} (${pct}%)\n${pick.address}${pinNote}\nБүсээ 1 дарж илгээнэ үү:`;
		const inline_keyboard = pick.candidates.slice(0, 3).map((c) => [
			{
				callback_data: `zone_ship:${pick.orderId}:${c.zoneId}:${pick.orderNumber}`,
				text: `📦 ${c.zoneName}`,
			},
		]);
		await api.sendMessage(chatId, text, {
			link_preview_options: { is_disabled: true },
			reply_markup: { inline_keyboard },
		});
	}
};

const handleZoneShipCallback = async (
	env: Env,
	deps: CallbackDeps,
	api: Api,
	query: TelegramCallbackQuery,
	payload: string,
): Promise<void> => {
	const message = query.message;
	if (message === undefined) {
		return;
	}
	const [orderIdRaw, zoneIdRaw, orderNumber] = payload.split(":");
	const orderId = Number(orderIdRaw);
	const addressZoneId = Number(zoneIdRaw);
	const storeApiUrl = env.STORE_API_URL?.trim();
	const botToken = env.ADMIN_BOT_TOKEN?.trim();
	if (
		!Number.isSafeInteger(orderId) ||
		orderId <= 0 ||
		!Number.isSafeInteger(addressZoneId) ||
		addressZoneId <= 0 ||
		!storeApiUrl ||
		!botToken
	) {
		await api.answerCallbackQuery(query.id, { text: "Захиалга эсвэл бүсийн мэдээлэл буруу." });
		return;
	}
	const claimKey = `zone_ship:${orderId}`;
	if (!deps.claimOnce(claimKey)) {
		await api.answerCallbackQuery(query.id, { text: "Аль хэдийн илгээсэн." });
		return;
	}
	await api.answerCallbackQuery(query.id, { text: "TU руу илгээж байна…" });
	const client = createAdminBotClient(storeApiUrl, botToken);
	const label = orderNumber ? `#${orderNumber}` : `#${orderId}`;
	try {
		await client.order.shipOrder.mutate({ addressZoneId, orderId });
		await appendStatusAndClearButtons(
			api,
			message,
			`✅ TU руу илгээлээ (бүс #${addressZoneId})`,
			`✅ ${label} TU руу илгээлээ`,
		);
	} catch (error) {
		deps.releaseClaim(claimKey);
		const detail = error instanceof Error ? error.message : String(error);
		await api.sendMessage(message.chat.id, `⚠️ ${label} илгээж чадсангүй: ${detail}`);
	}
};

const clearInlineButtons = async (api: Api, chatId: number, messageId: number) => {
	await api.editMessageReplyMarkup(chatId, messageId, {
		reply_markup: { inline_keyboard: [] },
	});
};

// The pieces the Admin DO lends the callback handler: a durable claim (the
// old MessengerAdmissionStore) and a way to run a model turn for the confirm
// texts.
export type CallbackDeps = {
	claimOnce: (key: string) => boolean;
	enqueueTurn: (text: string, updateId: number, chatId: number) => Promise<void>;
	releaseClaim: (key: string) => void;
	resolveZone?: ResolveZoneFn;
};

const handleShipAllCallback = async (
	env: Env,
	deps: CallbackDeps,
	api: Api,
	query: TelegramCallbackQuery,
	boundMessageId: number,
) => {
	const message = query.message;
	if (message === undefined) {
		return;
	}
	const chatId = message.chat.id;
	if (boundMessageId !== message.message_id) {
		await api.sendMessage(chatId, "Энэ товч энэ мессежид хамаарахгүй.");
		return;
	}

	if (!deps.claimOnce(`ship_all:${chatId}:${boundMessageId}`)) {
		return;
	}

	const storeApiUrl = env.STORE_API_URL?.trim();
	const botToken = env.ADMIN_BOT_TOKEN?.trim();
	if (storeApiUrl === undefined || botToken === undefined || storeApiUrl === "") {
		await api.sendMessage(chatId, "Илгээх тохиргоо дутуу байна (STORE_API_URL, ADMIN_BOT_TOKEN).");
		return;
	}

	const result = await withTelegramTyping(api, chatId, () =>
		shipAllPaidPendingOrders({ botToken, resolveZone: deps.resolveZone, storeApiUrl }),
	);
	await clearInlineButtons(api, chatId, boundMessageId);
	await api.sendMessage(chatId, formatShipAllResult(result), {
		link_preview_options: { is_disabled: true },
	});
	if (result.yellowNeedsPick.length > 0) {
		await sendYellowPickButtons(api, chatId, result.yellowNeedsPick);
	}
};

const isConfirmAction = (action: string): action is keyof typeof confirmMessages =>
	action in confirmMessages;

const handleConfirmCallback = async (
	deps: CallbackDeps,
	api: Api,
	query: TelegramCallbackQuery,
	action: keyof typeof confirmMessages,
	boundMessageId: number,
	updateId: number,
) => {
	const buildConfirmText = confirmMessages[action];
	const message = query.message;
	if (message === undefined || message.chat.type !== "private") {
		return;
	}

	const chatId = message.chat.id;
	if (boundMessageId !== message.message_id) {
		await api.sendMessage(chatId, "Энэ баталгаажуулалт хуучирсан байна.");
		return;
	}

	if (!deps.claimOnce(`confirm:${chatId}:${boundMessageId}:${action}`)) {
		return;
	}

	await clearInlineButtons(api, chatId, boundMessageId);
	// The queued turn runs its own typing loop; enqueue so the webhook returns
	// without waiting on the model.
	await deps.enqueueTurn(buildConfirmText(boundMessageId), updateId, chatId);
};

const RESUME_CONFIRM_LINE = "✅ Bot руу буцаалаа";
const TELEGRAM_CAPTION_MAX = 1024;

const appendStatusLine = (original: string, statusLine: string, maxLen?: number): string => {
	const next = original.includes(statusLine) ? original : `${original}\n\n${statusLine}`;
	return maxLen !== undefined && next.length > maxLen
		? `${next.slice(0, maxLen - statusLine.length - 3)}…\n\n${statusLine}`
		: next;
};

const appendStatusAndClearButtons = async (
	api: Api,
	message: TelegramMessage,
	statusLine: string,
	fallbackText: string,
): Promise<void> => {
	const chatId = message.chat.id;
	const messageId = message.message_id;
	const hasPhoto = (message.photo?.length ?? 0) > 0;
	if (hasPhoto) {
		const original = message.caption?.trim() ?? "";
		const caption = original
			? appendStatusLine(original, statusLine, TELEGRAM_CAPTION_MAX)
			: statusLine;
		await api
			.editMessageCaption(chatId, messageId, {
				caption,
				reply_markup: { inline_keyboard: [] },
			})
			.catch(async () => {
				await clearInlineButtons(api, chatId, messageId).catch(() => {});
				await api.sendMessage(chatId, fallbackText);
			});
		return;
	}
	const originalText = message.text?.trim();
	if (originalText && originalText.length > 0) {
		await api
			.editMessageText(chatId, messageId, appendStatusLine(originalText, statusLine), {
				link_preview_options: { is_disabled: true },
				reply_markup: { inline_keyboard: [] },
			})
			.catch(async () => {
				await clearInlineButtons(api, chatId, messageId).catch(() => {});
				await api.sendMessage(chatId, fallbackText);
			});
		return;
	}
	await clearInlineButtons(api, chatId, messageId).catch(() => {});
	await api.sendMessage(chatId, fallbackText);
};

const handleResumeCallback = async (
	env: Env,
	api: Api,
	query: TelegramCallbackQuery,
	threadKey: string,
): Promise<void> => {
	const message = query.message;
	if (message === undefined) {
		return;
	}
	const chatId = message.chat.id;
	const ingress = await getAgentByName(env.Ingress, "default");
	const resolved = await ingress.resolveThread(threadKey);
	if (resolved.threadId === undefined) {
		await api.answerCallbackQuery(query.id, { text: "Энэ чат олдсонгүй." });
		await api.sendMessage(chatId, "Энэ чат олдсонгүй.");
		return;
	}
	const conversation = await getAgentByName(env.Conversation, resolved.threadId);
	await conversation.adminResume();
	await ingress.clearHandoff(resolved.threadId);
	await api.answerCallbackQuery(query.id, { text: RESUME_CONFIRM_LINE });
	if (message.text?.startsWith("🔴 Ээжийн хариу хэрэгтэй (")) {
		const refreshed = await buildHandoffsCommandReply(env);
		await api
			.editMessageText(chatId, message.message_id, refreshed.text, {
				link_preview_options: { is_disabled: true },
				reply_markup: { inline_keyboard: refreshed.buttons ?? [] },
			})
			.catch(() => {});
		return;
	}
	const who = resolved.customerName ? ` — ${resolved.customerName}` : "";
	await appendStatusAndClearButtons(
		api,
		message,
		RESUME_CONFIRM_LINE,
		`${RESUME_CONFIRM_LINE}${who}`,
	);
};

const notifyOrderConfirmedInMessenger = async (env: Env, orderNumber: string): Promise<void> => {
	const ingress = await getAgentByName(env.Ingress, "default").catch(() => undefined);
	if (ingress === undefined) {
		return;
	}
	await ingress.dispatchOrderByNumber(orderNumber).catch(() => {});
	const threadId = await ingress.resolveOrderThread(orderNumber).catch(() => undefined);
	if (threadId !== undefined) {
		const conversation = await getAgentByName(env.Conversation, threadId);
		await conversation.notifyOrderPaid({ orderNumber }).catch(() => {});
	}
};

const applyPaymentDecision = async (
	env: Env,
	client: ReturnType<typeof createAdminBotClient>,
	action: "no" | "ok",
	paymentNumber: string,
	orderNumber?: string,
): Promise<string> => {
	if (action === "ok") {
		await client.payment.confirmTransferPayment.mutate({ paymentNumber });
		if (orderNumber) {
			await notifyOrderConfirmedInMessenger(env, orderNumber);
		}
		return "✅ Төлбөр баталгаажлаа";
	}
	await client.payment.rejectTransferPayment.mutate({ paymentNumber });
	return "❌ Төлбөр татгалзлаа";
};

const terminalConflictStatus = (action: "no" | "ok", detail: string): string | undefined => {
	if (detail === "Payment already confirmed") {
		return action === "ok"
			? "✅ Аль хэдийн баталгаажсан"
			: "✅ Аль хэдийн баталгаажсан (татгалзах боломжгүй)";
	}
	if (detail.startsWith("Payment is not pending")) {
		return "⚠️ Төлбөр аль хэдийн хаагдсан";
	}
	return undefined;
};

const renderPaymentCallbackOutcome = async (
	env: Env,
	api: Api,
	message: TelegramMessage,
	status: string,
	label: string,
): Promise<void> => {
	if (message.text?.startsWith("💳 Шалгах шилжүүлгүүд (")) {
		const refreshed = await buildUnpaidCommandReply(env);
		await api
			.editMessageText(message.chat.id, message.message_id, refreshed.text, {
				link_preview_options: { is_disabled: true },
				reply_markup: { inline_keyboard: refreshed.buttons ?? [] },
			})
			.catch(() => {});
		return;
	}
	await appendStatusAndClearButtons(api, message, status, `${status} (${label})`);
};

const handlePaymentCallback = async (
	env: Env,
	deps: CallbackDeps,
	api: Api,
	query: TelegramCallbackQuery,
	action: "no" | "ok",
	payload: string,
): Promise<void> => {
	const message = query.message;
	if (message === undefined) {
		return;
	}
	const [paymentNumber, orderNumber] = payload.split(":");
	const storeApiUrl = env.STORE_API_URL?.trim();
	const botToken = env.ADMIN_BOT_TOKEN?.trim();
	if (!paymentNumber || !storeApiUrl || !botToken) {
		await api.answerCallbackQuery(query.id, {
			text: "Төлбөр баталгаажуулах тохиргоо дутуу байна.",
		});
		return;
	}
	const claimKey = `pay:${action}:${paymentNumber}`;
	if (!deps.claimOnce(claimKey)) {
		await api.answerCallbackQuery(query.id, { text: "Аль хэдийн гүйцэтгэсэн." });
		return;
	}
	await api.answerCallbackQuery(query.id, {
		text: action === "ok" ? "Баталгаажуулж байна…" : "Татгалзаж байна…",
	});
	const client = createAdminBotClient(storeApiUrl, botToken);
	const label = orderNumber ? `№${orderNumber}` : paymentNumber;
	try {
		const status = await applyPaymentDecision(env, client, action, paymentNumber, orderNumber);
		await renderPaymentCallbackOutcome(env, api, message, status, label);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const terminal = terminalConflictStatus(action, detail);
		if (terminal !== undefined) {
			await renderPaymentCallbackOutcome(env, api, message, terminal, label);
			return;
		}
		deps.releaseClaim(claimKey);
		await api.sendMessage(
			message.chat.id,
			`⚠️ Төлбөр шинэчлэхэд алдаа гарлаа (${label}): ${detail}`,
		);
	}
};

const handleOpsCallback = async (
	env: Env,
	api: Api,
	chatId: number,
	messageId: number,
	data: string,
): Promise<boolean> => {
	const ingress = await getAgentByName(env.Ingress, "default");
	if (data === "ops_refresh") {
		const summary = await ingress.buildDailySummary();
		await api
			.editMessageText(chatId, messageId, summary, {
				link_preview_options: { is_disabled: true },
				reply_markup: { inline_keyboard: SUMMARY_INLINE_BUTTONS },
			})
			.catch(() =>
				api.sendMessage(chatId, summary, {
					link_preview_options: { is_disabled: true },
					reply_markup: { inline_keyboard: SUMMARY_INLINE_BUTTONS },
				}),
			);
		return true;
	}
	if (data === "ops_dispatch") {
		const res = await ingress.dispatchPendingOrders();
		const msg =
			res.dispatched > 0
				? `✅ Цогзолмаа руу ${res.dispatched} шинэ захиалга илгээлээ.`
				: res.failed > 0
					? `⚠️ ${res.failed} захиалга илгээгдсэнгүй (Цогзолмаагийн 24ц цонх шалгана уу).`
					: "Илгээгүй шинэ захиалга алга байна.";
		await api.sendMessage(chatId, msg, { link_preview_options: { is_disabled: true } });
		return true;
	}
	return false;
};

const dispatchDirectCallback = async (
	env: Env,
	deps: CallbackDeps,
	api: Api,
	query: TelegramCallbackQuery,
	data: string,
): Promise<boolean> => {
	if (data.startsWith("resume:")) {
		await handleResumeCallback(env, api, query, data.slice("resume:".length).trim());
		return true;
	}
	if (data.startsWith("pay_ok:")) {
		await handlePaymentCallback(env, deps, api, query, "ok", data.slice("pay_ok:".length).trim());
		return true;
	}
	if (data.startsWith("pay_no:")) {
		await handlePaymentCallback(env, deps, api, query, "no", data.slice("pay_no:".length).trim());
		return true;
	}
	if (data.startsWith("zone_ship:")) {
		await handleZoneShipCallback(env, deps, api, query, data.slice("zone_ship:".length).trim());
		return true;
	}
	return false;
};

export const handleTelegramCallback = async (
	env: Env,
	deps: CallbackDeps,
	query: TelegramCallbackQuery,
	updateId: number,
): Promise<void> => {
	if (query.message === undefined || !isAdminUser(query.from.id, env)) {
		return;
	}
	const api = adminApi(env);
	if (api === undefined) {
		return;
	}

	const data = query.data?.trim() ?? "";
	if (await dispatchDirectCallback(env, deps, api, query, data)) {
		return;
	}
	const previewAction = parseTelegramCallbackData(data).action;
	if (previewAction === TELEGRAM_CALLBACK.SHIP_ALL || data === "ops_dispatch") {
		await api.answerCallbackQuery(query.id, { text: "Илгээж байна…" });
	} else {
		await api.answerCallbackQuery(query.id);
	}
	if (data === "") {
		return;
	}
	if (await handleOpsCallback(env, api, query.message.chat.id, query.message.message_id, data)) {
		return;
	}

	const { action, messageId: boundMessageId } = parseTelegramCallbackData(data);
	if (action === TELEGRAM_CALLBACK.SHIP_ALL) {
		if (boundMessageId === undefined) {
			await api.sendMessage(query.message.chat.id, "Энэ товч хуучирсан байна.");
			return;
		}
		await handleShipAllCallback(env, deps, api, query, boundMessageId);
		return;
	}

	if (boundMessageId !== undefined && isConfirmAction(action)) {
		await handleConfirmCallback(deps, api, query, action, boundMessageId, updateId);
	}
};

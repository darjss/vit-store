import type { Env } from "./env";
import { humanReasonLabel } from "./ops";

export type TelegramInlineButton = { callback_data: string; text: string };

type TelegramSendBody = {
	chat_id: string;
	disable_notification?: boolean;
	link_preview_options: { is_disabled: boolean };
	reply_markup?: { inline_keyboard: Array<Array<TelegramInlineButton>> };
	text: string;
};

type SendToAdminsOpts = {
	inlineKeyboard?: Array<Array<TelegramInlineButton>>;
	silent?: boolean;
};

const sendToAdmins = async (
	env: Env,
	text: string,
	opts: SendToAdminsOpts = {},
): Promise<{ ok: boolean; status?: number }> => {
	const token = env.TELEGRAM_ADMIN_BOT_TOKEN;
	const chatIds = (env.TELEGRAM_ADMIN_CHAT_ID ?? "")
		.split(/[,\s]+/)
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
	if (!token || chatIds.length === 0) {
		return { ok: false };
	}
	const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, "");
	const statuses = await Promise.all(
		chatIds.map(async (chatId) => {
			const body: TelegramSendBody = {
				chat_id: chatId,
				link_preview_options: { is_disabled: true },
				text,
			};
			if (opts.silent === true) {
				body.disable_notification = true;
			}
			if (opts.inlineKeyboard !== undefined) {
				body.reply_markup = { inline_keyboard: opts.inlineKeyboard };
			}
			const response = await fetch(`${base}/bot${encodeURIComponent(token)}/sendMessage`, {
				body: JSON.stringify(body),
				headers: { "content-type": "application/json" },
				method: "POST",
			});
			return response.status;
		}),
	);
	const failed = statuses.find((s) => s < 200 || s >= 300);
	return { ok: failed === undefined, status: failed ?? statuses[0] };
};

const TELEGRAM_CALLBACK_MAX_BYTES = 64;
export const RESUME_BUTTON_TEXT = "🤖 Bot руу буцаах";

const conversationIdFromThread = (threadId: string): string => {
	const parts = threadId.split(":");
	return parts.at(-1) ?? threadId;
};

// Full threadId ("zernio:<24-byte-acc>:<convId>") with "resume:" prefix can hit
// Telegram's 64-byte callback_data limit, so encode the compact conversation id
// and resolve it back through Ingress.resolveThread().
export const resumeCallbackData = (threadId: string): string | undefined => {
	const convId = conversationIdFromThread(threadId).trim();
	if (convId.length === 0) {
		return undefined;
	}
	const data = `resume:${convId}`;
	return new TextEncoder().encode(data).length <= TELEGRAM_CALLBACK_MAX_BYTES ? data : undefined;
};

// Plain Mongolian operational ping (auto-paid, dispatch notice, packer updates, daily digest).
export const sendTelegramOpsNote = async (
	env: Env,
	text: string,
	inlineKeyboard?: Array<Array<TelegramInlineButton>>,
	opts?: { silent?: boolean },
): Promise<{ ok: boolean; status?: number }> =>
	sendToAdmins(env, text, { inlineKeyboard, silent: opts?.silent });

// One-shot admin alert to every chat in TELEGRAM_ADMIN_CHAT_ID.
export const sendTelegramAlert = async (
	env: Env,
	input: {
		customerName?: string;
		extraLines?: Array<string>;
		includeResumeButton?: boolean;
		reason: string;
		recentTexts: Array<string>;
		silent?: boolean;
		tag?: "handoff" | "payment";
		threadId: string;
	},
): Promise<{ ok: boolean; status?: number }> => {
	const tag = input.tag ?? "handoff";
	const header = tag === "payment" ? "💳 Төлбөрийн мэдэгдэл" : "🔴 Ээжийн хариу хэрэгтэй";
	const who = input.customerName?.trim() || "Нэр тодорхойгүй";
	const lines = [
		header,
		`👤 ${who}`,
		`📌 ${humanReasonLabel(input.reason)}`,
		...(input.extraLines ?? []),
		...input.recentTexts
			.slice(0, 5)
			.reverse()
			.map((t) => `> ${t}`),
	];
	const showResume = input.includeResumeButton ?? tag === "handoff";
	const callbackData = showResume ? resumeCallbackData(input.threadId) : undefined;
	const buttons =
		callbackData !== undefined
			? [[{ callback_data: callbackData, text: RESUME_BUTTON_TEXT }]]
			: undefined;
	return sendToAdmins(env, lines.join("\n"), {
		inlineKeyboard: buttons,
		silent: input.silent,
	});
};

// Ops nudge when a delivered/unpaid order is past Meta's 23h messaging window:
// human admin can follow up once from Meta Inbox (HUMAN_AGENT, legal <= 7d).
export const sendTelegramOpsNudge = async (
	env: Env,
	input: {
		customerName?: string;
		orderNumber: string;
		phone: string;
		reason: string;
		threadId: string;
		total: number;
	},
): Promise<{ ok: boolean; status?: number }> => {
	const lines = [
		`⏰ Төлбөр сануулах (${input.reason})`,
		...(input.customerName ? [`👤 ${input.customerName}`] : []),
		`Захиалга: №${input.orderNumber} · ${Math.round(input.total).toLocaleString("en-US")}₮ · ${input.phone}`,
		"Meta Inbox дээр сануулга явуулна уу.",
	];
	return sendToAdmins(env, lines.join("\n"));
};

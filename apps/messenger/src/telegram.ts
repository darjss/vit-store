import type { Env } from "./env";
import { humanReasonLabel } from "./ops";
import { fetchAllowedImage, type FetchedPhoto } from "./photos";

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

const TELEGRAM_CAPTION_MAX = 1024;
const TELEGRAM_CALLBACK_MAX_BYTES = 64;
export const RESUME_BUTTON_TEXT = "🤖 Bot руу буцаах";

const adminTargets = (env: Env) => {
	const token = env.TELEGRAM_ADMIN_BOT_TOKEN;
	const chatIds = (env.TELEGRAM_ADMIN_CHAT_ID ?? "")
		.split(/[,\s]+/)
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
	if (!token || chatIds.length === 0) {
		return undefined;
	}
	const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, "");
	return { base, chatIds, token };
};

const sendToAdmins = async (
	env: Env,
	text: string,
	opts: SendToAdminsOpts = {},
): Promise<{ ok: boolean; status?: number }> => {
	const target = adminTargets(env);
	if (target === undefined) {
		return { ok: false };
	}
	const statuses = await Promise.all(
		target.chatIds.map(async (chatId) => {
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
			const response = await fetch(
				`${target.base}/bot${encodeURIComponent(target.token)}/sendMessage`,
				{
					body: JSON.stringify(body),
					headers: { "content-type": "application/json" },
					method: "POST",
				},
			);
			return response.status;
		}),
	);
	const failed = statuses.find((s) => s < 200 || s >= 300);
	return { ok: failed === undefined, status: failed ?? statuses[0] };
};

const clipCaption = (text: string): string =>
	text.length <= TELEGRAM_CAPTION_MAX ? text : `${text.slice(0, TELEGRAM_CAPTION_MAX - 1)}…`;

const filenameForMediaType = (mediaType: string): string => {
	if (mediaType.includes("png")) {
		return "receipt.png";
	}
	if (mediaType.includes("webp")) {
		return "receipt.webp";
	}
	return "receipt.jpg";
};

const sendPhotoToAdmins = async (
	env: Env,
	photo: FetchedPhoto,
	caption: string,
	opts: SendToAdminsOpts = {},
): Promise<{ ok: boolean; status?: number }> => {
	const target = adminTargets(env);
	if (target === undefined) {
		return { ok: false };
	}
	const filename = filenameForMediaType(photo.mediaType);
	const clipped = clipCaption(caption);
	const statuses = await Promise.all(
		target.chatIds.map(async (chatId) => {
			const form = new FormData();
			form.set("chat_id", chatId);
			form.set("caption", clipped);
			form.set(
				"photo",
				new Blob([new Uint8Array(photo.bytes)], { type: photo.mediaType }),
				filename,
			);
			if (opts.silent === true) {
				form.set("disable_notification", "true");
			}
			if (opts.inlineKeyboard !== undefined) {
				form.set("reply_markup", JSON.stringify({ inline_keyboard: opts.inlineKeyboard }));
			}
			const response = await fetch(
				`${target.base}/bot${encodeURIComponent(target.token)}/sendPhoto`,
				{
					body: form,
					method: "POST",
				},
			);
			return response.status;
		}),
	);
	const failed = statuses.find((s) => s < 200 || s >= 300);
	return { ok: failed === undefined, status: failed ?? statuses[0] };
};

const conversationIdFromThread = (threadId: string): string => {
	const parts = threadId.split(":");
	return parts.at(-1) ?? threadId;
};

const fitCallbackData = (data: string): string | undefined =>
	new TextEncoder().encode(data).length <= TELEGRAM_CALLBACK_MAX_BYTES ? data : undefined;

// Full threadId ("zernio:<24-byte-acc>:<convId>") with "resume:" prefix can hit
// Telegram's 64-byte callback_data limit, so encode the compact conversation id
// and resolve it back through Ingress.resolveThread().
export const resumeCallbackData = (threadId: string): string | undefined => {
	const convId = conversationIdFromThread(threadId).trim();
	return convId.length > 0 ? fitCallbackData(`resume:${convId}`) : undefined;
};

export const paymentActionButtons = (
	paymentNumber: string,
	orderNumber?: string,
): Array<Array<TelegramInlineButton>> | undefined => {
	const suffix = orderNumber ? `${paymentNumber}:${orderNumber}` : paymentNumber;
	const okData = fitCallbackData(`pay_ok:${suffix}`) ?? fitCallbackData(`pay_ok:${paymentNumber}`);
	const noData = fitCallbackData(`pay_no:${suffix}`) ?? fitCallbackData(`pay_no:${paymentNumber}`);
	if (okData === undefined || noData === undefined) {
		return undefined;
	}
	return [
		[
			{ callback_data: okData, text: "✅ Төлбөр батлах" },
			{ callback_data: noData, text: "❌ Татгалзах" },
		],
	];
};

// Plain Mongolian operational ping (auto-paid, dispatch notice, packer updates, daily digest).
export const sendTelegramOpsNote = async (
	env: Env,
	text: string,
	inlineKeyboard?: Array<Array<TelegramInlineButton>>,
	opts?: { silent?: boolean },
): Promise<{ ok: boolean; status?: number }> =>
	sendToAdmins(env, text, { inlineKeyboard, silent: opts?.silent });

const buildAlertKeyboard = (input: {
	buttons?: Array<Array<TelegramInlineButton>>;
	includeResumeButton?: boolean;
	tag: "handoff" | "payment";
	threadId: string;
}): Array<Array<TelegramInlineButton>> | undefined => {
	const rows: Array<Array<TelegramInlineButton>> = [...(input.buttons ?? [])];
	const showResume = input.includeResumeButton ?? input.tag === "handoff";
	const callbackData = showResume ? resumeCallbackData(input.threadId) : undefined;
	if (callbackData !== undefined) {
		rows.push([{ callback_data: callbackData, text: RESUME_BUTTON_TEXT }]);
	}
	return rows.length > 0 ? rows : undefined;
};

// One-shot admin alert to every chat in TELEGRAM_ADMIN_CHAT_ID. When `photo` or
// `photoUrl` is provided, uploads the image directly to Telegram via sendPhoto
// and falls back to sendMessage with the URL only if upload fails.
export const sendTelegramAlert = async (
	env: Env,
	input: {
		buttons?: Array<Array<TelegramInlineButton>>;
		customerName?: string;
		extraLines?: Array<string>;
		includeResumeButton?: boolean;
		photo?: FetchedPhoto;
		photoUrl?: string;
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
	const inlineKeyboard = buildAlertKeyboard({
		buttons: input.buttons,
		includeResumeButton: input.includeResumeButton,
		tag,
		threadId: input.threadId,
	});
	const photo =
		input.photo ?? (input.photoUrl ? await fetchAllowedImage(env, input.photoUrl) : undefined);
	if (photo !== undefined) {
		const photoRes = await sendPhotoToAdmins(env, photo, lines.join("\n"), {
			inlineKeyboard,
			silent: input.silent,
		}).catch(() => ({ ok: false as const }));
		if (photoRes.ok) {
			return photoRes;
		}
	}
	const fallbackLines = input.photoUrl ? [...lines, `Зураг: ${input.photoUrl}`] : lines;
	return sendToAdmins(env, fallbackLines.join("\n"), {
		inlineKeyboard,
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
		paymentNumber?: string;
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
	const inlineKeyboard = input.paymentNumber
		? paymentActionButtons(input.paymentNumber, input.orderNumber)
		: undefined;
	return sendToAdmins(env, lines.join("\n"), { inlineKeyboard });
};

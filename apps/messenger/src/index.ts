import { resolveZoneInputSchema, resolveZonesBatchInputSchema } from "@vit/shared";
import { getAgentByName } from "agents";
import * as v from "valibot";
import type { Admin } from "./admin/admin";
import { telegramUpdateSchema } from "./admin/telegram";
import { handleCourierRoute } from "./courier";
import { khanSmsWebhook } from "./khan-sms";
import type { Env } from "./env";
import { errorFields, logError } from "./log";

const bearerOk = (request: Request, env: Env): boolean =>
	request.headers.get("authorization") === `Bearer ${env.ADMIN_TOKEN ?? ""}` &&
	env.ADMIN_TOKEN !== undefined;

const botOrAdminOk = (request: Request, env: Env): boolean => {
	if (bearerOk(request, env)) {
		return true;
	}
	const botToken = env.ADMIN_BOT_TOKEN;
	return (
		botToken !== undefined &&
		botToken !== "" &&
		request.headers.get("x-admin-bot-token") === botToken
	);
};

const primaryAdminDo = (env: Env) =>
	getAgentByName<Env, Admin>(
		env.Admin,
		`telegram:${env.TELEGRAM_ADMIN_CHAT_ID?.trim() || "default"}`,
	);

const adminResolveZone = async (request: Request, env: Env, url: URL): Promise<Response> => {
	if (!botOrAdminOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	if (request.method !== "POST") {
		return new Response("method not allowed", { status: 405 });
	}
	const body = await request.json().catch(() => null);
	const admin = await primaryAdminDo(env);
	if (url.pathname === "/admin/resolve-zone") {
		const parsed = v.safeParse(resolveZoneInputSchema, body);
		if (!parsed.success) {
			return new Response("bad request", { status: 400 });
		}
		return Response.json(await admin.resolveAddressZone(parsed.output));
	}
	if (url.pathname === "/admin/resolve-zones-batch") {
		const parsed = v.safeParse(resolveZonesBatchInputSchema, body);
		if (!parsed.success) {
			return new Response("bad request", { status: 400 });
		}
		return Response.json(await admin.resolveAddressZonesBatch(parsed.output.items));
	}
	return new Response("not found", { status: 404 });
};

// Telegram sends the webhook secret verbatim in this header; compare exactly.
const telegramSecretOk = (request: Request, env: Env): boolean => {
	const secret = env.TELEGRAM_WEBHOOK_SECRET;
	return (
		secret !== undefined &&
		secret !== "" &&
		request.headers.get("x-telegram-bot-api-secret-token") === secret
	);
};

const telegramChatId = (update: v.InferOutput<typeof telegramUpdateSchema>): number | undefined =>
	update.message?.chat.id ?? update.callback_query?.message?.chat.id;

const telegramWebhook = async (request: Request, env: Env): Promise<Response> => {
	if (!telegramSecretOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	const parsed = v.safeParse(telegramUpdateSchema, await request.json().catch(() => null));
	if (!parsed.success) {
		return new Response("bad request", { status: 400 });
	}
	const chatId = telegramChatId(parsed.output);
	if (chatId === undefined) {
		return Response.json({ ok: true });
	}
	const admin = await getAgentByName(env.Admin, `telegram:${chatId}`);
	try {
		await admin.handleUpdate(parsed.output);
	} catch (error) {
		// Admission failures (e.g. photo staging) surface as non-2xx so
		// Telegram retries instead of the update being dropped.
		logError({ error: errorFields(error), event: "error", where: "telegram_webhook" });
		return new Response("error", { status: 500 });
	}
	return Response.json({ ok: true });
};

const adminRoute = async (request: Request, env: Env, url: URL): Promise<Response> => {
	if (!bearerOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	// Thread ids are "zernio:<account>:<conversation>" — the route tail is
	// URL-encoded at the client, decoded here.
	const match = /^\/admin\/conversations(?:\/([^/]+)(\/resume|\/transcript)?)?$/.exec(url.pathname);
	if (match === null) {
		return new Response("not found", { status: 404 });
	}
	const [, encoded, tail] = match;
	if (encoded === undefined) {
		if (request.method !== "GET") {
			return new Response("not found", { status: 404 });
		}
		const raw = Number(url.searchParams.get("since") ?? "0");
		const ingress = await getAgentByName(env.Ingress, "default");
		return Response.json(await ingress.adminList(Number.isFinite(raw) ? raw : 0));
	}
	const conversation = await getAgentByName(env.Conversation, decodeURIComponent(encoded));
	if (tail === "/resume" && request.method === "POST") {
		return Response.json(await conversation.adminResume());
	}
	if (tail === "/transcript" && request.method === "GET") {
		return Response.json(await conversation.adminTranscript());
	}
	if (tail === undefined && request.method === "GET") {
		return Response.json(await conversation.adminSnapshot());
	}
	return new Response("not found", { status: 404 });
};

const adminTelegramTranscript = async (
	request: Request,
	env: Env,
	chatId: string,
): Promise<Response> => {
	if (!bearerOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	if (!/^-?\d+$/.test(chatId)) {
		return new Response("not found", { status: 404 });
	}
	const admin = await getAgentByName<Env, Admin>(env.Admin, `telegram:${chatId}`);
	return Response.json(await admin.adminTranscript());
};

const seedPhonesSchema = v.object({
	entries: v.pipe(
		v.array(
			v.object({
				accountId: v.pipe(v.string(), v.minLength(1)),
				conversationId: v.pipe(v.string(), v.minLength(1)),
				customerName: v.optional(v.string()),
				phone: v.pipe(v.string(), v.regex(/^[6-9]\d{7}$/)),
				updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
			}),
		),
		v.maxLength(1000),
	),
});

const adminIngress = async (request: Request, env: Env, url: URL): Promise<Response> => {
	if (!bearerOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	if (url.pathname === "/admin/ingress/seed-phones" && request.method === "POST") {
		const parsed = v.safeParse(seedPhonesSchema, await request.json().catch(() => null));
		if (!parsed.success) {
			return Response.json({ error: "invalid payload" }, { status: 400 });
		}
		const ingress = await getAgentByName(env.Ingress, "default");
		return Response.json(await ingress.seedPhones(parsed.output.entries));
	}
	if (url.pathname === "/admin/ingress/purchases" && request.method === "GET") {
		const ingress = await getAgentByName(env.Ingress, "default");
		return Response.json(await ingress.purchaseStatus());
	}
	return new Response("not found", { status: 404 });
};

const adminBridge = async (request: Request, env: Env, url: URL): Promise<Response> => {
	if (!bearerOk(request, env)) {
		return new Response("unauthorized", { status: 401 });
	}
	const bridge = await getAgentByName(env.OrderBridge, "default");
	if (url.pathname === "/admin/bridge/status" && request.method === "GET") {
		return Response.json(await bridge.adminStatus());
	}
	if (url.pathname === "/admin/bridge/run" && request.method === "POST") {
		return Response.json(await bridge.tick());
	}
	return new Response("not found", { status: 404 });
};

const dispatchAdminRoute = (request: Request, env: Env, url: URL): Promise<Response> | null => {
	if (url.pathname.startsWith("/admin/conversations")) {
		return adminRoute(request, env, url);
	}
	if (url.pathname.startsWith("/admin/bridge/")) {
		return adminBridge(request, env, url);
	}
	if (url.pathname.startsWith("/admin/ingress/")) {
		return adminIngress(request, env, url);
	}
	if (url.pathname.startsWith("/admin/resolve-zone")) {
		return adminResolveZone(request, env, url);
	}
	const telegramTranscript = /^\/admin\/telegram\/([^/]+)\/transcript$/.exec(url.pathname);
	if (request.method === "GET" && telegramTranscript !== null) {
		return adminTelegramTranscript(request, env, telegramTranscript[1] ?? "");
	}
	return null;
};

const zernioWebhook = async (request: Request, env: Env): Promise<Response> => {
	const ingress = await getAgentByName(env.Ingress, "default");
	return ingress.fetch(request);
};

const webhookRoutes = new Map<
	string,
	(request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>
>([
	["/khan-sms", khanSmsWebhook],
	["/telegram/webhook", telegramWebhook],
	["/zernio/webhook", zernioWebhook],
]);
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const webhook = request.method === "POST" ? webhookRoutes.get(url.pathname) : undefined;
		if (webhook !== undefined) {
			return webhook(request, env, ctx);
		}
		if (request.method === "GET" && url.pathname === "/health") {
			return Response.json({ ok: true, worker: "vit-store-messenger" });
		}
		if (url.pathname === "/courier" || url.pathname === "/courier/action") {
			return handleCourierRoute(request, env, url);
		}
		const adminResponse = dispatchAdminRoute(request, env, url);
		if (adminResponse !== null) {
			return adminResponse;
		}
		return new Response("not found", { status: 404 });
	},
	async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
		const [bridge, ingress] = await Promise.all([
			getAgentByName(env.OrderBridge, "default"),
			getAgentByName(env.Ingress, "default"),
		]);
		await Promise.all([bridge.tick(), ingress.opsTick(), ingress.reportPurchases()]);
	},
} satisfies ExportedHandler<Env>;

export { Admin } from "./admin/admin";
export { OrderBridge } from "./bridge/shadow";
export { Conversation } from "./conversation";
export { Ingress } from "./ingress";
export { PaymentWatch } from "./payment-watch";
export { ChatSdkStateAgent } from "agents/chat-sdk";

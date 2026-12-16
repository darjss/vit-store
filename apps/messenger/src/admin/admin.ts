import { generateText, isStepCount, type ModelMessage, type ToolSet } from "ai";
import { Agent, getAgentByName } from "agents";
import * as v from "valibot";
import type { Env } from "../env";
import { errorFields } from "../log";
import { adminModel, createModel } from "../model";
import { SUMMARY_INLINE_BUTTONS } from "../ops";
import { makeBotClient } from "../store";
import { handleTelegramCallback } from "./callbacks";
import { serializeCodemodeJson } from "./codemode-boundary";
import { resolveDeliveryZone, type ResolveZoneDeps, type ZoneResolution } from "./delivery-zones";
import { buildChatOrderImageExtractTool, buildPurchaseImageExtractTool } from "./extract-tools";
import { loadInboundImage } from "./inbound";
import { adminAssistantInstructions } from "./instructions";
import {
	buildHandoffsCommandReply,
	buildMessengerAdminTools,
	buildUnpaidCommandReply,
} from "./messenger-tools";
import { buildAdminQueryTool } from "./query-tool";
import { createAdminBotClient } from "./admin-bot-client";
import {
	buildZoneKnowledgeFromHistory,
	fetchRecentShippedOrderHistory,
	normalizeDeliveryZones,
} from "./read-fns";
import { loadSkillTool, skillsIndex } from "./skills";
import {
	admitSender,
	adminApi,
	postTelegramMessageTool,
	postTelegramProductPhotoTool,
	runWithTyping,
	stageTelegramPhoto,
	telegramUpdateSchema,
	type TelegramMessage,
	type TelegramUpdate,
} from "./telegram";
import { buildVision } from "./vision";

const HISTORY_TURNS = 15;

const placePinCacheSchema = v.nullable(
	v.object({
		formattedAddress: v.string(),
		id: v.string(),
		lat: v.number(),
		lng: v.number(),
		name: v.string(),
	}),
);

type MessageRow = {
	content: string;
	role: string;
};

// `content` is a parsed ModelMessage but typed unknown: Rpc.Provider
// deep-instantiates every public method's return, and the ModelMessage union
// blows the TS2589 depth limit. The wire value is unchanged.
type AdminTranscript = {
	chat: string;
	messages: Array<{
		content: unknown;
		created_at: number;
		id: string;
		role: string;
		turn_id: string;
	}>;
	turns: Array<{ at: number; status: string; update_id: number }>;
};

// Durable-queue payload for a model turn; must stay plain JSON.
type QueuedTurn = {
	chatId: number;
	imageKeys: Array<string>;
	text: string;
	typingAction: "typing" | "upload_photo";
	updateId: number;
};

// The Telegram admin bot as a plain Agent Durable Object. One DO per admin
// chat (`telegram:<chatId>`). `seen` dedupes update_id (replaces the old
// MessengerAdmissionStore claims), `claims` dedupes callback actions,
// `messages` keeps whole model turns for history.
export class Admin extends Agent<Env> {
	onStart() {
		void this.sql`CREATE TABLE IF NOT EXISTS seen (update_id INTEGER PRIMARY KEY)`;
		void this.sql`CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, at INTEGER NOT NULL)`;
		// Queue retries rerun runQueuedTurn; this table makes turns at-most-once.
		void this.sql`
			CREATE TABLE IF NOT EXISTS admin_turns (
				update_id INTEGER PRIMARY KEY,
				status TEXT NOT NULL,
				at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				turn_id TEXT NOT NULL,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS place_pin_cache (
				query TEXT PRIMARY KEY,
				hit_json TEXT,
				at INTEGER NOT NULL
			)`;
		void this.sql`
			CREATE TABLE IF NOT EXISTS zone_resolution_logs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				address TEXT NOT NULL,
				lane TEXT NOT NULL,
				mode TEXT NOT NULL,
				zone_id INTEGER,
				confidence REAL NOT NULL,
				fence_status TEXT NOT NULL,
				pin_name TEXT,
				reason TEXT NOT NULL,
				at INTEGER NOT NULL
			)`;
	}

	async handleUpdate(update: TelegramUpdate): Promise<{ handled: boolean }> {
		const parsed = v.safeParse(telegramUpdateSchema, update);
		if (!parsed.success) {
			return { handled: false };
		}
		const u = parsed.output;
		if (u.callback_query !== undefined) {
			await handleTelegramCallback(
				this.env,
				{
					claimOnce: (key) => this.claimOnce(key),
					enqueueTurn: (text, updateId, chatId) =>
						this.enqueueTurn({ chatId, imageKeys: [], text, typingAction: "typing", updateId }),
					releaseClaim: (key) => this.releaseClaim(key),
					resolveZone: (input) => this.resolveAddressZone(input),
				},
				u.callback_query,
				u.update_id,
			);
			return { handled: true };
		}
		if (u.message !== undefined) {
			return { handled: await this.handleMessage(u.message, u.update_id) };
		}
		return { handled: false };
	}

	private async handleMessage(message: TelegramMessage, updateId: number): Promise<boolean> {
		const admitted = await admitSender(this.env, message);
		if (admitted !== "ok") {
			return admitted === "reply";
		}
		if (this.seenBefore(updateId)) {
			return true;
		}
		const rawText = message.text?.trim() ?? "";
		if (
			(message.photo?.length ?? 0) === 0 &&
			(await this.handleSlashCommand(message.chat.id, rawText, updateId))
		) {
			return true;
		}
		return this.dispatchMessage(message, updateId);
	}

	private async handleSlashCommand(
		chatId: number,
		rawText: string,
		updateId: number,
	): Promise<boolean> {
		if (/^\/(today|status|тайлан)$/i.test(rawText)) {
			await this.sendDailySummary(chatId, updateId);
			return true;
		}
		const buildReply = /^\/(handoffs|хариу)$/i.test(rawText)
			? buildHandoffsCommandReply
			: /^\/(unpaid|төлбөр)$/i.test(rawText)
				? buildUnpaidCommandReply
				: undefined;
		if (buildReply === undefined) {
			return false;
		}
		const api = adminApi(this.env);
		if (api !== undefined) {
			const reply = await buildReply(this.env);
			await api.sendMessage(chatId, reply.text, {
				link_preview_options: { is_disabled: true },
				reply_markup: reply.buttons ? { inline_keyboard: reply.buttons } : undefined,
			});
		}
		void this.sql`INSERT OR IGNORE INTO seen (update_id) VALUES (${updateId})`;
		return true;
	}

	private extractMessageText(message: TelegramMessage): string {
		const baseText = message.text?.trim() ?? message.caption?.trim() ?? "";
		const replyQuote =
			message.reply_to_message?.text?.trim() ?? message.reply_to_message?.caption?.trim() ?? "";
		if (replyQuote.length === 0) {
			return baseText;
		}
		const quoteHeader = `[Хариулсан мэдэгдэл]\n${replyQuote.slice(0, 600)}`;
		return baseText.length > 0 ? `${quoteHeader}\n\n${baseText}` : quoteHeader;
	}

	private async dispatchMessage(message: TelegramMessage, updateId: number): Promise<boolean> {
		const text = this.extractMessageText(message);
		const hasPhoto = (message.photo?.length ?? 0) > 0;
		if (text === "" && !hasPhoto) {
			return false;
		}

		const imageKeys = hasPhoto ? await this.stagePhoto(message) : [];
		// A staging failure must not mark the update seen: throwing surfaces a
		// non-2xx on the webhook so Telegram retries and the photo can land.
		if (imageKeys === undefined) {
			throw new Error("telegram photo staging failed");
		}
		if (imageKeys.length === 0 && text === "") {
			return false;
		}

		await this.enqueueTurn({
			chatId: message.chat.id,
			imageKeys,
			text,
			typingAction: hasPhoto ? "upload_photo" : "typing",
			updateId,
		});
		// Seen marks only after the turn is durably queued; a racing duplicate
		// delivery replaces the queue item (stable id) and this insert is a
		// no-op for it.
		void this.sql`INSERT OR IGNORE INTO seen (update_id) VALUES (${updateId})`;
		return true;
	}

	private async sendDailySummary(chatId: number, updateId: number): Promise<void> {
		void this.sql`INSERT OR IGNORE INTO seen (update_id) VALUES (${updateId})`;
		const api = adminApi(this.env);
		if (api === undefined) {
			return;
		}
		const ingress = await getAgentByName(this.env.Ingress, "default");
		const summary = await ingress.buildDailySummary();
		await api.sendMessage(chatId, summary, {
			link_preview_options: { is_disabled: true },
			reply_markup: { inline_keyboard: SUMMARY_INLINE_BUTTONS },
		});
	}

	// The turn itself is durable-queue work: the webhook returns once the
	// update is admitted, deduped and staged, so Telegram never retries a slow
	// model run.
	private async enqueueTurn(payload: QueuedTurn): Promise<void> {
		// Stable id: a racing duplicate webhook pushes onto the same item
		// instead of queuing the turn twice.
		await this.queue("runQueuedTurn", payload, { id: `upd_${payload.updateId}` });
	}

	// Queue retries rerun this after a crash; admin_turns makes the model turn
	// at-most-once so stock mutations and Telegram sends can't repeat.
	async runQueuedTurn(payload: QueuedTurn): Promise<void> {
		const existing = this.sql<{ status: string }>`
			SELECT status FROM admin_turns WHERE update_id = ${payload.updateId}`[0];
		if (existing !== undefined) {
			const api = adminApi(this.env);
			if (api !== undefined) {
				await api.sendMessage(payload.chatId, "Өмнөх хүсэлт тасарсан, дахин илгээнэ үү.");
			}
			return;
		}
		void this.sql`
			INSERT INTO admin_turns (update_id, status, at)
			VALUES (${payload.updateId}, 'started', ${Date.now()})`;
		try {
			await runWithTyping(
				this.env,
				payload.chatId,
				() =>
					this.runTurn({
						imageKeys: payload.imageKeys,
						text: payload.text,
						updateId: payload.updateId,
					}),
				payload.typingAction,
			);
		} catch (error) {
			console.log(
				JSON.stringify({
					conversation: this.name,
					error: errorFields(error),
					event: "admin_turn",
					outcome: "error",
					turn_id: `tg_${payload.updateId}`,
				}),
			);
			throw error;
		}
		void this.sql`
			UPDATE admin_turns SET status = 'done' WHERE update_id = ${payload.updateId}`;
	}

	// Undefined means the photo could not be fetched/staged at all — nothing to
	// dispatch. An empty array means the photo was skipped but text may still
	// carry the turn.
	private async stagePhoto(message: TelegramMessage): Promise<Array<string> | undefined> {
		const api = adminApi(this.env);
		if (api === undefined) {
			return undefined;
		}
		const staged = await stageTelegramPhoto({
			api,
			env: this.env,
			message,
			sessionId: this.name,
		});
		if (staged.status === "unavailable") {
			return undefined;
		}
		return staged.status === "staged" ? [staged.key] : [];
	}

	adminTranscript(): AdminTranscript {
		const rows = this.sql<{
			content: string;
			created_at: number;
			id: string;
			role: string;
			turn_id: string;
		}>`
			SELECT id, turn_id, role, content, created_at FROM messages ORDER BY created_at ASC`;
		return {
			chat: this.name,
			messages: rows.map((row) => ({
				content: this.parseMessage(row.content),
				created_at: row.created_at,
				id: row.id,
				role: row.role,
				turn_id: row.turn_id,
			})),
			turns: this.sql<{ at: number; status: string; update_id: number }>`
				SELECT update_id, status, at FROM admin_turns ORDER BY at ASC`,
		};
	}

	// Whole-turn history: last N turns, tool calls paired with results.
	private historyByTurns(count: number): Array<ModelMessage> {
		const rows = this.sql<MessageRow>`
			SELECT role, content FROM messages
			WHERE turn_id IN (
				SELECT turn_id FROM messages
				GROUP BY turn_id ORDER BY MAX(created_at) DESC LIMIT ${count}
			)
			ORDER BY created_at ASC`;
		return rows.map((row) => this.parseMessage(row.content));
	}

	private parseMessage(content: string): ModelMessage {
		// SAFETY: `content` is written only by saveMessages below, which stores
		// JSON.stringify(ModelMessage).
		return JSON.parse(content) as ModelMessage;
	}

	private saveMessages(
		turnId: string,
		messages: Array<ModelMessage>,
		startAt: number,
		idOffset: number,
	): void {
		messages.forEach((message, i) => {
			void this.sql`
				INSERT OR REPLACE INTO messages (id, turn_id, role, content, created_at)
				VALUES (${`${turnId}:${idOffset + i}`}, ${turnId}, ${message.role}, ${JSON.stringify(message)}, ${startAt + i})`;
		});
	}

	private seenBefore(updateId: number): boolean {
		return (
			this.sql<{ update_id: number }>`SELECT update_id FROM seen WHERE update_id = ${updateId}`
				.length > 0
		);
	}

	private claimOnce(key: string): boolean {
		const exists =
			this.sql<{ key: string }>`SELECT \`key\` FROM claims WHERE \`key\` = ${key}`.length > 0;
		if (exists) {
			return false;
		}
		void this.sql`INSERT INTO claims (\`key\`, at) VALUES (${key}, ${Date.now()})`;
		return true;
	}

	private releaseClaim(key: string): void {
		void this.sql`DELETE FROM claims WHERE \`key\` = ${key}`;
	}

	private chatId(): number {
		// SAFETY: the DO name is minted only as `telegram:<chatId>` by the
		// webhook handler in index.ts.
		return Number(this.name.slice("telegram:".length));
	}

	async resolveAddressZone(input: {
		address: string;
		customerPhone?: number | string | null;
	}): Promise<ZoneResolution> {
		const botToken = this.env.ADMIN_BOT_TOKEN?.trim();
		const storeApiUrl = (this.env.STORE_API_URL ?? "http://localhost:3000").replace(/\/+$/, "");
		if (botToken === undefined || botToken === "") {
			throw new Error("ADMIN_BOT_TOKEN missing");
		}
		const botClient = makeBotClient(botToken, `${storeApiUrl}/trpc/bot`);
		const [rawZones, history] = await Promise.all([
			botClient.order.getDeliveryAddressZones.query(),
			fetchRecentShippedOrderHistory(botClient),
		]);
		return resolveDeliveryZone(
			{
				address: input.address,
				customerPhone: input.customerPhone,
				history,
				knowledge: buildZoneKnowledgeFromHistory(history, input.address),
				zones: normalizeDeliveryZones(rawZones),
			},
			this.buildZoneResolverDeps(),
		);
	}

	async resolveAddressZonesBatch(
		items: Array<{
			address: string;
			customerPhone?: number | string | null;
			orderId: number;
		}>,
	): Promise<{ results: Array<{ orderId: number; resolution: ZoneResolution }> }> {
		const botToken = this.env.ADMIN_BOT_TOKEN?.trim();
		const storeApiUrl = (this.env.STORE_API_URL ?? "http://localhost:3000").replace(/\/+$/, "");
		if (botToken === undefined || botToken === "") {
			throw new Error("ADMIN_BOT_TOKEN missing");
		}
		const botClient = makeBotClient(botToken, `${storeApiUrl}/trpc/bot`);
		const [rawZones, history] = await Promise.all([
			botClient.order.getDeliveryAddressZones.query(),
			fetchRecentShippedOrderHistory(botClient),
		]);
		const zones = normalizeDeliveryZones(rawZones);
		const deps = this.buildZoneResolverDeps();
		const results: Array<{ orderId: number; resolution: ZoneResolution }> = [];
		const CONCURRENCY = 5;
		for (let i = 0; i < items.length; i += CONCURRENCY) {
			const chunk = items.slice(i, i + CONCURRENCY);
			const settled = await Promise.all(
				chunk.map(async (item) => ({
					orderId: item.orderId,
					resolution: await resolveDeliveryZone(
						{
							address: item.address,
							customerPhone: item.customerPhone,
							history,
							knowledge: buildZoneKnowledgeFromHistory(history, item.address),
							zones,
						},
						deps,
					),
				})),
			);
			results.push(...settled);
		}
		return { results };
	}

	private buildZoneResolverDeps(): ResolveZoneDeps {
		const env = this.env;
		return {
			getCachedPin: (queryKey) => {
				const rows = this.sql<{ hit_json: string | null }>`
					SELECT hit_json FROM place_pin_cache WHERE query = ${queryKey}
				`;
				const row = rows[0];
				if (row === undefined) {
					return undefined;
				}
				if (row.hit_json === null) {
					return null;
				}
				try {
					const parsed = v.safeParse(placePinCacheSchema, JSON.parse(row.hit_json));
					return parsed.success ? parsed.output : undefined;
				} catch {
					return undefined;
				}
			},
			googleMapsApiKey: env.GOOGLE_MAP_API,
			logResolution: (entry) => {
				void this.sql`
					INSERT INTO zone_resolution_logs (
						address, lane, mode, zone_id, confidence, fence_status, pin_name, reason, at
					) VALUES (
						${entry.address},
						${entry.lane},
						${entry.mode},
						${entry.zoneId},
						${entry.confidence},
						${entry.fenceStatus},
						${entry.pinName},
						${entry.reason},
						${Date.now()}
					)
				`;
			},
			model: createModel(env, adminModel),
			setCachedPin: (queryKey, pin) => {
				const hitJson = pin === null ? null : JSON.stringify(pin);
				void this.sql`
					INSERT OR REPLACE INTO place_pin_cache (query, hit_json, at)
					VALUES (${queryKey}, ${hitJson}, ${Date.now()})
				`;
			},
		};
	}

	private buildTools(posted: { did: boolean }, chatId: number): ToolSet {
		const env = this.env;
		const storeApiUrl = env.STORE_API_URL ?? "http://localhost:3000";
		const tools: ToolSet = {
			...buildMessengerAdminTools(env),
			load_skill: loadSkillTool(),
			post_telegram_message: postTelegramMessageTool(env, chatId, posted),
		};
		if (env.LOADER !== undefined && env.ADMIN_BOT_TOKEN !== undefined) {
			tools.query = buildAdminQueryTool({
				botToken: env.ADMIN_BOT_TOKEN,
				loader: env.LOADER,
				storeApiUrl,
				zoneResolverDeps: this.buildZoneResolverDeps(),
			});
		}
		if (env.ADMIN_BOT_TOKEN !== undefined) {
			tools.post_telegram_product_photo = postTelegramProductPhotoTool(env, chatId, posted);
		}
		const bucket = env.MESSENGER_INBOUND_BUCKET;
		if (bucket !== undefined && env.AI !== undefined) {
			const deps = {
				loadImage: (key: string) => loadInboundImage(bucket, key),
				runVision: buildVision(env.AI, 4096),
			};
			tools.extract_order_from_chat_image_keys = buildChatOrderImageExtractTool(deps);
			if (env.ADMIN_BOT_TOKEN !== undefined) {
				const botToken = env.ADMIN_BOT_TOKEN;
				tools.extract_purchase_from_image_keys = buildPurchaseImageExtractTool({
					...deps,
					matchExtracted: async (input) =>
						serializeCodemodeJson(
							await createAdminBotClient(
								storeApiUrl,
								botToken,
							).aiPurchase.matchExtractedInvoice.mutate(input),
						),
				});
			}
		}
		return tools;
	}

	private async runTurn(input: {
		imageKeys?: Array<string>;
		text: string;
		updateId: number;
	}): Promise<void> {
		const start = Date.now();
		const chatId = this.chatId();
		const turnId = `tg_${input.updateId}`;

		const userText =
			input.imageKeys !== undefined && input.imageKeys.length > 0
				? `${input.text}\n\nimageKeys: ${JSON.stringify(input.imageKeys)}`
				: input.text;
		const userMessage: ModelMessage = {
			content: [{ text: userText, type: "text" }],
			role: "user",
		};

		const posted = { did: false };
		const result = await generateText({
			instructions: `${adminAssistantInstructions}\n\n## Available skills\n${skillsIndex()}`,
			messages: [...this.historyByTurns(HISTORY_TURNS), userMessage],
			model: createModel(this.env, adminModel),
			providerOptions: { openai: { reasoningEffort: "medium" } },
			stopWhen: isStepCount(20),
			tools: this.buildTools(posted, chatId),
		});

		const created = Date.now();
		this.saveMessages(turnId, [userMessage], created, 0);
		this.saveMessages(turnId, result.responseMessages, created + 1, 1);

		// Parity guard: a turn that ended in assistant text but never called
		// post_telegram_message would otherwise be silently dropped.
		if (!posted.did && result.text.length > 0) {
			const api = adminApi(this.env);
			if (api !== undefined) {
				await api.sendMessage(chatId, result.text);
			}
		}

		console.log(
			JSON.stringify({
				conversation: this.name,
				event: "admin_turn",
				model: adminModel,
				posted: posted.did,
				steps: result.steps.length,
				tool_calls: result.steps.flatMap((s) =>
					s.toolCalls.map((c) => ({ input: c.input, name: c.toolName })),
				),
				tools: result.steps.flatMap((s) => s.toolCalls.map((c) => c.toolName)),
				total_ms: Date.now() - start,
				turn_id: turnId,
			}),
		);
	}
}

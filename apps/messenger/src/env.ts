import type { Admin } from "./admin/admin";
import type { OrderBridge } from "./bridge/shadow";
import type { Conversation } from "./conversation";
import type { Ingress } from "./ingress";

export interface Env extends Cloudflare.Env {
	Admin: DurableObjectNamespace<Admin>;
	ADMIN_BOT_TOKEN?: string;
	ADMIN_TOKEN?: string;
	AI?: Ai;
	AMERIK_API?: Fetcher;
	AMERIK_API_URL?: string;
	AMERIK_SERVICE_TOKEN?: string;
	BACKEND_MODE?: "legacy" | "v2";
	BRIDGE_ACCOUNT_ID?: string;
	BRIDGE_MODE?: string;
	BRIDGE_MODEL?: string;
	Conversation: DurableObjectNamespace<Conversation>;
	COURIER_TOKEN?: string;
	CUTOVER_AT?: string;
	GOOGLE_MAP_API?: string;
	IGNORED_PARTICIPANT_IDS?: string;
	IGNORED_PARTICIPANT_NAMES?: string;
	INBOX_RECOVER_SECONDS?: string;
	Ingress: DurableObjectNamespace<Ingress>;
	KHAN_SMS_SECRET?: string;
	LLM?: Fetcher;
	LOADER?: WorkerLoader;
	MESSENGER_INBOUND_BUCKET?: R2Bucket;
	META_PAGE_ACCOUNT_ID?: string;
	META_PAGE_DATASET_ID?: string;
	META_PAGE_ID?: string;
	META_PURCHASES_SINCE?: string;
	MODEL?: string;
	OPENAI_API_KEY: string;
	OPENAI_BASE_URL?: string;
	OrderBridge: DurableObjectNamespace<OrderBridge>;
	PAYMENT_WATCH: Workflow;
	PAYMENT_WATCH_SECONDS?: string;
	PAYMENT_WATCH_SLOW_SECONDS?: string;
	PHOTO_HOSTS?: string;
	PICKUP_ADDRESS?: string;
	STORE_API_URL: string;
	STORE_PUBLIC_URL?: string;
	TELEGRAM_ADMIN_BOT_TOKEN?: string;
	TELEGRAM_ADMIN_CHAT_ID?: string;
	TELEGRAM_API_BASE?: string;
	TELEGRAM_WEBHOOK_SECRET?: string;
	ZERNIO_ACCOUNT_IDS?: string;
	ZERNIO_API_KEY: string;
	ZERNIO_BASE_URL?: string;
	ZERNIO_CONVERSIONS_API_KEY?: string;
	ZERNIO_PROFILE_ID?: string;
	ZERNIO_WEBHOOK_SECRET: string;
}

export const accountIds = (env: Env): Array<string> =>
	(env.ZERNIO_ACCOUNT_IDS ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id.length > 0);

export const zernioBaseUrl = (env: Env): string =>
	(env.ZERNIO_BASE_URL ?? "https://zernio.com/api").replace(/\/+$/, "");

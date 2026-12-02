import path from "node:path";
import type { Rpc } from "@cloudflare/workers-types";
import alchemy from "alchemy";
import {
	Ai,
	DurableObjectNamespace,
	EmailSender,
	Hyperdrive,
	Images,
	KVNamespace,
	R2Bucket,
	RateLimit,
	Worker,
	WorkerRef,
} from "alchemy/cloudflare";
import { CloudflareStateStore } from "alchemy/state";
import { createServerAlchemyEnv } from "../../env";
import type { TransferReconciliationState } from "../../packages/api/src/lib/payments/transfer-reconciliation-status";

// Exported (not private) so the `server` Worker export can name the type of
// its STOREFRONT WorkerRef binding; a private interface here trips declaration
// emit in check-types.
export interface StorefrontCacheRpc extends Rpc.WorkerEntrypointBranded {
	purgeCache(tags: Array<string>): Promise<void>;
}

// Exported for the same declaration-emit reason as StorefrontCacheRpc. Naming the RPC surface
// here types `env.KHAAN_TRANSFER_RECONCILER.getByName()` without deep instantiation.
export interface TransferReconciliationRpc extends Rpc.DurableObjectBranded {
	collectMatchingKhaanFingerprints(paymentNumber: string): Promise<Array<string> | null>;
	getStatus(): Promise<TransferReconciliationState | null>;
	start(input: { paymentNumber: string }): Promise<TransferReconciliationState | null>;
}

const app = await alchemy("server", {
	stateStore: process.env.CI ? (scope) => new CloudflareStateStore(scope) : undefined,
});
const stage = app.stage;

const env = createServerAlchemyEnv(process.env);
const fromEmail = env.RESTOCK_FROM_EMAIL.match(/<([^>]+)>/)?.[1] ?? env.RESTOCK_FROM_EMAIL;
const email = EmailSender({ allowedSenderAddresses: [fromEmail] });

const kv = await KVNamespace("kv", {
	adopt: true,
	title: `vit-kv-${app.stage}`,
});

const r2 = await R2Bucket("r2", {
	adopt: true,
	dev: {
		remote: true,
	},
	name: "vit-store-bucket-prod",
});

const rateLimit = RateLimit({
	namespace_id: 1001,
	simple: {
		limit: 1000,
		period: 60,
	},
});

const images = Images({
	dev: {
		remote: true,
	},
});

const transferReconciliation = DurableObjectNamespace<TransferReconciliationRpc>(
	"transfer-reconciliation",
	{
		className: "TransferReconciliationObject",
		sqlite: true,
	},
);

// The PS_5 database has 25 connections and every Hyperdrive on it counts against them:
// prod 12, amerik-vitamin 5, about 3 for PlanetScale's own processes, the rest for agent_ro.
// Alchemy's Hyperdrive props lack origin_connection_limit but it sends every prop in its PUT,
// so the spread keeps a later props change from resetting the cap.
const connectionLimit = { origin_connection_limit: stage === "prod" ? 12 : 5 };

const hyperdriveDB = await Hyperdrive("pscale-db", {
	...connectionLimit,
	adopt: true,
	// Cached SELECTs went stale for up to 75 s, so the pay page kept polling a paid order as pending.
	caching: { disabled: true },
	origin: {
		database: env.PLANETSCALE_DATABASE,
		host: env.PLANETSCALE_HOST,
		password: env.PLANETSCALE_PASSWORD,
		port: 5432,
		user: env.PLANETSCALE_USER,
	},
});

const directDbUrl =
	stage === "dev"
		? `postgresql://${env.PLANETSCALE_USER}:${env.PLANETSCALE_PASSWORD}@${env.PLANETSCALE_HOST}:5432/${env.PLANETSCALE_DATABASE}?sslmode=require`
		: "";

// SMS links point here. payment-sms.ts requires an https origin, so dev has none.
const storePublicUrl =
	stage === "prod"
		? "https://amerikvitamin.mn"
		: stage === "staging"
			? "https://staging.amerikvitamin.mn"
			: undefined;

export const server = await Worker("api", {
	cache: { enabled: true },
	compatibility: "node",
	compatibilityDate: "2026-07-07",
	entrypoint: path.join(import.meta.dirname, "src", "index.ts"),
	// Durable restock batches/retries run independently of request lifetimes.
	adopt: true,
	bindings: {
		AI: Ai<Pick<AiModels, "@cf/moonshotai/kimi-k2.6">>(),
		DB: hyperdriveDB,
		KHAAN_TRANSFER_RECONCILER: transferReconciliation,
		RATE_LIMITER: rateLimit,
		STOREFRONT: WorkerRef<StorefrontCacheRpc>({
			service: `storev2-front-${stage}`,
		}),
		...(directDbUrl ? { DIRECT_DB_URL: directDbUrl } : {}),
		...(storePublicUrl ? { STORE_PUBLIC_URL: storePublicUrl } : {}),
		CORS_ORIGIN: env.CORS_ORIGIN,
		DASH_URL: env.DASH_URL,
		DOMAIN: env.DOMAIN,
		EMAIL: email,
		FIRECRAWL_API_KEY: env.FIRECRAWL_API_KEY,
		GOOGLE_CALLBACK_URL: env.GOOGLE_CALLBACK_URL,
		GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
		GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
		images,
		KHAAN_DEVICE_ID: env.KHAAN_DEVICE_ID,
		KHAAN_PASSWORD: env.KHAAN_PASSWORD,
		KHAAN_USERNAME: env.KHAAN_USERNAME,
		MESSENGER_ACCESS_TOKEN: env.MESSENGER_ACCESS_TOKEN,
		MESSENGER_VERIFY_TOKEN: env.MESSENGER_VERIFY_TOKEN,
		OPENCODE_GO_API_KEY: env.OPENCODE_GO_API_KEY,
		QPAY_CALLBACK_URL: env.QPAY_CALLBACK_URL ?? env.GOOGLE_CALLBACK_URL,
		QPAY_PASSWORD: env.QPAY_PASSWORD,
		QPAY_URL: env.QPAY_URL,
		QPAY_USERNAME: env.QPAY_USERNAME,
		r2Bucket: r2,
		RESTOCK_FROM_EMAIL: env.RESTOCK_FROM_EMAIL,
		UPSTASH_REDIS_REST_TOKEN: env.UPSTASH_REDIS_REST_TOKEN,
		UPSTASH_REDIS_REST_URL: env.UPSTASH_REDIS_REST_URL,
		UPSTASH_SEARCH_TOKEN: env.UPSTASH_SEARCH_TOKEN,
		UPSTASH_SEARCH_URL: env.UPSTASH_SEARCH_URL,
		vitStoreKV: kv,
		WESEND_API_KEY: alchemy.secret(env.WESEND_API_KEY),
		...(env.KHAAN_USER_AGENT ? { KHAAN_USER_AGENT: env.KHAAN_USER_AGENT } : {}),
		DELIVERY_API_URL: env.DELIVERY_API_URL,
		DELIVERY_PASSWORD: env.DELIVERY_PASSWORD,
		DELIVERY_SENDERID: env.DELIVERY_SENDERID,
		DELIVERY_USERNAME: env.DELIVERY_USERNAME,
		KHAAN_ACCOUNT_NAME: env.KHAAN_ACCOUNT_NAME,
		KHAAN_ACCOUNT_NUMBER: env.KHAAN_ACCOUNT_NUMBER,
		KHAAN_BRANCH_CODE: env.KHAAN_BRANCH_CODE,
		POSTHOG_HOST: env.POSTHOG_HOST,
		POSTHOG_PERSONAL_API_KEY: env.POSTHOG_API_KEY,
		POSTHOG_PROJECT_API_KEY: env.POSTHOG_PROJECT_API_KEY,
		POSTHOG_PROJECT_ID: env.POSTHOG_PROJECT_ID,
		...(env.ADMIN_BOT_TOKEN ? { ADMIN_BOT_TOKEN: env.ADMIN_BOT_TOKEN } : {}),
		...(env.TELEGRAM_ADMIN_BOT_TOKEN && env.TELEGRAM_ADMIN_CHAT_ID
			? {
					TELEGRAM_ADMIN_BOT_TOKEN: env.TELEGRAM_ADMIN_BOT_TOKEN,
					TELEGRAM_ADMIN_CHAT_ID: env.TELEGRAM_ADMIN_CHAT_ID,
				}
			: {}),
		...(env.TU_WEBHOOK_TOKEN ? { TU_WEBHOOK_TOKEN: alchemy.secret(env.TU_WEBHOOK_TOKEN) } : {}),
		...(env.TU_WEBHOOK_SECRET ? { TU_WEBHOOK_SECRET: alchemy.secret(env.TU_WEBHOOK_SECRET) } : {}),
		IMAGE_UPLOAD_TOKEN: alchemy.secret(env.IMAGE_UPLOAD_TOKEN),
	},

	crons: ["*/5 * * * *", "0 2 * * *"],
	dev: {
		port: 3006,
	},

	domains:
		stage === "prod"
			? ["api.amerikvitamin.mn"]
			: stage === "staging"
				? ["api-staging.amerikvitamin.mn"]
				: undefined,
	observability: {
		enabled: true,
		logs: {
			destinations: ["axiom-logs"],
			enabled: true,
			persist: true,
		},
	},
	placement: {
		region: "aws:ap-southeast-1",
	},
});

await app.finalize();

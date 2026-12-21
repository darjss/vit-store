import type { Env } from "../env";
import { AmerikV2Backend } from "./amerik-v2";
import { LegacyTrpcBackend } from "./legacy";
import { resolveBackendMode, type BackendActor, type StoreBackend } from "./types";

export { AmerikV2Backend } from "./amerik-v2";
export {
	AmerikRpcError,
	createEffectRpcTransport,
	type EffectRpcTransport,
	type RpcJsonValue,
	type RpcPayload,
} from "./effect-rpc";
export { LegacyTrpcBackend } from "./legacy";
export {
	BotSafetyError,
	resolveBackendMode,
	type BackendActor,
	type BackendCallOptions,
	type BackendCustomer,
	type BackendHeaderPatch,
	type BackendListOrdersInput,
	type BackendMode,
	type BackendOrderLineInput,
	type BackendPaymentLink,
	type BackendPaymentRef,
	type BackendPaymentStatus,
	type BackendPlaceOrderInput,
	type BackendPlaceOrderResult,
	type BackendProductDetail,
	type BackendProductHit,
	type BackendProductSummary,
	type BackendStockStatus,
	type BackendStoreConfig,
	type StoreBackend,
} from "./types";

export const createStoreBackend = (
	env: Env,
	actor: BackendActor = "messenger-bot",
): StoreBackend =>
	resolveBackendMode(env) === "v2"
		? new AmerikV2Backend(env, actor)
		: new LegacyTrpcBackend(env, actor);

const backendCache = new WeakMap<Env, Map<BackendActor, StoreBackend>>();

export const getStoreBackend = (env: Env, actor: BackendActor = "messenger-bot"): StoreBackend => {
	let byActor = backendCache.get(env);
	if (byActor === undefined) {
		byActor = new Map<BackendActor, StoreBackend>();
		backendCache.set(env, byActor);
	}
	let backend = byActor.get(actor);
	const expectedMode = resolveBackendMode(env);
	if (backend === undefined || backend.mode !== expectedMode) {
		backend = createStoreBackend(env, actor);
		byActor.set(actor, backend);
	}
	return backend;
};

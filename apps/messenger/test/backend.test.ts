import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import {
	AmerikV2Backend,
	BotSafetyError,
	createEffectRpcTransport,
	getStoreBackend,
	LegacyTrpcBackend,
	resolveBackendMode,
	type RpcJsonValue,
} from "../src/backend";
import type { Env } from "../src/env";

const capturedBodySchema = v.object({
	_tag: v.string(),
	headers: v.array(v.tuple([v.string(), v.string()])),
	id: v.string(),
	payload: v.any(),
	tag: v.string(),
});

type CapturedCall = {
	body: v.InferOutput<typeof capturedBodySchema>;
	headers: Headers;
	url: string;
};

const requestUrlOf = (input: RequestInfo | URL): string => {
	if (input instanceof URL) {
		return input.toString();
	}
	if (input instanceof Request) {
		return input.url;
	}
	return input;
};

const makeMockFetcher = (handler: (call: CapturedCall) => Response | Promise<Response>) => {
	const calls: Array<CapturedCall> = [];
	const fetcher = {
		fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = requestUrlOf(input);
			const headers = new Headers(init?.headers);
			const rawBody = init?.body;
			const parsedBody = v.parse(capturedBodySchema, JSON.parse(rawBody ? String(rawBody) : "{}"));
			const call: CapturedCall = { body: parsedBody, headers, url };
			calls.push(call);
			return handler(call);
		},
	};
	return { calls, fetcher };
};

const asFetcherBinding = (mock: { fetch: Fetcher["fetch"] }): Fetcher => {
	const base = mock.fetch;
	const stub = {
		connect: () => {
			throw new Error("not implemented");
		},
		fetch: base,
		get: () => {
			throw new Error("not implemented");
		},
		put: () => {
			throw new Error("not implemented");
		},
	};
	// SAFETY: test double satisfies the Fetcher interface methods used by EffectRpcTransport.
	return stub as Fetcher;
};

const makeEnv = (overrides: Partial<Env> = {}): Env => {
	const base: Partial<Env> = {
		ADMIN_BOT_TOKEN: "legacy-bot-token",
		AMERIK_SERVICE_TOKEN: "v2-service-token",
		OPENAI_API_KEY: "test-key",
		STORE_API_URL: "https://api.amerikvitamin.mn",
		STORE_PUBLIC_URL: "https://amerikvitamin.mn",
		ZERNIO_API_KEY: "zernio-key",
		ZERNIO_WEBHOOK_SECRET: "zernio-secret",
		...overrides,
	};
	// SAFETY: test helper populates all Env fields exercised by StoreBackend.
	return base as Env;
};

const rpcSuccess = (
	value: RpcJsonValue,
	asArray = false,
	requestId: number | string = "1",
): Response => {
	const envelope = {
		_tag: "Exit",
		exit: { _tag: "Success", value },
		requestId,
	};
	return Response.json(asArray ? [envelope] : envelope);
};

const rpcFailure = (error: RpcJsonValue, requestId: number | string = "1"): Response =>
	Response.json({
		_tag: "Exit",
		exit: {
			_tag: "Failure",
			cause: [{ _tag: "Fail", error }],
		},
		requestId,
	});

describe("StoreBackend mode selection & instant rollback", () => {
	test("defaults to legacy mode when BACKEND_MODE is unset", () => {
		const env = makeEnv();
		expect(resolveBackendMode(env)).toBe("legacy");
		expect(getStoreBackend(env)).toBeInstanceOf(LegacyTrpcBackend);
	});

	test("switches cleanly between legacy and v2 without changing env object identity", () => {
		const env = makeEnv({ BACKEND_MODE: "legacy" });
		const legacy = getStoreBackend(env, "messenger-bot");
		expect(legacy).toBeInstanceOf(LegacyTrpcBackend);
		expect(legacy.mode).toBe("legacy");

		env.BACKEND_MODE = "v2";
		const v2 = getStoreBackend(env, "messenger-bot");
		expect(v2).toBeInstanceOf(AmerikV2Backend);
		expect(v2.mode).toBe("v2");

		// Instant rollback to legacy
		env.BACKEND_MODE = "legacy";
		const rolledBack = getStoreBackend(env, "messenger-bot");
		expect(rolledBack).toBeInstanceOf(LegacyTrpcBackend);
		expect(rolledBack.mode).toBe("legacy");
	});

	test("caches separate backend instances per actor", () => {
		const env = makeEnv({ BACKEND_MODE: "v2" });
		const bot = getStoreBackend(env, "messenger-bot");
		const admin = getStoreBackend(env, "telegram-admin");
		expect(bot).not.toBe(admin);
		expect(bot.actor).toBe("messenger-bot");
		expect(admin.actor).toBe("telegram-admin");
	});
});

describe("EffectRpcTransport", () => {
	test("uses AMERIK_API Service Binding and sends x-service-token + x-actor headers", async () => {
		const { calls, fetcher } = makeMockFetcher((call) =>
			rpcSuccess({ deliveryFee: 7000 }, true, call.body.id),
		);
		const env = makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" });
		const transport = createEffectRpcTransport(env, "messenger-bot");
		const result = await transport.call<{ deliveryFee: number }>("storeConfig");

		expect(result.deliveryFee).toBe(7000);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.url).toBe("http://api/rpc");
		expect(call.body._tag).toBe("Request");
		expect(call.body.tag).toBe("storeConfig");
		expect(call.headers.get("x-service-token")).toBe("v2-service-token");
		expect(call.headers.get("x-actor")).toBe("messenger-bot");
		expect(call.body.headers).toContainEqual(["x-service-token", "v2-service-token"]);
		expect(call.body.headers).toContainEqual(["x-actor", "messenger-bot"]);
	});

	test("falls back to ADMIN_BOT_TOKEN when AMERIK_SERVICE_TOKEN is unset", async () => {
		const { calls, fetcher } = makeMockFetcher((call) =>
			rpcSuccess({ ok: true }, false, call.body.id),
		);
		const env = makeEnv({
			AMERIK_API: asFetcherBinding(fetcher),
			AMERIK_SERVICE_TOKEN: undefined,
			BACKEND_MODE: "v2",
		});
		const transport = createEffectRpcTransport(env, "telegram-admin");
		await transport.call("listOrders");

		expect(calls[0]!.headers.get("x-service-token")).toBe("legacy-bot-token");
		expect(calls[0]!.headers.get("x-actor")).toBe("telegram-admin");
	});

	test("decodes tagged Effect RPC failures and non-2xx HTTP errors", async () => {
		const { fetcher } = makeMockFetcher((call) => {
			if (call.body.tag === "findCustomer") {
				return rpcFailure({ _tag: "CustomerNotFound", phone: "99112233" }, call.body.id);
			}
			return new Response("bad gateway", { status: 502 });
		});
		const env = makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" });
		const transport = createEffectRpcTransport(env, "messenger-bot");

		await expect(transport.call("findCustomer", { phone: "99112233" })).rejects.toMatchObject({
			name: "AmerikRpcError",
			rpcTag: "findCustomer",
			tag: "CustomerNotFound",
		});

		await expect(transport.call("storeConfig")).rejects.toMatchObject({
			name: "AmerikRpcError",
			rpcTag: "storeConfig",
			status: 502,
			tag: "HttpError",
		});
	});
});

describe("AmerikV2Backend contract mapping & safety invariants", () => {
	test("places COD messenger_bot order with storeConfig.deliveryFee and creates /pay/:code link", async () => {
		const { calls, fetcher } = makeMockFetcher((call) => {
			switch (call.body.tag) {
				case "storeConfig":
					return rpcSuccess(
						{
							deliveryFee: 7000,
							khanAccount: "5011147435",
							khanAccountFull: "MN12 0005 00 5011147435",
							khanAccountName: "Batdelger",
						},
						false,
						call.body.id,
					);
				case "placeOrder":
					return rpcSuccess({ number: "AV-1042", orderId: 42, total: 92_000 }, false, call.body.id);
				case "createPaymentLink":
					return rpcSuccess(
						{ code: "pay_signed_abc", expiresAt: "2026-12-24T12:00:00Z", id: 9 },
						false,
						call.body.id,
					);
				default:
					return rpcFailure({ _tag: "Unexpected", tag: call.body.tag }, call.body.id);
			}
		});
		const backend = new AmerikV2Backend(
			makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" }),
		);
		const result = await backend.placeOrder({
			address: "ХУД 15-р хороо, Ривер гарден 301",
			lines: [{ productId: 7, quantity: 1 }],
			phone: "99112233",
		});

		expect(result).toEqual({
			checkoutToken: "pay_signed_abc",
			deliveryFee: 7000,
			orderId: 42,
			orderNumber: "AV-1042",
			paymentCode: "pay_signed_abc",
			paymentLinkUrl: "https://amerikvitamin.mn/pay/pay_signed_abc",
			paymentNumber: "pay_signed_abc",
			total: 92_000,
		});
		expect(calls.map((c) => c.body.tag)).toEqual([
			"storeConfig",
			"placeOrder",
			"createPaymentLink",
		]);
		expect(calls[1]!.body.payload).toMatchObject({
			deliveryFee: 7000,
			fulfillment: "courier",
			lines: [{ productId: 7, quantity: 1 }],
			phone: "99112233",
			source: "messenger_bot",
			terms: "cod",
		});
	});

	test("maps catalog products, stock status, customer lookup, and listOrders", async () => {
		const { fetcher } = makeMockFetcher((call) => {
			switch (call.body.tag) {
				case "searchStoreProducts":
					return rpcSuccess(
						[
							{
								brandName: "NOW Foods",
								categoryName: "Vitamins",
								count: 120,
								dailyUnits: 1,
								description: "Vitamin D3",
								id: 1,
								images: ["https://img.amerikvitamin.mn/d3.jpg"],
								name: "Vitamin D3",
								nameMn: "Витамин D3",
								potency: "5000 IU",
								price: 45_000,
								servings: 120,
								stock: 0,
							},
						],
						false,
						call.body.id,
					);
				case "listStoreCatalog":
					return rpcSuccess(
						{
							products: [
								{
									brandName: "NOW Foods",
									categoryName: "Vitamins",
									count: 120,
									dailyUnits: 1,
									description: "Vitamin D3",
									id: 1,
									images: ["https://img.amerikvitamin.mn/d3.jpg"],
									name: "Vitamin D3",
									nameMn: "Витамин D3",
									potency: "5000 IU",
									price: 45_000,
									servings: 120,
									stock: 2,
								},
							],
							storeConfig: {
								deliveryFee: 7000,
								khanAccount: "5011147435",
								khanAccountFull: null,
								khanAccountName: "Batdelger",
							},
						},
						false,
						call.body.id,
					);
				case "findCustomer":
					return rpcFailure({ _tag: "CustomerNotFound", phone: "88001122" }, call.body.id);
				case "listOrders":
					return rpcSuccess(
						[
							{
								address: "СБД 1-р хороо",
								balance: 52_000,
								createdAt: "2026-12-21T02:00:00Z",
								customerPhone: "99112233",
								fulfillment: "courier",
								id: 10,
								lines: [
									{
										brand: "NOW Foods",
										count: 120,
										image: null,
										name: "Витамин D3",
										productId: 1,
										quantity: 1,
										unitPrice: 45_000,
									},
								],
								notes: null,
								number: "AV-1010",
								paid: 0,
								source: "messenger_bot",
								status: "new",
								terms: "cod",
								total: 52_000,
							},
						],
						false,
						call.body.id,
					);
				default:
					return rpcFailure({ _tag: "Unexpected" }, call.body.id);
			}
		});
		const backend = new AmerikV2Backend(
			makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" }),
		);

		const hits = await backend.searchProducts("vitamin d3");
		expect(hits).toEqual([{ brand: "NOW Foods", id: 1, name: "Витамин D3" }]);

		const summaries = await backend.getProductsByIds([1]);
		expect(summaries[0]).toMatchObject({
			id: 1,
			name: "Витамин D3",
			price: 45_000,
			stock: 2,
			stockStatus: "low_stock",
		});

		expect(await backend.findCustomer("88001122")).toBeNull();

		const orders = await backend.listOrders({ phone: "99112233" });
		expect(orders).toHaveLength(1);
		expect(orders[0]).toMatchObject({
			customerPhone: "99112233",
			orderNumber: "AV-1010",
			paymentProvider: "cod",
			paymentStatus: "pending",
			status: "pending",
			total: 52_000,
		});
	});

	test("enforces Locked Decision #18: bot never marks paid or edits stock directly", async () => {
		const { calls, fetcher } = makeMockFetcher((call) => rpcSuccess({}, false, call.body.id));
		const backend = new AmerikV2Backend(
			makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" }),
		);

		// claimTransferPaid is a no-op in v2 mode (zero RPC calls).
		await backend.claimTransferPaid({ checkoutToken: "tok", paymentNumber: "pay_1" });
		expect(calls).toHaveLength(0);

		expect(() => backend.assertBotCannotMarkPaid()).toThrow(BotSafetyError);
		expect(() => backend.assertBotCannotEditStock()).toThrow(BotSafetyError);
	});

	test("patchOrderHeader preserves lines and deliveryFee via getOrder + editOrder", async () => {
		const { calls, fetcher } = makeMockFetcher((call) => {
			if (call.body.tag === "getOrder") {
				return rpcSuccess(
					{
						address: "Old address",
						balance: 52_000,
						createdAt: "2026-12-21T02:00:00Z",
						customerPhone: "99112233",
						deliveryFee: 7000,
						fulfillment: "courier",
						id: 55,
						lines: [
							{
								brand: "NOW",
								count: 120,
								image: null,
								name: "D3",
								productId: 1,
								quantity: 2,
								unitPrice: 45_000,
							},
						],
						notes: "Call first",
						number: "AV-1055",
						paid: 0,
						source: "messenger_bot",
						status: "new",
						terms: "cod",
						total: 97_000,
					},
					false,
					call.body.id,
				);
			}
			return rpcSuccess({ status: "new", total: 97_000 }, false, call.body.id);
		});
		const backend = new AmerikV2Backend(
			makeEnv({ AMERIK_API: asFetcherBinding(fetcher), BACKEND_MODE: "v2" }),
		);
		await backend.patchOrderHeader({ address: "New address 123", id: 55 });

		expect(calls.map((c) => c.body.tag)).toEqual(["getOrder", "editOrder"]);
		expect(calls[1]!.body.payload).toEqual({
			address: "New address 123",
			deliveryFee: 7000,
			lines: [{ productId: 1, quantity: 2 }],
			notes: "Call first",
			orderId: 55,
		});
	});
});

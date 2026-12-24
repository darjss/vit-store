import { messengerDeliveryFee as defaultDeliveryFee } from "@vit/shared/constants";
import type { Env } from "../env";
import type { DispatchableOrder } from "../ops";
import { AmerikRpcError, createEffectRpcTransport, type EffectRpcTransport } from "./effect-rpc";
import {
	BotSafetyError,
	type BackendActor,
	type BackendCallOptions,
	type BackendCustomer,
	type BackendHeaderPatch,
	type BackendListOrdersInput,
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

// Wire shapes mirroring amerik-vitamin/packages/contracts/src/*.
type V2ListOrdersPayload = {
	number?: string;
	phone?: string;
	today?: boolean;
};

type V2StoreConfig = {
	deliveryFee: number;
	khanAccount: string;
	khanAccountFull: string | null;
	khanAccountName: string | null;
};

type V2StoreProductCard = {
	brandName: string;
	categoryName: string;
	count: number;
	dailyUnits: number | null;
	description: string | null;
	id: number;
	images: Array<string>;
	name: string;
	nameMn: string;
	potency: string | null;
	price: number;
	servings: number | null;
	stock: number | null;
};

type V2StoreCatalog = {
	products: Array<V2StoreProductCard>;
	storeConfig: V2StoreConfig;
};

type V2Customer = {
	address: string | null;
	id: number;
	name: string | null;
	orders: number;
	phone: string | null;
};

type V2OrderLineView = {
	brand: string;
	count: number;
	image: string | null;
	name: string;
	productId: number;
	quantity: number;
	unitPrice: number;
};

type V2OrderSummary = {
	address: string | null;
	balance: number;
	createdAt: string;
	customerPhone: string | null;
	fulfillment: "courier" | "in_store" | "pickup";
	id: number;
	lines: Array<V2OrderLineView>;
	notes: string | null;
	number: string;
	paid: number;
	source: string;
	status: "cancelled" | "delivered" | "new" | "paid" | "ready_to_pack" | "shipped";
	terms: "cod" | "prepay";
	total: number;
};

type V2OrderDetail = V2OrderSummary & {
	deliveryFee: number;
};

type V2PlaceOrderResult = {
	number: string;
	orderId: number;
	total: number;
};

type V2PaymentLinkView = {
	code: string;
	expiresAt: string | null;
	id: number;
};

type V2ResolvedPaymentLink = {
	code: string;
	order: {
		balance: number;
		id: number;
		number: string;
		paid: number;
		status: V2OrderSummary["status"];
		terms: "cod" | "prepay";
		total: number;
	};
};

const stockStatusFromCount = (stock: number | null): BackendStockStatus => {
	if (stock === null) {
		return "in_stock";
	}
	if (stock <= 0) {
		return "out_of_stock";
	}
	if (stock <= 3) {
		return "low_stock";
	}
	return "in_stock";
};

const mapCardToSummary = (card: V2StoreProductCard): BackendProductSummary => ({
	amount: String(card.count),
	brand: card.brandName,
	dailyIntake: card.dailyUnits,
	expirationDate: null,
	id: card.id,
	image: card.images[0] ?? null,
	ingredients: undefined,
	name: card.nameMn || card.name,
	potency: card.potency,
	price: card.price,
	stock: card.stock,
	stockStatus: stockStatusFromCount(card.stock),
});

const mapCardToDetail = (card: V2StoreProductCard): BackendProductDetail => ({
	...mapCardToSummary(card),
	category: card.categoryName || null,
	description: card.description,
	images: card.images.map((url, index) => ({ isPrimary: index === 0, url })),
});

const mapOrderStatusToLegacy = (status: V2OrderSummary["status"]): DispatchableOrder["status"] => {
	switch (status) {
		case "new":
			return "pending";
		case "paid":
		case "ready_to_pack":
			return "created";
		case "shipped":
			return "shipped";
		case "delivered":
			return "delivered";
		case "cancelled":
			return "cancelled";
	}
};

const mapOrderPaymentStatus = (
	order: Pick<V2OrderSummary, "balance" | "paid" | "status">,
): DispatchableOrder["paymentStatus"] => {
	if (order.status === "cancelled") {
		return "failed";
	}
	if (order.balance <= 0 || order.paid >= order.balance + order.paid) {
		return "success";
	}
	return "pending";
};

const mapV2OrderToDispatchable = (order: V2OrderSummary): DispatchableOrder => ({
	address: order.address ?? "",
	createdAt: new Date(order.createdAt),
	customerPhone: order.customerPhone ?? "",
	id: order.id,
	notes: order.notes,
	orderNumber: order.number,
	paymentNumber: undefined,
	paymentProvider: order.terms === "cod" ? "cod" : "transfer",
	paymentStatus: mapOrderPaymentStatus(order),
	products: order.lines.map((line) => ({
		name: line.name,
		price: line.unitPrice,
		productId: line.productId,
		quantity: line.quantity,
	})),
	source: order.source,
	status: mapOrderStatusToLegacy(order.status),
	total: order.total,
});

const storePublicUrl = (env: Env): string =>
	(env.STORE_PUBLIC_URL ?? "https://amerikvitamin.mn").replace(/\/+$/, "");

const PHONE_ONLY_RE = /^[0-9]{3,8}$/u;

export class AmerikV2Backend implements StoreBackend {
	readonly actor: BackendActor;
	readonly mode = "v2" as const;
	private readonly env: Env;
	private readonly rpc: EffectRpcTransport;

	constructor(env: Env, actor: BackendActor = "messenger-bot", rpc?: EffectRpcTransport) {
		this.env = env;
		this.actor = actor;
		this.rpc = rpc ?? createEffectRpcTransport(env, actor);
	}

	async searchProducts(
		query: string,
		limit = 8,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductHit>> {
		const cards = await this.rpc.call<Array<V2StoreProductCard>>(
			"searchStoreProducts",
			{ query },
			opts,
		);
		return cards.slice(0, limit).map((card) => ({
			brand: card.brandName,
			id: card.id,
			name: card.nameMn || card.name,
		}));
	}

	private async loadCatalog(opts?: BackendCallOptions): Promise<V2StoreCatalog> {
		return this.rpc.call<V2StoreCatalog>("listStoreCatalog", {}, opts);
	}

	async getProductsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductSummary>> {
		if (ids.length === 0) {
			return [];
		}
		const wanted = new Set(ids);
		const catalog = await this.loadCatalog(opts);
		return catalog.products.filter((card) => wanted.has(card.id)).map(mapCardToSummary);
	}

	async getProductDetailsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductDetail>> {
		if (ids.length === 0) {
			return [];
		}
		const wanted = new Set(ids);
		const catalog = await this.loadCatalog(opts);
		return catalog.products.filter((card) => wanted.has(card.id)).map(mapCardToDetail);
	}

	async getProductById(
		id: number,
		opts?: BackendCallOptions,
	): Promise<BackendProductDetail | null> {
		const catalog = await this.loadCatalog(opts);
		const match = catalog.products.find((card) => card.id === id);
		return match === undefined ? null : mapCardToDetail(match);
	}

	async findCustomer(phone: string, opts?: BackendCallOptions): Promise<BackendCustomer | null> {
		try {
			const customer = await this.rpc.call<V2Customer>("findCustomer", { phone }, opts);
			return {
				address: customer.address,
				id: customer.id,
				name: customer.name,
				orders: customer.orders,
				phone: customer.phone,
			};
		} catch (error) {
			if (error instanceof AmerikRpcError && error.tag === "CustomerNotFound") {
				return null;
			}
			throw error;
		}
	}

	async getStoreConfig(opts?: BackendCallOptions): Promise<BackendStoreConfig> {
		const cfg = await this.rpc.call<V2StoreConfig>("storeConfig", {}, opts);
		return {
			deliveryFee: cfg.deliveryFee,
			khanAccount: cfg.khanAccount,
			khanAccountFull: cfg.khanAccountFull,
			khanAccountName: cfg.khanAccountName,
		};
	}

	async placeOrder(
		input: BackendPlaceOrderInput,
		opts?: BackendCallOptions,
	): Promise<BackendPlaceOrderResult> {
		const config = input.deliveryFee === undefined ? await this.getStoreConfig(opts) : undefined;
		const deliveryFee = input.deliveryFee ?? config?.deliveryFee ?? defaultDeliveryFee;
		const terms = input.terms ?? "cod";
		const fulfillment = input.fulfillment ?? "courier";
		const source = input.source ?? "messenger_bot";

		const placed = await this.rpc.call<V2PlaceOrderResult>(
			"placeOrder",
			{
				address: input.address,
				deliveryFee,
				fulfillment,
				lines: input.lines.map((line) => ({
					productId: line.productId,
					quantity: line.quantity,
				})),
				name: input.name,
				notes: input.notes,
				phone: input.phone,
				source,
				terms,
			},
			opts,
		);

		const paymentLink = await this.createPaymentLink(placed.orderId, opts);
		return {
			checkoutToken: paymentLink.code,
			deliveryFee,
			orderId: placed.orderId,
			orderNumber: placed.number,
			paymentCode: paymentLink.code,
			paymentLinkUrl: paymentLink.url,
			paymentNumber: paymentLink.code,
			total: placed.total,
		};
	}

	async listOrders(
		input: BackendListOrdersInput,
		opts?: BackendCallOptions,
	): Promise<Array<DispatchableOrder>> {
		const term = input.searchTerm?.trim();
		const phone = input.phone ?? (term && PHONE_ONLY_RE.test(term) ? term : undefined);
		const number = input.number ?? (term && !phone ? term : undefined);
		const payload: V2ListOrdersPayload = {};
		if (number !== undefined) {
			payload.number = number;
		}
		if (phone !== undefined) {
			payload.phone = phone;
		}
		if (input.date === "today") {
			payload.today = true;
		}
		const orders = await this.rpc.call<Array<V2OrderSummary>>("listOrders", payload, opts);
		return orders.map(mapV2OrderToDispatchable);
	}

	async getPaymentStatus(
		ref: BackendPaymentRef,
		opts?: BackendCallOptions,
	): Promise<BackendPaymentStatus> {
		try {
			const resolved = await this.rpc.call<V2ResolvedPaymentLink>(
				"resolvePaymentLink",
				{ code: ref.paymentNumber },
				opts,
			);
			const orderStatus = resolved.order.status;
			const status =
				orderStatus === "cancelled"
					? "cancelled"
					: resolved.order.balance <= 0 || orderStatus === "paid" || orderStatus === "delivered"
						? "success"
						: "pending";
			return { orderStatus, status };
		} catch (error) {
			if (error instanceof AmerikRpcError && error.tag === "PaymentLinkNotFound") {
				return { status: "error" };
			}
			throw error;
		}
	}

	async createPaymentLink(orderId: number, opts?: BackendCallOptions): Promise<BackendPaymentLink> {
		const link = await this.rpc.call<V2PaymentLinkView>("createPaymentLink", { orderId }, opts);
		return {
			code: link.code,
			expiresAt: link.expiresAt,
			id: link.id,
			url: `${storePublicUrl(this.env)}/pay/${link.code}`,
		};
	}

	async claimTransferPaid(): Promise<void> {
		// Locked Decision #18: in v2 mode the bot never marks an order paid or
		// mutates payment state directly. Customer claims trigger a Telegram ping.
	}

	async patchOrderHeader(patch: BackendHeaderPatch, opts?: BackendCallOptions): Promise<void> {
		const existing = await this.rpc.call<V2OrderDetail>("getOrder", { orderId: patch.id }, opts);
		await this.rpc.call(
			"editOrder",
			{
				address: patch.address ?? existing.address ?? undefined,
				deliveryFee: existing.deliveryFee,
				lines: existing.lines.map((line) => ({
					productId: line.productId,
					quantity: line.quantity,
				})),
				notes: patch.notes ?? existing.notes ?? undefined,
				orderId: patch.id,
			},
			opts,
		);
	}

	async cancelOrder(orderId: number, opts?: BackendCallOptions): Promise<void> {
		await this.rpc.call("cancelOrder", { orderId }, opts);
	}

	async markOrderDelivered(orderId: number, opts?: BackendCallOptions): Promise<void> {
		await this.rpc.call("markDelivered", { orderId }, opts);
	}

	async handoffToCourier(orderIds: Array<number>, opts?: BackendCallOptions): Promise<void> {
		if (orderIds.length === 0) {
			return;
		}
		await this.rpc.call("handoffToCourier", { orderIds }, opts);
	}

	async shipOrderToTu(
		input: { addressZoneId?: number; orderId: number },
		opts?: BackendCallOptions,
	): Promise<void> {
		await this.rpc.call("dispatchTuBatch", { orderIds: [input.orderId] }, opts);
	}

	/** Guardrail helper enforcing Locked Decision #18. */
	assertBotCannotMarkPaid(): never {
		throw new BotSafetyError(
			"bot_cannot_mark_paid",
			"Messenger bot is not allowed to mark orders paid directly in v2 mode; escalate to human via Telegram.",
		);
	}

	/** Guardrail helper enforcing Locked Decision #18. */
	assertBotCannotEditStock(): never {
		throw new BotSafetyError(
			"bot_cannot_edit_stock",
			"Messenger bot is not allowed to edit stock directly in v2 mode.",
		);
	}
}

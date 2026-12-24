import { bankTransfer, deliveryFee } from "@vit/shared/constants";
import type { Env } from "../env";
import type { DispatchableOrder } from "../ops";
import { botClient, storeClient, withTimeout } from "../store";
import {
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

const normalizeStockStatus = (value: string): BackendStockStatus =>
	value === "out_of_stock" || value === "low_stock" ? value : "in_stock";

const storePublicUrl = (env: Env): string =>
	(env.STORE_PUBLIC_URL ?? "https://amerikvitamin.mn").replace(/\/+$/, "");

export class LegacyTrpcBackend implements StoreBackend {
	readonly actor: BackendActor;
	readonly mode = "legacy" as const;
	private readonly env: Env;

	constructor(env: Env, actor: BackendActor = "messenger-bot") {
		this.env = env;
		this.actor = actor;
	}

	async searchProducts(
		query: string,
		limit = 8,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductHit>> {
		const hits = await storeClient(this.env).product.searchProductsForAssistant.query(
			{ limit, query },
			{ signal: opts?.signal ?? withTimeout() },
		);
		return hits.map((h) => ({ brand: h.brand, id: h.id, name: h.name }));
	}

	async getProductsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductSummary>> {
		if (ids.length === 0) {
			return [];
		}
		const products = await storeClient(this.env).product.getProductsByIdsForAssistant.query(
			{ ids },
			{ signal: opts?.signal ?? withTimeout() },
		);
		return products.map((p) => ({
			amount: null,
			brand: p.brand,
			dailyIntake: null,
			expirationDate: null,
			id: p.id,
			image: p.image ?? null,
			ingredients: undefined,
			name: p.name,
			potency: null,
			price: p.price,
			stock: null,
			stockStatus: normalizeStockStatus(p.stockStatus),
		}));
	}

	async getProductDetailsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductDetail>> {
		if (ids.length === 0) {
			return [];
		}
		const products = await storeClient(this.env).product.getProductsByIdsForAdvice.query(
			{ ids },
			{ signal: opts?.signal ?? withTimeout() },
		);
		return products.map((p) => ({
			amount: p.amount ?? null,
			brand: p.brand,
			category: p.category ?? null,
			dailyIntake: p.dailyIntake ?? null,
			description: p.description ?? null,
			expirationDate: p.expirationDate ?? null,
			id: p.id,
			image: null,
			images: [],
			ingredients: p.ingredients,
			name: p.name,
			potency: p.potency ?? null,
			price: p.price,
			stock: null,
			stockStatus: normalizeStockStatus(p.stockStatus),
		}));
	}

	async getProductById(
		id: number,
		opts?: BackendCallOptions,
	): Promise<BackendProductDetail | null> {
		const product = await storeClient(this.env)
			.product.getProductById.query({ id }, { signal: opts?.signal ?? withTimeout() })
			.catch(() => null);
		if (product === null) {
			return null;
		}
		const primary =
			product.images.find((img) => img.isPrimary)?.url ?? product.images[0]?.url ?? null;
		return {
			amount: null,
			brand: "",
			category: null,
			dailyIntake: null,
			description: product.description ?? null,
			expirationDate: null,
			id: product.id,
			image: primary,
			images: product.images.map((img) => ({ isPrimary: Boolean(img.isPrimary), url: img.url })),
			ingredients: undefined,
			name: product.name,
			potency: null,
			price: product.price,
			stock: product.stock,
			stockStatus:
				product.stock <= 0 ? "out_of_stock" : product.stock <= 3 ? "low_stock" : "in_stock",
		};
	}

	async findCustomer(phone: string, opts?: BackendCallOptions): Promise<BackendCustomer | null> {
		const orders = await this.listOrders(
			{ includeAllStatuses: true, page: 1, pageSize: 5, phone, searchTerm: phone },
			opts,
		);
		const latest = orders[0];
		if (latest === undefined) {
			return null;
		}
		return {
			address: latest.address,
			id: latest.customerPhone,
			name: null,
			orders: orders.length,
			phone: latest.customerPhone,
		};
	}

	async getStoreConfig(): Promise<BackendStoreConfig> {
		return {
			deliveryFee,
			khanAccount: bankTransfer.accountNumber,
			khanAccountFull: null,
			khanAccountName: bankTransfer.accountName,
		};
	}

	async placeOrder(
		input: BackendPlaceOrderInput,
		opts?: BackendCallOptions,
	): Promise<BackendPlaceOrderResult> {
		const res = await storeClient(this.env).order.addOrder.mutate(
			{
				address: input.address,
				addressZoneId: input.addressZoneId,
				agreedTotal: input.agreedTotal,
				expectedTotal: input.expectedTotal,
				notes: input.notes,
				payAfterDelivery: (input.terms ?? "cod") === "cod",
				paymentProvider: "transfer",
				phoneNumber: input.phone,
				pickup: input.fulfillment === "pickup",
				products: input.lines.map((line) => ({
					productId: line.productId,
					quantity: line.quantity,
				})),
				source: input.source === "messenger_human" ? "admin" : undefined,
			},
			{ signal: opts?.signal ?? withTimeout() },
		);
		return {
			checkoutToken: res.checkoutToken,
			deliveryFee: input.deliveryFee ?? deliveryFee,
			orderId: res.orderNumber,
			orderNumber: res.orderNumber,
			paymentCode: res.paymentNumber,
			paymentLinkUrl: res.paymentNumber
				? `${storePublicUrl(this.env)}/pay/${res.paymentNumber}`
				: null,
			paymentNumber: res.paymentNumber,
			total: res.total,
		};
	}

	async listOrders(
		input: BackendListOrdersInput,
		opts?: BackendCallOptions,
	): Promise<Array<DispatchableOrder>> {
		const client = botClient(this.env);
		if (client === undefined) {
			return [];
		}
		const res = await client.order.getPaginatedOrders.query(
			{
				createdAfter: input.createdAfter,
				date: input.date,
				includeAllStatuses: input.includeAllStatuses,
				page: input.page ?? 1,
				pageSize: input.pageSize ?? 50,
				searchTerm: input.searchTerm ?? input.number ?? input.phone,
			},
			{ signal: opts?.signal ?? withTimeout() },
		);
		return res.orders;
	}

	async getPaymentStatus(
		ref: BackendPaymentRef,
		opts?: BackendCallOptions,
	): Promise<BackendPaymentStatus> {
		const res = await storeClient(this.env).payment.getPaymentStatus.query(
			{ checkoutToken: ref.checkoutToken, paymentNumber: ref.paymentNumber },
			{ signal: opts?.signal ?? withTimeout() },
		);
		return { orderStatus: res.orderStatus, status: res.status };
	}

	async createPaymentLink(orderId: number): Promise<BackendPaymentLink> {
		const code = String(orderId);
		return {
			code,
			expiresAt: null,
			id: orderId,
			url: `${storePublicUrl(this.env)}/pay/${code}`,
		};
	}

	async claimTransferPaid(ref: BackendPaymentRef, opts?: BackendCallOptions): Promise<void> {
		await storeClient(this.env)
			.payment.claimTransferPaid.mutate(ref, { signal: opts?.signal ?? withTimeout() })
			.catch(() => {});
	}

	async patchOrderHeader(patch: BackendHeaderPatch, opts?: BackendCallOptions): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			throw new Error("no_admin_client");
		}
		await client.order.patchOrderHeader.mutate(patch, { signal: opts?.signal ?? withTimeout() });
	}

	async cancelOrder(orderId: number, opts?: BackendCallOptions): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			throw new Error("no_admin_client");
		}
		await client.order.updateOrderStatus.mutate(
			{ id: orderId, status: "cancelled" },
			{ signal: opts?.signal ?? withTimeout() },
		);
	}

	async markOrderDelivered(orderId: number, opts?: BackendCallOptions): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			throw new Error("no_admin_client");
		}
		await client.order.updateOrderStatus.mutate(
			{ id: orderId, status: "delivered" },
			{ signal: opts?.signal ?? withTimeout() },
		);
	}

	async handoffToCourier(): Promise<void> {
		// Legacy mode records courier handoffs in the Ingress DO directly.
	}

	async shipOrderToTu(
		input: { addressZoneId?: number; orderId: number },
		opts?: BackendCallOptions,
	): Promise<void> {
		const client = botClient(this.env);
		if (client === undefined) {
			throw new Error("no_admin_client");
		}
		if (input.addressZoneId === undefined) {
			throw new Error("missing_address_zone_id");
		}
		await client.order.shipOrder.mutate(
			{ addressZoneId: input.addressZoneId, orderId: input.orderId },
			{ signal: opts?.signal ?? withTimeout() },
		);
	}
}

import type { Env } from "../env";
import type { DispatchableOrder } from "../ops";

export type BackendMode = "legacy" | "v2";

export type BackendActor = "messenger-bot" | "telegram-admin";

export type BackendCallOptions = {
	signal?: AbortSignal;
};

export const resolveBackendMode = (env: Pick<Env, "BACKEND_MODE">): BackendMode =>
	env.BACKEND_MODE === "v2" ? "v2" : "legacy";

export type BackendStockStatus = "in_stock" | "low_stock" | "out_of_stock";

export type BackendProductSummary = {
	amount: string | null;
	brand: string;
	dailyIntake: number | string | null;
	expirationDate: string | null;
	id: number;
	image: string | null;
	ingredients: Array<string> | undefined;
	name: string;
	potency: string | null;
	price: number;
	stock: number | null;
	stockStatus: BackendStockStatus;
};

export type BackendProductDetail = BackendProductSummary & {
	category: string | null;
	description: string | null;
	images: Array<{ isPrimary: boolean; url: string }>;
};

export type BackendProductHit = {
	brand: string;
	id: number;
	name: string;
};

export type BackendCustomer = {
	address: string | null;
	id: number | string;
	name: string | null;
	orders: number;
	phone: string | null;
};

export type BackendStoreConfig = {
	deliveryFee: number;
	khanAccount: string;
	khanAccountFull: string | null;
	khanAccountName: string | null;
};

export type BackendOrderLineInput = {
	productId: number;
	quantity: number;
	unitPrice?: number;
};

export type BackendPlaceOrderInput = {
	address: string;
	addressZoneId?: number;
	// Total the admin agreed in chat. Legacy only: records the sale without a stock check.
	agreedTotal?: number;
	deliveryFee?: number;
	expectedTotal?: number;
	fulfillment?: "courier" | "in_store" | "pickup";
	lines: Array<BackendOrderLineInput>;
	name?: string;
	notes?: string;
	phone: string;
	source?: "messenger_bot" | "messenger_human";
	terms?: "cod" | "prepay";
};

export type BackendPlaceOrderResult = {
	checkoutToken: string | null;
	deliveryFee: number;
	orderId: number | string;
	orderNumber: string;
	paymentCode: string | null;
	paymentLinkUrl: string | null;
	paymentNumber: string | null;
	total: number;
};

export type BackendPaymentRef = {
	checkoutToken?: string;
	paymentNumber: string;
};

export type BackendPaymentStatus = {
	orderStatus?: string;
	status: string;
};

export type BackendPaymentLink = {
	code: string;
	expiresAt: string | null;
	id: number | string;
	url: string;
};

export type BackendListOrdersInput = {
	createdAfter?: Date;
	date?: "today";
	includeAllStatuses?: boolean;
	number?: string;
	page?: number;
	pageSize?: number;
	phone?: string;
	searchTerm?: string;
};

export type BackendHeaderPatch = {
	address?: string;
	customerPhone?: string;
	id: number;
	notes?: string;
};

export class BotSafetyError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "BotSafetyError";
		this.code = code;
	}
}

export interface StoreBackend {
	readonly actor: BackendActor;

	cancelOrder(orderId: number, opts?: BackendCallOptions): Promise<void>;
	claimTransferPaid(ref: BackendPaymentRef, opts?: BackendCallOptions): Promise<void>;
	createPaymentLink(orderId: number, opts?: BackendCallOptions): Promise<BackendPaymentLink>;
	findCustomer(phone: string, opts?: BackendCallOptions): Promise<BackendCustomer | null>;
	getPaymentStatus(
		ref: BackendPaymentRef,
		opts?: BackendCallOptions,
	): Promise<BackendPaymentStatus>;
	getProductById(id: number, opts?: BackendCallOptions): Promise<BackendProductDetail | null>;
	getProductDetailsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductDetail>>;
	getProductsByIds(
		ids: Array<number>,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductSummary>>;
	getStoreConfig(opts?: BackendCallOptions): Promise<BackendStoreConfig>;
	handoffToCourier(orderIds: Array<number>, opts?: BackendCallOptions): Promise<void>;
	listOrders(
		input: BackendListOrdersInput,
		opts?: BackendCallOptions,
	): Promise<Array<DispatchableOrder>>;
	markOrderDelivered(orderId: number, opts?: BackendCallOptions): Promise<void>;
	readonly mode: BackendMode;
	patchOrderHeader(patch: BackendHeaderPatch, opts?: BackendCallOptions): Promise<void>;
	placeOrder(
		input: BackendPlaceOrderInput,
		opts?: BackendCallOptions,
	): Promise<BackendPlaceOrderResult>;
	searchProducts(
		query: string,
		limit?: number,
		opts?: BackendCallOptions,
	): Promise<Array<BackendProductHit>>;
	shipOrderToTu(
		input: { addressZoneId?: number; orderId: number },
		opts?: BackendCallOptions,
	): Promise<void>;
}

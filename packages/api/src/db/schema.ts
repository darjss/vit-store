import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import { relations, sql } from "drizzle-orm";
import {
	boolean,
	index,
	integer,
	jsonb,
	pgTableCreator,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import {
	deliveryProvider,
	orderSource,
	orderStatus,
	paymentProvider,
	paymentStatus,
	purchaseProvider,
	status,
} from "~/lib/constants";

export const createTable = pgTableCreator((name) => `ecom_vit_${name}`);

export const UsersTable = createTable(
	"user",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		googleId: varchar("google_id", { length: 256 }).unique(),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		isApproved: boolean("is_approved").default(false).notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
		username: varchar("username", { length: 256 }).notNull(),
	},
	(table) => [
		index("username_idx").on(table.username),
		index("google_id_idx").on(table.googleId),
		index("user_created_at_idx").on(table.createdAt),
		index("user_deleted_at_idx").on(table.deletedAt),
	],
);

/**
 * Per-machine API keys for ops scripts. Each key names its machine, acts as the
 * admin who minted it, and expires. Only the SHA-256 of the key is stored.
 */
export const OpsTokensTable = createTable("ops_token", {
	createdAt: timestamp("created_at").defaultNow().notNull(),
	expiresAt: timestamp("expires_at").notNull(),
	id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
	name: varchar("name", { length: 128 }).notNull(),
	tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
	userId: integer("user_id")
		.notNull()
		.references(() => UsersTable.id),
});

export const CustomersTable = createTable(
	"customer",
	{
		address: varchar("address", { length: 256 }),
		addressZoneId: integer("address_zone_id"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		facebook_username: varchar("facebook_username", { length: 256 }),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		instagram_username: varchar("instagram_username", { length: 256 }),
		phone: integer("phone").notNull().unique(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("phone_idx").on(table.phone),
		index("customer_created_at_idx").on(table.createdAt),
		index("customer_admin_list_idx").on(table.deletedAt, table.createdAt),
	],
);

export const BrandsTable = createTable(
	"brand",
	{
		bannerImage: varchar("banner_image", { length: 512 }),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		description: text("description"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		logoUrl: varchar("logo_url", { length: 512 }).notNull(),
		name: varchar("name", { length: 256 }).notNull().unique(),
		seoDescription: varchar("seo_description", { length: 512 }),
		seoTitle: varchar("seo_title", { length: 256 }),
		slug: varchar("slug", { length: 256 }).notNull().unique(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("brand_name_idx").on(table.name),
		index("brand_slug_idx").on(table.slug),
		index("brand_created_at_idx").on(table.createdAt),
		index("brand_deleted_at_idx").on(table.deletedAt),
	],
);

export const CategoriesTable = createTable(
	"category",
	{
		bannerImage: varchar("banner_image", { length: 512 }),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		description: text("description"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		name: varchar("name", { length: 256 }).notNull().unique(),
		seoDescription: varchar("seo_description", { length: 512 }),
		seoTitle: varchar("seo_title", { length: 256 }),
		slug: varchar("slug", { length: 256 }).notNull().unique(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("category_name_idx").on(table.name),
		index("category_slug_idx").on(table.slug),
		index("category_created_at_idx").on(table.createdAt),
		index("category_deleted_at_idx").on(table.deletedAt),
	],
);

export const ProductsTable = createTable(
	"product",
	{
		amount: varchar("amount", { length: 256 }).notNull(),
		brandId: integer("brand_id")
			.references(() => BrandsTable.id)
			.notNull(),
		categoryId: integer("category_id")
			.references(() => CategoriesTable.id)
			.notNull(),
		// Price before a sale. Set only while the product is on sale; `price` is
		// always what checkout charges.
		compareAtPrice: integer("compare_at_price"),
		dailyIntake: integer("daily_intake").default(0).notNull(),
		description: text("description").notNull(),
		expirationDate: varchar("expiration_date", { length: 7 }),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity().notNull(),
		ingredients: jsonb("ingredients")
			.$type<Array<string>>()
			.default(sql`'[]'::jsonb`)
			.notNull(),
		isFeatured: boolean("is_featured").default(false).notNull(),
		name: varchar("name", { length: 256 }).notNull(),
		name_mn: varchar("name_mn", { length: 256 }),
		potency: varchar("potency", { length: 256 }).notNull(),
		price: integer("price").notNull(),
		seoDescription: varchar("seo_description", { length: 512 }),
		seoTitle: varchar("seo_title", { length: 256 }),
		slug: varchar("slug", { length: 256 }).notNull(),
		status: text("status", { enum: status }).default("draft").notNull(),
		stock: integer("stock").default(0).notNull(),
		tags: text("tags")
			.$type<Array<string>>()
			.notNull()
			.default(sql`'[]'::jsonb`),
		weightGrams: integer("weight_grams").default(0).notNull(),
		// Slugs previously used by this product. When a product name is
		// cleaned (e.g. dedup of a duplicated brand prefix) and the slug is
		// regenerated, the prior slug is appended here so the storefront can
		// 301-redirect old URLs to the canonical one. See issue #78.
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		oldSlugs: jsonb("old_slugs")
			.$type<Array<string>>()
			.default(sql`'[]'::jsonb`)
			.notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("product_id_idx").on(table.id),
		index("product_name_idx").on(table.name),
		index("product_category_idx").on(table.categoryId),
		index("product_brand_idx").on(table.brandId),
		index("product_stock_idx").on(table.stock),
		index("product_price_idx").on(table.price),
		index("product_admin_list_idx").on(
			table.deletedAt,
			table.brandId,
			table.status,
			table.createdAt,
		),
		index("product_store_list_created_idx").on(
			table.deletedAt,
			table.status,
			table.createdAt,
			table.id,
		),
		index("product_store_list_price_idx").on(table.deletedAt, table.status, table.price, table.id),
		index("product_store_list_stock_idx").on(table.deletedAt, table.status, table.stock, table.id),
		index("product_featured_store_idx").on(
			table.isFeatured,
			table.status,
			table.deletedAt,
			table.updatedAt,
		),
		index("product_category_store_idx").on(
			table.categoryId,
			table.deletedAt,
			table.status,
			table.updatedAt,
		),
		index("product_brand_store_idx").on(
			table.brandId,
			table.deletedAt,
			table.status,
			table.updatedAt,
		),
	],
);

export const ProductImagesTable = createTable(
	"product_image",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity().notNull(),
		isPrimary: boolean("is_primary").default(false).notNull(),
		productId: integer("product_id")
			.references(() => ProductsTable.id, { onDelete: "cascade" })
			.notNull(),
		url: varchar("url", { length: 512 }).notNull(),
	},
	(table) => [
		index("image_product_idx").on(table.productId),
		index("image_product_primary_idx").on(table.productId, table.isPrimary),
		index("image_product_deleted_primary_idx").on(
			table.productId,
			table.deletedAt,
			table.isPrimary,
		),
	],
);

export const OrdersTable = createTable(
	"order",
	{
		address: varchar("address", { length: 256 }).notNull(),
		addressZoneId: integer("address_zone_id"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		customerPhone: integer("customer_phone")
			.references(() => CustomersTable.phone)
			.notNull(),
		deletedAt: timestamp("deleted_at"),
		deliveryProvider: text("delivery_provider", {
			enum: deliveryProvider,
		}).notNull(),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		notes: text("notes"),
		orderNumber: varchar("order_number", { length: 8 }).notNull(),
		source: text("source", { enum: orderSource }),
		status: text("status", {
			enum: orderStatus,
		}).notNull(),
		total: integer("total").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("order_id_idx").on(table.id),
		index("order_customer_idx").on(table.customerPhone),
		uniqueIndex("order_number_unique_idx").on(table.orderNumber),
		index("order_status_idx").on(table.status),
		index("order_admin_list_idx").on(table.deletedAt, table.status, table.createdAt),
		index("order_date_range_idx").on(table.deletedAt, table.createdAt),
		index("order_customer_deleted_idx").on(table.customerPhone, table.deletedAt),
	],
);

export const DeliveryDispatchesTable = createTable("delivery_dispatch", {
	createdAt: timestamp("created_at").defaultNow().notNull(),
	deliveryDate: varchar("delivery_date", { length: 10 }).notNull(),
	driverComment: text("driver_comment"),
	driverName: varchar("driver_name", { length: 128 }),
	fingerprint: varchar("fingerprint", { length: 64 }).notNull(),
	lastEventKey: varchar("last_event_key", { length: 128 }),
	orderId: integer("order_id")
		.primaryKey()
		.references(() => OrdersTable.id, { onDelete: "cascade" }),
	tuOrderId: integer("tu_order_id"),
	tuStatus: varchar("tu_status", { length: 32 }),
	tuStatusName: varchar("tu_status_name", { length: 128 }),
	tuUpdatedAt: varchar("tu_updated_at", { length: 32 }),
	updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
});

export const OrderDetailsTable = createTable(
	"order_detail",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer("order_id")
			.references(() => OrdersTable.id, { onDelete: "cascade" })
			.notNull(),
		price: integer("price"),
		productId: integer("product_id")
			.references(() => ProductsTable.id)
			.notNull(),
		quantity: integer("quantity").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("detail_order_idx").on(table.orderId),
		index("detail_product_idx").on(table.productId),
		index("detail_deleted_at_idx").on(table.deletedAt),
	],
);

export const PaymentsTable = createTable(
	"payment",
	{
		amount: integer("amount").notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		invoiceId: varchar("invoice_id", { length: 64 }),
		orderId: integer("order_id")
			.references(() => OrdersTable.id)
			.notNull(),
		paymentNumber: varchar("payment_number", { length: 10 }).default("").notNull(),
		provider: text("provider", { enum: paymentProvider }).notNull(),
		status: text("status", {
			enum: paymentStatus,
		}).notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("payment_order_idx").on(table.orderId),
		uniqueIndex("payment_number_unique_idx").on(table.paymentNumber),
		index("payment_created_at_idx").on(table.createdAt),
		index("payment_status_created_idx").on(table.status, table.createdAt),
		index("payment_number_status_idx").on(table.paymentNumber, table.status),
	],
);

export const MessengerNotificationFailuresTable = createTable(
	"messenger_notification_failure",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		errorCode: varchar("error_code", { length: 64 }),
		errorMessage: text("error_message"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		lastAttemptAt: timestamp("last_attempt_at"),
		payload: jsonb("payload").notNull(),
		paymentNumber: varchar("payment_number", { length: 10 }).notNull(),
		purpose: varchar("purpose", { length: 64 }).notNull(),
		retryCount: integer("retry_count").notNull().default(0),
		status: text("status", { enum: ["pending", "sent", "failed"] })
			.notNull()
			.default("pending"),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("messenger_notification_payment_purpose_unique_idx").on(
			table.paymentNumber,
			table.purpose,
		),
		index("messenger_notification_status_created_idx").on(table.status, table.createdAt),
	],
);

export const PaymentNotificationOutboxTable = createTable(
	"payment_notification_outbox",
	{
		attemptCount: integer("attempt_count").notNull().default(0),
		claimToken: varchar("claim_token", { length: 64 }),
		claimUntil: timestamp("claim_until"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		lastErrorAt: timestamp("last_error_at"),
		lastErrorCode: varchar("last_error_code", { length: 64 }),
		nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
		paymentNumber: varchar("payment_number", { length: 10 }).notNull(),
		purpose: varchar("purpose", { length: 64 }).notNull(),
		status: text("status", {
			enum: ["pending", "claimed", "sent", "skipped", "failed", "unknown"],
		})
			.notNull()
			.default("pending"),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("payment_notification_payment_purpose_unique_idx").on(
			table.paymentNumber,
			table.purpose,
		),
		index("payment_notification_dispatch_idx").on(table.status, table.nextAttemptAt),
	],
);

export const PaymentNotificationAttemptsTable = createTable(
	"payment_notification_attempt",
	{
		attemptNumber: integer("attempt_number").notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		errorCode: varchar("error_code", { length: 64 }),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		outboxId: integer("outbox_id")
			.references(() => PaymentNotificationOutboxTable.id)
			.notNull(),
		outcome: varchar("outcome", { length: 32 }).notNull(),
	},
	(table) => [
		uniqueIndex("payment_notification_attempt_unique_idx").on(table.outboxId, table.attemptNumber),
	],
);

// One row per Khan credit SMS that names a phone or payment number in its Utga.
// The unique fingerprint absorbs duplicate SMS, and paymentNumber is set once
// when the credit pays a payment, so one transfer never pays two orders.
export const KhanBankCreditsTable = createTable(
	"khan_bank_credit",
	{
		amount: integer("amount").notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		fingerprint: varchar("fingerprint", { length: 64 }).notNull(),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		paymentNumber: varchar("payment_number", { length: 10 }),
		reference: text("reference").notNull(),
	},
	(table) => [
		uniqueIndex("khan_bank_credit_fingerprint_unique_idx").on(table.fingerprint),
		index("khan_bank_credit_payment_number_idx").on(table.paymentNumber),
		index("khan_bank_credit_created_at_idx").on(table.createdAt),
	],
);

export const RestockSubscriptionsTable = createTable(
	"restock_subscription",
	{
		channel: text("channel", { enum: ["sms", "email"] }).notNull(),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		productId: integer("product_id")
			.references(() => ProductsTable.id)
			.notNull(),
		// Erased on every terminal state; only pending/sending deliveries retain it.
		attemptCount: integer("attempt_count").default(0).notNull(),
		claimToken: varchar("claim_token", { length: 64 }),
		consentState: text("consent_state", {
			enum: ["pending", "verified"],
		})
			.default("pending")
			.notNull(),
		contact: text("contact"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		deliveryKey: varchar("delivery_key", { length: 96 }).notNull(),
		deliveryState: text("delivery_state", {
			enum: ["pending", "sending", "sent", "failed", "unknown", "cancelled"],
		})
			.default("pending")
			.notNull(),
		lastError: text("last_error"),
		leaseExpiresAt: timestamp("lease_expires_at"),
		nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
		terminalAt: timestamp("terminal_at"),
	},
	(table) => [
		uniqueIndex("restock_sub_open_unique_idx")
			.on(table.productId, table.channel, table.contact)
			.where(
				sql`${table.deletedAt} is null and ${table.consentState} = 'verified' and ${table.deliveryState} in ('pending', 'sending')`,
			),
		index("restock_sub_product_pending_idx")
			.on(table.productId)
			.where(
				sql`${table.deletedAt} is null and ${table.consentState} = 'verified' and ${table.deliveryState} = 'pending'`,
			),
		index("restock_sub_contact_open_idx")
			.on(table.contact)
			.where(
				sql`${table.deletedAt} is null and ${table.consentState} = 'verified' and ${table.deliveryState} in ('pending', 'sending')`,
			),
		index("restock_sub_lease_idx")
			.on(table.leaseExpiresAt)
			.where(sql`${table.deletedAt} is null and ${table.deliveryState} = 'sending'`),
	],
);

export const CartsTable = createTable(
	"cart",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		customerId: integer("customer_id")
			.references(() => CustomersTable.phone)
			.notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("cart_customer_idx").on(table.customerId),
		index("cart_created_at_idx").on(table.createdAt),
		index("cart_deleted_at_idx").on(table.deletedAt),
	],
);

export const CartItemsTable = createTable(
	"cart_item",
	{
		cartId: integer("cart_id")
			.references(() => CartsTable.id, { onDelete: "cascade" })
			.notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		productId: integer("product_variant_id")
			.references(() => ProductsTable.id)
			.notNull(),
		quantity: integer("quantity").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("cart_item_cart_idx").on(table.cartId),
		index("cart_item_product_idx").on(table.productId),
		index("cart_item_deleted_at_idx").on(table.deletedAt),
	],
);

export const SalesTable = createTable(
	"sales",
	{
		createdAt: timestamp("created_at").defaultNow(),
		deletedAt: timestamp("deleted_at"),
		discountApplied: integer("discount_applied").default(0),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		orderId: integer("order_id")
			.references(() => OrdersTable.id)
			.notNull(),
		productCost: integer("product_cost").notNull(),
		productId: integer("product_id")
			.references(() => ProductsTable.id)
			.notNull(),
		quantitySold: integer("quantity_sold").notNull(),
		sellingPrice: integer("selling_price").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("sales_product_idx").on(table.productId),
		index("sales_created_at_idx").on(table.createdAt),
		index("sales_product_created_idx").on(table.productId, table.createdAt),
		index("sales_date_range_idx").on(table.createdAt, table.deletedAt),
	],
);

export const PurchasesTable = createTable(
	"purchase",
	{
		cancelledAt: timestamp("cancelled_at"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		externalOrderNumber: varchar("external_order_number", {
			length: 128,
		}).notNull(),
		forwarderReceivedAt: timestamp("forwarder_received_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		notes: text("notes"),
		orderedAt: timestamp("ordered_at"),
		provider: text("provider", { enum: purchaseProvider }).default("unknown").notNull(),
		receivedAt: timestamp("received_at"),
		shippedAt: timestamp("shipped_at"),
		shippingCost: integer("shipping_cost").default(0).notNull(),
		trackingNumber: varchar("tracking_number", { length: 128 }),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("purchase_id_idx").on(table.id),
		index("purchase_provider_idx").on(table.provider),
		index("purchase_external_order_idx").on(table.externalOrderNumber),
		index("purchase_tracking_number_idx").on(table.trackingNumber),
		index("purchase_created_idx").on(table.createdAt),
		index("purchase_ordered_at_idx").on(table.orderedAt),
		index("purchase_received_at_idx").on(table.receivedAt),
		index("purchase_active_idx").on(table.deletedAt, table.cancelledAt),
	],
);

export const PurchaseItemsTable = createTable(
	"purchase_item",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		productId: integer("product_id")
			.references(() => ProductsTable.id)
			.notNull(),
		purchaseId: integer("purchase_id")
			.references(() => PurchasesTable.id, { onDelete: "cascade" })
			.notNull(),
		quantityOrdered: integer("quantity_ordered").notNull(),
		unitCost: integer("unit_cost").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("purchase_item_purchase_idx").on(table.purchaseId),
		index("purchase_item_product_idx").on(table.productId),
		index("purchase_item_purchase_deleted_idx").on(table.purchaseId, table.deletedAt),
		index("purchase_item_product_deleted_idx").on(table.productId, table.deletedAt),
	],
);

export const PurchaseReceiptsTable = createTable(
	"purchase_receipt",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		notes: text("notes"),
		purchaseId: integer("purchase_id")
			.references(() => PurchasesTable.id, { onDelete: "cascade" })
			.notNull(),
		receivedAt: timestamp("received_at").notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("purchase_receipt_purchase_idx").on(table.purchaseId),
		index("purchase_receipt_received_at_idx").on(table.receivedAt),
		index("purchase_receipt_deleted_at_idx").on(table.deletedAt),
	],
);

export const PurchaseReceiptItemsTable = createTable(
	"purchase_receipt_item",
	{
		createdAt: timestamp("created_at").defaultNow().notNull(),
		deletedAt: timestamp("deleted_at"),
		id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
		purchaseItemId: integer("purchase_item_id")
			.references(() => PurchaseItemsTable.id, { onDelete: "cascade" })
			.notNull(),
		quantityReceived: integer("quantity_received").notNull(),
		receiptId: integer("receipt_id")
			.references(() => PurchaseReceiptsTable.id, { onDelete: "cascade" })
			.notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
	},
	(table) => [
		index("purchase_receipt_item_receipt_idx").on(table.receiptId),
		index("purchase_receipt_item_purchase_item_idx").on(table.purchaseItemId),
		index("purchase_receipt_item_deleted_at_idx").on(table.deletedAt),
	],
);

export const ordersRelations = relations(OrdersTable, ({ many }) => ({
	orderDetails: many(OrderDetailsTable),
	payments: many(PaymentsTable),
	sales: many(SalesTable),
}));

export const paymentsRelations = relations(PaymentsTable, ({ one }) => ({
	order: one(OrdersTable, {
		fields: [PaymentsTable.orderId],
		references: [OrdersTable.id],
	}),
}));

export const orderDetailsRelations = relations(OrderDetailsTable, ({ one }) => ({
	order: one(OrdersTable, {
		fields: [OrderDetailsTable.orderId],
		references: [OrdersTable.id],
	}),
	product: one(ProductsTable, {
		fields: [OrderDetailsTable.productId],
		references: [ProductsTable.id],
	}),
}));

export const productsRelations = relations(ProductsTable, ({ many, one }) => ({
	brand: one(BrandsTable, {
		fields: [ProductsTable.brandId],
		references: [BrandsTable.id],
	}),
	category: one(CategoriesTable, {
		fields: [ProductsTable.categoryId],
		references: [CategoriesTable.id],
	}),
	images: many(ProductImagesTable),
}));

export const productImagesRelations = relations(ProductImagesTable, ({ one }) => ({
	product: one(ProductsTable, {
		fields: [ProductImagesTable.productId],
		references: [ProductsTable.id],
	}),
}));
export const purchaseRelations = relations(PurchasesTable, ({ many }) => ({
	items: many(PurchaseItemsTable),
	receipts: many(PurchaseReceiptsTable),
}));

export const purchaseItemsRelations = relations(PurchaseItemsTable, ({ many, one }) => ({
	product: one(ProductsTable, {
		fields: [PurchaseItemsTable.productId],
		references: [ProductsTable.id],
	}),
	purchase: one(PurchasesTable, {
		fields: [PurchaseItemsTable.purchaseId],
		references: [PurchasesTable.id],
	}),
	receiptItems: many(PurchaseReceiptItemsTable),
}));

export const purchaseReceiptsRelations = relations(PurchaseReceiptsTable, ({ many, one }) => ({
	items: many(PurchaseReceiptItemsTable),
	purchase: one(PurchasesTable, {
		fields: [PurchaseReceiptsTable.purchaseId],
		references: [PurchasesTable.id],
	}),
}));

export const purchaseReceiptItemsRelations = relations(PurchaseReceiptItemsTable, ({ one }) => ({
	purchaseItem: one(PurchaseItemsTable, {
		fields: [PurchaseReceiptItemsTable.purchaseItemId],
		references: [PurchaseItemsTable.id],
	}),
	receipt: one(PurchaseReceiptsTable, {
		fields: [PurchaseReceiptItemsTable.receiptId],
		references: [PurchaseReceiptsTable.id],
	}),
}));

export const salesRelations = relations(SalesTable, ({ one }) => ({
	order: one(OrdersTable, {
		fields: [SalesTable.orderId],
		references: [OrdersTable.id],
	}),
	product: one(ProductsTable, {
		fields: [SalesTable.productId],
		references: [ProductsTable.id],
	}),
}));

export const restockSubscriptionsRelations = relations(RestockSubscriptionsTable, ({ one }) => ({
	product: one(ProductsTable, {
		fields: [RestockSubscriptionsTable.productId],
		references: [ProductsTable.id],
	}),
}));

export type UserSelectType = InferSelectModel<typeof UsersTable>;
export type CustomerSelectType = InferSelectModel<typeof CustomersTable>;
export type BrandSelectType = InferSelectModel<typeof BrandsTable>;
export type CategorySelectType = InferSelectModel<typeof CategoriesTable>;
export type ProductSelectType = InferSelectModel<typeof ProductsTable>;

export type ProductImageSelectType = InferSelectModel<typeof ProductImagesTable>;
export type OrderSelectType = InferSelectModel<typeof OrdersTable>;
export type OrderDetailSelectType = InferSelectModel<typeof OrderDetailsTable>;
export type PaymentSelectType = InferSelectModel<typeof PaymentsTable>;
export type CartSelectType = InferSelectModel<typeof CartsTable>;
export type CartItemSelectType = InferSelectModel<typeof CartItemsTable>;

export type PurchaseSelectType = InferSelectModel<typeof PurchasesTable>;
export type PurchaseItemSelectType = InferSelectModel<typeof PurchaseItemsTable>;
export type PurchaseReceiptSelectType = InferSelectModel<typeof PurchaseReceiptsTable>;
export type PurchaseReceiptItemSelectType = InferSelectModel<typeof PurchaseReceiptItemsTable>;
export type SalesSelectType = InferSelectModel<typeof SalesTable>;
export type RestockSubscriptionSelectType = InferSelectModel<typeof RestockSubscriptionsTable>;

export type UserInsertType = InferInsertModel<typeof UsersTable>;
export type CustomerInsertType = InferInsertModel<typeof CustomersTable>;
export type BrandInsertType = InferInsertModel<typeof BrandsTable>;
export type CategoryInsertType = InferInsertModel<typeof CategoriesTable>;
export type ProductInsertType = InferInsertModel<typeof ProductsTable>;
export type ProductImageInsertType = InferInsertModel<typeof ProductImagesTable>;
export type OrderInsertType = InferInsertModel<typeof OrdersTable>;
export type OrderDetailInsertType = InferInsertModel<typeof OrderDetailsTable>;
export type PaymentInsertType = InferInsertModel<typeof PaymentsTable>;
export type CartInsertType = InferInsertModel<typeof CartsTable>;
export type CartItemInsertType = InferInsertModel<typeof CartItemsTable>;

export type PurchaseInsertType = InferInsertModel<typeof PurchasesTable>;
export type PurchaseItemInsertType = InferInsertModel<typeof PurchaseItemsTable>;
export type PurchaseReceiptInsertType = InferInsertModel<typeof PurchaseReceiptsTable>;
export type PurchaseReceiptItemInsertType = InferInsertModel<typeof PurchaseReceiptItemsTable>;
export type SalesInsertType = InferInsertModel<typeof SalesTable>;
export type RestockSubscriptionInsertType = InferInsertModel<typeof RestockSubscriptionsTable>;

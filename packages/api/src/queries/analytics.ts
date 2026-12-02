import type { timeRangeType } from "@vit/shared/schema";
import { and, desc, eq, gte, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "~/db/client";
import {
	BrandsTable,
	CategoriesTable,
	OrdersTable,
	PaymentsTable,
	ProductImagesTable,
	ProductsTable,
	SalesTable,
} from "~/db/schema";
import { logger } from "~/lib/logger";
import { parseCaught } from "~/lib/logging";
import { getDaysFromTimeRange } from "~/lib/utils";

// Order statuses that should be excluded from revenue / order-count aggregations
// derived from OrdersTable (cancelled and refunded orders never realized revenue).
export const EXCLUDED_ORDER_STATUSES = ["cancelled", "refunded"] as const;

async function runAnalyticsQuery<T>(
	metric: string,
	timeRange: timeRangeType,
	query: Promise<T>,
): Promise<T> {
	try {
		return await query;
	} catch (error) {
		logger.error("analytics.query_failed", parseCaught(error), { metric, timeRange });
		throw error;
	}
}

async function getAverageOrderValue(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	const orders = await db()
		.select({
			avg: sql<number>`AVG(${OrdersTable.total})`,
		})
		.from(OrdersTable)
		.where(
			and(
				gte(OrdersTable.createdAt, startDate),
				notInArray(OrdersTable.status, [...EXCLUDED_ORDER_STATUSES]),
			),
		);
	return orders[0]?.avg || 0;
}

async function getCurrentProductsValue() {
	const result = await db()
		.select({
			total: sql<number>`SUM(${ProductsTable.price} * ${ProductsTable.stock})`,
		})
		.from(ProductsTable);
	return result[0]?.total || 0;
}

async function getCustomerLifetimeValue() {
	const result = await db()
		.select({
			averageLifetimeValue: sql<number>`ROUND(AVG(total_spent), 2)`.as("average_lifetime_value"),
			maxLifetimeValue: sql<number>`MAX(total_spent)`.as("max_lifetime_value"),
			minLifetimeValue: sql<number>`MIN(total_spent)`.as("min_lifetime_value"),
			totalCustomers: sql<number>`COUNT(DISTINCT ${OrdersTable.customerPhone})`.as(
				"total_customers",
			),
		})
		.from(
			db()
				.select({
					customerPhone: OrdersTable.customerPhone,
					total_spent: sql<number>`SUM(${OrdersTable.total})`.as("total_spent"),
				})
				.from(OrdersTable)
				.where(notInArray(OrdersTable.status, [...EXCLUDED_ORDER_STATUSES]))
				.groupBy(OrdersTable.customerPhone)
				.as("customer_totals"),
		);
	if (result[0] === undefined) {
		return {
			averageLifetimeValue: 0,
			maxLifetimeValue: 0,
			minLifetimeValue: 0,
			totalCustomers: 0,
		};
	}
	return {
		averageLifetimeValue: result[0].averageLifetimeValue,
		maxLifetimeValue: result[0].maxLifetimeValue,
		minLifetimeValue: result[0].minLifetimeValue,
		totalCustomers: result[0].totalCustomers,
	};
}

async function getFailedPayments(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	const result = await db()
		.select({
			count: sql<number>`COUNT(*)`,
			total: sql<number>`SUM(${OrdersTable.total})`,
		})
		.from(PaymentsTable)
		.innerJoin(OrdersTable, eq(PaymentsTable.orderId, OrdersTable.id))
		.where(and(gte(PaymentsTable.createdAt, startDate), eq(PaymentsTable.status, "failed")));
	return {
		count: result[0]?.count || 0,
		total: result[0]?.total || 0,
	};
}

async function getInventoryStatus() {
	return await db()
		.select({
			name: ProductsTable.name,
			productId: ProductsTable.id,
			status: sql<string>`CASE
				WHEN ${ProductsTable.stock} = 0 THEN 'Out of Stock'
				WHEN ${ProductsTable.stock} < 10 THEN 'Low Stock'
				ELSE 'In Stock'
			END`,
			stock: ProductsTable.stock,
		})
		.from(ProductsTable);
}

async function getLowInventoryProducts() {
	try {
		const result = await db()
			.select({
				imageUrl: ProductImagesTable.url,
				name: ProductsTable.name,
				price: ProductsTable.price,
				productId: ProductsTable.id,
				status: sql<string>`CASE
				WHEN ${ProductsTable.stock} = 0 THEN 'Out of Stock'
				WHEN ${ProductsTable.stock} < 10 THEN 'Low Stock'
				ELSE 'In Stock'
			END`,
				stock: ProductsTable.stock,
			})
			.from(ProductsTable)
			.leftJoin(
				ProductImagesTable,
				and(
					eq(ProductsTable.id, ProductImagesTable.productId),
					eq(ProductImagesTable.isPrimary, true),
				),
			)
			.where(or(eq(ProductsTable.stock, 0), lt(ProductsTable.stock, 10)))
			.orderBy(ProductsTable.stock);
		return result;
	} catch (error) {
		logger.error("getLowInventoryProducts", parseCaught(error));
		throw error;
	}
}

async function getRepeatCustomersCount(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	const repeatCustomers = await db()
		.select({
			count: sql<number>`COUNT(DISTINCT customer_phone)`,
		})
		.from(
			db()
				.select({
					customerPhone: OrdersTable.customerPhone,
					orderCount: sql<number>`COUNT(*)`.as("order_count"),
				})
				.from(OrdersTable)
				.where(
					and(
						gte(OrdersTable.createdAt, startDate),
						notInArray(OrdersTable.status, [...EXCLUDED_ORDER_STATUSES]),
					),
				)
				.groupBy(OrdersTable.customerPhone)
				.having(sql`COUNT(*) > 1`)
				.as("customer_orders"),
		);
	return repeatCustomers[0]?.count || 0;
}

async function getSalesByCategory(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	return await db()
		.select({
			brandName: BrandsTable.name,
			categoryName: CategoriesTable.name,
			quantity: sql<number>`SUM(${SalesTable.quantitySold})`,
			total: sql<number>`SUM(${SalesTable.sellingPrice} * ${SalesTable.quantitySold})`,
		})
		.from(SalesTable)
		.innerJoin(ProductsTable, eq(SalesTable.productId, ProductsTable.id))
		.innerJoin(CategoriesTable, eq(ProductsTable.categoryId, CategoriesTable.id))
		.innerJoin(BrandsTable, eq(ProductsTable.brandId, BrandsTable.id))
		.where(and(gte(SalesTable.createdAt, startDate), isNull(SalesTable.deletedAt)))
		.groupBy(CategoriesTable.name, BrandsTable.name);
}

async function getTopBrandsBySales(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	return await db()
		.select({
			brandName: BrandsTable.name,
			quantity: sql<number>`SUM(${SalesTable.quantitySold})`,
			total: sql<number>`SUM(${SalesTable.sellingPrice} * ${SalesTable.quantitySold})`,
		})
		.from(SalesTable)
		.innerJoin(ProductsTable, eq(SalesTable.productId, ProductsTable.id))
		.innerJoin(BrandsTable, eq(ProductsTable.brandId, BrandsTable.id))
		.where(and(gte(SalesTable.createdAt, startDate), isNull(SalesTable.deletedAt)))
		.groupBy(BrandsTable.name)
		.orderBy(desc(sql`SUM(${SalesTable.sellingPrice} * ${SalesTable.quantitySold})`))
		.limit(5);
}

async function getTotalProfit(timeRange: timeRangeType) {
	const startDate = getDaysFromTimeRange(timeRange);
	const sales = await db()
		.select({
			totalCost: sql<number>`SUM(${SalesTable.productCost} * ${SalesTable.quantitySold})`,
			totalDiscount: sql<number>`SUM(${SalesTable.discountApplied})`,
			totalRevenue: sql<number>`SUM(${SalesTable.sellingPrice} * ${SalesTable.quantitySold})`,
		})
		.from(SalesTable)
		.where(and(gte(SalesTable.createdAt, startDate), isNull(SalesTable.deletedAt)));
	const revenue = sales[0]?.totalRevenue || 0;
	const cost = sales[0]?.totalCost || 0;
	const discount = sales[0]?.totalDiscount || 0;
	return revenue - cost - discount;
}

export const analyticsQueries = {
	admin: {
		async getAnalyticsData(timeRange: timeRangeType) {
			const [
				averageOrderValue,
				totalProfit,
				salesByCategory,
				customerLifetimeValue,
				repeatCustomers,
				inventoryStatus,
				failedPayments,
				lowInventoryProducts,
				topBrands,
				currentProductsValue,
			] = await Promise.all([
				runAnalyticsQuery("averageOrderValue", timeRange, getAverageOrderValue(timeRange)),
				runAnalyticsQuery("totalProfit", timeRange, getTotalProfit(timeRange)),
				runAnalyticsQuery("salesByCategory", timeRange, getSalesByCategory(timeRange)),
				runAnalyticsQuery("customerLifetimeValue", timeRange, getCustomerLifetimeValue()),
				runAnalyticsQuery("repeatCustomers", timeRange, getRepeatCustomersCount(timeRange)),
				runAnalyticsQuery("inventoryStatus", timeRange, getInventoryStatus()),
				runAnalyticsQuery("failedPayments", timeRange, getFailedPayments(timeRange)),
				runAnalyticsQuery("lowInventoryProducts", timeRange, getLowInventoryProducts()),
				runAnalyticsQuery("topBrands", timeRange, getTopBrandsBySales(timeRange)),
				runAnalyticsQuery("currentProductsValue", timeRange, getCurrentProductsValue()),
			]);

			return {
				// Key metrics
				averageOrderValue,
				totalProfit,

				// Sales data
				salesByCategory,
				topBrands,

				// Customer metrics
				customerLifetimeValue,
				repeatCustomers,

				// Inventory data
				inventoryStatus,
				lowInventoryProducts,

				// Payment data
				failedPayments,

				// Metadata
				lastUpdated: new Date().toISOString(),
				timeRange,

				// Add any computed metrics
				metrics: {
					currentProductsValue,
					lowStockCount: lowInventoryProducts.length,
					topBrandRevenue: topBrands.reduce((acc, brand) => acc + brand.total, 0),
					totalProducts: inventoryStatus.length,
				},
			};
		},

		getAverageOrderValue,
		getCurrentProductsValue,
		getCustomerLifetimeValue,
		getFailedPayments,
		getInventoryStatus,
		getLowInventoryProducts,
		getRepeatCustomersCount,
		getSalesByCategory,
		getTopBrandsBySales,
		getTotalProfit,
	},
};

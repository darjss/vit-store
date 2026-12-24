/**
 * Stock at or below this shows the low-stock warning badge.
 * Single source of truth shared by the catalog card, SSR cards, home shelf,
 * search result row, and PDP so stock labels stay consistent across surfaces.
 */
export const LOW_STOCK_THRESHOLD = 2;

export type StockState = "out" | "low" | "in";

/**
 * Classify a product's stock count into a canonical state used by every
 * product surface. `stock <= 0` is out of stock (negative means oversold); `0 < stock <= threshold` is
 * low; anything above the threshold (or unknown stock) is in stock.
 */
export const productStockState = (stock?: number): StockState => {
	if (stock === undefined) {
		return "in";
	}
	if (stock <= 0) {
		return "out";
	}
	return stock <= LOW_STOCK_THRESHOLD ? "low" : "in";
};

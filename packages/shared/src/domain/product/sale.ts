/**
 * A product is on sale when it carries a compare-at price above what checkout
 * charges. Every badge, struck price and savings line reads this one helper.
 */
export const productSale = (product: { compareAtPrice?: number | null; price: number }) => {
	const { compareAtPrice, price } = product;
	if (!compareAtPrice || compareAtPrice <= price) {
		return null;
	}
	return {
		compareAtPrice,
		percent: Math.round((1 - price / compareAtPrice) * 100),
		saved: compareAtPrice - price,
	};
};

export type ProductSale = NonNullable<ReturnType<typeof productSale>>;

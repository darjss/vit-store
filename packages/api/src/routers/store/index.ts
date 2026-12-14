import { publicProcedure, router } from "~/lib/trpc";
import { storeAuthRouter } from "~/routers/store/auth";
import { brand } from "~/routers/store/brand";
import { category } from "~/routers/store/category";
import { customer } from "~/routers/store/customer";
import { order } from "~/routers/store/order";
import { payment } from "~/routers/store/payment";
import { product } from "~/routers/store/product";

export const storeRouter = router({
	auth: storeAuthRouter,
	brand,
	category,
	customer,
	healthCheck: publicProcedure.query(() => {
		return "OK";
	}),
	order,
	payment,
	product,
});
export type StoreRouter = typeof storeRouter;

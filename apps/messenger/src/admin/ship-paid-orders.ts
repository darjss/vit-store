import { morningBriefOrderSince } from "@vit/api/lib/integrations/admin-notifications/morning-brief-window";
import { createAdminBotClient } from "./admin-bot-client";
import type { ZoneCandidate, ZoneResolution } from "./delivery-zones";

export type YellowOrderPick = {
	address: string;
	candidates: Array<ZoneCandidate>;
	confidence: number;
	orderId: number;
	orderNumber: string;
	pinName: string | null;
	reason: string;
};

export type ShipPaidOrdersResult = {
	autoResolved: Array<{ orderNumber: string; zoneName: string }>;
	shipped: Array<string>;
	skipped: Array<{ orderNumber: string; reason: string }>;
	yellowNeedsPick: Array<YellowOrderPick>;
};

export type ResolveZoneFn = (input: {
	address: string;
	customerPhone?: number | string | null;
}) => Promise<ZoneResolution>;

const PAGE_SIZE = 50;

const describeRedReason = (res: ZoneResolution): string => {
	if (res.mode === "out_of_zone") {
		const km = res.outsideKm !== null && res.outsideKm > 0 ? ` (${res.outsideKm}км гадна)` : "";
		return `🔴 Бүсээс гадна${km}`;
	}
	return `🔴 Тодорхойгүй хаяг (${res.reason.slice(0, 60)})`;
};

const resolveMissingZoneForOrder = async (
	order: { address: string; customerPhone: string; id: number; orderNumber: string },
	resolveZone: ResolveZoneFn | undefined,
): Promise<
	| { kind: "ship"; zoneId: number; zoneName: string }
	| { kind: "yellow"; pick: YellowOrderPick }
	| { kind: "skip"; reason: string }
> => {
	if (resolveZone === undefined || order.address.trim().length < 4) {
		return { kind: "skip", reason: "addressZoneId байхгүй" };
	}
	try {
		const res = await resolveZone({
			address: order.address,
			customerPhone: order.customerPhone,
		});
		if (res.lane === "GREEN" && res.recommendedZoneId !== null) {
			return {
				kind: "ship",
				zoneId: res.recommendedZoneId,
				zoneName: res.recommendedZoneName ?? `Бүс #${res.recommendedZoneId}`,
			};
		}
		if (res.lane === "YELLOW" && res.candidates.length > 0) {
			return {
				kind: "yellow",
				pick: {
					address: order.address,
					candidates: res.candidates.slice(0, 3),
					confidence: res.confidence,
					orderId: order.id,
					orderNumber: order.orderNumber,
					pinName: res.pinName,
					reason: res.reason,
				},
			};
		}
		return { kind: "skip", reason: describeRedReason(res) };
	} catch {
		return { kind: "skip", reason: "бүс тодорхойлоход алдаа гарлаа" };
	}
};

export const shipAllPaidPendingOrders = async (input: {
	botToken: string;
	resolveZone?: ResolveZoneFn;
	storeApiUrl: string;
}): Promise<ShipPaidOrdersResult> => {
	const client = createAdminBotClient(input.storeApiUrl, input.botToken);
	const shipped: Array<string> = [];
	const autoResolved: ShipPaidOrdersResult["autoResolved"] = [];
	const skipped: ShipPaidOrdersResult["skipped"] = [];
	const yellowNeedsPick: Array<YellowOrderPick> = [];
	const createdAfter = morningBriefOrderSince();

	for (let page = 1; ; page += 1) {
		const result = await client.order.getPaginatedOrders.query({
			createdAfter,
			orderStatus: "pending",
			page,
			pageSize: PAGE_SIZE,
			paymentStatus: "success",
		});

		for (const order of result.orders) {
			let zoneId = order.addressZoneId ?? null;
			let autoZoneName: string | null = null;

			if (zoneId === null) {
				const decision = await resolveMissingZoneForOrder(order, input.resolveZone);
				if (decision.kind === "yellow") {
					yellowNeedsPick.push(decision.pick);
					skipped.push({
						orderNumber: order.orderNumber,
						reason: "🟡 Бүс баталгаажуулах (доорх товчоор сонгоно уу)",
					});
					continue;
				}
				if (decision.kind === "skip") {
					skipped.push({ orderNumber: order.orderNumber, reason: decision.reason });
					continue;
				}
				zoneId = decision.zoneId;
				autoZoneName = decision.zoneName;
			}

			try {
				await client.order.shipOrder.mutate({ addressZoneId: zoneId, orderId: order.id });
				shipped.push(order.orderNumber);
				if (autoZoneName !== null) {
					autoResolved.push({ orderNumber: order.orderNumber, zoneName: autoZoneName });
				}
			} catch (error) {
				skipped.push({
					orderNumber: order.orderNumber,
					reason: error instanceof Error ? error.message : "илгээхэд алдаа гарлаа",
				});
			}
		}

		if (!result.pagination.hasNextPage) {
			break;
		}
	}

	return { autoResolved, shipped, skipped, yellowNeedsPick };
};

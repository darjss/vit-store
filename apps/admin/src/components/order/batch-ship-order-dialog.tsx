import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { mutationErrorMessage } from "@/lib/mutation-error";
import { trpc } from "@/utils/trpc";
import { DeliveryZoneSelect } from "./delivery-zone-select";
import { ZonesQueryNotice, ZoneSuggestionPanel } from "./zone-suggestion-panel";

interface BatchShipOrder {
	address: string;
	addressZoneId?: number;
	customerPhone?: number | string;
	id: number;
	orderNumber: string;
}

export interface BatchShipResult {
	failed: Array<{
		message: string;
		orderId: number;
		orderNumber: string;
	}>;
	total: number;
}

interface BatchShipOrderDialogProps {
	onComplete: (result: BatchShipResult) => void | Promise<void>;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	orders: Array<BatchShipOrder>;
}

function BatchShipOrderDialogContent({
	onComplete,
	onOpenChange,
	orders,
}: Omit<BatchShipOrderDialogProps, "open">) {
	const [pickedZoneIds, setPickedZoneIds] = useState<Record<number, number | undefined>>({});
	const [isSending, setIsSending] = useState(false);
	const zonesQuery = useQuery({
		...trpc.order.getDeliveryAddressZones.queryOptions(),
		staleTime: 1000 * 60 * 60 * 24,
	});
	const batchItems = orders
		.filter((order) => order.address.trim().length >= 4)
		.slice(0, 30)
		.map((order) => ({
			address: order.address.trim(),
			customerPhone: order.customerPhone,
			orderId: order.id,
		}));
	const batchResolveQuery = useQuery({
		...trpc.order.resolveZonesBatch.queryOptions({ items: batchItems }),
		enabled: batchItems.length > 0,
		retry: false,
		staleTime: 1000 * 60 * 10,
	});
	const shipOrder = useMutation(trpc.order.shipOrder.mutationOptions());

	const resolutionByOrderId = new Map(
		(batchResolveQuery.data?.results ?? []).map((row) => [row.orderId, row.resolution]),
	);
	const effectiveZoneId = (order: BatchShipOrder): number | undefined => {
		const picked = pickedZoneIds[order.id];
		if (picked !== undefined) {
			return picked;
		}
		if (order.addressZoneId !== undefined) {
			return order.addressZoneId;
		}
		const res = resolutionByOrderId.get(order.id);
		return res?.lane === "GREEN" && res.recommendedZoneId !== null
			? res.recommendedZoneId
			: undefined;
	};
	const laneCounts = {
		GREEN: [...resolutionByOrderId.values()].filter((r) => r.lane === "GREEN").length,
		RED: [...resolutionByOrderId.values()].filter((r) => r.lane === "RED").length,
		YELLOW: [...resolutionByOrderId.values()].filter((r) => r.lane === "YELLOW").length,
	};

	const zones = zonesQuery.data ?? [];
	const zonesReady = zonesQuery.isSuccess && zones.length > 0;
	const canSubmit =
		zonesReady &&
		orders.length > 0 &&
		orders.every((order) => zones.some((zone) => zone.id === effectiveZoneId(order))) &&
		!isSending;

	const sendWithRetry = async (orderId: number, addressZoneId: number) => {
		let lastMessage = "";
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				await shipOrder.mutateAsync({ addressZoneId, orderId });
				return { ok: true as const };
			} catch (error) {
				lastMessage = error instanceof Error ? mutationErrorMessage(error) : "Алдаа гарлаа";
				if (attempt < 2) {
					await new Promise((resolve) => setTimeout(resolve, 1000));
				}
			}
		}
		return { message: lastMessage, ok: false as const };
	};

	const handleSubmit = async () => {
		if (!canSubmit) {
			return;
		}
		setIsSending(true);
		const failed: BatchShipResult["failed"] = [];

		for (const order of orders) {
			const addressZoneId = effectiveZoneId(order);
			if (addressZoneId === undefined) {
				continue;
			}
			const result = await sendWithRetry(order.id, addressZoneId);
			if (!result.ok) {
				failed.push({
					message: result.message,
					orderId: order.id,
					orderNumber: order.orderNumber,
				});
			}
		}

		await onComplete({ failed, total: orders.length });
		setIsSending(false);
		onOpenChange(false);
	};

	return (
		<DialogContent className="border-border bg-card max-h-[85vh] max-w-[95vw] overflow-y-auto border sm:max-w-2xl">
			<DialogHeader className="px-4 sm:px-6">
				<DialogTitle>TU хүргэлтийн бүс сонгох</DialogTitle>
				<DialogDescription>Захиалга бүрт хаягт нь тохирох бүс сонгоно уу</DialogDescription>
			</DialogHeader>

			<div className="space-y-4 p-4 sm:p-6">
				<ZonesQueryNotice
					isEmpty={zonesQuery.isSuccess && zones.length === 0}
					isError={zonesQuery.isError}
					isLoading={zonesQuery.isLoading}
					onRetry={() => void zonesQuery.refetch()}
				/>

				{batchResolveQuery.isSuccess && resolutionByOrderId.size > 0 ? (
					<div className="border-border bg-muted/50 flex flex-wrap items-center gap-3 border px-3 py-2 text-xs font-medium">
						<span className="text-emerald-700 dark:text-emerald-400">
							GREEN {laneCounts.GREEN} авто
						</span>
						<span className="text-amber-700 dark:text-amber-400">
							YELLOW {laneCounts.YELLOW} сонгох
						</span>
						<span className="text-destructive">RED {laneCounts.RED} шалгах</span>
					</div>
				) : null}

				{orders.map((order) => {
					const zoneValue = effectiveZoneId(order);
					return (
						<div className="border-border bg-background space-y-3 border p-4" key={order.id}>
							<div>
								<p className="font-heading font-black">#{order.orderNumber}</p>
								<p className="text-muted-foreground mt-1 text-sm">
									{order.address || "Хаяг оруулаагүй"}
								</p>
							</div>
							<ZoneSuggestionPanel
								compact
								isLoading={batchResolveQuery.isLoading}
								onSelectZone={(addressZoneId) =>
									setPickedZoneIds((current) => ({
										...current,
										[order.id]: addressZoneId,
									}))
								}
								resolution={resolutionByOrderId.get(order.id)}
								selectedZoneId={zoneValue}
							/>
							<DeliveryZoneSelect
								disabled={!zonesReady || isSending}
								id={`batch-order-${order.id}-delivery-zone`}
								label={`#${order.orderNumber} хүргэлтийн бүс`}
								onValueChange={(addressZoneId) =>
									setPickedZoneIds((current) => ({
										...current,
										[order.id]: addressZoneId,
									}))
								}
								value={zoneValue}
								zones={zones}
							/>
						</div>
					);
				})}
			</div>

			<DialogFooter className="px-4 py-3 sm:px-6" position="static">
				<Button
					disabled={isSending}
					onClick={() => onOpenChange(false)}
					type="button"
					variant="outline"
				>
					Болих
				</Button>
				<Button disabled={!canSubmit} onClick={() => void handleSubmit()} type="button">
					{isSending ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}
					{isSending ? "Илгээж байна..." : "TU руу илгээх"}
				</Button>
			</DialogFooter>
		</DialogContent>
	);
}

export default function BatchShipOrderDialog({
	onComplete,
	onOpenChange,
	open,
	orders,
}: BatchShipOrderDialogProps) {
	const dialogKey = orders.map((order) => `${order.id}:${order.addressZoneId ?? ""}`).join(",");

	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			{open ? (
				<BatchShipOrderDialogContent
					key={dialogKey}
					onComplete={onComplete}
					onOpenChange={onOpenChange}
					orders={orders}
				/>
			) : null}
		</Dialog>
	);
}

import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, MapPin } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { trpc } from "@/utils/trpc";
import { DeliveryZoneSelect } from "./delivery-zone-select";
import { autoGreenZoneId, ZonesQueryNotice, ZoneSuggestionPanel } from "./zone-suggestion-panel";

interface ShipOrderDialogProps {
	address: string;
	addressZoneId?: number;
	customerPhone?: number | string;
	onOpenChange: (open: boolean) => void;
	onSuccess: () => void;
	open: boolean;
	orderId: number;
	orderNumber: string;
}

function ShipOrderDialogContent({
	address,
	addressZoneId,
	customerPhone,
	onOpenChange,
	onSuccess,
	orderId,
	orderNumber,
}: Omit<ShipOrderDialogProps, "open">) {
	const [pickedZoneId, setPickedZoneId] = useState<number | undefined>(undefined);
	const zonesQuery = useQuery({
		...trpc.order.getDeliveryAddressZones.queryOptions(),
		staleTime: 1000 * 60 * 60 * 24,
	});
	const trimmedAddress = address.trim();
	const resolveZoneQuery = useQuery({
		...trpc.order.resolveZone.queryOptions({
			address: trimmedAddress || "UB",
			customerPhone,
		}),
		enabled: trimmedAddress.length >= 4,
		retry: false,
		staleTime: 1000 * 60 * 10,
	});
	const shipOrder = useMutation(
		trpc.order.shipOrder.mutationOptions({
			onSuccess: () => {
				onOpenChange(false);
				onSuccess();
				toast.success("Захиалга TU руу илгээгдлээ");
			},
		}),
	);

	const resolution = resolveZoneQuery.data;
	const selectedZoneId = pickedZoneId ?? addressZoneId ?? autoGreenZoneId(resolution);
	const zones = zonesQuery.data ?? [];
	const zonesReady = zonesQuery.isSuccess && zones.length > 0;
	const canSubmit =
		zonesReady && zones.some((zone) => zone.id === selectedZoneId) && !shipOrder.isPending;
	const submitShip = () => {
		if (selectedZoneId !== undefined) {
			shipOrder.mutate({ addressZoneId: selectedZoneId, orderId });
		}
	};

	return (
		<DialogContent className="border-border bg-card max-h-[85vh] max-w-[95vw] overflow-y-auto border sm:max-w-lg">
			<DialogHeader className="px-4 sm:px-6">
				<DialogTitle>Хүргэлтийн бүс сонгох</DialogTitle>
				<DialogDescription>#{orderNumber} захиалгыг TU руу илгээх</DialogDescription>
			</DialogHeader>

			<div className="space-y-4 p-4 sm:p-6">
				<div className="border-border bg-muted flex gap-2 border p-3 text-sm">
					<MapPin aria-hidden="true" className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
					<p>{address || "Хаяг оруулаагүй"}</p>
				</div>

				<ZonesQueryNotice
					isEmpty={zonesQuery.isSuccess && zones.length === 0}
					isError={zonesQuery.isError}
					isLoading={zonesQuery.isLoading}
					onRetry={() => void zonesQuery.refetch()}
				/>

				<ZoneSuggestionPanel
					isLoading={resolveZoneQuery.isLoading}
					onSelectZone={setPickedZoneId}
					resolution={resolution}
					selectedZoneId={selectedZoneId}
				/>

				<DeliveryZoneSelect
					disabled={!zonesReady || shipOrder.isPending}
					id={`order-${orderId}-delivery-zone`}
					label="Хүргэлтийн бүс"
					onValueChange={setPickedZoneId}
					value={selectedZoneId}
					zones={zones}
				/>

				{shipOrder.isError ? (
					<p className="text-destructive text-sm" role="alert">
						{shipOrder.error.message || "Захиалга илгээж чадсангүй."}
					</p>
				) : null}
			</div>

			<DialogFooter className="px-4 py-3 sm:px-6" position="static">
				<Button
					disabled={shipOrder.isPending}
					onClick={() => onOpenChange(false)}
					type="button"
					variant="outline"
				>
					Болих
				</Button>
				<Button disabled={!canSubmit} onClick={submitShip} type="button">
					{shipOrder.isPending ? (
						<>
							<Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />
							Илгээж байна...
						</>
					) : (
						"TU руу илгээх"
					)}
				</Button>
			</DialogFooter>
		</DialogContent>
	);
}

export default function ShipOrderDialog({
	address,
	addressZoneId,
	customerPhone,
	onOpenChange,
	onSuccess,
	open,
	orderId,
	orderNumber,
}: ShipOrderDialogProps) {
	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			{open ? (
				<ShipOrderDialogContent
					address={address}
					addressZoneId={addressZoneId}
					customerPhone={customerPhone}
					key={`${orderId}:${addressZoneId ?? ""}`}
					onOpenChange={onOpenChange}
					onSuccess={onSuccess}
					orderId={orderId}
					orderNumber={orderNumber}
				/>
			) : null}
		</Dialog>
	);
}

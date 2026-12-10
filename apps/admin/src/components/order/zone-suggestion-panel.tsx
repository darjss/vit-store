import type { ZoneResolutionWire } from "@vit/shared";
import { AlertTriangle, CheckCircle2, HelpCircle, Loader2, MapPin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface ZoneSuggestionPanelProps {
	compact?: boolean;
	isLoading: boolean;
	onSelectZone: (zoneId: number) => void;
	resolution?: ZoneResolutionWire;
	selectedZoneId?: number;
}

const LANE_STYLES = {
	GREEN: {
		badge: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
		box: "border-emerald-500/30 bg-emerald-500/5",
		Icon: CheckCircle2,
		label: "Автомат",
	},
	RED: {
		badge: "border-destructive/40 bg-destructive/10 text-destructive",
		box: "border-destructive/40 bg-destructive/5",
		Icon: AlertTriangle,
		label: "Анхаар",
	},
	YELLOW: {
		badge: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
		box: "border-amber-500/30 bg-amber-500/5",
		Icon: HelpCircle,
		label: "Шалгах",
	},
} as const;

export function autoGreenZoneId(resolution?: ZoneResolutionWire): number | undefined {
	return resolution?.lane === "GREEN" && resolution.recommendedZoneId !== null
		? resolution.recommendedZoneId
		: undefined;
}

export function ZonesQueryNotice({
	isEmpty,
	isError,
	isLoading,
	onRetry,
}: {
	isEmpty: boolean;
	isError: boolean;
	isLoading: boolean;
	onRetry: () => void;
}) {
	if (isLoading) {
		return (
			<output className="text-muted-foreground flex items-center text-sm">
				<Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />
				Хүргэлтийн бүсүүдийг уншиж байна...
			</output>
		);
	}
	if (isError) {
		return (
			<div
				className="text-destructive flex items-center justify-between gap-3 text-sm"
				role="alert"
			>
				<span>Хүргэлтийн бүсүүдийг уншиж чадсангүй.</span>
				<Button onClick={onRetry} size="sm" type="button" variant="outline">
					Дахин оролдох
				</Button>
			</div>
		);
	}
	if (isEmpty) {
		return (
			<p className="text-destructive text-sm" role="alert">
				Одоогоор хүргэлтийн бүс алга байна.
			</p>
		);
	}
	return null;
}

export function ZoneSuggestionPanel({
	compact = false,
	isLoading,
	onSelectZone,
	resolution,
	selectedZoneId,
}: ZoneSuggestionPanelProps) {
	if (isLoading) {
		return (
			<output className="text-muted-foreground flex items-center gap-2 text-xs">
				<Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
				Хаягийг бүс рүү таньж байна...
			</output>
		);
	}
	if (resolution === undefined) {
		return null;
	}

	const style = LANE_STYLES[resolution.lane];
	const { Icon } = style;
	const pct = Math.round(resolution.confidence * 100);
	const isOutOfZone = resolution.mode === "out_of_zone";
	const topCandidates = resolution.candidates.slice(0, 3);

	return (
		<div className={cn("space-y-2 border p-3 text-xs", style.box)}>
			<div className="flex flex-wrap items-center gap-2">
				<span
					className={cn(
						"inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono text-[11px] font-semibold",
						style.badge,
					)}
				>
					<Icon aria-hidden="true" className="h-3 w-3" />
					{resolution.lane} · {isOutOfZone ? "Бүсээс гадна" : `${style.label} ${pct}%`}
				</span>
				{resolution.outsideKm !== null && resolution.outsideKm > 0 ? (
					<span className="text-destructive font-medium tabular-nums">
						TU хилээс {resolution.outsideKm} км гадна
					</span>
				) : null}
				{resolution.pinName !== null ? (
					<span className="text-muted-foreground inline-flex items-center gap-1 truncate">
						<MapPin aria-hidden="true" className="h-3 w-3 shrink-0" />
						<span className="truncate">
							{resolution.pinName}
							{resolution.pinValid ? "" : " (pin таараагүй)"}
						</span>
					</span>
				) : null}
			</div>

			{!compact && resolution.reason ? (
				<p className="text-muted-foreground leading-snug">{resolution.reason}</p>
			) : null}

			{topCandidates.length > 0 && !isOutOfZone ? (
				<div className="flex flex-wrap gap-1.5 pt-0.5">
					{topCandidates.map((candidate) => {
						const isPicked = selectedZoneId === candidate.zoneId;
						return (
							<Button
								className="h-7 px-2 text-xs"
								key={candidate.zoneId}
								onClick={() => onSelectZone(candidate.zoneId)}
								size="sm"
								type="button"
								variant={isPicked ? "default" : "outline"}
							>
								{candidate.zoneName}
							</Button>
						);
					})}
				</div>
			) : null}
		</div>
	);
}

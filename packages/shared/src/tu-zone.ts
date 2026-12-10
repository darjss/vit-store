import * as v from "valibot";

export const zoneLaneSchema = v.picklist(["GREEN", "YELLOW", "RED"]);
export type ZoneLane = v.InferOutput<typeof zoneLaneSchema>;

export const zoneModeSchema = v.picklist([
	"ub_zone",
	"countryside_terminal",
	"out_of_zone",
	"needs_clarification",
]);
export type ZoneMode = v.InferOutput<typeof zoneModeSchema>;

export const fenceStatusSchema = v.picklist(["inside", "edge", "outside", "unknown"]);
export type FenceStatusWire = v.InferOutput<typeof fenceStatusSchema>;

export const zoneCandidateSchema = v.object({
	evidence: v.array(v.string()),
	nearestAnchorKm: v.optional(v.nullable(v.number())),
	score: v.number(),
	zoneId: v.number(),
	zoneName: v.string(),
});
export type ZoneCandidateWire = v.InferOutput<typeof zoneCandidateSchema>;

export const zoneResolutionSchema = v.object({
	candidates: v.array(zoneCandidateSchema),
	confidence: v.number(),
	fenceStatus: fenceStatusSchema,
	lane: zoneLaneSchema,
	mode: zoneModeSchema,
	outsideKm: v.nullable(v.number()),
	pinName: v.nullable(v.string()),
	pinValid: v.boolean(),
	reason: v.string(),
	recommendedZoneId: v.nullable(v.number()),
	recommendedZoneName: v.nullable(v.string()),
});
export type ZoneResolutionWire = v.InferOutput<typeof zoneResolutionSchema>;

export const resolveZoneInputSchema = v.object({
	address: v.pipe(v.string(), v.trim(), v.minLength(1)),
	customerPhone: v.optional(v.nullable(v.union([v.number(), v.string()]))),
});

export const resolveZonesBatchInputSchema = v.object({
	items: v.pipe(
		v.array(
			v.object({
				address: v.pipe(v.string(), v.trim(), v.minLength(1)),
				customerPhone: v.optional(v.nullable(v.union([v.number(), v.string()]))),
				orderId: v.pipe(v.number(), v.integer(), v.minValue(1)),
			}),
		),
		v.maxLength(30),
	),
});

export const resolveZonesBatchResponseSchema = v.object({
	results: v.array(
		v.object({
			orderId: v.number(),
			resolution: zoneResolutionSchema,
		}),
	),
});

// Out-of-UB summer camp / suburb detector shared by messenger & storefront checkout.
export const ZUSLAN_OUT_OF_ZONE_RE =
	/(?:зуслан|zuslan|шарга\s*морьт|sharga\s*morit|бэлх|belkh|belh|сэлх|selkh|selh|гачуурт|gachuurt|налайх|nalai[kh]+|багануур|baganuur|багахангай|биокомбинат|шувуун\s*фабрик|өлзийт|olziit|ulziit|эмээлт|emeelt|тэрэлж|terelj|зуунмод|zuunmod|хөшигийн)/i;

export const isOutOfUbZuslanAddress = (address: string): boolean =>
	ZUSLAN_OUT_OF_ZONE_RE.test(address);

import { generateText, type LanguageModel } from "ai";
import * as v from "valibot";
import {
	classifyFenceStatus,
	extractPlacesQuery,
	type FenceStatus,
	nearestAnchorKmForZone,
	type PlacePin,
	RURAL_ZONE_IDS,
	validatePlacesPin,
} from "./tu-zone-geo";

export type ZoneCandidate = {
	evidence: Array<string>;
	nearestAnchorKm?: number | null;
	score: number;
	zoneId: number;
	zoneName: string;
};

export interface DeliveryZoneInput {
	zoneId: number;
	zoneName: string;
}

export interface ZoneAlias {
	count: number;
	token: string;
}

export interface ZoneKnowledge {
	aliases: Array<ZoneAlias>;
	orderCount: number;
	zoneId: number;
}

export type HistoricalOrderRef = {
	address: string;
	addressZoneId: number;
	customerPhone?: number | string | null;
};

export type ZoneLane = "GREEN" | "YELLOW" | "RED";

export type ZoneMode = "ub_zone" | "countryside_terminal" | "out_of_zone" | "needs_clarification";

export type ZoneResolution = {
	candidates: Array<ZoneCandidate>;
	confidence: number;
	fenceStatus: FenceStatus | "unknown";
	lane: ZoneLane;
	mode: ZoneMode;
	outsideKm: number | null;
	pinName: string | null;
	pinValid: boolean;
	reason: string;
	recommendedZoneId: number | null;
	recommendedZoneName: string | null;
};

export type ResolveZoneDeps = {
	getCachedPin?: (queryKey: string) => PlacePin | null | undefined;
	googleMapsApiKey?: string;
	logResolution?: (entry: {
		address: string;
		confidence: number;
		fenceStatus: string;
		lane: ZoneLane;
		mode: ZoneMode;
		pinName: string | null;
		reason: string;
		zoneId: number | null;
	}) => void;
	model?: LanguageModel;
	setCachedPin?: (queryKey: string, pin: PlacePin | null) => void;
};

const MAX_CANDIDATES = 5;

const LATIN_CYRILLIC_MAP: ReadonlyArray<readonly [RegExp, string]> = [
	[/bayanzurkh|bayanzurh|baynzurh|\bbzd\b/g, "бзд"],
	[/khan[\s-]?uul|han[\s-]?uul|\bhud\b/g, "худ"],
	[/sukhbaatar|suhbaatar|\bsbd\b/g, "сбд"],
	[/bayangol|\bbgd\b/g, "бгд"],
	[/songinokhairkhan|songinohairhan|\bshd\b/g, "схд"],
	[/chingeltei|\bchd\b/g, "чд"],
	[/khotkhon|hothon|xotxon|hotkhon/g, "хотхон"],
	[/khoroolol|horoolol|xoroolol/g, "хороолол"],
	[/khoroo|horoo|xoroo/g, "хороо"],
	[/emneleg|emnelg/g, "эмнэлэг"],
	[/surguul[a-z]*/g, "сургууль"],
	[/delguur[a-z]*/g, "дэлгүүр"],
	[/duureg/g, "дүүрэг"],
	[/davhar|dawhar|davhart|dawhrt|davxar/g, "давхар"],
	[/bair/g, "байр"],
	[/toot/g, "тоот"],
	[/orts/g, "орц"],
	[/hunnu/g, "хүннү"],
	[/zaisan/g, "зайсан"],
	[/yarmag/g, "яармаг"],
	[/nisekh|niseh/g, "нисэх"],
	[/buyant[\s-]?uhaa|buyant[\s-]?ukhaa/g, "буянт-ухаа"],
	[/rapid/g, "рапид"],
	[/sansar/g, "сансар"],
	[/natur/g, "натур"],
	[/narn[iy]+/g, "нарны"],
	[/altai/g, "алтай"],
	[/modn[iy]+\s*2/g, "модны 2"],
	[/chuxag\s*2|chuhag\s*2/g, "чухаг 2"],
	[/chuxag|chuhag/g, "чухаг"],
	[/ulaan\s*huaran|ulaankhuaran/g, "улаанхуаран"],
	[/hugjim\s*bujig|khugjim\s*bujig/g, "хөгжим бүжгийн коллеж"],
	[/sunday\s*1/g, "сандей 1"],
	[/sunday\s*2/g, "сандей 2"],
	[/sunday/g, "сандей"],
	[/darhan|darkhan/g, "дархан"],
	[/erdenet/g, "эрдэнэт"],
	[/arhangai|arkhangai/g, "архангай"],
	[/uvurkhangai|ovorkhangai/g, "өвөрхангай"],
	[/huvsgul|khovsgol|khuvsgul/g, "хөвсгөл"],
	[/sharga\s*morit/g, "шарга морьт"],
	[/zuslan/g, "зуслан"],
	[/vokzal|wokzal/g, "вокзал"],
	[/sapporo|saporo/g, "саппоро"],
	[/botanik|batonik/g, "ботаник"],
	[/tenger\s*plaza/g, "тэнгэр плаза"],
	[/shunshig/g, "шүншиг"],
	[/tumennast/g, "түмэннаст"],
	[/japan\s*town/g, "жапан таун"],
	[/king\s*tower/g, "кинг тауэр"],
	[/river\s*garden/g, "ривер гарден"],
	[/time\s*square/g, "тайм сквер"],
	[/sky\s*garden/g, "скай гарден"],
	[/viva\s*city/g, "вива сити"],
	[/marshal/g, "маршал"],
	[/crystal/g, "кристал"],
	[/bayanmongol/g, "баянмонгол"],
	[/elizabeth/g, "элизабет"],
	[/home\s*plaza/g, "хоум плаза"],
	[/shangri[\s-]?la/g, "шангрила"],
	[/bluesky|blue\s*sky/g, "блюскай"],
	[/unaa/g, "унаа"],
	[/avtobus[a-z]*/g, "автобус"],
	[/tsirk|cirk/g, "цирк"],
	[/tengis/g, "тэнгис"],
	[/gandan/g, "гандан"],
	[/bichil/g, "бичил"],
	[/zuragt/g, "зурагт"],
	[/harhorin|kharkhorin/g, "хархорин"],
	[/sharhad|sharkhad/g, "шархад"],
	[/bayanhoshuu|bayankhoshuu/g, "баянхошуу"],
	[/dari\s*eh|dari\s*ekh/g, "дарь эх"],
	[/hailast|khailaast/g, "хайлааст"],
	[/jukov|zhukov|jukow/g, "жуков"],
	[/ofitser|officer/g, "офицер"],
	[/tsagaanhuaran|tsagaankhuaran/g, "цагаанхуаран"],
	[/haldvart|khaldvart/g, "халдварт"],
	[/dunjingarav/g, "дүнжингарав"],
	[/ogoomor|uguumur/g, "өгөөмөр"],
	[/misheel/g, "мишээл"],
	[/bogd\s*ar/g, "богд ар"],
	[/батоник/g, "ботаник"],
	[/сапоро/g, "саппоро"],
	[/хунну/g, "хүннү"],
	[/дүнжин\s*гарав/g, "дүнжингарав"],
	[/баян\s*зүрх/g, "баянзүрх"],
	[/хан\s*уул/g, "хан-уул"],
	[/баян\s*гол/g, "баянгол"],
	[/сонгино\s*хайрхан/g, "сонгинохайрхан"],
];

const STOP = new Set([
	"байр",
	"тоот",
	"орц",
	"давхар",
	"давхарт",
	"floor",
	"утас",
	"utas",
	"хотхон",
	"hothon",
	"дүүрэг",
	"хороо",
	"талд",
	"ард",
	"урд",
	"хойно",
	"баруун",
	"зүүн",
	"хажууд",
	"дэргэд",
	"эсрэг",
	"замын",
	"ороод",
	"орж",
	"ирнэ",
	"дугаар",
	"улаанбаатар",
	"хот",
	"монгол",
	"код",
	"үүдний",
	"хаалга",
	"цагаас",
	"хойш",
	"ажлын",
	"цагаар",
	"р",
	"н",
	"ийн",
	"ын",
	"тай",
	"тэй",
	"той",
	"руу",
	"рүү",
	"дээр",
	"доор",
]);

const LANDMARK_NUMS = new Set([
	"1",
	"2",
	"3",
	"4",
	"5",
	"7",
	"10",
	"13",
	"14",
	"21",
	"24",
	"25",
	"52",
	"64",
	"84",
	"100",
	"120",
	"220",
	"2222",
]);

const ZUSLAN_RE =
	/(?:зуслан|шарга\s*морьт|бэлх|сэлх|гачуурт|налайх|багануур|багахангай|биокомбинат|шувуун\s*фабрик|өлзийт|эмээлт|тэрэлж|зуунмод|хөшигийн)/i;

const RURAL_AIMAG_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
	[
		/(?:архангай|өвөрхангай|хөвсгөл|булган|завхан|увс|ховд|баян-?өлгий|баянөлгий|говь-?алтай|баянхонгор|сэлэнгэ|шинэ\s*драгон)/i,
		29,
	],
	[/(?:дархан|эрдэнэт)/i, 29],
	[/(?:хэнтий|дорнод|сүхбаатар\s*аймаг)/i, 32],
	[/(?:өмнөговь|дундговь|дорноговь|замын-?үүд|сайшан)/i, 31],
];

export const normalizeUbAddress = (raw: string): string => {
	let s = raw.toLowerCase();
	for (const [pattern, replacement] of LATIN_CYRILLIC_MAP) {
		s = s.replaceAll(pattern, replacement);
	}
	return s
		.replaceAll(/\b\d{8}\b/g, " ")
		.replaceAll(/(?:үүдний|орцны)\s*код\s*\S+/gi, " ")
		.replaceAll(/[^\p{L}\p{N}\s-]+/gu, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
};

export const addressTokens = (raw: string): Array<string> => {
	const parts = normalizeUbAddress(raw).split(" ").filter(Boolean);
	const tokens: Array<string> = [];
	for (const part of parts) {
		const clean = part.replaceAll(/^-+|-+$/g, "");
		if (clean.length === 0) {
			continue;
		}
		if (/^\d+$/.test(clean)) {
			if (LANDMARK_NUMS.has(clean)) {
				tokens.push(clean);
			}
			continue;
		}
		if (clean.length < 2 || STOP.has(clean)) {
			continue;
		}
		tokens.push(clean);
	}
	const bigrams: Array<string> = [];
	for (let i = 0; i < tokens.length - 1; i++) {
		const a = tokens[i];
		const b = tokens[i + 1];
		if (a !== undefined && b !== undefined) {
			bigrams.push(`${a}_${b}`);
		}
	}
	return [...tokens, ...bigrams];
};

const tokenJaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
	if (a.size === 0 || b.size === 0) {
		return 0;
	}
	let overlap = 0;
	for (const token of a) {
		if (b.has(token)) {
			overlap += 1;
		}
	}
	return overlap / Math.max(1, a.size + b.size - overlap);
};

export type RuralCandidate = {
	isRural: boolean;
	suggestedZoneId?: number;
};

export const detectRuralCandidate = (raw: string): RuralCandidate => {
	const norm = normalizeUbAddress(raw);
	const hasUbContext =
		/(?:зогсдог|талд|хажууд|ард|урд|центр|center|төв|байр|тоот|орц|давхар|бгд|бзд|худ|сбд|схд|чд|хороолол|хотхон)/i.test(
			norm,
		);
	const explicitBusDrop =
		/(?:автобус(?:анд|нд|т)|унаа(?:нд|д)\s*(?:тави|өг|явуул)|орон\s*нутаг)/i.test(norm);

	for (const [pattern, zoneId] of RURAL_AIMAG_PATTERNS) {
		if (pattern.test(norm)) {
			if (explicitBusDrop || !hasUbContext) {
				return { isRural: true, suggestedZoneId: zoneId };
			}
			return { isRural: false };
		}
	}
	if (explicitBusDrop) {
		return { isRural: true, suggestedZoneId: 29 };
	}
	return { isRural: false };
};

export const rankZoneCandidates = (
	addressText: string,
	zones: Array<DeliveryZoneInput>,
	knowledge: Array<ZoneKnowledge> = [],
): Array<ZoneCandidate> => {
	const target = new Set(addressTokens(addressText));
	const knowledgeById = new Map(knowledge.map((k) => [k.zoneId, k]));
	const rural = detectRuralCandidate(addressText);

	const scored = zones.map((zone) => {
		const evidence: Array<string> = [];
		let score = 0;

		if (rural.isRural && rural.suggestedZoneId === zone.zoneId) {
			score += 18;
			evidence.push("орон нутгийн унааны бүс");
		}
		if (!rural.isRural && RURAL_ZONE_IDS.has(zone.zoneId)) {
			score -= 8;
		}

		const nameOverlap = addressTokens(zone.zoneName).filter((t) => target.has(t));
		if (nameOverlap.length > 0) {
			score += nameOverlap.length * 3.5;
			evidence.push(`нэр таарч байна: ${nameOverlap.slice(0, 4).join(", ")}`);
		}

		const k = knowledgeById.get(zone.zoneId);
		if (k !== undefined) {
			const aliasOverlap = k.aliases.filter((a) => target.has(a.token)).slice(0, 5);
			if (aliasOverlap.length > 0) {
				score += aliasOverlap.reduce((sum, a) => sum + Math.min(3, a.count), 0);
				evidence.push(
					`түүхэн захиалгатай таарч байна: ${aliasOverlap.map((a) => a.token).join(", ")}`,
				);
			}
			score += Math.log1p(k.orderCount) * 0.05;
		}

		return {
			evidence,
			score,
			zoneId: zone.zoneId,
			zoneName: zone.zoneName,
		} satisfies ZoneCandidate;
	});

	const matched = scored
		.filter((c) => c.score > 0)
		.sort((a, b) => b.score - a.score || a.zoneId - b.zoneId);
	if (matched.length === 0) {
		return scored.sort((a, b) => b.score - a.score || a.zoneId - b.zoneId).slice(0, MAX_CANDIDATES);
	}
	return matched.slice(0, MAX_CANDIDATES);
};

const normalizePhone = (phone: number | string | null | undefined): string =>
	phone === undefined || phone === null ? "" : String(phone).replaceAll(/\D/g, "");

// Stage 0 exact repeat-phone or unanimous historical complex memory lock.
const checkStage0Lock = (
	address: string,
	customerPhone: number | string | null | undefined,
	history: ReadonlyArray<HistoricalOrderRef>,
	validZones: ReadonlyMap<number, string>,
): { lockReason: string; zoneId: number } | null => {
	const targetTokens = new Set(addressTokens(address));
	if (targetTokens.size === 0 || history.length === 0) {
		return null;
	}

	const targetPhone = normalizePhone(customerPhone);
	if (targetPhone.length >= 6) {
		for (const item of history) {
			if (
				normalizePhone(item.customerPhone) !== targetPhone ||
				!validZones.has(item.addressZoneId)
			) {
				continue;
			}
			const sim = tokenJaccard(targetTokens, new Set(addressTokens(item.address)));
			if (sim >= 0.48) {
				return {
					lockReason: `repeat_customer(sim=${sim.toFixed(2)})`,
					zoneId: item.addressZoneId,
				};
			}
		}
	}

	const highMatches = new Map<number, number>();
	for (const item of history) {
		if (!validZones.has(item.addressZoneId)) {
			continue;
		}
		const sim = tokenJaccard(targetTokens, new Set(addressTokens(item.address)));
		if (sim >= 0.58) {
			highMatches.set(item.addressZoneId, (highMatches.get(item.addressZoneId) ?? 0) + 1);
		}
	}
	if (highMatches.size === 1) {
		const first = [...highMatches.entries()][0];
		if (first !== undefined && first[1] >= 2) {
			return {
				lockReason: `unanimous_history(n=${first[1]})`,
				zoneId: first[0],
			};
		}
	}
	return null;
};

const placesResponseSchema = v.object({
	places: v.optional(
		v.array(
			v.object({
				displayName: v.optional(v.object({ text: v.string() })),
				formattedAddress: v.optional(v.string()),
				id: v.string(),
				location: v.optional(v.object({ latitude: v.number(), longitude: v.number() })),
			}),
		),
	),
});

const searchPlacesNew = async (
	query: string,
	apiKey: string,
	deps: Pick<ResolveZoneDeps, "getCachedPin" | "setCachedPin">,
): Promise<PlacePin | null> => {
	const cacheKey = query.trim().toLowerCase();
	const cached = deps.getCachedPin?.(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	try {
		const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
			body: JSON.stringify({
				locationBias: {
					circle: { center: { latitude: 47.9184, longitude: 106.9177 }, radius: 25_000 },
				},
				maxResultCount: 3,
				textQuery: query,
			}),
			headers: {
				"Content-Type": "application/json",
				"X-Goog-Api-Key": apiKey,
				"X-Goog-FieldMask": "places.id,places.displayName,places.location,places.formattedAddress",
			},
			method: "POST",
		});
		if (!res.ok) {
			return null;
		}
		const parsed = v.safeParse(placesResponseSchema, await res.json());
		if (!parsed.success) {
			return null;
		}
		const first = parsed.output.places?.[0];
		const pin: PlacePin | null =
			first?.location !== undefined
				? {
						formattedAddress: first.formattedAddress ?? "",
						id: first.id,
						lat: first.location.latitude,
						lng: first.location.longitude,
						name: first.displayName?.text ?? query,
					}
				: null;
		deps.setCachedPin?.(cacheKey, pin);
		return pin;
	} catch {
		return null;
	}
};

const scoreStage1Spatial = (
	address: string,
	zones: Array<DeliveryZoneInput>,
	knowledge: Array<ZoneKnowledge>,
	validPin: PlacePin | null,
): Array<ZoneCandidate> => {
	const base = rankZoneCandidates(address, zones, knowledge);
	if (validPin === null) {
		return base;
	}

	const byZone = new Map<number, ZoneCandidate>();
	for (const zone of zones) {
		byZone.set(zone.zoneId, {
			evidence: [],
			nearestAnchorKm: null,
			score: 0,
			zoneId: zone.zoneId,
			zoneName: zone.zoneName,
		});
	}
	for (const c of base) {
		byZone.set(c.zoneId, { ...c, evidence: [...c.evidence] });
	}

	const pinCoord = [validPin.lat, validPin.lng] as const;
	for (const c of byZone.values()) {
		if (RURAL_ZONE_IDS.has(c.zoneId)) {
			continue;
		}
		const km = nearestAnchorKmForZone(pinCoord, c.zoneId);
		c.nearestAnchorKm = km === null ? null : Number(km.toFixed(2));
		if (km !== null) {
			c.score += 24 / (0.35 + km * km);
			if (km <= 1.2) {
				c.evidence.push(`газрын зураг: ${km.toFixed(2)}км`);
			}
		}
	}

	return [...byZone.values()]
		.sort((a, b) => b.score - a.score || a.zoneId - b.zoneId)
		.slice(0, MAX_CANDIDATES);
};

const terraResponseSchema = v.object({
	confidence: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
	mode: v.picklist(["ub_zone", "countryside_terminal", "out_of_zone", "needs_clarification"]),
	pinValid: v.boolean(),
	reason: v.string(),
	runnerUpZoneId: v.nullable(v.number()),
	zoneId: v.nullable(v.number()),
});

type TerraOutput = v.InferOutput<typeof terraResponseSchema>;

const parseTerraResponse = (text: string): TerraOutput | null => {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		return null;
	}
	try {
		const parsed = v.safeParse(terraResponseSchema, JSON.parse(text.slice(start, end + 1)));
		return parsed.success ? parsed.output : null;
	} catch {
		return null;
	}
};

const buildTerraPrompt = (input: {
	address: string;
	candidates: ReadonlyArray<ZoneCandidate>;
	fenceStatus: FenceStatus | "unknown";
	outsideKm: number | null;
	pinCheckReason: string | null;
	pinCheckValid: boolean;
	rawPin: PlacePin | null;
	zones: ReadonlyArray<DeliveryZoneInput>;
}): string => {
	const topCandidatesText = input.candidates
		.map(
			(c) =>
				`  - Zone ${c.zoneId}: "${c.zoneName}" (score=${c.score.toFixed(1)}, anchor=${c.nearestAnchorKm ?? "?"}km)`,
		)
		.join("\n");
	const allUrban = input.zones
		.filter((z) => !RURAL_ZONE_IDS.has(z.zoneId))
		.map((z) => `${z.zoneId}:${z.zoneName}`)
		.join(" | ");
	const ruralList = input.zones
		.filter((z) => RURAL_ZONE_IDS.has(z.zoneId))
		.map((z) => `  - Zone ${z.zoneId}: "${z.zoneName}"`)
		.join("\n");

	let pinLine = "NO PIN FOUND";
	if (input.rawPin !== null) {
		pinLine = input.pinCheckValid
			? `"${input.rawPin.name}" | ${input.rawPin.formattedAddress} | (${input.rawPin.lat.toFixed(4)}, ${input.rawPin.lng.toFixed(4)}) | fence=${input.fenceStatus}${input.outsideKm !== null && input.outsideKm > 0 ? ` (${input.outsideKm}km outside)` : ""}`
			: `REJECTED (${input.pinCheckReason ?? "invalid"}): raw pin "${input.rawPin.name}" — DO NOT TRUST`;
	}

	return `You are a Ulaanbaatar courier dispatcher for TU Delivery. Pick the exact TU delivery zoneId for this address.

Customer address: "${input.address}"
Google Places pin: ${pinLine}

Top ranked UB TU zones:
${topCandidatesText}

All UB urban TU zones:
${allUrban}

Countryside bus/train terminal zones (use ONLY for rural aimag / "унаанд тавих" / "автобусанд", NEVER for UB addresses near a bus stop):
${ruralList}

Rules:
0. PIN VERIFICATION FIRST: Check whether the Google pin matches the customer address, UB district (БЗД/ХУД/БГД/СБД/СХД/ЧД), and exact branch/complex (e.g. Home Plaza 1 z12 vs Home Plaza 2 z37, Чухаг-1 z36 vs Чухаг-2 z14, Dragon Terminal vs Вокзал TM center z25). If rejected or mismatched, set pinValid=false and ignore the pin.
1. If зуслан (Шарга морьт, Гачуурт, Бэлх, Сэлх, Налайх, Өлзийт, Тэрэлж) or valid pin is >0.5km outside TU's fence (fence=outside) and not an aimag bus drop, set mode="out_of_zone" and zoneId=null.
2. If shipping to an aimag, set mode="countryside_terminal" and pick 29-33 (west/north & Darkhan/Erdenet -> 29, east -> 32, south -> 31, train/Замын-Үүд -> 33; if Darkhan/Erdenet omits dragon vs train, set confidence <= 0.85).
3. If UB delivery, pick the single best urban zoneId and put adjacent border zone in runnerUpZoneId with confidence <= 0.88 if on a boundary.
4. Reply ONLY as strict JSON: {"pinValid":boolean,"mode":"ub_zone"|"countryside_terminal"|"out_of_zone"|"needs_clarification","zoneId":number|null,"runnerUpZoneId":number|null,"confidence":0..1,"reason":"short"}`;
};

const askTerraZone = async (model: LanguageModel, prompt: string): Promise<TerraOutput | null> => {
	try {
		const { text } = await generateText({
			model,
			prompt,
			providerOptions: { openai: { reasoningEffort: "low" } },
		});
		return parseTerraResponse(text);
	} catch {
		return null;
	}
};

const mergeTopCandidates = (
	primaryId: number | null,
	runnerUpId: number | null,
	stage1: ReadonlyArray<ZoneCandidate>,
	zoneById: ReadonlyMap<number, string>,
): Array<ZoneCandidate> => {
	const out: Array<ZoneCandidate> = [];
	const seen = new Set<number>();
	const pushId = (id: number | null, boost: number, note: string) => {
		if (id === null || seen.has(id)) {
			return;
		}
		const name = zoneById.get(id);
		if (name === undefined) {
			return;
		}
		seen.add(id);
		const existing = stage1.find((c) => c.zoneId === id);
		out.push({
			evidence: existing ? [...existing.evidence, note] : [note],
			nearestAnchorKm: existing?.nearestAnchorKm ?? null,
			score: (existing?.score ?? 10) + boost,
			zoneId: id,
			zoneName: name,
		});
	};
	pushId(primaryId, 20, "terra сонголт");
	pushId(runnerUpId, 10, "дараагийн хувилбар");
	for (const c of stage1) {
		if (!seen.has(c.zoneId)) {
			seen.add(c.zoneId);
			out.push(c);
		}
	}
	return out.slice(0, MAX_CANDIDATES);
};

const computeLane = (input: {
	confidence: number;
	fenceStatus: FenceStatus | "unknown";
	mode: ZoneMode;
	pinVerified: boolean;
	recommendedZoneId: number | null;
	s0Locked: boolean;
	stage1TopId: number | null;
}): ZoneLane => {
	if (
		input.mode === "out_of_zone" ||
		input.mode === "needs_clarification" ||
		input.confidence < 0.72
	) {
		return "RED";
	}
	if (input.s0Locked) {
		return "GREEN";
	}
	if (input.mode === "countryside_terminal" && input.confidence >= 0.95) {
		return "GREEN";
	}
	const agreesWithStage1 =
		input.pinVerified &&
		input.recommendedZoneId !== null &&
		input.recommendedZoneId === input.stage1TopId &&
		input.confidence >= 0.9 &&
		input.fenceStatus !== "outside";
	return agreesWithStage1 ? "GREEN" : "YELLOW";
};

const emitResolution = (
	address: string,
	result: ZoneResolution,
	deps: ResolveZoneDeps,
): ZoneResolution => {
	deps.logResolution?.({
		address,
		confidence: result.confidence,
		fenceStatus: result.fenceStatus,
		lane: result.lane,
		mode: result.mode,
		pinName: result.pinName,
		reason: result.reason,
		zoneId: result.recommendedZoneId,
	});
	return result;
};

const fetchPinAndFence = async (address: string, isRural: boolean, deps: ResolveZoneDeps) => {
	const apiKey = deps.googleMapsApiKey;
	const rawPin =
		!isRural && apiKey !== undefined && apiKey.length > 0
			? await searchPlacesNew(extractPlacesQuery(address), apiKey, deps)
			: null;
	const pinCheck = validatePlacesPin(address, rawPin);
	const validPin = pinCheck.valid ? rawPin : null;
	const fence =
		validPin !== null
			? classifyFenceStatus([validPin.lat, validPin.lng])
			: { fenceStatus: "unknown" as const, outsideKm: null };
	return { fence, pinCheck, rawPin, validPin };
};

const resolveFallbackMode = (
	isZuslan: boolean,
	fenceStatus: FenceStatus | "unknown",
	isRural: boolean,
): ZoneMode => {
	if (isZuslan || fenceStatus === "outside") {
		return "out_of_zone";
	}
	return isRural ? "countryside_terminal" : "ub_zone";
};

const resolveRecommendedZoneId = (
	mode: ZoneMode,
	terra: TerraOutput | null,
	stage1TopId: number | null,
	zoneById: ReadonlyMap<number, string>,
): number | null => {
	if (mode === "out_of_zone") {
		return null;
	}
	if (terra?.zoneId !== undefined && terra.zoneId !== null && zoneById.has(terra.zoneId)) {
		return terra.zoneId;
	}
	return stage1TopId;
};

const resolveReason = (
	terra: TerraOutput | null,
	fenceStatus: FenceStatus | "unknown",
	outsideKm: number | null,
	validPin: PlacePin | null,
): string => {
	if (terra !== null) {
		return terra.reason;
	}
	if (fenceStatus === "outside") {
		return `fence_outside:${outsideKm ?? 0}km`;
	}
	return validPin !== null ? `spatial:${validPin.name}` : "token_fallback";
};

type PinAndFenceResult = Awaited<ReturnType<typeof fetchPinAndFence>>;

const buildStage0Resolution = (
	lock: { lockReason: string; zoneId: number },
	pinInfo: PinAndFenceResult,
	stage1: ReadonlyArray<ZoneCandidate>,
	zoneById: ReadonlyMap<number, string>,
): ZoneResolution => ({
	candidates: mergeTopCandidates(lock.zoneId, null, stage1, zoneById),
	confidence: 0.99,
	fenceStatus: pinInfo.fence.fenceStatus,
	lane: "GREEN",
	mode: RURAL_ZONE_IDS.has(lock.zoneId) ? "countryside_terminal" : "ub_zone",
	outsideKm: pinInfo.fence.outsideKm,
	pinName: pinInfo.rawPin?.name ?? null,
	pinValid: pinInfo.pinCheck.valid,
	reason: lock.lockReason,
	recommendedZoneId: lock.zoneId,
	recommendedZoneName: zoneById.get(lock.zoneId) ?? null,
});

const lookupZoneName = (id: number | null, zoneById: ReadonlyMap<number, string>): string | null =>
	id === null ? null : (zoneById.get(id) ?? null);

const resolveConfidence = (terra: TerraOutput | null, validPin: PlacePin | null): number => {
	if (terra !== null) {
		return terra.confidence;
	}
	return validPin !== null ? 0.78 : 0.55;
};

const buildStage2Resolution = (params: {
	isRural: boolean;
	isZuslan: boolean;
	pinInfo: PinAndFenceResult;
	stage1: ReadonlyArray<ZoneCandidate>;
	terra: TerraOutput | null;
	zoneById: ReadonlyMap<number, string>;
}): ZoneResolution => {
	const { fence, pinCheck, rawPin, validPin } = params.pinInfo;
	const { terra, zoneById } = params;
	const stage1TopId = params.stage1[0]?.zoneId ?? null;
	const pinVerified = pinCheck.valid && (terra === null || terra.pinValid);
	const mode =
		terra === null
			? resolveFallbackMode(params.isZuslan, fence.fenceStatus, params.isRural)
			: terra.mode;
	const recommendedZoneId = resolveRecommendedZoneId(mode, terra, stage1TopId, zoneById);
	const confidence = resolveConfidence(terra, validPin);

	return {
		candidates: mergeTopCandidates(
			recommendedZoneId,
			terra === null ? null : terra.runnerUpZoneId,
			params.stage1,
			zoneById,
		),
		confidence,
		fenceStatus: fence.fenceStatus,
		lane: computeLane({
			confidence,
			fenceStatus: fence.fenceStatus,
			mode,
			pinVerified,
			recommendedZoneId,
			s0Locked: false,
			stage1TopId,
		}),
		mode,
		outsideKm: fence.outsideKm,
		pinName: rawPin === null ? null : rawPin.name,
		pinValid: pinVerified,
		reason: resolveReason(terra, fence.fenceStatus, fence.outsideKm, validPin),
		recommendedZoneId,
		recommendedZoneName: lookupZoneName(recommendedZoneId, zoneById),
	};
};

export const resolveDeliveryZone = async (
	input: {
		address: string;
		customerPhone?: number | string | null;
		history?: ReadonlyArray<HistoricalOrderRef>;
		knowledge?: Array<ZoneKnowledge>;
		zones: Array<DeliveryZoneInput>;
	},
	deps: ResolveZoneDeps = {},
): Promise<ZoneResolution> => {
	const zoneById = new Map(input.zones.map((z) => [z.zoneId, z.zoneName]));
	const s0Lock = checkStage0Lock(input.address, input.customerPhone, input.history ?? [], zoneById);
	const rural = detectRuralCandidate(input.address);
	const isZuslan = ZUSLAN_RE.test(normalizeUbAddress(input.address));
	const pinInfo = await fetchPinAndFence(input.address, rural.isRural, deps);
	const stage1 = scoreStage1Spatial(
		input.address,
		input.zones,
		input.knowledge ?? [],
		pinInfo.validPin,
	);

	// Fast path: Stage 0 exact memory lock (100% precision on holdout) when not out-of-fence.
	if (s0Lock !== null && pinInfo.fence.fenceStatus !== "outside" && !isZuslan) {
		return emitResolution(
			input.address,
			buildStage0Resolution(s0Lock, pinInfo, stage1, zoneById),
			deps,
		);
	}

	// Stage 2: pin-verified gpt-6.1-terra reasoner (skipped only if model unavailable).
	const terra =
		deps.model !== undefined
			? await askTerraZone(
					deps.model,
					buildTerraPrompt({
						address: input.address,
						candidates: stage1,
						fenceStatus: pinInfo.fence.fenceStatus,
						outsideKm: pinInfo.fence.outsideKm,
						pinCheckReason: pinInfo.pinCheck.reason,
						pinCheckValid: pinInfo.pinCheck.valid,
						rawPin: pinInfo.rawPin,
						zones: input.zones,
					}),
				)
			: null;

	return emitResolution(
		input.address,
		buildStage2Resolution({
			isRural: rural.isRural,
			isZuslan,
			pinInfo,
			stage1,
			terra,
			zoneById,
		}),
		deps,
	);
};

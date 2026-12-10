export type LatLng = readonly [lat: number, lng: number];

export type FenceStatus = "inside" | "edge" | "outside";

export type FenceClassification = {
	fenceStatus: FenceStatus;
	outsideKm: number;
};

export type PinValidation = {
	reason: string | null;
	valid: boolean;
};

type DistrictBounds = {
	maxLat: number;
	maxLng: number;
	minLat: number;
	minLng: number;
};

export type PlacePin = {
	formattedAddress: string;
	id: string;
	lat: number;
	lng: number;
	name: string;
};

export type UbDistrict = "бзд" | "худ" | "бгд" | "сбд" | "схд" | "чд";

// Official 28-vertex clockwise concave TU Delivery polygon digitized from
// delivery-zone.png (excludes БГД-20/ТЭЦ-4, Чингэлтэй north, Амгалан/Sky
// Resort, and Ар Зайсан/Bogd Mt notches).
export const TU_OFFICIAL_FENCE: ReadonlyArray<LatLng> = [
	[47.9683, 106.9172], // 7 буудал
	[47.9527, 106.9453], // Дарь-Эх / 127-р сургууль
	[47.9496, 106.9674], // Монел
	[47.9355, 107.011], // Шархад
	[47.9123, 107.0011], // Ботаник троллейбус зогсоол
	[47.9058, 106.9478], // Дүнжингарав худалдааны төв
	[47.8851, 106.9503], // Их тэнгэр уулзвар
	[47.867, 106.9031], // Зайсан эцэс
	[47.8865, 106.906], // Зайсан гүүр
	[47.886, 106.88], // Богд Хаан / ХУД-3 south
	[47.8745, 106.854], // Hunnu Mall south
	[47.8552, 106.8293], // Нүхт пост
	[47.8439, 106.7902], // ЭНЭҮТ-2
	[47.8551, 106.7601], // МИАТ оффис
	[47.8722, 106.8143], // Яармаг дэнж
	[47.8825, 106.8505], // Hunnu Mall north / Туул
	[47.8935, 106.8725], // ХУД-3 / Мишээл north
	[47.9089, 106.8549], // Гурвалжин
	[47.91, 106.7972], // Номин агуулах
	[47.9188, 106.7817], // Толгойтын эцэс
	[47.9315, 106.786], // Толгойт
	[47.9368, 106.8242], // Ханын материал
	[47.9563, 106.8275], // Баянхошуу тойрог
	[47.9508, 106.842], // Баянхошуу жанцан
	[47.9452, 106.8584], // Баянхошуу хөтөл
	[47.9379, 106.8832], // Зурагт CU
	[47.9472, 106.9023], // Нарантуул-2
	[47.9685, 106.9055], // Сарандаваа хийд
];

export const RURAL_ZONE_IDS = new Set([29, 30, 31, 32, 33]);

// Verified Ulaanbaatar landmark anchors for TU Delivery's 32 urban zones.
export const TU_ZONE_ANCHORS = {
	1: [
		[47.9168, 106.9063],
		[47.9172, 106.9122],
		[47.9194, 106.9118],
		[47.9213, 106.9057],
	],
	10: [
		[47.9277, 106.9208],
		[47.9283, 106.9302],
		[47.9234, 106.9242],
	],
	11: [
		[47.932, 106.9278],
		[47.9294, 106.9193],
		[47.9344, 106.9216],
	],
	12: [
		[47.9262, 106.9353],
		[47.9242, 106.9413],
		[47.9188, 106.9357],
	],
	13: [
		[47.9683, 106.9172],
		[47.9408, 106.9318],
		[47.9615, 106.8972],
	],
	14: [
		[47.9111, 106.944],
		[47.9083, 106.9563],
		[47.9059, 106.9457],
	],
	15: [
		[47.912, 106.9549],
		[47.9172, 106.9501],
		[47.9139, 106.9414],
	],
	16: [
		[47.9153, 106.9701],
		[47.9131, 106.974],
	],
	17: [
		[47.9218, 106.9447],
		[47.9217, 106.9521],
		[47.9216, 106.9558],
		[47.9243, 106.9531],
	],
	18: [
		[47.919, 106.964],
		[47.9206, 106.9735],
		[47.916, 106.9719],
	],
	19: [
		[47.9148, 106.9819],
		[47.9123, 107.0011],
		[47.9123, 106.9802],
	],
	2: [
		[47.9227, 106.9044],
		[47.9282, 106.9086],
		[47.9291, 106.9134],
	],
	20: [
		[47.9342, 107.0064],
		[47.9355, 107.011],
		[47.9186, 106.988],
	],
	21: [
		[47.9041, 106.8821],
		[47.9008, 106.8533],
		[47.8957, 106.8658],
	],
	22: [
		[47.9061, 106.8993],
		[47.892, 106.8855],
	],
	23: [
		[47.8722, 106.8143],
		[47.8642, 106.7663],
		[47.8618, 106.7624],
	],
	24: [
		[47.8745, 106.9151],
		[47.9003, 106.9092],
		[47.901, 106.918],
	],
	25: [
		[47.9127, 106.8924],
		[47.9136, 106.8682],
		[47.9146, 106.8783],
		[47.9089, 106.8549],
	],
	26: [
		[47.9152, 106.8866],
		[47.9181, 106.8729],
	],
	27: [
		[47.9233, 106.8672],
		[47.9198, 106.8567],
		[47.9178, 106.8615],
	],
	28: [
		[47.9252, 106.8797],
		[47.9226, 106.8671],
		[47.9349, 106.8855],
		[47.9206, 106.8912],
	],
	3: [
		[47.9131, 106.9046],
		[47.912, 106.9072],
		[47.9146, 106.9143],
	],
	34: [
		[47.9114, 106.835],
		[47.9104, 106.8371],
		[47.9104, 106.8392],
		[47.9129, 106.8524],
	],
	35: [
		[47.9602, 106.8382],
		[47.9368, 106.8242],
		[47.9426, 106.8145],
	],
	36: [
		[47.9205, 106.8168],
		[47.9132, 106.8253],
		[47.91, 106.8136],
	],
	37: [
		[47.9003, 106.944],
		[47.9044, 106.9275],
		[47.9043, 106.9331],
		[47.9064, 106.9409],
		[47.9045, 106.9312],
	],
	4: [
		[47.9137, 106.9217],
		[47.9088, 106.9229],
		[47.9164, 106.9186],
	],
	5: [
		[47.9446, 106.905],
		[47.9291, 106.9134],
	],
	6: [
		[47.9093, 106.9284],
		[47.9125, 106.9338],
	],
	7: [
		[47.9165, 106.9245],
		[47.9178, 106.9354],
		[47.9139, 106.9414],
	],
	8: [
		[47.918, 106.9201],
		[47.9202, 106.9205],
		[47.923, 106.9189],
	],
	9: [
		[47.922, 106.9244],
		[47.9227, 106.9269],
		[47.918, 106.9245],
	],
} as const satisfies Readonly<Record<number, ReadonlyArray<LatLng>>>;

const TU_ZONE_ANCHOR_MAP = new Map<number, ReadonlyArray<LatLng>>(
	Object.entries(TU_ZONE_ANCHORS).map(([id, coords]) => [Number(id), coords]),
);

const EDGE_BUFFER_KM = 0.5;

const GARBAGE_PIN_RE =
	/^(?:гэр|home|tugjrel|түгжрэл|байр|оффис|дэлгүүр|apartment|apartments|house|building|work|office)$/i;

const DISTRICT_BBOX = {
	бгд: { maxLat: 47.945, maxLng: 106.922, minLat: 47.893, minLng: 106.83 },
	бзд: { maxLat: 47.975, maxLng: 107.12, minLat: 47.885, minLng: 106.915 },
	сбд: { maxLat: 48.03, maxLng: 106.955, minLat: 47.9, minLng: 106.895 },
	схд: { maxLat: 48.02, maxLng: 106.895, minLat: 47.885, minLng: 106.68 },
	худ: { maxLat: 47.925, maxLng: 107.01, minLat: 47.82, minLng: 106.72 },
	чд: { maxLat: 48.03, maxLng: 106.935, minLat: 47.905, minLng: 106.865 },
} as const satisfies Readonly<Record<UbDistrict, DistrictBounds>>;

const DISTRICT_PATTERNS: ReadonlyArray<readonly [RegExp, UbDistrict]> = [
	[/\bбзд\b|баян\s*зүрх|bayanzurkh|bayanzurh|baynzurh|\bbzd\b/i, "бзд"],
	[/\bхуд\b|хан[\s-]?уул|khan[\s-]?uul|han[\s-]?uul|\bhud\b/i, "худ"],
	[/\bбгд\b|баян\s*гол|bayangol|\bbgd\b/i, "бгд"],
	[/\bсбд\b|сүхбаатар\s*(?:дүүрэг|\d)|sukhbaatar|suhbaatar|\bsbd\b/i, "сбд"],
	[/\bсхд\b|сонгино\s*хайрхан|songinokhairkhan|songinohairhan|\bshd\b/i, "схд"],
	[/\bчд\b|чингэлтэй|chingeltei|\bchd\b/i, "чд"],
];

export const haversineKm = (a: LatLng, b: LatLng): number => {
	const rad = Math.PI / 180;
	const dLat = (b[0] - a[0]) * rad;
	const dLng = (b[1] - a[1]) * rad;
	const h =
		Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
	return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

export const pointInPolygon = (
	point: LatLng,
	polygon: ReadonlyArray<LatLng> = TU_OFFICIAL_FENCE,
): boolean => {
	let inside = false;
	const [lat, lng] = point;
	for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
		const pi = polygon[i];
		const pj = polygon[j];
		if (pi === undefined || pj === undefined) {
			continue;
		}
		const [yi, xi] = pi;
		const [yj, xj] = pj;
		const crosses = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
		if (crosses) {
			inside = !inside;
		}
	}
	return inside;
};

const distPointToSegmentKm = (p: LatLng, a: LatLng, b: LatLng): number => {
	const cosLat = Math.cos((p[0] * Math.PI) / 180);
	const px = p[1] * 111.32 * cosLat;
	const py = p[0] * 110.57;
	const ax = a[1] * 111.32 * cosLat;
	const ay = a[0] * 110.57;
	const bx = b[1] * 111.32 * cosLat;
	const by = b[0] * 110.57;
	const dx = bx - ax;
	const dy = by - ay;
	const len2 = dx * dx + dy * dy;
	const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

export const distToFenceKm = (
	point: LatLng,
	polygon: ReadonlyArray<LatLng> = TU_OFFICIAL_FENCE,
): number => {
	if (pointInPolygon(point, polygon)) {
		return 0;
	}
	let minKm = Number.POSITIVE_INFINITY;
	for (let i = 0; i < polygon.length; i++) {
		const a = polygon[i];
		const b = polygon[(i + 1) % polygon.length];
		if (a !== undefined && b !== undefined) {
			minKm = Math.min(minKm, distPointToSegmentKm(point, a, b));
		}
	}
	return minKm;
};

export const classifyFenceStatus = (point: LatLng): FenceClassification => {
	const outsideKm = distToFenceKm(point);
	if (outsideKm === 0) {
		return { fenceStatus: "inside", outsideKm: 0 };
	}
	if (outsideKm <= EDGE_BUFFER_KM) {
		return { fenceStatus: "edge", outsideKm: Number(outsideKm.toFixed(2)) };
	}
	return { fenceStatus: "outside", outsideKm: Number(outsideKm.toFixed(2)) };
};

export const nearestAnchorKmForZone = (point: LatLng, zoneId: number): number | null => {
	const anchors = TU_ZONE_ANCHOR_MAP.get(zoneId);
	if (anchors === undefined || anchors.length === 0) {
		return null;
	}
	let best = Number.POSITIVE_INFINITY;
	for (const anchor of anchors) {
		best = Math.min(best, haversineKm(point, anchor));
	}
	return best;
};

export const extractUbDistrict = (rawAddress: string): UbDistrict | null => {
	for (const [pattern, district] of DISTRICT_PATTERNS) {
		if (pattern.test(rawAddress)) {
			return district;
		}
	}
	return null;
};

export const validatePlacesPin = (rawAddress: string, pin: PlacePin | null): PinValidation => {
	if (pin === null) {
		return { reason: "no_pin", valid: false };
	}
	const cleanName = pin.name.trim();
	if (cleanName.length <= 3 || GARBAGE_PIN_RE.test(cleanName)) {
		return { reason: `garbage_poi:${cleanName}`, valid: false };
	}
	const district = extractUbDistrict(rawAddress);
	if (district !== null) {
		const box = DISTRICT_BBOX[district];
		const outsideDistrict =
			pin.lat < box.minLat || pin.lat > box.maxLat || pin.lng < box.minLng || pin.lng > box.maxLng;
		if (outsideDistrict) {
			return {
				reason: `district_mismatch:${district}`,
				valid: false,
			};
		}
	}
	return { reason: null, valid: true };
};

export const extractPlacesQuery = (rawAddress: string): string => {
	let s = rawAddress
		.replaceAll(/батоник/gi, "Ботаник")
		.replaceAll(/сапоро/gi, "Саппоро")
		.replaceAll(/chuxag\s*2|chuhag\s*2/gi, "Чухаг 2 хотхон")
		.replaceAll(/hugjim\s*bujgiin|hugjim\s*bujig/gi, "Хөгжим бүжгийн коллеж")
		.replaceAll(/ulaan\s*huarangiin|ulaan\s*huaran/gi, "Улаанхуаран")
		.replaceAll(/хаяг\s*[:：]/gi, " ")
		.replaceAll(/утас\s*[:：]?\s*[\d\s-]+/gi, " ")
		.replaceAll(/\b\d{8}\b/g, " ")
		.replaceAll(/(?:үүдний|орцны)\s*код\s*\S+/gi, " ")
		.replaceAll(
			/\d+\s*(?:-?[рp])?\s*(?:тоот|toot|орц|orts|давхар|давхарт|davhar|dawhar|davhart|dawhrt|davxar)\b/gi,
			" ",
		)
		.replaceAll(/\b\d+[а-яa-z]?-\d+[а-яa-z]?(?:-\d+)?\b/gi, " ")
		.replaceAll(/\b\d+\s*(?:-?[рp])?\s*(?:байр|bair)\b/gi, " ")
		.replace(/(?:ажлын\s*цагаар|17:00|цагаас\s*хойш).*$/i, " ")
		.replaceAll(/[()[\],;]+/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
	if (s.length > 95) {
		s = s.slice(0, 95).trim();
	}
	if (s.length < 3) {
		s = rawAddress.trim().slice(0, 80);
	}
	return `${s}, Ulaanbaatar`;
};

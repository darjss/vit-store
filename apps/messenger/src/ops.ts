import { mnt } from "./copy";
import type { Env } from "./env";
import { getStoreBackend } from "./backend";
import { withTimeout } from "./store";

const UB_OFFSET_MS = 8 * 60 * 60_000;
const DIGEST_SLOTS: Array<{ hour: number; minute: number; slot: string }> = [
	{ hour: 17, minute: 0, slot: "17:00" },
	{ hour: 22, minute: 0, slot: "22:00" },
];

export type DispatchableOrder = {
	address: string;
	createdAt: Date | string;
	customerPhone: string;
	deliveryProvider?: string;
	id: number;
	notes: string | null;
	orderNumber: string;
	paymentNumber?: string;
	paymentProvider: string;
	paymentStatus: string;
	products: Array<{
		imageUrl?: string;
		name: string;
		price: number;
		productId: number;
		quantity: number;
	}>;
	source?: string | null;
	status: string;
	total: number;
};

export type ActiveHandoffRow = {
	at: number;
	customer_name: string;
	reason: string;
	summary: string;
	thread_id: string;
};

export type ChatSaleStats = {
	imported: number;
	orphanCredits: number;
	orphanTotal: number;
	waiting: number;
};

export const ubClock = (now = Date.now()) => {
	const d = new Date(now + UB_OFFSET_MS);
	const y = d.getUTCFullYear();
	const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	const h = d.getUTCHours();
	const m = d.getUTCMinutes();
	return {
		date: `${y}-${mo}-${day}`,
		hour: h,
		minute: m,
		mmdd: `${mo}/${day}`,
		time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
	};
};

export const dueDigestSlot = (now = Date.now()): string | undefined => {
	const clock = ubClock(now);
	const currentMin = clock.hour * 60 + clock.minute;
	for (const s of DIGEST_SLOTS) {
		const target = s.hour * 60 + s.minute;
		if (currentMin >= target && currentMin < target + 15) {
			return `${clock.date}:${s.slot}`;
		}
	}
	return undefined;
};

const clip = (text: string, max: number) =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const REASON_LABELS = new Map<string, string>([
	["bot_failed", "Бот алдаа заасан"],
	["catalog_payment_quoted", "Каталогийн үнээр дүн + данс явууллаа"],
	["external_payment_details", "Гадны захиалгад данс асуулаа"],
	["external_transfer_claim", "Төлбөрийн баримт / мэдэгдэл ирлээ"],
	["handoff_followup", "Хэрэглэгч дахин бичлээ"],
	["handoff_followup_photo", "Хэрэглэгч зураг/баримт явууллаа"],
	["human_pause_bank_sent", "Бот данс явууллаа, дүнг нь хэлж өгөөрэй (ээж хариулсан чат)"],
	["human_pause_followup", "Хэрэглэгч дахин бичлээ (ээж хариулсан чат)"],
	["human_pause_followup_photo", "Хэрэглэгч зураг/баримт явууллаа (ээж хариулсан чат)"],
	["missing_item", "Бараа дутуу ирсэн"],
	["order_change", "Захиалга өөрчлөх / цуцлах"],
	["order_create_failed", "Захиалга үүсгэхэд алдаа гарлаа"],
	["order_not_in_bot", "Өмнө нь админд өгсөн захиалга шалгах"],
	["payment_ambiguous", "Олон төлбөр давхцсан"],
	["payment_total_unknown", "Захиалгын нийт дүнг баталгаажуулах"],
	["payment_unmatched", "Төлбөр таарсангүй (шалгах)"],
	["receipt_auto_confirmed", "Баримтаар баталгаажлаа"],
	["storepay_insist", "StorePay хүссэн (линк илгээсэн)"],
	["transfer_claim", "Шилжүүлсэн гэж мэдэгдлээ"],
	["wrong_item", "Буруу бараа ирсэн"],
]);

export const humanReasonLabel = (reason: string): string => REASON_LABELS.get(reason) ?? reason;

export const fetchRecentOrders = async (env: Env, days = 3): Promise<Array<DispatchableOrder>> =>
	getStoreBackend(env).listOrders(
		{
			createdAfter: new Date(Date.now() - days * 24 * 60 * 60_000),
			includeAllStatuses: true,
			page: 1,
			pageSize: 100,
		},
		{ signal: withTimeout() },
	);

export const fetchTodayOrders = async (env: Env): Promise<Array<DispatchableOrder>> =>
	getStoreBackend(env).listOrders(
		{ date: "today", page: 1, pageSize: 100 },
		{ signal: withTimeout() },
	);

export const formatDailySummary = (input: {
	bridge?: ChatSaleStats;
	handoffs: Array<ActiveHandoffRow>;
	now?: number;
	orders: Array<DispatchableOrder>;
}): string => {
	const clock = ubClock(input.now);
	const totalValue = input.orders.reduce((s, o) => s + o.total, 0);
	const paidOrders = input.orders.filter((o) => o.paymentStatus === "success");
	const paidValue = paidOrders.reduce((s, o) => s + o.total, 0);
	const codCount = input.orders.length - paidOrders.length;
	const codValue = totalValue - paidValue;

	const lines = [
		`📊 Өнөөдрийн тайлан (${clock.mmdd} · ${clock.time})`,
		`• Нийт: ${input.orders.length} захиалга · ${mnt(totalValue)}`,
		`• Төлөгдсөн: ${paidOrders.length} (${mnt(paidValue)}) · Хүргэлт дээр: ${codCount} (${mnt(codValue)})`,
	];
	if (input.bridge !== undefined) {
		const { imported, orphanCredits, orphanTotal, waiting } = input.bridge;
		lines.push(
			`• Гар чатаас: ${imported} автоматаар бүртгэгдсэн · ${waiting} бүртгэгдээгүй`,
			`• Захиалгагүй орсон мөнгө: ${orphanCredits} (${mnt(orphanTotal)})`,
		);
	}
	lines.push("");
	if (input.handoffs.length === 0) {
		lines.push("✅ Ээжийн хариу хүлээж байгаа хүн алга.");
	} else {
		lines.push(`🔴 Ээжийн хариу хэрэгтэй (${input.handoffs.length} хүн):`);
		for (const [idx, h] of input.handoffs.slice(0, 8).entries()) {
			const t = ubClock(h.at).time;
			const desc = h.summary
				? `${humanReasonLabel(h.reason)} — ${h.summary}`
				: humanReasonLabel(h.reason);
			lines.push(`${idx + 1}. 👤 ${h.customer_name} (${t}): ${clip(desc, 75)}`);
		}
	}
	return lines.join("\n");
};

export const SUMMARY_INLINE_BUTTONS = [[{ callback_data: "ops_refresh", text: "🔄 Шинэчлэх" }]];

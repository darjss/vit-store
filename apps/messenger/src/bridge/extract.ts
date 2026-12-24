import { valibotSchema } from "@ai-sdk/valibot";
import { generateText, type LanguageModel, Output, type UserContent } from "ai";
import * as v from "valibot";

// Reads one hand-answered Messenger chat and returns the orders the admin
// confirmed in it. The model only reads; code decides what to write or send.

export type ChatMessage = {
	at: string;
	direction: "incoming" | "outgoing";
	id?: string;
	photos: Array<{ data: Uint8Array; mediaType: string }>;
	text: string;
};

export type CatalogProduct = {
	amount: string;
	brand: string;
	compare_at_price?: number | null;
	id: number;
	name: string;
	name_mn?: string | null;
	potency: string;
	price: number;
	status?: string;
};

export type ReasoningEffort = "high" | "low" | "medium" | "none";

export type KnownCustomerProfile = {
	address?: string;
	phone: string;
	priorSnippets?: Array<string>;
};

const readItemSchema = v.strictObject({
	label: v.string(),
	qty: v.number(),
	searchText: v.string(),
	unitPrice: v.nullable(v.number()),
});

const readOrderSchema = v.strictObject({
	address: v.nullable(v.string()),
	adminConfirmedPayment: v.boolean(),
	adminConfirmedPaymentMsg: v.nullable(v.number()),
	cancelled: v.boolean(),
	cancelledAtMsg: v.nullable(v.number()),
	confirmedAtMsg: v.number(),
	deliveryFee: v.nullable(v.number()),
	items: v.array(readItemSchema),
	paidAmount: v.nullable(v.number()),
	paymentSent: v.boolean(),
	paymentSentMsg: v.nullable(v.number()),
	phone: v.nullable(v.string()),
	pickup: v.boolean(),
	quotedAtMsg: v.nullable(v.number()),
	quotedTotal: v.nullable(v.number()),
});

const readingSchema = v.strictObject({ orders: v.array(readOrderSchema) });

const picksSchema = v.strictObject({
	picks: v.array(
		v.strictObject({
			guessed: v.boolean(),
			item: v.number(),
			productId: v.nullable(v.number()),
		}),
	),
});

type ReadOrder = v.InferOutput<typeof readOrderSchema>;
type ReadItem = v.InferOutput<typeof readItemSchema>;

export type ExtractedOrder = Omit<ReadOrder, "items"> & {
	items: Array<Omit<ReadItem, "searchText"> & { guessed: boolean; productId: number | null }>;
};

const formatCatalogRow = (p: CatalogProduct) => {
	const name = p.name_mn ? `${p.name} (${p.name_mn})` : p.name;
	const price =
		p.compare_at_price && p.compare_at_price !== p.price
			? `${p.price} (reg ${p.compare_at_price})`
			: String(p.price);
	const status = p.status ?? "";
	return `${p.id} | ${p.brand} | ${name} | ${p.potency} | ${p.amount} | ${price}${status ? ` | ${status}` : ""}`;
};

const readingInstructions = `You read a Facebook Messenger chat from "Amerik huns baraa", a Mongolian shop that sells imported vitamins and supplements. ADMIN messages are the shop's admin typing by hand. CUSTOMER messages are the buyer. Messages are numbered #0, #1, ... and photos follow the message they belong to. Messages marked "[empty]" had no captured text or photo (often a thumbs-up, sticker, or an uncaptured historical attachment).

Return every confirmed order in the chat. An order is confirmed when both hold:
1. The customer clearly decided to buy specific products ("avii", "avna", "zahialya", picked a numbered option, or paid for them).
2. The admin agreed to the sale after that decision: said za/ok/болсон about taking it, scheduled delivery or pick-up, quoted a full total, sent bank details, sent the StorePay / zary.mn link for it, or acknowledged a payment. When the admin asked for the address and phone beforehand ("hayag utsaa uldeegeerei") and the customer then provided both, that also counts.

Phone and address are usually in the chat, but regular customers, pick-ups and StorePay / zary.mn sales often leave them out. A sale like that is still an order: return it and set the missing phone or address to null. When a Known repeat customer profile is provided above the messages, use it for a repeat order without re-typed details.

Questions, price checks, stock checks, and customers who only asked, reacted or went quiet after a price are not orders. When the admin's only reply to the customer's decision was asking for the address or phone ("hayag utsaa uldeegeerei") and the customer never answered with either, it is not an order yet. An automatic "Зөв бол За гэж бичээрэй" summary with no answer from the customer is not an order. Never invent an order just because a repeat customer profile is provided — the recent messages must still clearly confirm a new order. Return {"orders": []} for non-orders. A chat can hold more than one order, for example a repeat order days later. Changes before the admin's final quote are one order with the final contents. Swapping or returning a product from an earlier order is not a new order.

Fields:
- confirmedAtMsg: the message number of the first admin agreement after phone and address are both in the chat. If the admin agreed beforehand (e.g. asked for address and phone) and never sent a text reply after both were given, use the customer message that completed phone and address. If phone or address never appears, use the first admin message that agreed to the sale.
- items: one entry per product.
  - Products often appear only in photos (price-tagged grids, circled bottles, the customer's own bottle) or in brief Mongolian/English text. Work out which product was sold from both.
  - searchText: what identifies the product, in English as printed on the bottle: brand, product name, strength, form and count, e.g. "Naturebell Magnesium Glycinate 1000 mg 240 capsules". Translate Mongolian names. Include only what the chat or photo shows. When only a type is known, write just that, e.g. "vitamin D3 5000 IU".
  - label: the product as written or shown. qty: count. unitPrice: the admin's price for one unit in ₮, or null.
- quotedTotal: the admin's final full order total in ₮ (never replace it with a partial payment, deposit, or remaining-balance amount). Admins write thousands, so "120+5=125" is 125000 and deliveryFee is 5000. Other forms: "13*70=910+5", StorePay "+11%=111", a bare "240k", or the customer's own sum the admin confirms. null if no total was ever stated.
- quotedAtMsg: the message number where the admin stated quotedTotal (the last one if restated), or null when quotedTotal is null.
- deliveryFee: the delivery fee in the quote in ₮, 0 when the admin said delivery is free or already included, or null when delivery was not mentioned.
- phone: the delivery phone, digits only (first phone if the customer gave two).
- address: the delivery address, shortened to one line, as written. Leave null when pickup is true, even if a saved address is on file.
- pickup: true if the customer picks it up.
- paymentSent: true ONLY when the full order is paid — after the order the customer says they paid the full amount, sends a bank transfer screenshot for the full total, sends a StorePay / zary.mn confirmation or delivery code ("Baraa huleeltseh kod"), OR sends an "[empty]" message right after bank details that is clearly a payment receipt (followed by customer thanks and admin "Za bayarlalaa", with no later payment reminder). If the customer only paid a partial amount / deposit (e.g. "250k hiichihlee", "daraa ni 135", or admin still chasing an unpaid remainder), set paymentSent to false and put the paid portion in paidAmount. paymentSentMsg is the message number of the full-payment proof/statement (null if only partially paid or unpaid).
- adminConfirmedPayment: true ONLY when an ADMIN message after the customer's full payment/receipt explicitly acknowledges receiving payment (e.g. "За баярлалаа", "Орлоо", "Хүлээж авлаа", "Баярлалаа", or confirming shipment/completion right after a receipt, with no later payment reminder). Plain customer claims ("шилжүүлчихлээ") or customer screenshots without a subsequent ADMIN acknowledgement MUST have adminConfirmedPayment: false. adminConfirmedPaymentMsg is that ADMIN message number (null when adminConfirmedPayment is false).
- paidAmount: amount in ₮ the customer actually paid when explicitly stated (especially on a partial payment like 250000 out of a 385000 order, or from a receipt/transfer message), or null if unpaid or no amount was stated.
- cancelled: true only if the customer or admin explicitly cancels the order (e.g. "болилоо", "цуцаллаа", bought elsewhere) after confirmation and before delivery. A stock-delay notice ("irsengui ee" / hasn't arrived yet) without explicit cancellation is not cancelled. cancelledAtMsg is that message's number.

When the chat truly can't settle a field, use null. Don't invent values.`;

const pickInstructions = `You match products sold in a shop's chat to the shop's catalog. Each numbered item has the product as written in the chat, what identifies it, the price the admin charged for one, and the catalog rows it could be.

Return one pick per item:
- item: the item number.
- productId: the id of the row that is the product, or null when no row is. Choose only from that item's own rows.
- guessed: false when the item settles which row it is. When several distinct products fit equally well (e.g. only "magnesium glycinate 110k"), pick the most likely, preferring status "active", and set guessed to true. false when productId is null.

Match by brand, name, strength, pack size and price. Chat prices can differ from catalog prices by a few thousand; "X (reg Y)" shows a sale price and a regular price, and either can match. A type or brand plus the price is enough when only one row fits. When two rows are the same product at the same price, prefer "active" over "out_of_stock", and "out_of_stock" over "draft". When their prices differ, prefer the row whose price matches.

Rows: id | brand | name | potency | amount | price ₮ | status`;

const CANDIDATES_PER_ITEM = 25;

const searchWords = (text: string) =>
	text
		.toLowerCase()
		.replaceAll(/(\d),(?=\d{3})/g, "$1")
		.replaceAll(/(\d)(mg|mcg|iu|g|ml|ct|k)\b/g, "$1 $2")
		.split(/[^\p{L}\p{N}+]+/u)
		.filter((word) => word.length > 0);

const priceScore = (product: CatalogProduct, unitPrice: number | null) => {
	if (unitPrice === null) {
		return 0;
	}
	const gap = Math.min(
		...[product.price, product.compare_at_price ?? product.price].map((price) =>
			Math.abs(price - unitPrice),
		),
	);
	if (gap === 0) {
		return 3;
	}
	return gap <= 5000 ? 1.5 : 0;
};

// Rare words such as a brand or an ingredient count more than "vitamin" or "mg".
export const catalogSearch = (catalog: Array<CatalogProduct>) => {
	const rows = catalog.map((product) => ({
		product,
		words: new Set(
			searchWords(
				[product.brand, product.name, product.name_mn, product.potency, product.amount].join(" "),
			),
		),
	}));
	const rowsWithWord = new Map<string, number>();
	for (const { words } of rows) {
		for (const word of words) {
			rowsWithWord.set(word, (rowsWithWord.get(word) ?? 0) + 1);
		}
	}
	const wordScore = (words: Set<string>, word: string) => {
		if (words.has(word)) {
			return Math.log(1 + rows.length / (rowsWithWord.get(word) ?? 1));
		}
		const stem = word.slice(0, 5);
		return word.length > 3 && [...words].some((other) => other.startsWith(stem)) ? 1 : 0;
	};
	return (item: { label: string; searchText: string; unitPrice: number | null }) => {
		const wanted = [...new Set(searchWords(`${item.searchText} ${item.label}`))];
		return rows
			.map(({ product, words }) => ({
				product,
				score: wanted.reduce(
					(sum, word) => sum + wordScore(words, word),
					priceScore(product, item.unitPrice),
				),
			}))
			.filter(({ score }) => score > 0)
			.toSorted((a, b) => b.score - a.score)
			.slice(0, CANDIDATES_PER_ITEM)
			.map(({ product }) => product);
	};
};

const pickContent = (items: Array<{ candidates: Array<CatalogProduct>; item: ReadItem }>) =>
	items
		.map(({ candidates, item }, i) =>
			[
				`Item ${i}: ${item.label}`,
				`Identified as: ${item.searchText}`,
				`Price for one: ${item.unitPrice ?? "not stated"}`,
				...candidates.map(formatCatalogRow),
			].join("\n"),
		)
		.join("\n\n");

const ubTime = (iso: string) =>
	new Date(new Date(iso).getTime() + 8 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");

const knownCustomerPrefix = (profile: KnownCustomerProfile): string => {
	const lines = [
		"Known repeat customer on file (from earlier chat/orders — use ONLY if they confirm a new order below without re-typing phone/address; prefer newer values if they give them):",
		`- phone: ${profile.phone}`,
	];
	if (profile.address) {
		lines.push(`- saved_address: ${profile.address}`);
	}
	if (profile.priorSnippets && profile.priorSnippets.length > 0) {
		lines.push("- earlier customer messages (for address reference only, NOT a new order):");
		for (const snippet of profile.priorSnippets) {
			lines.push(`  > ${snippet}`);
		}
	}
	return lines.join("\n");
};

const chatContent = (
	messages: Array<ChatMessage>,
	knownCustomer?: KnownCustomerProfile,
): UserContent => {
	const prefix: UserContent =
		knownCustomer === undefined
			? []
			: [{ text: knownCustomerPrefix(knownCustomer), type: "text" as const }];
	const body: UserContent = messages.flatMap((m, i) => {
		const text = m.text || (m.photos.length > 0 ? "" : "[empty]");
		const photoTag = m.photos.length > 0 ? ` [${m.photos.length} photo]` : "";
		return [
			{
				text: `#${i} ${ubTime(m.at)} ${m.direction === "incoming" ? "CUSTOMER" : "ADMIN"}: ${text}${photoTag}`,
				type: "text" as const,
			},
			...m.photos.map((p) => ({
				image: p.data,
				mediaType: p.mediaType,
				type: "image" as const,
			})),
		];
	});
	return [...prefix, ...body];
};

const normalizePhone = (phone: string | null): string | null => {
	if (phone === null) {
		return null;
	}
	const digits = phone.replaceAll(/\D/g, "");
	if (digits.length === 11 && digits.startsWith("976")) {
		return digits.slice(3);
	}
	return digits.length > 0 ? digits : null;
};

const addCounts = (a: number | undefined, b: number | undefined) => (a ?? 0) + (b ?? 0);

const pickProducts = async (input: {
	catalog: Array<CatalogProduct>;
	items: Array<ReadItem>;
	model: LanguageModel;
	reasoningEffort: ReasoningEffort;
}) => {
	const search = catalogSearch(input.catalog);
	const items = input.items.map((item) => ({ candidates: search(item), item }));
	const { output, usage } = await generateText({
		model: input.model,
		output: Output.object({ schema: valibotSchema(picksSchema) }),
		prompt: pickContent(items),
		providerOptions: { openai: { reasoningEffort: input.reasoningEffort } },
		system: pickInstructions,
	});
	const picks = new Map(output.picks.map((pick) => [pick.item, pick]));
	const matches = items.map(({ candidates }, i) => {
		const pick = picks.get(i);
		// An id outside the item's own rows is a model slip, not a product.
		const product = candidates.find((candidate) => candidate.id === pick?.productId);
		return product
			? { guessed: pick?.guessed ?? false, productId: product.id }
			: { guessed: false, productId: null };
	});
	return { matches, usage };
};

// Reads the chat without the catalog, finds likely rows for each product in
// code, then asks which row it is. Sending the whole catalog with every chat
// used most of the bot's shared model quota.
export const extractOrders = async (input: {
	catalog: Array<CatalogProduct>;
	knownCustomer?: KnownCustomerProfile;
	messages: Array<ChatMessage>;
	model: LanguageModel;
	reasoningEffort?: ReasoningEffort;
}) => {
	const reasoningEffort = input.reasoningEffort ?? "low";
	const reading = await generateText({
		messages: [{ content: chatContent(input.messages, input.knownCustomer), role: "user" }],
		model: input.model,
		output: Output.object({ schema: valibotSchema(readingSchema) }),
		providerOptions: { openai: { reasoningEffort } },
		system: readingInstructions,
	});
	const items = reading.output.orders.flatMap((order) => order.items);
	const picked =
		items.length > 0
			? await pickProducts({ catalog: input.catalog, items, model: input.model, reasoningEffort })
			: undefined;
	const matches = new Map(items.map((item, i) => [item, picked?.matches[i]]));
	const orders: Array<ExtractedOrder> = reading.output.orders.map((order) => ({
		...order,
		items: order.items.map((item) => ({
			guessed: matches.get(item)?.guessed ?? false,
			label: item.label,
			productId: matches.get(item)?.productId ?? null,
			qty: item.qty,
			unitPrice: item.unitPrice,
		})),
		phone: normalizePhone(order.phone),
	}));
	const usage = {
		inputTokenDetails: {
			cacheReadTokens: addCounts(
				reading.usage.inputTokenDetails.cacheReadTokens,
				picked?.usage.inputTokenDetails.cacheReadTokens,
			),
		},
		inputTokens: addCounts(reading.usage.inputTokens, picked?.usage.inputTokens),
		outputTokenDetails: {
			reasoningTokens: addCounts(
				reading.usage.outputTokenDetails.reasoningTokens,
				picked?.usage.outputTokenDetails.reasoningTokens,
			),
		},
		outputTokens: addCounts(reading.usage.outputTokens, picked?.usage.outputTokens),
	};
	return { orders, usage };
};

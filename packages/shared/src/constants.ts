export const status = ["active", "draft", "out_of_stock"] as const;

export const orderStatus = [
	"created",
	"pending",
	"shipped",
	"delivered",
	"cancelled",
	"refunded",
] as const;

export const paymentProvider = ["qpay", "transfer", "cash"] as const;

/** Where an order was entered: storefront checkout, the Messenger bot, or an admin (dashboard, Telegram bot, or a hand-closed Messenger order). */
export const orderSource = ["web", "messenger", "admin"] as const;

/**
 * Bank transfer (Данс) payment option toggle.
 * Set to true to re-enable the transfer tab at checkout and the
 * `payment.selectTransfer` tRPC mutation.
 */
export const BANK_TRANSFER_ENABLED = true;

/** The shop's Facebook page. Customer support runs through its Messenger inbox; the site shows no phone number. */
export const facebookPageUrl = "https://www.facebook.com/profile.php?id=100057596651892";

export const deliveryProvider = ["tu-delivery", "self", "avidaa", "pick-up"] as const;

export const paymentStatus = ["pending", "customer_claimed_paid", "success", "failed"] as const;

export const purchaseProvider = ["amazon", "iherb", "naturebell", "unknown"] as const;

export const purchaseStatus = [
	"draft",
	"ordered",
	"shipped",
	"forwarder_received",
	"partially_received",
	"received",
	"cancelled",
] as const;

export const PRODUCT_PER_PAGE = 10;

export const productFields = [
	"id",
	"name",
	"slug",
	"description",
	"status",
	"amount",
	"potency",
	"stock",
	"price",
	"compareAtPrice",
	"dailyIntake",
	"expirationDate",
	"categoryId",
	"brandId",
	"createdAt",
	"updatedAt",
] as const;

/**
 * Subset of {@link productFields} that may be safely written via the
 * `updateProductField` inline-edit endpoint. Excludes identity (`id`, `slug`)
 * and timestamp (`createdAt`, `updatedAt`) columns so an admin/bot cannot
 * corrupt FK references, break URL routing, or rewrite history.
 */
export const editableProductFields = [
	"name",
	"description",
	"status",
	"amount",
	"potency",
	"stock",
	"price",
	"compareAtPrice",
	"dailyIntake",
	"expirationDate",
	"categoryId",
	"brandId",
] as const;

/**
 * Cutoff for the "products needing review" dashboard list
 * (`getReviewProducts`). Products whose `updatedAt` is null or older than this
 * timestamp are surfaced for review. Centralized here so it is not a hidden
 * magic constant in the query; bump it when the review window moves.
 */
export const PRODUCT_REVIEW_CUTOFF_DATE = "2026-04-30T16:00:00Z";

export const productColors = [
	"#FFE5D3",
	"#FFE1E7",
	"#D3F9E3",
	"#CDF6FF",
	"#F3E8FF",
	"#F6F0CA",
	"#E4F6D3",
	"#FFE9CB",
	"#FFD6C1",
	"#FFD2D8",
	"#C0EED4",
	"#B9EAFF",
	"#E7D9FF",
	"#EAE3B5",
	"#D4EAC0",
	"#FCDBB7",
	"#F4CAB7",
	"#F6C6CC",
	"#B6E0C8",
	"#B0DCF2",
	"#D9CDF4",
	"#DCD6AC",
	"#C8DCB6",
	"#ECCFAE",
];

// Flat delivery fee on website orders. The zone is recorded for routing but does
// not change the fee.
export const deliveryFee = 7000;
// The same fee for orders made in Messenger, by the bot or the admin.
export const messengerDeliveryFee = 5000;

// The one bank-transfer destination shown to customers on the storefront and in
// Messenger. The transfer reference (Utga) is the customer's own phone number.
// The admin's iPhone forwards this account's Khan credit SMS to the messenger
// worker, which confirms the matching payment (ADR 0013).
export const bankTransfer = {
	accountName: "Batdelger Jigjidsuren",
	accountNumber: "MN070005005011147435",
	bankName: "Хаан банк",
} as const;

// How far a transferred amount may sit from the payment amount and still count
// as paying it. Covers mixing up the website and Messenger delivery fees. Stays
// below the fee itself, so paying only for the products doesn't count as paid.
export const PAYMENT_AMOUNT_TOLERANCE = 2000;

export const productTagSuggestions = [
	"витамин",
	"эрүүл мэнд",
	"дархлаа",
	"эрчим хүч",
	"унтлага",
	"стресс",
	"булчин",
	"үе мөч",
	"арьс үс",
	"хоол боловсруулалт",
	"зүрх судас",
	"тархи",
	"нүд",
	"яс",
	"төмөр",
	"омега",
	"пробиотик",
	"коллаген",
	"протеин",
	"эмэгтэй",
	"эрэгтэй",
	"хүүхэд",
] as const;

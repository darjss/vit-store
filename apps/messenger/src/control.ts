import * as v from "valibot";

export const HUMAN_IDLE_RESET_MS = 12 * 60 * 60_000;
export const HANDOFF_FOLLOWUP_THROTTLE_MS = 15 * 60_000;
export const URGENT_FOLLOWUP_DEBOUNCE_MS = 2 * 60_000;
export const HUMAN_URGENT_SILENCE_MS = 30 * 60_000;
// How long a customer waits on the admin before the bot takes the chat back,
// when all the admin sent was photos.
export const PHOTO_ONLY_WAIT_MS = 5 * 60_000;

export const PAYMENT_URGENT_RE =
	/(?:данс|мөнгө|шилжүүл|төлбөр|төлсөн|тооцоо|баримт|dans|mungu|mongo|mongoo|shiljuul|tulbur|tolbor|tootsoo|barimt)/iu;

// "Which account?" or "how much do I send?", but not "I sent it".
const BANK_ASK_RE =
	/(?:данс|dans)|(?:хэд|hed)\S*\s+(?:\S+\s+)?(?:шилжүүл|төлө|хий|shiljuul|tulu|hii)/iu;
const PAID_CLAIM_RE =
	/(?:шилжүүл(?:сэн|лээ|чих)|хий(?:сэн|лээ|чих)|төл(?:сөн|лөө|чих)|shiljuulsen|tulsun|hiisen)/iu;

export const isBankAsk = (text: string) => BANK_ASK_RE.test(text) && !PAID_CLAIM_RE.test(text);

export const botActiveControlSchema = v.object({
	resumedAt: v.optional(v.number()),
	resumedBy: v.optional(v.picklist(["admin", "idle_reset", "photo_only"])),
	state: v.literal("bot_active"),
});

export const humanRequiredControlSchema = v.object({
	alertCount: v.number(),
	lastAlertAt: v.number(),
	reason: v.string(),
	since: v.number(),
	state: v.literal("human_required"),
	summary: v.string(),
});

export const humanActiveControlSchema = v.object({
	lastAlertAt: v.optional(v.number()),
	lastCustomerAt: v.number(),
	lastHumanAt: v.number(),
	origin: v.picklist(["handoff", "manual"]),
	startedAt: v.number(),
	state: v.literal("human_active"),
});

export const threadControlSchema = v.variant("state", [
	botActiveControlSchema,
	humanRequiredControlSchema,
	humanActiveControlSchema,
]);

export type ThreadControl = v.InferOutput<typeof threadControlSchema>;
export type BotActiveControl = v.InferOutput<typeof botActiveControlSchema>;
export type HumanRequiredControl = v.InferOutput<typeof humanRequiredControlSchema>;
export type HumanActiveControl = v.InferOutput<typeof humanActiveControlSchema>;

export type ControlEvent =
	| { kind: "admin_return_to_bot" }
	| { kind: "bot_escalated"; reason: string; summary: string }
	| { allowIdleReset?: boolean; hasPhoto: boolean; kind: "customer_message"; text: string }
	| { at: number; kind: "human_replied" }
	| { kind: "photo_only_timeout" };

export type ControlEffect =
	| { kind: "answer_bank_ask" }
	| { kind: "clear_handoff_in_ingress" }
	| { kind: "record_handoff_in_ingress"; reason: string; summary: string }
	| { kind: "run_bot_turn" }
	| { kind: "send_followup_alert"; reason: string }
	| { kind: "sync_human_messages" };

export type ControlTransition = {
	effects: Array<ControlEffect>;
	next: ThreadControl;
};

export type ControlMetaStore = {
	deleteMeta(key: string): void;
	getMeta(key: string): string | undefined;
	setMeta(key: string, value: string): void;
};

const CONTROL_META_KEY = "control_json";
const LEGACY_PAUSE_KEYS = [
	"paused_until",
	"pause_kind",
	"paused_at",
	"pause_alert_at",
	"resumed_at",
] as const;

const assertNever = (value: never): never => {
	throw new Error(`Unexpected control transition input: ${JSON.stringify(value)}`);
};

const isUrgentCustomerMessage = (hasPhoto: boolean, text: string): boolean =>
	hasPhoto || PAYMENT_URGENT_RE.test(text);

const returnToBot = (now: number, resumedBy: "admin" | "photo_only"): ControlTransition => ({
	effects: [{ kind: "clear_handoff_in_ingress" }],
	next: {
		resumedAt: now,
		resumedBy,
		state: "bot_active",
	},
});

const escalateTransition = (
	reason: string,
	summary: string,
	now: number,
	alertCount = 1,
	since = now,
): ControlTransition => ({
	effects: [{ kind: "record_handoff_in_ingress", reason, summary }],
	next: {
		alertCount,
		lastAlertAt: now,
		reason,
		since,
		state: "human_required",
		summary,
	},
});

const enterHumanActive = (origin: "handoff" | "manual", at: number): ControlTransition => ({
	effects: [{ kind: "sync_human_messages" }, { kind: "clear_handoff_in_ingress" }],
	next: {
		lastCustomerAt: at,
		lastHumanAt: at,
		origin,
		startedAt: at,
		state: "human_active",
	},
});

const transitionBotActive = (
	current: BotActiveControl,
	event: ControlEvent,
	now: number,
): ControlTransition => {
	switch (event.kind) {
		case "admin_return_to_bot":
			return returnToBot(now, "admin");
		case "bot_escalated":
			return escalateTransition(event.reason, event.summary, now);
		case "customer_message":
			return { effects: [{ kind: "run_bot_turn" }], next: current };
		case "human_replied":
			return enterHumanActive("manual", event.at);
		case "photo_only_timeout":
			return { effects: [], next: current };
		default:
			return assertNever(event);
	}
};

const transitionHumanRequiredMessage = (
	current: HumanRequiredControl,
	hasPhoto: boolean,
	text: string,
	now: number,
): ControlTransition => {
	const hasContent = hasPhoto || text.trim().length > 0;
	if (!hasContent) {
		return { effects: [], next: current };
	}
	const urgent = isUrgentCustomerMessage(hasPhoto, text);
	const sinceLastAlert = now - current.lastAlertAt;
	// Never drop photos (e.g. a receipt sent right after handoff); debounce
	// repeated text-only urgent pings for 2 minutes to prevent burst spam.
	const due =
		hasPhoto ||
		(urgent && sinceLastAlert >= URGENT_FOLLOWUP_DEBOUNCE_MS) ||
		sinceLastAlert >= HANDOFF_FOLLOWUP_THROTTLE_MS;
	if (!due) {
		return { effects: [], next: current };
	}
	return {
		effects: [
			{
				kind: "send_followup_alert",
				reason: hasPhoto ? "handoff_followup_photo" : "handoff_followup",
			},
		],
		next: {
			...current,
			alertCount: current.alertCount + 1,
			lastAlertAt: now,
		},
	};
};

const transitionHumanRequired = (
	current: HumanRequiredControl,
	event: ControlEvent,
	now: number,
): ControlTransition => {
	switch (event.kind) {
		case "admin_return_to_bot":
			return returnToBot(now, "admin");
		case "bot_escalated":
			return escalateTransition(
				event.reason,
				event.summary,
				now,
				current.alertCount + 1,
				current.since,
			);
		case "customer_message":
			return transitionHumanRequiredMessage(current, event.hasPhoto, event.text, now);
		case "human_replied":
			return enterHumanActive("handoff", event.at);
		case "photo_only_timeout":
			return { effects: [], next: current };
		default:
			return assertNever(event);
	}
};

const transitionHumanActiveMessage = (
	current: HumanActiveControl,
	hasPhoto: boolean,
	text: string,
	now: number,
	allowIdleReset = true,
): ControlTransition => {
	const lastActivity = Math.max(current.lastHumanAt, current.lastCustomerAt);
	if (allowIdleReset && now - lastActivity >= HUMAN_IDLE_RESET_MS) {
		return {
			effects: [
				{ kind: "sync_human_messages" },
				{ kind: "clear_handoff_in_ingress" },
				{ kind: "run_bot_turn" },
			],
			next: {
				resumedAt: now,
				resumedBy: "idle_reset",
				state: "bot_active",
			},
		};
	}

	const lastCustomerAt = Math.max(current.lastCustomerAt, now);
	const urgent = isUrgentCustomerMessage(hasPhoto, text);
	const momSilentLongEnough = now - current.lastHumanAt >= HUMAN_URGENT_SILENCE_MS;
	const alertCooledDown =
		current.lastAlertAt === undefined || now - current.lastAlertAt >= HANDOFF_FOLLOWUP_THROTTLE_MS;

	// The bank account never changes, so the bot answers this one itself while
	// the admin is away. The chat stays with the admin.
	if (!hasPhoto && isBankAsk(text) && momSilentLongEnough && alertCooledDown) {
		return {
			effects: [{ kind: "answer_bank_ask" }],
			next: { ...current, lastAlertAt: now, lastCustomerAt },
		};
	}

	if (urgent && momSilentLongEnough && alertCooledDown) {
		return {
			effects: [
				{
					kind: "send_followup_alert",
					reason: hasPhoto ? "human_pause_followup_photo" : "human_pause_followup",
				},
			],
			next: {
				...current,
				lastAlertAt: now,
				lastCustomerAt,
			},
		};
	}

	return {
		effects: [],
		next: {
			...current,
			lastCustomerAt,
		},
	};
};

const transitionHumanActive = (
	current: HumanActiveControl,
	event: ControlEvent,
	now: number,
): ControlTransition => {
	switch (event.kind) {
		case "admin_return_to_bot":
			return returnToBot(now, "admin");
		case "bot_escalated":
			return escalateTransition(event.reason, event.summary, now);
		case "customer_message":
			return transitionHumanActiveMessage(
				current,
				event.hasPhoto,
				event.text,
				now,
				event.allowIdleReset ?? true,
			);
		case "human_replied":
			return {
				effects: [{ kind: "sync_human_messages" }],
				next: {
					...current,
					lastHumanAt: Math.max(current.lastHumanAt, event.at),
				},
			};
		// A chat the bot handed over stays with the admin.
		case "photo_only_timeout":
			return current.origin === "manual"
				? returnToBot(now, "photo_only")
				: { effects: [], next: current };
		default:
			return assertNever(event);
	}
};

export const transition = (
	current: ThreadControl,
	event: ControlEvent,
	now: number,
): ControlTransition => {
	switch (current.state) {
		case "bot_active":
			return transitionBotActive(current, event, now);
		case "human_required":
			return transitionHumanRequired(current, event, now);
		case "human_active":
			return transitionHumanActive(current, event, now);
		default:
			return assertNever(current);
	}
};

const parsePositiveNumber = (raw: string | undefined): number | undefined => {
	if (raw === undefined) {
		return undefined;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
};

const migrateLegacyControl = (store: ControlMetaStore, now: number): ThreadControl => {
	const pausedUntil = parsePositiveNumber(store.getMeta("paused_until"));
	const pauseKind = store.getMeta("pause_kind");
	const pausedAt = parsePositiveNumber(store.getMeta("paused_at"));
	const pauseAlertAt = parsePositiveNumber(store.getMeta("pause_alert_at"));
	const resumedAt = parsePositiveNumber(store.getMeta("resumed_at"));

	if (pausedUntil !== undefined && pausedUntil > now) {
		if (pauseKind === "human") {
			const startedAt = pausedAt ?? now;
			const migrated: HumanActiveControl = {
				lastCustomerAt: startedAt,
				lastHumanAt: startedAt,
				origin: "manual",
				startedAt,
				state: "human_active",
			};
			if (pauseAlertAt !== undefined) {
				migrated.lastAlertAt = pauseAlertAt;
			}
			return migrated;
		}
		const since = pausedAt ?? now;
		return {
			alertCount: 1,
			lastAlertAt: pauseAlertAt ?? since,
			reason: pauseKind === "handoff" ? "legacy_handoff" : "legacy_pause",
			since,
			state: "human_required",
			summary: "",
		};
	}

	if (resumedAt !== undefined) {
		return {
			resumedAt,
			resumedBy: "admin",
			state: "bot_active",
		};
	}

	if (pausedUntil !== undefined) {
		return {
			resumedAt: pausedUntil,
			resumedBy: "idle_reset",
			state: "bot_active",
		};
	}

	return { state: "bot_active" };
};

export const readControlState = (store: ControlMetaStore, now = Date.now()): ThreadControl => {
	const raw = store.getMeta(CONTROL_META_KEY);
	if (raw !== undefined) {
		try {
			const parsed = v.safeParse(threadControlSchema, JSON.parse(raw));
			if (parsed.success) {
				return parsed.output;
			}
		} catch {
			// Fall back to legacy migration if control_json is malformed.
		}
	}
	const migrated = migrateLegacyControl(store, now);
	const hasLegacyKeys = LEGACY_PAUSE_KEYS.some((key) => store.getMeta(key) !== undefined);
	if (hasLegacyKeys || raw !== undefined) {
		writeControlState(store, migrated);
	}
	return migrated;
};

export const writeControlState = (store: ControlMetaStore, next: ThreadControl): void => {
	store.setMeta(CONTROL_META_KEY, JSON.stringify(next));
	for (const key of LEGACY_PAUSE_KEYS) {
		store.deleteMeta(key);
	}
};

export const withoutFollowupThrottleUpdate = (
	current: ThreadControl,
	next: ThreadControl,
): ThreadControl => {
	if (current.state === "human_required" && next.state === "human_required") {
		return current;
	}
	if (current.state === "human_active" && next.state === "human_active") {
		const reverted: HumanActiveControl = {
			lastCustomerAt: next.lastCustomerAt,
			lastHumanAt: next.lastHumanAt,
			origin: next.origin,
			startedAt: next.startedAt,
			state: "human_active",
		};
		if (current.lastAlertAt !== undefined) {
			reverted.lastAlertAt = current.lastAlertAt;
		}
		return reverted;
	}
	return next;
};

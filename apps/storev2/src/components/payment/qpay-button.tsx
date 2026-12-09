import { DangerCircleIcon as IconErrorWarning } from "@solar-icons/solid/bold";
import {
	AltArrowDownIcon as IconArrowDown,
	AltArrowRightIcon as IconArrowRight,
	QrCodeIcon as IconQrCode,
	Wallet2Icon as IconWallet,
} from "@solar-icons/solid/linear";
import { useMutation, useQuery } from "@tanstack/solid-query";
import { BANK_TRANSFER_ENABLED, facebookPageUrl } from "@vit/shared/constants";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { buttonVariants } from "@/components/ui/button";
import { WorkingStatus } from "@/components/ui/working-status";
import {
	createSheetFocusRestore,
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import {
	detectInAppBrowser,
	trackBankDeeplinkClicked,
	trackBankDeeplinkNoHandoff,
	trackBankDeeplinkOpened,
	trackPaymentRecoveryChosen,
	trackPaymentRecoverySheetShown,
	trackQpayError,
} from "@/lib/analytics";
import { rankBankLinks, resolveBankLogo } from "@/lib/bank-logos";
import {
	HandoffState,
	type HandoffState as HandoffStateType,
	isHandoffState,
	watchHandoff,
	watchReturnFromBankApp,
} from "@/lib/deeplink-handoff";
import { paymentSuccessUrl } from "@/lib/payment-url";
import { isServer } from "@/lib/runtime";
import { queryClient } from "@/lib/query";
import { safeNavigate } from "@/lib/safe-navigate";
import { api } from "@/lib/trpc";
import { cn } from "@/lib/utils";

interface QpayPaymentPanelProps {
	amount?: number;
	checkoutToken?: string;
	onChooseTransfer?: () => void;
	paymentNumber: string;
}

interface BankLogoProps {
	description?: string;
	logo?: string;
	name?: string;
}

interface BankTileProps {
	href?: string;
	link: { description: string; link: string; logo: string; name: string };
	onSelect: () => void;
}

// QPay hotlinks bank logos from their CDN and most of them 404 in production.
// Prefer a locally mapped asset; otherwise fall back to a generic wallet icon
// when the remote logo fails to load so one broken image never breaks the grid.
const BankLogo = (props: BankLogoProps) => {
	const [failed, setFailed] = createSignal(false);
	const localLogo = () => resolveBankLogo(props.name, props.description);
	const src = () => localLogo() ?? props.logo;

	return (
		<Show
			fallback={
				<IconWallet aria-hidden="true" class="text-muted-foreground h-full w-full p-1 sm:p-1.5" />
			}
			when={src() && !failed()}
		>
			<img
				alt={props.name || props.description}
				class="h-full w-full object-contain p-1 sm:p-1.5"
				loading="lazy"
				onError={() => setFailed(true)}
				src={src()}
			/>
		</Show>
	);
};

const tileClasses =
	"group flex flex-col items-center gap-1.5 rounded-xl p-1.5 transition-[background-color,transform] duration-[140ms] ease-out hover:bg-muted/50 active:scale-[0.97] sm:p-2";

const BankTile = (props: BankTileProps) => {
	const children = (
		<>
			<div class="border-border bg-background shadow-soft-sm group-hover:shadow-soft size-12 overflow-hidden rounded-xl border transition-[transform,box-shadow] duration-[140ms] ease-out group-hover:-translate-y-0.5 sm:size-16">
				<BankLogo
					description={props.link.description}
					logo={props.link.logo}
					name={props.link.name}
				/>
			</div>
			<span class="text-foreground line-clamp-2 text-center text-[10px] leading-tight font-medium sm:text-xs">
				{props.link.name || props.link.description || "Банк"}
			</span>
		</>
	);
	return props.href ? (
		<a class={tileClasses} href={props.href} onClick={props.onSelect}>
			{children}
		</a>
	) : (
		<button class={tileClasses} onClick={props.onSelect} type="button">
			{children}
		</button>
	);
};

const isDesktop = () => !isServer && window.matchMedia("(min-width: 640px)").matches;

// QPay records a bank-app payment some time after the app shows success. In
// prod from 11-12 to 11-19 the webhook landed 10 to 48 s after the shopper
// came back, so a check on return alone called those payments unpaid. After a
// return, poll faster for this long before offering other ways to pay.
const RETURN_CHECK_MS = 60_000;
const RETURN_POLL_MS = 2000;
const POLL_MS = 5000;

const QpayPaymentPanel = (props: QpayPaymentPanelProps) => {
	const [showQr, setShowQr] = createSignal(false);
	let qrSection: HTMLDivElement | undefined;
	// Guards the success redirect so the polling effect only fires it once.
	// Without this, the 5s refetchInterval re-runs the effect while the
	// previous view transition is still in-flight (or while the tab is hidden
	// after the user switched to a bank app), which throws InvalidStateError.
	const [navigated, setNavigated] = createSignal(false);
	// Bank deep link tap lifecycle: idle → opening → opened | failed. Failed
	// means the bank app never took over (common inside social-app webviews),
	// so we surface QR/transfer as the recovery path.
	const [handoff, setHandoff] = createSignal<HandoffStateType>(HandoffState.idle());
	const [recoveryReason, setRecoveryReason] = createSignal<"no_handoff" | "returned_unpaid" | null>(
		null,
	);
	const recoveryFocusRestore = createSheetFocusRestore();
	// True from the shopper's return until QPay reports the payment or
	// RETURN_CHECK_MS runs out.
	const [checking, setChecking] = createSignal(false);
	let checkTimer: number | undefined;
	let checkPanel: HTMLDivElement | undefined;
	// Watcher stops accumulate here because onCleanup inside event handlers
	// never registers: click handlers run outside any Solid reactive owner.
	const stops: Array<() => void> = [() => window.clearTimeout(checkTimer)];
	onCleanup(() => {
		for (const stop of stops) {
			stop();
		}
	});

	const stopChecking = () => {
		window.clearTimeout(checkTimer);
		setChecking(false);
	};

	onMount(() => {
		setShowQr(isDesktop());
	});

	createEffect(() => {
		const reason = recoveryReason();
		if (!reason) {
			return;
		}
		trackPaymentRecoverySheetShown(props.paymentNumber, reason);
	});

	const chooseRecovery = (choice: "qr" | "transfer" | "dismiss" | "recheck") => {
		if (!recoveryReason()) {
			return;
		}
		setRecoveryReason(null);
		trackPaymentRecoveryChosen(props.paymentNumber, choice);
		if (choice === "recheck") {
			startReturnCheck();
			return;
		}
		if (choice === "qr") {
			setShowQr(true);
			queueMicrotask(() => {
				qrSection?.scrollIntoView({ behavior: "smooth", block: "center" });
			});
			return;
		}
		if (choice === "transfer") {
			props.onChooseTransfer?.();
		}
	};

	const mutation = useMutation(
		() => ({
			mutationFn: async () => {
				return await api.payment.createQr.mutate({
					checkoutToken: props.checkoutToken,
					paymentNumber: props.paymentNumber,
				});
			},
		}),
		() => queryClient,
	);

	const amountLabel = () => {
		if (props.amount === undefined || !Number.isFinite(props.amount)) {
			return null;
		}
		return `${props.amount.toLocaleString()}₮`;
	};

	const invoiceData = () => mutation.data;
	const banks = createMemo(() => rankBankLinks(invoiceData()?.urls ?? [], detectInAppBrowser()));
	const [showOthers, setShowOthers] = createSignal(false);

	const failedHandoffBank = () => {
		if (recoveryReason() !== "no_handoff") {
			return null;
		}
		const current = handoff();
		if (!isHandoffState(current, "failed")) {
			return null;
		}
		return current.bank;
	};

	const recoveryCopy = () => {
		const bank = failedHandoffBank();
		if (!bank) {
			return {
				description: "Банкны аппаар төлсөн бол дахин шалгана уу. Эсвэл QR код, дансаар төлж болно.",
				title: "Төлбөр хараахан ороогүй байна",
			};
		}
		if (detectInAppBrowser() === "facebook") {
			return {
				description:
					"Facebook дотор банкны апп ихэвчлэн нээгддэггүй. QR код уншуулж эсвэл дахин оролдоно уу.",
				title: `${bank} нээгдсэнгүй`,
			};
		}
		return {
			description: `${bank} апп нээгдсэнгүй. QR код уншуулж эсвэл өөр банкаар төлнө үү.`,
			title: `${bank} нээгдсэнгүй`,
		};
	};

	createEffect(() => {
		if (mutation.isError) {
			trackQpayError(props.paymentNumber, mutation.error?.message ?? "Unknown error");
		}
	});

	onMount(() => {
		if (!mutation.isSuccess && !mutation.isPending && !mutation.isError) {
			mutation.mutate();
		}
	});

	// Reconcile against QPay while this page is open instead of only polling
	// our database. The webhook remains the primary confirmation path, but QPay
	// callbacks can be delayed or missed; this authenticated fallback verifies
	// the invoice and runs the same idempotent confirmation boundary.
	const paymentStatusQuery = useQuery(
		() => ({
			enabled: Boolean(invoiceData()?.invoice_id),
			queryFn: () =>
				api.payment.checkQpayPayment.mutate({
					checkoutToken: props.checkoutToken,
					paymentNumber: props.paymentNumber,
				}),
			queryKey: ["qpay-payment-status", props.paymentNumber, invoiceData()?.invoice_id],
			refetchInterval: checking() ? RETURN_POLL_MS : POLL_MS,
			staleTime: 0,
		}),
		() => queryClient,
	);

	createEffect(() => {
		if (navigated()) {
			return;
		}
		if (paymentStatusQuery.data?.paid) {
			stopChecking();
			setNavigated(true);
			void safeNavigate(paymentSuccessUrl(props.paymentNumber, props.checkoutToken));
		}
	});

	const startReturnCheck = () => {
		window.clearTimeout(checkTimer);
		setChecking(true);
		void paymentStatusQuery.refetch();
		queueMicrotask(() => {
			checkPanel?.scrollIntoView({ behavior: "smooth", block: "center" });
		});
		checkTimer = window.setTimeout(() => {
			setChecking(false);
			if (!navigated()) {
				setRecoveryReason("returned_unpaid");
			}
		}, RETURN_CHECK_MS);
	};

	const handleBankClick = (link: { description: string; link: string; name: string }) => {
		const current = handoff();
		if (!isHandoffState(current, "idle") && !isHandoffState(current, "failed")) {
			return;
		}
		stopChecking();
		const bank = link.name || link.description || "Банк";
		const opening = HandoffState.opening(bank, Date.now());
		setHandoff(opening);
		trackBankDeeplinkClicked(bank, props.paymentNumber);
		stops.push(
			watchHandoff(opening, {
				onFailed: () => {
					trackBankDeeplinkNoHandoff(bank, props.paymentNumber);
					setHandoff(HandoffState.failed(bank));
					setShowQr(true);
					setRecoveryReason("no_handoff");
				},
				onOpened: () => {
					trackBankDeeplinkOpened(bank, props.paymentNumber, Date.now() - opening.startedAt);
					setHandoff(HandoffState.opened(bank));
					stops.push(
						watchReturnFromBankApp(() => {
							setHandoff(HandoffState.idle());
							if (!navigated()) {
								startReturnCheck();
							}
						}),
					);
				},
			}),
		);
	};

	return (
		<>
			<div class="flex w-full flex-col items-center gap-4">
				<Show when={mutation.isPending}>
					<WorkingStatus
						class="w-full py-8"
						hint="Түр хүлээнэ үү"
						icon={<IconQrCode />}
						label="QPay холболт үүсгэж байна"
						layout="stack"
					/>
				</Show>

				<Show when={mutation.isError}>
					<div class="animate-payment-state-pop flex flex-col items-center gap-3 py-6">
						<IconErrorWarning class="text-destructive h-10 w-10" />
						<div class="text-center">
							<p class="text-destructive text-sm font-semibold">Алдаа гарлаа</p>
							<p class="text-muted-foreground mt-1 text-xs">
								{mutation.error?.message ?? "Төлбөр үүсгэхэд алдаа гарлаа"}
							</p>
						</div>
						<button
							class={cn(buttonVariants({ size: "sm" }))}
							onClick={() => mutation.mutate()}
							type="button"
						>
							Дахин оролдох
						</button>
					</div>
				</Show>

				<Show when={mutation.isSuccess && invoiceData()}>
					<div class="animate-payment-panel-right w-full space-y-4">
						{/* Amount display */}
						<Show when={amountLabel()}>
							<div class="bg-wash-lemon flex items-center justify-between rounded-xl px-3.5 py-2.5">
								<span class="text-foreground/70 text-xs font-semibold">Төлөх дүн</span>
								<span class="font-display text-foreground text-lg">{amountLabel()}</span>
							</div>
						</Show>

						{/* QR Code toggle */}
						<div class="space-y-3" ref={qrSection}>
							<button
								class="border-border bg-muted/30 hover:bg-muted/60 flex h-11 w-full items-center justify-center gap-2 rounded-full border px-3 text-xs font-semibold transition-[background-color,transform] duration-[140ms] ease-out active:scale-[0.98]"
								onClick={() => setShowQr((v) => !v)}
								type="button"
							>
								<IconQrCode aria-hidden="true" class="h-4 w-4" />
								{showQr() ? "QR код хаах" : "QR код харах"}
							</button>

							<Show when={showQr()}>
								<div class="animate-qpay-qr-pop border-border bg-background flex flex-col items-center gap-3 rounded-xl border p-4">
									<img
										alt="QPay QR"
										class="h-48 w-48 rounded-lg object-contain sm:h-56 sm:w-56"
										src={`data:image/png;base64,${invoiceData()?.qr_image ?? ""}`}
									/>
									<p class="text-muted-foreground text-center text-[11px]">
										QPay апп эсвэл мобайл банк ашиглан QR кодыг уншуулна уу
									</p>
								</div>
							</Show>
						</div>

						{/* Bank deeplinks: Khan hero, featured grid, the rest collapsed.
						    Scheme links are dead clicks on desktop (no protocol
						    handler), so desktop leads with QR only. */}
						<Show when={(invoiceData()?.urls?.length ?? 0) > 0 && !isDesktop()}>
							<div class="space-y-3">
								<Show when={checking()}>
									<div
										aria-live="polite"
										class="animate-handoff-reveal border-border bg-wash-lemon flex flex-col items-center gap-2 rounded-2xl border p-4 text-center"
										ref={checkPanel}
									>
										<p class="text-foreground flex items-center gap-2 text-sm font-semibold">
											<span
												aria-hidden="true"
												class="working-spinner size-4 rounded-full border-2 border-current/20 border-t-current"
											/>
											Төлбөр шалгаж байна…
										</p>
										<p class="text-muted-foreground text-xs">
											Банкны аппаар төлсөн бол хэдхэн секундэд баталгаажна.
										</p>
										<button
											class="text-foreground text-xs font-medium underline underline-offset-2"
											onClick={() => {
												stopChecking();
												setRecoveryReason("returned_unpaid");
											}}
											type="button"
										>
											Өөр аргаар төлөх
										</button>
									</div>
								</Show>
								<p class="text-muted-foreground text-xs font-semibold">Банкаа сонгоно уу</p>
								<Show when={banks().hero}>
									{(hero) => (
										<a
											class="border-border bg-background shadow-soft-sm flex items-center gap-3 rounded-2xl border p-3 transition-[background-color,transform] duration-[140ms] ease-out active:scale-[0.98]"
											href={hero().link}
											onClick={() => handleBankClick(hero())}
										>
											<div class="border-border size-12 shrink-0 overflow-hidden rounded-xl border">
												<BankLogo
													description={hero().description}
													logo={hero().logo}
													name={hero().name}
												/>
											</div>
											<div class="min-w-0 flex-1">
												<p class="text-foreground text-sm font-semibold">Хаан банк</p>
												<p class="text-muted-foreground text-xs">Апп руу шууд орно</p>
											</div>
											<IconArrowRight aria-hidden="true" class="text-foreground size-5 shrink-0" />
										</a>
									)}
								</Show>
								<Show when={banks().featured.length > 0}>
									<div class="grid grid-cols-2 gap-2">
										<For each={banks().featured}>
											{(link) => (
												<a
													class="border-border bg-background flex items-center gap-2 rounded-xl border p-2 transition-[background-color,transform] duration-[140ms] ease-out odd:last:col-span-2 active:scale-[0.98]"
													href={link.link}
													onClick={() => handleBankClick(link)}
												>
													<div class="size-9 shrink-0 overflow-hidden rounded-lg">
														<BankLogo
															description={link.description}
															logo={link.logo}
															name={link.name}
														/>
													</div>
													<span class="text-foreground line-clamp-2 text-xs leading-tight font-medium">
														{link.name || link.description || "Банк"}
													</span>
												</a>
											)}
										</For>
									</div>
								</Show>
								<Show when={banks().others.length > 0}>
									<div class="border-border rounded-xl border">
										<button
											aria-expanded={showOthers()}
											class="text-foreground flex h-11 w-full items-center justify-between px-3 text-xs font-semibold"
											onClick={() => setShowOthers((v) => !v)}
											type="button"
										>
											Бусад банк, апп ({banks().others.length})
											<IconArrowDown
												aria-hidden="true"
												class={cn(
													"size-4 transition-transform duration-[140ms] ease-out",
													showOthers() && "rotate-180",
												)}
											/>
										</button>
										<Show when={showOthers()}>
											<div class="grid grid-cols-3 gap-2.5 px-2 pb-2">
												<For each={banks().others}>
													{(link) => (
														<BankTile
															href={link.link}
															link={link}
															onSelect={() => handleBankClick(link)}
														/>
													)}
												</For>
											</div>
										</Show>
									</div>
								</Show>
								<Show when={isHandoffState(handoff(), "opening")}>
									<p class="animate-handoff-reveal text-muted-foreground flex items-center justify-center gap-2 text-xs">
										<span
											aria-hidden="true"
											class="working-spinner size-3.5 rounded-full border-2 border-current/20 border-t-current"
										/>
										Апп нээж байна…
									</p>
								</Show>
							</div>
						</Show>

						<p class="text-muted-foreground text-center text-[11px]">
							Төлбөр амжилттай хийгдмэгц таны төлөв автоматаар шинэчлэгдэнэ.
						</p>

						<p class="text-muted-foreground text-center text-[11px]">
							Төлбөр хийгдэхгүй байвал{" "}
							<a
								class="text-foreground font-medium underline underline-offset-2"
								href={facebookPageUrl}
								rel="noopener noreferrer"
								target="_blank"
							>
								Facebook хуудсаар
							</a>{" "}
							бичээрэй
						</p>
					</div>
				</Show>
			</div>
			<Sheet
				onOpenChange={(open) => {
					if (!open) {
						chooseRecovery("dismiss");
					}
				}}
				open={recoveryReason() !== null}
			>
				<SheetContent
					class="border-border bg-card flex max-h-[88vh] flex-col rounded-t-2xl border-t p-0 [transition-timing-function:var(--ease-drawer)] data-[closed=]:duration-[250ms] data-[expanded=]:duration-[450ms]"
					closeLabel="Хаах"
					focusRestore={recoveryFocusRestore}
					position="bottom"
				>
					<SheetHeader class="border-border border-b px-5 pt-1.5 pb-3 text-left">
						<SheetTitle class="font-display text-lg font-bold tracking-tight">
							{recoveryCopy().title}
						</SheetTitle>
						<SheetDescription class="text-muted-foreground text-sm">
							{recoveryCopy().description}
						</SheetDescription>
					</SheetHeader>
					<div class="space-y-2 px-5 py-5">
						<Show when={recoveryReason() === "returned_unpaid"}>
							<button
								class={cn(buttonVariants())}
								onClick={() => chooseRecovery("recheck")}
								type="button"
							>
								Төлсөн, дахин шалгах
							</button>
						</Show>
						<button
							class={cn(
								buttonVariants({
									variant: recoveryReason() === "returned_unpaid" ? "outline" : "default",
								}),
							)}
							onClick={() => chooseRecovery("qr")}
							type="button"
						>
							QR код уншуулах
						</button>
						<Show when={BANK_TRANSFER_ENABLED && props.onChooseTransfer}>
							<button
								class={cn(buttonVariants({ variant: "dark" }))}
								onClick={() => chooseRecovery("transfer")}
								type="button"
							>
								Дансаар шилжүүлэх
							</button>
						</Show>
						<button
							class="text-muted-foreground w-full py-2 text-center text-xs"
							onClick={() => chooseRecovery("dismiss")}
							type="button"
						>
							Банкаа дахин сонгох
						</button>
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
};

export default QpayPaymentPanel;

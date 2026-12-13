import { TRPCError } from "@trpc/server";
import { paymentQueries } from "@vit/api/queries";
import {
	confirmPaymentAndNotify,
	trackAdminConfirmedPayment,
} from "@vit/api/lib/payments/transfer-confirmation";
import * as v from "valibot";
import { paymentProvider, paymentStatus } from "~/lib/constants";
import { ingestKhanCreditSms } from "~/lib/payments/khan-sms";
import { adminProcedure, baseProcedure, botProcedure, router } from "~/lib/trpc";
import { generatePaymentNumber } from "~/lib/utils";

const throwNotPendingConflict = async (paymentNumber: string): Promise<never> => {
	const current = await paymentQueries.store.getPaymentByNumber(paymentNumber);
	if (current?.status === "success") {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Payment already confirmed",
		});
	}
	throw new TRPCError({
		code: "CONFLICT",
		message: `Payment is not pending (status: ${current?.status ?? "unknown"})`,
	});
};

export function buildPaymentRouter<P extends typeof baseProcedure>(proc: P) {
	return router({
		confirmTransferPayment: proc
			.input(v.object({ paymentNumber: v.string() }))
			.mutation(async ({ ctx, input }) => {
				try {
					const result = await confirmPaymentAndNotify({
						paymentNumber: input.paymentNumber,
						provider: "transfer",
						source: "admin",
					});

					if (!result.confirmed) {
						await throwNotPendingConflict(input.paymentNumber);
					}

					ctx.log.info("admin.transfer_payment_confirmed", {
						paymentNumber: input.paymentNumber,
					});
					return { success: true as const };
				} catch (error) {
					if (error instanceof TRPCError) {
						throw error;
					}
					ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
						event: "admin.confirm_transfer_payment_failed",
						paymentNumber: input.paymentNumber,
					});
					throw new TRPCError({
						cause: error,
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to confirm transfer payment",
					});
				}
			}),
		createPayment: proc
			.input(
				v.object({
					amount: v.pipe(v.number(), v.integer(), v.minValue(0)),
					orderId: v.pipe(v.number(), v.integer(), v.minValue(1)),
					provider: v.picklist(paymentProvider),
					status: v.picklist(paymentStatus),
				}),
			)
			.mutation(async ({ ctx, input }) => {
				try {
					const paymentNumber = generatePaymentNumber();
					const result = await paymentQueries.admin.createPayment({
						amount: input.amount,
						orderId: input.orderId,
						paymentNumber,
						provider: input.provider,
						status: input.status,
					});
					if (input.status === "success") {
						await trackAdminConfirmedPayment(paymentNumber);
					}
					return result;
				} catch (error) {
					ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
						event: "createPayment",
					});
					throw new TRPCError({
						cause: error,
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to create payment",
					});
				}
			}),
		getClaimedTransferCount: proc.query(async ({ ctx }) => {
			try {
				return await paymentQueries.admin.getClaimedTransferCount();
			} catch (error) {
				ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
					event: "getClaimedTransferCount",
				});
				throw new TRPCError({
					cause: error,
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to get claimed transfer count",
				});
			}
		}),
		getClaimedTransferPayments: proc.query(async ({ ctx }) => {
			try {
				return await paymentQueries.admin.getClaimedTransferPayments();
			} catch (error) {
				ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
					event: "getClaimedTransferPayments",
				});
				throw new TRPCError({
					cause: error,
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to get claimed transfer payments",
				});
			}
		}),
		getPayments: proc.query(async ({ ctx }) => {
			try {
				const result = await paymentQueries.admin.getPayments();
				return result;
			} catch (error) {
				ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
					event: "getPayments",
				});
				throw new TRPCError({
					cause: error,
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to get payments",
				});
			}
		}),
		getPendingMessengerNotifications: proc.query(async ({ ctx }) => {
			try {
				return await paymentQueries.admin.getPendingMessengerNotifications();
			} catch (error) {
				ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
					event: "getPendingMessengerNotifications",
				});
				throw new TRPCError({
					cause: error,
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to get pending messenger notifications",
				});
			}
		}),
		getPendingPayments: proc.query(async ({ ctx }) => {
			try {
				const result = await paymentQueries.admin.getPendingPayments();
				return result;
			} catch (error) {
				ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
					event: "getPendingPayments",
				});
				throw new TRPCError({
					cause: error,
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to get pending payments",
				});
			}
		}),
		// The messenger worker relays each Khan credit SMS the admin's iPhone
		// forwards (ADR 0013). Only the parsed status and order are logged,
		// never the SMS text.
		recordKhanCredit: proc
			.input(v.object({ text: v.pipe(v.string(), v.maxLength(1000)) }))
			.mutation(async ({ ctx, input }) => {
				try {
					const result = await ingestKhanCreditSms(input.text);
					ctx.log.info("khan_sms.processed", {
						outcome: result.status,
						paymentNumber: result.status === "confirmed" ? result.paymentNumber : undefined,
					});
					return result;
				} catch (error) {
					ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
						event: "khan_sms.failed",
					});
					throw new TRPCError({
						cause: error,
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to record Khan credit",
					});
				}
			}),
		rejectTransferPayment: proc
			.input(v.object({ paymentNumber: v.string() }))
			.mutation(async ({ ctx, input }) => {
				try {
					const rejected = await paymentQueries.store.rejectPendingTransferPayment(
						input.paymentNumber,
					);
					if (!rejected) {
						await throwNotPendingConflict(input.paymentNumber);
					}
					ctx.log.info("admin.transfer_payment_rejected", {
						paymentNumber: input.paymentNumber,
					});
					return { success: true as const };
				} catch (error) {
					if (error instanceof TRPCError) {
						throw error;
					}
					ctx.log.error(error instanceof Error ? error : new Error(String(error)), {
						event: "admin.reject_transfer_payment_failed",
						paymentNumber: input.paymentNumber,
					});
					throw new TRPCError({
						cause: error,
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to reject transfer payment",
					});
				}
			}),
	});
}
export const payment = buildPaymentRouter(adminProcedure);
export const paymentBot = buildPaymentRouter(botProcedure);

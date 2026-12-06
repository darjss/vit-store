CREATE TABLE "ecom_vit_khan_bank_credit" (
	"amount" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"fingerprint" varchar(64) NOT NULL,
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ecom_vit_khan_bank_credit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"payment_number" varchar(10),
	"reference" text NOT NULL
);
--> statement-breakpoint
DROP TABLE "ecom_vit_khaan_consumed_transaction" CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "khan_bank_credit_fingerprint_unique_idx" ON "ecom_vit_khan_bank_credit" USING btree ("fingerprint");--> statement-breakpoint
CREATE INDEX "khan_bank_credit_payment_number_idx" ON "ecom_vit_khan_bank_credit" USING btree ("payment_number");--> statement-breakpoint
CREATE INDEX "khan_bank_credit_created_at_idx" ON "ecom_vit_khan_bank_credit" USING btree ("created_at");
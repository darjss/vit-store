# Khan credit SMS confirms bank transfers

Every bank transfer, from the storefront or Messenger, goes to one Khan account, `bankTransfer` in `packages/shared/src/constants.ts` (the admin's account ending 7435). Khan texts the account holder for every incoming transfer. An iOS Shortcuts automation on the admin's iPhone forwards each of those SMS to `POST https://messenger.amerikvitamin.mn/khan-sms`. The messenger worker checks the `x-khan-sms-secret` header against `KHAN_SMS_SECRET`, passes the text to the store API's `payment.recordKhanCredit` bot procedure, and sends the customer the approved paid message in their Messenger thread when a payment is confirmed.

This replaces the `TransferReconciliationObject` Durable Object and `khaan-client`, which logged into Khan internet banking with a stored password. The reconciler only polled for five minutes after a storefront customer tapped "I paid", Messenger never started it, and it read the 4145 account while Messenger customers paid 7435. It auto-matched 1 of 137 transfer payments between Nov 28 and Dec 5. The SMS path needs no bank credentials and sees every account movement within seconds.

## Parsing and matching

`packages/api/src/lib/payments/khan-credit.ts` parses the credit format:

```text
Tany 5***7435 dansand ORLOGO:227,000.00MNT orj ULDEGDEL:227,015.88MNT bolloo.Utga:88489496
```

The server ignores credits to any other account. It drops credits whose Utga names no 8-digit phone or 10-character payment number without storing them, because the account also receives the admin's own money. Every other credit becomes a row in `khan_bank_credit`. A SHA-256 of the account, amount, balance after and Utga is unique, so a repeated SMS or a double-fired shortcut is stored once. The balance after changes with every movement, so two real transfers with the same amount and Utga still differ.

`pickKhanCreditPayment` looks at unpaid payments from the last 7 days on live orders whose payment number or customer phone appears in the Utga. A credit pays the closest payment within `PAYMENT_AMOUNT_TOLERANCE` (5,000₮), and the newest payment wins a tie. If no single credit fits, it looks for the smallest group of unmatched credits from the last 24 hours that name the same payment and bring the total within the tolerance. That covers a customer who splits one order into two transfers. It never matches on amount alone. `confirmPaymentAndNotify` claims the credits in the same transaction as the confirm, so one credit can't pay two payments. Credits that match nothing stay in the table with an empty `payment_number`, and the admin confirms those orders by hand as before. A hand confirm of a transfer claims every unmatched credit since the payment was created that names its phone or payment number, so a partial transfer can't later count toward another order. Re-sending an SMS whose credit is still unmatched runs the matching again.

## iPhone setup

This needs iOS 17 or later and takes about 10 minutes on the admin's phone. She doesn't have to do anything after it.

1. Shortcuts, Automation, `+`, Message. Sender is Khan Bank, picked from the thread her ORLOGO SMS arrive in. Message Contains is `ORLOGO`.
2. Choose Run Immediately, turn off Notify When Run, and turn on Allow Running When Locked.
3. Add one action, Get Contents of URL. Method POST, header `x-khan-sms-secret` with the secret, request body JSON with one text field `text` set to Shortcut Input, Content.
4. Settings, General, Software Update, Automatic Updates: turn off install, so iOS doesn't restart the phone overnight.
5. Send a 1₮ transfer with Utga `TEST 88000000`. The messenger logs a `khan_sms` event with status `unmatched`.

A restarted iPhone runs no automations until the first unlock, and a phone with no mobile data drops the POST without retrying. SMS that arrive in those windows are lost, and their orders wait for a manual confirm.

## Risks

Anyone holding the secret can post a fake credit naming a pending order's phone and total, and that order is confirmed unpaid. A customer who can spoof Khan's SMS sender to the admin's number could do the same. There's no amount cap, by the owner's choice. Rotate `KHAN_SMS_SECRET` with `wrangler secret put` if the phone changes hands, and compare the confirmed orders against the Khan statement now and then.

This supersedes the sentence in ADR 0012 about restarting the Khaan reconciler when a customer claims a transfer.

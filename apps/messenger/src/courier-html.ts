import { DRAFT_PROBLEM_LABELS, draftCatalogTotal, draftMatchesQuote } from "./bridge/drafts";
import type { CapturedDraft } from "./bridge/shadow";
import { cardTitle, mnt } from "./copy";
import type { DispatchableOrder } from "./ops";

export type CourierTab = "deliveries" | "drafts" | "payments";

export type CourierOrderView = {
	mark?: { note: string | null; state: string };
	order: DispatchableOrder;
	seq?: number;
};

const esc = (raw: string): string =>
	raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

const renderItems = (order: DispatchableOrder): string =>
	order.products
		.map(
			(p) =>
				`<div class="item-line"><span>${esc(cardTitle(p.name))}</span><span class="mono">×${p.quantity} · ${esc(mnt(p.price * p.quantity))}</span></div>`,
		)
		.join("");

type Badge = { cls: "info" | "ok" | "pending" | "warn"; label: string };

const deliveryBadge = (view: CourierOrderView): Badge => {
	if (view.order.status === "delivered" || view.mark?.state === "delivered") {
		return { cls: "ok", label: "Хүргэсэн" };
	}
	if (view.mark?.state === "postponed") {
		return { cls: "warn", label: "Аваагүй" };
	}
	return { cls: "pending", label: "Хүлээгдэж байна" };
};

const paymentBadge = (order: DispatchableOrder): Badge => {
	if (order.paymentStatus === "success") {
		return { cls: "ok", label: "Төлөгдсөн" };
	}
	if (order.paymentStatus === "customer_claimed_paid") {
		return { cls: "info", label: "Баримт явуулсан" };
	}
	return { cls: "warn", label: "Хүргэлт дээр" };
};

const renderDeliveryCard = (view: CourierOrderView): string => {
	const { order, seq } = view;
	const dBadge = deliveryBadge(view);
	const pBadge = paymentBadge(order);
	const done = dBadge.cls === "ok";
	const thumb = order.products[0]?.imageUrl;
	const seqText = seq === undefined ? "" : `#${seq} · `;
	const noteHtml = order.notes?.trim()
		? `<div class="note">Тэмдэглэл: ${esc(order.notes.trim())}</div>`
		: "";
	const actions = done
		? ""
		: `<div class="actions">
			<button class="btn primary" data-act="delivered" data-order="${esc(order.orderNumber)}" data-id="${order.id}" data-phone="${esc(order.customerPhone)}">Хүргэсэн</button>
			<button class="btn secondary" data-act="postponed" data-order="${esc(order.orderNumber)}" data-id="${order.id}">Аваагүй</button>
		</div>`;

	return `<article class="card" data-card="${esc(order.orderNumber)}">
		<div class="card-head">
			<div class="order-id mono">${esc(seqText)}№${esc(order.orderNumber)}</div>
			<div class="badges">
				<span class="badge ${dBadge.cls}">${dBadge.label}</span>
				<span class="badge ${pBadge.cls}">${pBadge.label}</span>
			</div>
		</div>
		<div class="card-body">
			${thumb ? `<img class="thumb" src="${esc(thumb)}" alt="" loading="lazy">` : ""}
			<div class="meta">
				<div class="items">${renderItems(order)}</div>
				<div class="total mono">Нийт: ${esc(mnt(order.total))}</div>
			</div>
		</div>
		<div class="addr">${esc(order.address)}</div>
		${noteHtml}
		<div class="phone-row">
			<a class="call-link mono" href="tel:${esc(order.customerPhone)}">${esc(order.customerPhone)} · Залгах</a>
		</div>
		${actions}
		<div class="status-msg" aria-live="polite"></div>
	</article>`;
};

const renderPaymentCard = (view: CourierOrderView): string => {
	const { order, seq } = view;
	const pBadge = paymentBadge(order);
	const dBadge = deliveryBadge(view);
	const seqText = seq === undefined ? "" : `#${seq} · `;
	const confirmBtn = order.paymentNumber
		? `<button class="btn primary" data-act="mark_paid" data-order="${esc(order.orderNumber)}" data-payment="${esc(order.paymentNumber)}" data-phone="${esc(order.customerPhone)}">Төлбөр орсон</button>`
		: "";

	return `<article class="card" data-card="${esc(order.orderNumber)}">
		<div class="card-head">
			<div class="order-id mono">${esc(seqText)}№${esc(order.orderNumber)}</div>
			<div class="badges">
				<span class="badge ${pBadge.cls}">${pBadge.label}</span>
				<span class="badge ${dBadge.cls}">${dBadge.label}</span>
			</div>
		</div>
		<div class="items">${renderItems(order)}</div>
		<div class="total mono">Нийт: ${esc(mnt(order.total))} · <a class="inline-tel" href="tel:${esc(order.customerPhone)}">${esc(order.customerPhone)}</a></div>
		<div class="addr muted">${esc(order.address)}</div>
		<div class="actions">
			<button class="btn secondary" data-act="send_iban" data-order="${esc(order.orderNumber)}" data-phone="${esc(order.customerPhone)}">Данс явуулах</button>
			${confirmBtn}
		</div>
		<div class="status-msg" aria-live="polite"></div>
	</article>`;
};

const renderDraftCard = (draft: CapturedDraft): string => {
	const itemsHtml = draft.items
		.map(
			(i) =>
				`<div class="item-line"><span>${esc(cardTitle(i.label))}</span><span class="mono">×${i.qty} · ${esc(mnt(i.price * i.qty))}</span></div>`,
		)
		.join("");
	const quoteHtml =
		draft.quotedTotal === null ? "" : ` · Чатад хэлсэн: ${esc(mnt(draft.quotedTotal))}`;
	const catalogTotal = draftCatalogTotal(draft);
	const paidHtml = draft.paymentSent ? '<span class="badge ok">Төлбөр төлсөн</span>' : "";
	const mismatchHtml =
		draft.quotedTotal !== null && !draftMatchesQuote(draft)
			? `<span class="badge warn">Каталог ${esc(mnt(catalogTotal))}</span>`
			: "";
	const problemHtml =
		draft.problem === null
			? ""
			: `<span class="badge warn">${esc(DRAFT_PROBLEM_LABELS[draft.problem])}</span>`;
	const unknownHtml = draft.unknownLabels
		.map((label) => `<div class="item-line"><span>❓ ${esc(cardTitle(label))}</span></div>`)
		.join("");
	return `<article class="card" data-card="${esc(draft.draftKey)}">
		<div class="card-head">
			<div class="order-id">${esc(draft.customerName)}</div>
			<div class="badges"><span class="badge info">Гар захиалга</span>${paidHtml}${mismatchHtml}${problemHtml}</div>
		</div>
		<div class="items">${itemsHtml}${unknownHtml}</div>
		<div class="total mono">${esc(draft.phone)}${quoteHtml}</div>
		<div class="addr">${esc(draft.address)}</div>
		<div class="actions">
			<button class="btn primary" data-act="import_draft" data-draft="${esc(draft.draftKey)}">Бүртгэх (DB)</button>
			<button class="btn secondary" data-act="dismiss_draft" data-draft="${esc(draft.draftKey)}">Алгасах</button>
		</div>
		<div class="status-msg" aria-live="polite"></div>
	</article>`;
};

const CLIENT_SCRIPT = `
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn || btn.disabled) return;
  const card = btn.closest(".card");
  const msg = card?.querySelector(".status-msg");
  const payload = {
    action: btn.dataset.act,
    draftKey: btn.dataset.draft || undefined,
    orderId: btn.dataset.id ? Number(btn.dataset.id) : undefined,
    orderNumber: btn.dataset.order || undefined,
    paymentNumber: btn.dataset.payment || undefined,
    phone: btn.dataset.phone || undefined,
  };
  btn.disabled = true;
  if (msg) { msg.textContent = "Илгээж байна..."; msg.className = "status-msg"; }
  try {
    const res = await fetch("/courier/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Алдаа гарлаа");
    if (msg) { msg.textContent = data.message || "Амжилттай"; msg.className = "status-msg ok"; }
    setTimeout(() => location.reload(), 700);
  } catch (err) {
    btn.disabled = false;
    if (msg) { msg.textContent = err.message || "Алдаа"; msg.className = "status-msg bad"; }
  }
});
`;

export const renderCourierPage = (input: {
	dateLabel: string;
	deliveries: Array<CourierOrderView>;
	drafts: Array<CapturedDraft>;
	payments: Array<CourierOrderView>;
	tab: CourierTab;
}): string => {
	const { dateLabel, deliveries, drafts, payments, tab } = input;
	const listHtml =
		tab === "deliveries"
			? deliveries.length > 0
				? deliveries.map(renderDeliveryCard).join("")
				: '<p class="empty">Өнөөдөр хүргэлтийн захиалга алга.</p>'
			: tab === "payments"
				? payments.length > 0
					? payments.map(renderPaymentCard).join("")
					: '<p class="empty">Төлбөр хүлээгдэж буй захиалга алга.</p>'
				: drafts.length > 0
					? drafts.map(renderDraftCard).join("")
					: '<p class="empty">Шинэ гар захиалгын ноорог алга.</p>';

	const pendingCount = deliveries.filter(
		(d) => d.order.status !== "delivered" && d.mark?.state !== "delivered",
	).length;

	return `<!DOCTYPE html>
<html lang="mn">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Америк Витамин · Хүргэлт</title>
<style>
  :root { --bg:#0f1115; --card:#171a21; --fg:#f2f4f8; --muted:#9aa3b2; --border:#272c37; --ok:#22c55e; --warn:#f59e0b; --info:#38bdf8; --bad:#ef4444; --pri:#2563eb; }
  @media (prefers-color-scheme: light) { :root { --bg:#f5f6f8; --card:#ffffff; --fg:#111827; --muted:#6b7280; --border:#e5e7eb; --ok:#16a34a; --warn:#d97706; --info:#0284c7; --bad:#dc2626; --pri:#1d4ed8; } }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin:0; background:var(--bg); color:var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size:15px; line-height:1.4; padding:12px 12px 32px; }
  .shell { max-width:560px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  header { display:flex; justify-content:space-between; align-items:baseline; }
  h1 { font-size:18px; margin:0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
  .muted { color: var(--muted); }
  nav { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; }
  nav a { text-align:center; padding:10px 6px; border-radius:10px; background:var(--card); border:1px solid var(--border); color:var(--muted); text-decoration:none; font-weight:600; font-size:13.5px; touch-action:manipulation; }
  nav a.active { border-color:var(--pri); color:var(--fg); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:13px; display:flex; flex-direction:column; gap:9px; }
  .card-head { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  .order-id { font-weight:700; font-size:15px; }
  .badges { display:flex; gap:6px; flex-wrap:wrap; }
  .badge { font-size:11.5px; font-weight:600; padding:2px 8px; border-radius:999px; border:1px solid var(--border); }
  .badge.ok { color:var(--ok); border-color:color-mix(in srgb, var(--ok) 45%, transparent); }
  .badge.warn { color:var(--warn); border-color:color-mix(in srgb, var(--warn) 45%, transparent); }
  .badge.info { color:var(--info); border-color:color-mix(in srgb, var(--info) 45%, transparent); }
  .badge.pending { color:var(--muted); }
  .card-body { display:flex; gap:10px; align-items:flex-start; }
  .thumb { width:56px; height:56px; object-fit:contain; background:#fff; border-radius:8px; flex-shrink:0; }
  .meta { flex:1; min-width:0; display:flex; flex-direction:column; gap:4px; }
  .items { display:flex; flex-direction:column; gap:3px; font-size:13.5px; }
  .item-line { display:flex; justify-content:space-between; gap:8px; }
  .total { font-weight:700; font-size:14.5px; }
  .addr { font-size:14px; }
  .note { font-size:13px; color:var(--warn); background:color-mix(in srgb, var(--warn) 12%, transparent); padding:6px 9px; border-radius:8px; }
  .phone-row { display:flex; }
  .call-link { display:inline-block; padding:7px 12px; border-radius:8px; border:1px solid var(--border); color:var(--info); text-decoration:none; font-weight:600; font-size:14px; }
  .inline-tel { color:var(--info); text-decoration:none; }
  .actions { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:2px; }
  .btn { min-height:46px; border-radius:10px; border:1px solid var(--border); font-size:15px; font-weight:700; cursor:pointer; touch-action:manipulation; }
  .btn.primary { background:var(--ok); color:#052e16; border-color:var(--ok); }
  .btn.secondary { background:transparent; color:var(--fg); }
  .btn:disabled { opacity:0.55; }
  .status-msg { font-size:13px; min-height:0; }
  .status-msg.ok { color:var(--ok); }
  .status-msg.bad { color:var(--bad); }
  .empty { text-align:center; color:var(--muted); padding:28px 12px; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <h1>Америк Витамин</h1>
    <span class="mono muted">${esc(dateLabel)}</span>
  </header>
  <nav>
    <a href="/courier?tab=deliveries" class="${tab === "deliveries" ? "active" : ""}">Хүргэлт (${pendingCount})</a>
    <a href="/courier?tab=payments" class="${tab === "payments" ? "active" : ""}">Төлбөр (${payments.length})</a>
    <a href="/courier?tab=drafts" class="${tab === "drafts" ? "active" : ""}">Ноорог (${drafts.length})</a>
  </nav>
  ${listHtml}
</div>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>`;
};

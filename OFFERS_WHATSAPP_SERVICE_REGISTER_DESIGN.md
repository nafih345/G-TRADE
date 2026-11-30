# Offers, WhatsApp Marketing, Sales Register & Service Register — Design

Date: 2026-11-30 · Status: proposal, nothing built yet · Scope: G Opticals retail edition (web + Windows)

## 0. Starting point: what already exists

This is an extension of the current system, not a new module. About half of the brief is already in the product. The design reuses that code and adds only what is missing.

| Brief item | Already in G Opticals | Gap |
|---|---|---|
| Offer price per product/category, dates, active flag | `company.PricingOffer` (PRODUCT/CATEGORY scope, `offer_price`, `start_date`/`end_date`, `is_active`, offer quantity, offer barcode). Settings → Pricing Rules & Offers | No BOGO, % / flat discount, combo, brand scope or minimum bill value |
| Below-cost lock + manager override | `pricing_rules.py` floors, `_enforce_prices`, approval token | — (new promotions must respect it) |
| Auto-apply during billing | New Sale shows an "On Offer" badge (click to apply); scanning an offer tag applies it | Not automatic; no cart-level rules |
| Customer name / mobile / age / gender | `sales.Customer` (`phone`, `age`, `gender`, `patient_code`) | No DOB, anniversary, WhatsApp opt-in |
| Split payment, GST invoice | New Sale split payment (`payment_splits`), Bill & Invoice Designer, tax master | — |
| Send bill on WhatsApp | `frontend/src/utils/whatsappInvoice.js` (wa.me link) | Message built client-side only, no log |
| Rx (SPH/CYL/AXIS/ADD/PD) | `sales.EyeExamination`, one row per visit | — |
| Order status, expected delivery | `Invoice.fulfillment_status` on ORDER docs (Order Received → … → Ready for Delivery → Delivered); lens order queue | Status lives on the order, not on individual repair jobs |
| Repair / fitting jobs | `InvoiceItem.item_type='SERVICE'` + `service_details` JSON (`service_status`, `estimated_delivery`, `technician`) | Can't be filtered or reported cleanly; no job taken in before billing |
| WhatsApp send | `POST /api/sales/whatsapp/send-automated/` (Meta Cloud API / Twilio from env vars), used by Appointments | No campaigns, templates, opt-in, outbox or delivery status. See §6 for problems |

The work falls into four parts:
- a **Promotion engine** next to `PricingOffer`
- **customer contact & consent fields**
- a first-class **Service Job** register
- a **WhatsApp messaging layer**: templates, campaigns, an outbox and per-tenant provider settings

---

## 1. Database schema

All new tables extend `BaseUUIDModel` (tenant FK, ORM auto-scoping, soft delete). Uniques are per tenant, following the existing multi-tenant row-isolation rules. Tables that need a branch use `BranchScopedViewSetMixin`.

### 1.1 Entity overview

```
Customer ─┬─< Invoice (document_type INVOICE/ORDER/QUOTATION) ─< InvoiceItem >─ Product ─ Category/Brand
          │                                   │                     │
          │                                   └─< AppliedPromotion >┘──> Promotion ─< PromotionTarget
          ├─< EyeExamination (per visit)                                      └─< PromotionReward
          ├─< ServiceJob >── InvoiceItem (optional) ─< ServiceJobEvent
          ├─< CustomerTag (manual tags)
          └─< MessageLog >── MessageTemplate
                    └── CampaignRecipient >── Campaign ─< CampaignItem >── Product / Promotion
WhatsAppSettings (1 per tenant)
```

### 1.2 Products (existing, small additions)

`products.Product` already has `category`, `brand`, `mrp`, `selling_price`, `image`, `barcode`, colour/size, and lens details. Category names map to the brief's groups (Frames, Sunglasses, Contact Lenses, Prescription Lenses) through `ProductCategory`.

| Add | Type | Why |
|---|---|---|
| `Product.public_image_url` | derived (serializer), not stored | WhatsApp Cloud API needs a public HTTPS URL for an image header. Built from `image` through a signed, expiring media URL |

### 1.3 Offers & pricing rules

`PricingOffer` stays exactly as it is: an item-level *offer price* and *below-cost exception*. Its semantics are already enforced and tested, so it is not overloaded. Rule-based promotions get their own tables.

**`company.Promotion`**

| Column | Type | Notes |
|---|---|---|
| id | UUID PK | |
| tenant | FK | |
| code | varchar(30) | unique per tenant, e.g. `DIWALI25` (optional coupon code) |
| name | varchar(120) | shown on bill and in WhatsApp |
| kind | enum | `PERCENT_OFF`, `FLAT_OFF`, `FIXED_PRICE`, `BUY_X_GET_Y`, `COMBO`, `BILL_VALUE` |
| value | decimal(12,2) | % for PERCENT_OFF, amount for FLAT_OFF/FIXED_PRICE, nullable otherwise |
| max_discount | decimal(12,2) null | cap for % offers |
| min_bill_value | decimal(12,2) null | required for `BILL_VALUE`, optional gate for others |
| min_qty | int default 1 | |
| buy_qty / get_qty | int null | BOGO: buy 1 get 1 → 1/1 |
| get_discount_percent | decimal null | 100 = free, 50 = half price on the "get" item |
| auto_apply | bool default true | false = staff picks it or enters the coupon code |
| stackable | bool default false | may combine with other promotions on the same line |
| priority | int default 100 | lower runs first; tie-break by best value for the customer |
| start_date / end_date | date null | inclusive, in store-local time |
| days_of_week | smallint bitmask null | e.g. weekend-only offers |
| is_active | bool | |
| branches | M2M Branch, empty = all | |
| usage_limit / per_customer_limit | int null | counted from AppliedPromotion on committed INVOICEs. Never stored as a counter, same rule as PricingOffer offer quantity |
| allow_below_cost | bool default false | if false, the cost-lock floor still applies after the discount |
| terms | text | printed and included in WhatsApp |
| created_by | varchar | |

**`company.PromotionTarget`** — what the promotion applies to. Several rows are OR-ed. For `COMBO`, rows are grouped by `slot` and every slot must be satisfied.

| Column | Type | Notes |
|---|---|---|
| promotion | FK | |
| slot | varchar(10) default `A` | COMBO: `A` = frame, `B` = lens |
| target_type | enum | `ALL`, `PRODUCT`, `CATEGORY`, `BRAND`, `ITEM_TYPE` (PRODUCT/LENS/SERVICE) |
| product / category / brand | FK null | exactly one, matching `target_type` |
| item_type | varchar null | |
| exclude | bool default false | carve-outs, e.g. all Frames except brand X |

**`company.PromotionReward`** (COMBO / BUY_X_GET_Y only): which slot receives the discount and how much (`slot`, `discount_kind` PERCENT/FLAT/FIXED_PRICE, `value`). This allows "Frame + Lens → lens 50% off".

**`sales.AppliedPromotion`** — the audit of what was given. Written in the same transaction as the invoice.

| Column | Type | Notes |
|---|---|---|
| invoice | FK | |
| invoice_item | FK null | null = bill-level (BILL_VALUE) |
| promotion | FK PROTECT | |
| discount_amount | decimal | the amount actually taken off |
| snapshot | JSON | promotion name/kind/value at sale time, so the bill reprints correctly after the promotion is edited |
| applied_by | enum | `AUTO`, `STAFF`, `COUPON` |

The line's `InvoiceItem.discount` remains the source of truth for money, so accounting, the price floor and returns need no change. `AppliedPromotion` only explains where the discount came from.

### 1.4 Customer contacts & consent

Add to `sales.Customer`:

| Column | Type | Notes |
|---|---|---|
| date_of_birth | date null | birthday campaigns; `age` is kept for walk-ins |
| anniversary_date | date null | |
| whatsapp_number | varchar(20) null | only when it differs from `phone` |
| phone_e164 | varchar(20), indexed | normalised `+<cc><number>` using the store country from Business & Localization. Replaces the hard-coded `91` prefix |
| marketing_opt_in | bool default false | **required** before any promotional message |
| opt_in_at / opt_in_source | datetime / varchar | `POS`, `FORM`, `IMPORT`, `REPLY` |
| opt_out_at | datetime null | set when the customer replies STOP or staff records it; always wins |

**`sales.CustomerTag`** (`customer`, `tag` varchar 40, unique together) holds manual tags only.

The brief's tags are **derived at query time, not stored**, the same way loyalty tier is derived today:

| Tag | Rule |
|---|---|
| All Customers | has `phone_e164` |
| Frame Buyers | INVOICE line in a Frames/Sunglasses category |
| Contact Lens Users | INVOICE line in Contact Lenses; with last purchase date for re-order reminders |
| Spectacle Lens Users | LENS line |
| Pending Service | open ServiceJob or ORDER not Delivered |
| Birthday this week/month | `date_of_birth` month/day in range |
| Anniversary | same, on `anniversary_date` |
| Eye check-up due | latest EyeExamination older than N months (setting, default 12) |
| Lapsed | no INVOICE in N months |

### 1.5 Service Register

**`sales.ServiceJob`** — one row per repair, fitting or lab job. It is created from New Sale (for each SERVICE line, and for orders with lens fitting) or directly at the counter before a bill exists.

| Column | Type | Notes |
|---|---|---|
| job_number | varchar(30) | `SJ-NNNN` per tenant, server-assigned (same pattern as Test No) |
| customer | FK | |
| branch | FK | |
| invoice / invoice_item | FK null | link to the bill; a job can exist before billing |
| exam | FK EyeExamination null | Rx used for lens fitting |
| job_type | enum | `LENS_FITTING`, `FRAME_REPAIR`, `NOSE_PAD`, `SCREW_TIGHTEN`, `LENS_REPLACEMENT`, `CONTACT_LENS_TRIAL`, `OTHER` (from the Service master) |
| customer_item | varchar | "Ray-Ban RB2140 black" |
| problem_description | text | |
| status | enum | `PENDING`, `IN_LAB`, `READY`, `DELIVERED`, `CANCELLED` |
| expected_delivery | date | |
| technician / lab_name | varchar | |
| ready_at / delivered_at | datetime null | |
| ready_notified_at | datetime null | prevents a second "ready" message |
| charge | decimal null | estimate; billed amount lives on the invoice |

**`sales.ServiceJobEvent`** (`job`, `from_status`, `to_status`, `at`, `by`, `note`) records the status history.

Migration: backfill one ServiceJob per existing SERVICE `InvoiceItem` from `service_details`, then keep `service_details` written for older screens.

For ORDER documents (spectacles in the lab), the existing `Invoice.fulfillment_status` stays authoritative. The Service Register *lists* orders and jobs together, mapping order stages to the four user-facing states:

| Order stage | Register shows |
|---|---|
| Order Received, Pending Supplier Purchase | Pending |
| Purchase Placed, Partially Received | In Lab |
| Ready for Delivery | Ready for Delivery |
| Delivered | Delivered |

Rx stays in `EyeExamination` (SPH/CYL/AXIS/ADD/PD per eye, one row per visit). It is not duplicated.

### 1.6 WhatsApp messaging

**`company.WhatsAppSettings`** (one per tenant)

| Column | Notes |
|---|---|
| mode | `LINK` (wa.me, default, free) or `CLOUD_API` |
| phone_number_id, waba_id | Meta WhatsApp Business Platform ids |
| access_token | encrypted at rest; write-only in the API, never returned |
| webhook_verify_token | for delivery/read receipts and STOP replies |
| default_country_code | from Business & Localization |
| daily_send_cap | safety cap per tenant |
| quiet_hours | e.g. no marketing 21:00–09:00 |

**`company.MessageTemplate`**

| Column | Notes |
|---|---|
| key | `OFFER_SINGLE`, `OFFER_MULTI`, `BILL`, `SERVICE_READY`, `EYE_CHECKUP_DUE`, `BIRTHDAY`, … |
| category | `MARKETING`, `UTILITY` (Meta's classification decides price and the opt-in rule) |
| body | text with `{{store_name}}`-style variables (see §3) |
| header_type | `NONE`, `IMAGE`, `TEXT` |
| meta_template_name / language / approval_status | for CLOUD_API mode: must match a template approved in Meta Business Manager |
| is_active | |

**`company.Campaign`**: `name`, `template` FK, `status` (DRAFT/SCHEDULED/SENDING/DONE/CANCELLED), `scheduled_at`, `audience_filter` JSON (the tag filter used, kept for audit), `valid_until`, `cta_url`, `created_by`, plus counts computed from recipients.

**`company.CampaignItem`**: `campaign`, `product` FK null, `promotion` FK null, `display_order`, and a snapshot of `mrp`/`offer_price`/`discount_percent` frozen when the campaign is sent.

**`company.CampaignRecipient`**: `campaign`, `customer` FK null (null = manual or imported number), `phone_e164`, `name`, `status` (QUEUED/SKIPPED_NO_CONSENT/SKIPPED_OPTED_OUT/SENT/DELIVERED/READ/FAILED/OPENED_LINK), `error`. Unique on (campaign, phone_e164) so a number is never messaged twice.

**`company.MessageLog`** is the outbox, written for every message in both modes: `customer`, `phone_e164`, `template`, `rendered_body`, `context_type`/`context_id` (invoice, service_job, campaign), `mode`, `provider_message_id`, `status`, `sent_by`, `sent_at`, `error`. The Cloud API worker picks rows with `status=QUEUED`.

---

## 2. UI wireframes

All screens use the existing MUI layout and keyboard conventions (Enter chain, `data-*-field`, Ctrl+/ help). Currency always goes through `formatCurrency`, never a hard-coded ₹.

### 2.1 Settings → Pricing Rules & Offers (extend the existing tab)

```
┌ Settings ▸ Pricing Rules & Offers ─────────────────────────────────────────────┐
│ [Cost lock ▢]  Min margin [ 10 ]%   [Offers & Clearance ▣]                     │
│ ┌ Tabs: [Offer Prices (existing)] [Promotions] ────────────────────────────┐   │
│ │ Search [__________]  Status [Running ▾]  Kind [All ▾]   [+ New Promotion]│   │
│ │ ───────────────────────────────────────────────────────────────────────  │   │
│ │ ● Running │ DIWALI25   │ 25% off Frames, max 1,500 │ 01-11 → 15-11 │ 42 used │ ⏻ ✏ ⧉ │
│ │ ● Running │ BOGO-SUN   │ Buy 1 Get 1 Sunglasses    │ 01-11 → 30-11 │ 9 used  │ ⏻ ✏ ⧉ │
│ │ ○ Ended   │ COMBO-FL   │ Frame + Lens → Lens 50%   │ …             │         │ ⏻ ✏ ⧉ │
│ └──────────────────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────────────┘

New / Edit Promotion (dialog, 3 steps)
 1 Type     ( ) % off  ( ) Flat off  ( ) Fixed price  ( ) Buy X Get Y  ( ) Combo  ( ) Bill value
 2 Applies  Slot A: [Category ▾ Frames] [+ add target] [exclude brand…]
            Slot B (Combo): [Category ▾ Prescription Lenses]
            Reward: Slot [B ▾] gets [50]% off
            Min qty [1]  Min bill [____]  Max discount [1500]
 3 Rules    Start [01-11-2026] End [15-11-2026]  Days [M T W T F S S]  Branches [All ▾]
            Auto-apply ▣  Coupon code [DIWALI25]  Stackable ▢  Priority [100]
            Usage limit [__] Per customer [1]  Allow below cost ▢ (manager only)
            Terms [__________________]      Preview: "Frame ₹4,000 → ₹3,000"
                                              [Cancel] [Save as Inactive] [Save & Activate]
```

### 2.2 Marketing → WhatsApp Campaign Builder (new page, 4-step wizard)

```
┌ Marketing ▸ New Campaign ───────────────────── Step ① Products ② Audience ③ Message ④ Send ┐
│ ① Products & offers                                                                       │
│  Search [ray-ban______]  Filter [On offer only ▣]  Category [All ▾]                       │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐      Selected (2)                                 │
│  │ [img]    │ │ [img]    │ │ [img]    │      • RB2140 Black  MRP 8,990 → 6,743  (-25%)     │
│  │ RB2140   │ │ Aviator  │ │ Acuvue   │      • Aviator Gold  MRP 5,500 → 2,750  (BOGO)     │
│  │ 8,990    │ │ 5,500    │ │ 1,800    │      Validity: until 15-11-2026 (earliest end)     │
│  │ ▸6,743 ✓ │ │ BOGO   ✓ │ │ [ add ]  │                                                    │
│  └──────────┘ └──────────┘ └──────────┘                                                    │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ ② Audience                                                                                │
│  Tags: [All] [Frame Buyers ✓] [Contact Lens Users] [Pending Service] [Birthday this week] │
│        [Check-up due] [Lapsed 12m]  Branch [All ▾]  Last purchase [any ▾]                  │
│  ▣ Only customers who opted in  (412 of 1,380 match · 37 opted out hidden)                │
│  ┌─────────────────────────────────────────────────────────────────────────┐              │
│  │ ▣ │ P-1042 │ Anil K     │ +91 98xxxx1234 │ Frame Buyer, Check-up due    │              │
│  │ ▣ │ P-1077 │ Fathima R  │ +91 97xxxx5521 │ Frame Buyer                  │              │
│  │ ▢ │ P-1101 │ (no consent)│ +91 …         │ — greyed, cannot select      │              │
│  └─────────────────────────────────────────────────────────────────────────┘              │
│  [Select all filtered] [Clear]   [+ Add numbers manually] [Import CSV/Excel]              │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ ③ Message                                    │  Phone preview                             │
│  Template [Offer – multiple products ▾]      │  ┌──────────────────────┐                  │
│  Call-to-action URL [https://…/offers]       │  │ [product image]      │                  │
│  [Regenerate]  edit text ▾                   │  │ 🎉 Festive offers at…│                  │
│  Variables: {{customer_name}} {{store_name}} │  │ RB2140 ~8,990~ 6,743 │                  │
│                                              │  └──────────────────────┘                  │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ ④ Send                                                                                    │
│  Mode: WhatsApp link (one chat at a time)  │  Business API (bulk, approved template)      │
│  LINK mode → queue view: [Open next chat ▶] 3/412 sent  · skip · mark sent                 │
│  API mode  → [Send now] [Schedule 10-11 10:00]  est. cost shown  · daily cap 1,000         │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.3 Sales → New Sale (existing screen, additions only)

```
┌ New Sale ─────────────────────────────────────────────────────────────────────────────────┐
│ Customer: [Mobile* 98xxxx1234 🔍] Name [Anil K] Age [42] Gender [M ▾]  DOB [__] ▣ WhatsApp offers OK │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ # │ Item              │ Qty │ MRP    │ Rate   │ Disc  │ Net    │ Offer                       │
│ 1 │ RB2140 Black      │ 1   │ 8,990  │ 8,990  │ 2,247 │ 6,743  │ 🏷 DIWALI25 auto  [×]        │
│ 2 │ CR-39 1.56 AR pr. │ 1   │ 2,400  │ 2,400  │ 1,200 │ 1,200  │ 🏷 COMBO-FL (with #1) [×]    │
│ 3 │ Nose pad replace  │ 1   │ 150    │ 150    │ 0     │ 150    │ 🔧 job SJ-0231 Pending       │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ 💡 Add 1 more sunglass to get BOGO-SUN        Coupon [______] [Apply]                       │
│ Subtotal 11,540 · Offers −3,447 · GST 1,032 · Net 9,125                                      │
│ Pay: Cash [2,000] Card [___] UPI [7,125] Bank [___]  = 9,125 ✓                              │
│ [Complete]  after completion: [Print] [📲 Send Bill on WhatsApp] [Add New Details]          │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```
Rules: removing an auto offer (`[×]`) records it as declined for this bill so it is not re-applied on the next recalculation. Mobile number is required only when "Send on WhatsApp" is used or the opt-in box is ticked, so walk-in sales are not blocked.

### 2.4 Optical → Service Register (new page)

```
┌ Service Register ──────────────────────────────────────────────────────────────────────────┐
│ [Pending 14] [In Lab 9] [Ready 6] [Delivered today 11] [Overdue 3 🔴]   Search [mobile/job/name] │
│ Type [All ▾] Branch [All ▾] Due [This week ▾]                        [+ New Job (Alt+N)]   │
├──────┬──────────┬─────────────┬────────────────┬──────────┬───────────┬────────────────────┤
│ Job  │ Customer │ Mobile      │ Work           │ Status   │ Due       │ Actions            │
├──────┼──────────┼─────────────┼────────────────┼──────────┼───────────┼────────────────────┤
│SJ-231│ Anil K   │ 98xxxx1234  │ Lens fitting   │ In Lab ▾ │ 02-12 (2d)│ 📲 ✏ 🧾            │
│ORD-88│ Riya M   │ 90xxxx7711  │ Spectacles (Rx)│ Ready ▾  │ 30-11     │ 📲 Notified 10:42  │
│SJ-229│ Joseph   │ 94xxxx0090  │ Frame repair   │ Pending ▾│ 28-11 🔴  │ 📲 ✏ 🧾            │
└──────┴──────────┴─────────────┴────────────────┴──────────┴───────────┴────────────────────┘
 Row expand → Rx summary from linked EyeExamination (RE/LE SPH CYL AXIS ADD, PD), history of status changes.
 Changing status to Ready → prompt "Send ready-for-pickup WhatsApp?" [Send] [Not now]
   (auto-sends instead when Settings ▸ WhatsApp ▸ "Auto-notify when Ready" is on and mode = API)
 Side tab "Reminders": patients with eye check-up due / CL re-order due → bulk [Send reminder].
```

---

## 3. WhatsApp message templates

Variables use `{{name}}`. The renderer blanks out missing values and never invents them (the same "null never guess" rule as the Bill Designer). Money uses the tenant's currency. In API mode each template must be registered and approved in Meta Business Manager, and the variables become positional `{{1}}`, `{{2}}` parameters in that template.

**OFFER_SINGLE** (MARKETING, image header = product image)
```
Hi {{customer_name}} 👋

✨ *{{offer_name}}* at *{{store_name}}*

👓 *{{product_name}}* ({{brand}})
~MRP {{mrp}}~  →  *{{offer_price}}*  ({{discount_percent}}% OFF)

📅 Valid till {{valid_until}}
📍 {{store_address}} · 📞 {{store_phone}}

👉 {{cta_url}}

{{terms}}
Reply STOP to opt out.
```

**OFFER_MULTI** (MARKETING)
```
Hi {{customer_name}}, fresh offers at *{{store_name}}* 🎉

{{#items}}
• *{{product_name}}* – ~{{mrp}}~ *{{offer_price}}* ({{discount_label}})
{{/items}}

📅 Till {{valid_until}} · while stocks last
👉 See all: {{cta_url}}
Reply STOP to opt out.
```
`discount_label` = "25% OFF", "Buy 1 Get 1", or "Flat 500 OFF". In API mode, Meta templates have no loops, so up to 3 items are passed as fixed slots and the rest go to the CTA link.

**BIRTHDAY** (MARKETING)
```
Happy Birthday {{customer_name}}! 🎂
Here's a gift from *{{store_name}}*: *{{offer_name}}* on your next pair.
Use code *{{coupon_code}}* before {{valid_until}}.
Reply STOP to opt out.
```

**SERVICE_READY** (UTILITY)
```
Hello {{customer_name}},
Your {{work_description}} (Job *{{job_number}}*) is *ready for pickup* ✅

🧾 Balance due: {{balance_due}}
🕘 Store hours: {{store_hours}}
📍 {{store_name}}, {{store_address}}
Please bring this message or your bill {{invoice_number}}.
```

**SERVICE_STATUS** (UTILITY): "Your job {{job_number}} is now *{{status_label}}*. Expected by {{expected_delivery}}."

**EYE_CHECKUP_DUE** (MARKETING under Meta's rules, so opt-in is required)
```
Hi {{customer_name}}, it's been {{months_since_exam}} months since your last eye test at {{store_name}} ({{last_exam_date}}).
Regular check-ups keep your prescription accurate 👁️
Book a slot: {{booking_url}} or call {{store_phone}}.
Reply STOP to opt out.
```

**CONTACT_LENS_REORDER** (MARKETING): "Hi {{customer_name}}, your {{product_name}} supply bought on {{last_purchase_date}} may be running low. Reorder: {{cta_url}}"

**BILL** (UTILITY): server-side version of the current `buildInvoiceWhatsAppMessage` text: invoice number, date, items, total, paid, balance, plus a link to the invoice PDF.

---

## 4. Backend logic & API

### 4.1 Pricing engine: `apps/company/promotion_engine.py`

This is a pure function with no I/O inside the loop. A JS mirror goes in `frontend/src/utils/promotionEngine.js`, sharing test vectors with Python, the same way `pricingRules.js` mirrors `pricing_rules.py`. The client gives instant feedback; **the server is authoritative**.

```python
def evaluate(cart, customer, branch, on_date, coupon_codes=(), declined_ids=()):
    """cart: [{line_id, product_id, category_id, brand_id, item_type, qty, unit_price, manual_discount}]
    returns {lines: {line_id: [Grant]}, bill: [Grant], hints: [Hint]}"""
    promos = running_promotions(tenant, branch, on_date)        # active, in dates/days, branch match
    promos = [p for p in promos if p.auto_apply or p.code in coupon_codes]
    promos = [p for p in promos if p.id not in declined_ids and within_usage_limits(p, customer)]

    grants = []
    for p in sorted(promos, key=lambda p: (p.priority, -estimated_value(p, cart))):
        if p.kind in ('PERCENT_OFF', 'FLAT_OFF', 'FIXED_PRICE'):
            for line in matching_lines(p, cart):               # targets OR-ed, excludes removed
                if line.locked_by_non_stackable and not p.stackable:
                    continue
                grants.append(line_grant(p, line))             # cap by max_discount, never below 0
        elif p.kind == 'BUY_X_GET_Y':
            units = expand_units(matching_lines(p, cart))      # one entry per unit, price desc
            groups = len(units) // (p.buy_qty + p.get_qty)
            free = cheapest(units, groups * p.get_qty)         # discount the cheapest units
            grants += unit_grants(p, free, p.get_discount_percent)
        elif p.kind == 'COMBO':
            sets = min(count(slot_lines(p, s)) for s in p.slots)
            grants += reward_grants(p, slot_lines, sets)       # pairs frame #1 ↔ lens #1 …
        elif p.kind == 'BILL_VALUE':
            if subtotal_after(grants, cart) >= p.min_bill_value:
                grants.append(bill_grant(p))                   # spread later by line net, like the coupon today
        mark_locks(grants, p)
    hints = near_miss_hints(promos, cart)                      # "add 1 more to get BOGO"
    return resolve(grants)
```

Rules that matter:
1. **Order of operations:** promotions run on gross price. The result is written into the line's `discount`. The existing cost-lock check (`_enforce_prices`) then runs unchanged. A promotion with `allow_below_cost=False` that would break the floor is clipped to the floor and flagged, not silently dropped.
2. **Non-stackable** promotions are exclusive per line; the best value for the customer wins.
3. **Usage limits** are counted from `AppliedPromotion` on committed INVOICE documents, inside `select_for_update` on the promotion row (same as `enforce_offer_lines`) so two counters cannot oversell a limited offer.
4. **Orders and quotations** keep their applied promotions as a snapshot. On convert to invoice, the server re-evaluates. If a promotion has ended, the snapshot price is honoured when the order was confirmed while it was running (setting, default on); otherwise it returns 409 `promotion_ended`.
5. **Returns:** discount is already in line net, so the refund is the net paid. A BOGO return of the paid unit reverses the grant on the free unit (refund = paid − value of the free item kept).
6. Wholesale POS is out of scope for phase 1, as PricingOffer is today.

### 4.2 Endpoints

All endpoints are authenticated, tenant-scoped and module-gated. Branch comes from `X-Branch-Id`. Writes use the Idempotency-Key from `apiWriteGuard`.

**Promotions** (module: settings / sales)
| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/api/company/promotions/` | list (`?status=running|scheduled|ended`, `?kind=`) / create with nested targets & rewards |
| GET/PUT/PATCH/DELETE | `/api/company/promotions/<id>/` | edit; soft delete; editing a promotion with sales only allows dates, active flag and limits |
| POST | `/api/company/promotions/<id>/toggle/` | active on/off |
| GET | `/api/company/promotions/live/` | running promotions for the sales screens (cached in masterDataCache) |
| POST | `/api/sales/pricing/evaluate/` | body `{items, customer_id, coupon_codes, declined}` → grants + hints. Read-only POST (added to `READ_ONLY_POST`) |
| — | `POST/PATCH /api/sales/invoices/` | **existing**; now re-runs `evaluate` server-side. Rejects with 400 `promotion_mismatch` (with the server's grants) when client discounts claim a promotion that doesn't apply. Writes `AppliedPromotion` |

**Customers & audience** (module: sales / optical)
| Method | Path | Purpose |
|---|---|---|
| PATCH | `/api/sales/customers/<id>/consent/` | `{marketing_opt_in, source}`; stamps opt_in_at / opt_out_at |
| GET | `/api/sales/audience/?tags=frame_buyers,checkup_due&branch=&opted_in=1&page=` | derived-tag query → paginated `{customer_id, name, phone_masked, tags[]}` plus `counts` per tag. Uses EXISTS subqueries, not N+1 |
| POST | `/api/sales/audience/import/` | CSV/XLSX of numbers → normalised, deduplicated, matched to existing customers; unmatched numbers have no consent until confirmed |

**Campaigns** (module: marketing, a new module key gated per package)
| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/api/marketing/campaigns/` | draft with items + audience filter |
| POST | `/api/marketing/campaigns/<id>/preview/` | rendered message for a sample recipient |
| POST | `/api/marketing/campaigns/<id>/recipients/` | freeze the recipient list: consent-filtered, deduplicated, quiet-hours aware |
| POST | `/api/marketing/campaigns/<id>/send/` | API mode: enqueue in `MessageLog`, worker sends at a paced rate. LINK mode: returns `[{recipient_id, wa_url}]` |
| POST | `/api/marketing/recipients/<id>/mark-sent/` | LINK mode: staff confirms a chat was sent |
| GET | `/api/marketing/campaigns/<id>/report/` | sent / delivered / read / failed / opted out / sales attributed (invoices from recipients within N days) |
| GET/POST | `/api/marketing/templates/` | template CRUD + `sync/` pulls approval status from Meta |

**Service Register** (module: optical)
| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/api/sales/service-jobs/` | list (`?status=&due=overdue&q=`) merges ServiceJobs + ORDER docs (`?include_orders=1`) |
| PATCH | `/api/sales/service-jobs/<id>/` | edit fields |
| POST | `/api/sales/service-jobs/<id>/status/` | `{to_status, note}` → writes event; on READY: sets ready_at and, if auto-notify is on, queues SERVICE_READY once (`ready_notified_at`) |
| POST | `/api/sales/service-jobs/<id>/notify/` | one-click notify: returns wa_url (LINK) or queues (API) |
| GET | `/api/sales/reminders/?type=checkup_due|cl_reorder` | reminder candidates |

**WhatsApp core** (replaces the current `send-automated/`)
| Method | Path | Purpose |
|---|---|---|
| GET/PUT | `/api/company/whatsapp-settings/` | per-tenant provider config; token write-only |
| POST | `/api/messaging/render/` | `{template_key, context_type, context_id}` → `{body, wa_url, phone_e164}`; the server builds every message, including Send Bill |
| POST | `/api/messaging/send/` | authenticated, rate-limited single send; always writes MessageLog |
| GET/POST | `/api/messaging/webhook/` | Meta webhook: signature verified (`X-Hub-Signature-256`); delivery/read status → MessageLog; "STOP" replies → `opt_out_at` |

### 4.3 Share links (LINK mode)

```python
def wa_link(phone_e164: str, text: str) -> str:
    return f"https://wa.me/{phone_e164.lstrip('+')}?text={urllib.parse.quote(text)}"
```
Limits of wa.me, stated in the UI: it opens **one chat per click**, and staff must press Send in WhatsApp. It **cannot attach an image**; the product image reaches the customer only as a link preview of `cta_url` (a public offer page with Open Graph image tags). It cannot report delivery. For "bulk" in LINK mode, the campaign queue opens chats one after another (`Open next chat ▶`) and staff mark each as sent.

### 4.4 Cloud API mode

- The worker is the existing scheduler/job runner: it paces sends (for example 20/min), applies the daily cap and quiet hours, and retries on 5xx/429 with backoff. It never retries 4xx.
- Marketing messages go out as approved **template** messages, with an image header from the product's signed public URL. Free-form text is only allowed inside the 24-hour customer-service window, so bills and service alerts also use UTILITY templates.
- Consent check at send time, not only at list-build time: a customer who opted out after the campaign was frozen is skipped.
- Windows edition: Cloud API needs internet and a public webhook URL. Offline installs fall back to LINK mode; queued API sends wait for connectivity.

---

## 5. Suggested build order

| Phase | Contents | Notes |
|---|---|---|
| 1 | WhatsApp core: WhatsAppSettings, MessageLog, server-side templates + `render/`, LINK mode, Customer consent/DOB/E.164 fields; move Send Bill to the server renderer; fix §6 | Small, unblocks everything else |
| 2 | Service Register: ServiceJob + events, backfill from `service_details`, register page, one-click Ready notification, reminders tab | Highest daily value for the store |
| 3 | Promotion engine (py + js mirror + shared vectors), Promotions tab, New Sale auto-apply + coupon + hints, AppliedPromotion, convert/return rules | Largest; needs careful tests next to the cost lock |
| 4 | Campaign builder, audience query, import, LINK queue, report | |
| 5 | Cloud API mode: templates sync, worker, webhook, auto-notify | Needs a Meta Business account + verified number per client |

---

## 6. Problems found in the current code (fix in phase 1)

1. **`send_whatsapp_automated_bg` is `@permission_classes([AllowAny])`** (`backend/apps/sales/views.py:1542`). It sends a message of the caller's choosing to any number using the store's paid Meta/Twilio credentials. Unless the module-access middleware rejects anonymous callers on `/api/sales/whatsapp/` (to be verified), this is an open relay. It should require authentication and a rate limit, and write to an outbox.
2. **Credentials come from process env vars** (`WHATSAPP_CLOUD_API_TOKEN`, `TWILIO_*`), so on the hosted multi-tenant deployment every client would send from the same number. They belong in per-tenant `WhatsAppSettings`.
3. **Errors are `print()`ed and the response still reports success-like text**, and nothing is logged, so staff cannot tell whether a message went out.
4. **`whatsappInvoice.js` hard-codes the `91` prefix for 10-digit numbers**, ignores the store country, and filters out a sample number (`9847012345`). It also falls back to a localStorage customer list. Replace this with `phone_e164` from the server.
5. **No marketing consent exists today.** Sending promotional messages without opt-in breaks WhatsApp Business policy (numbers get blocked) and, in India, the DPDP Act 2023 consent rules. The opt-in field and STOP handling are a requirement, not an extra.


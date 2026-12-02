"""Invoices (0.50.0): a work order's labour, parts and other charges end in an invoice (faktura) issued here.

Norwegian rules (bokføringsforskriften kap. 5, merverdiavgiftsloven, foretaksregisterloven § 10-2) followed:
- one unbroken number series (invoices and credit notes share it; max + 1 under a lock, so no gaps);
- the invoice date, the delivery date and the due date; seller's name, address and organisation number (+ "MVA" when
  registered for VAT, + "Foretaksregisteret" when registered there); buyer's name and address (org. no. for companies);
  what was delivered (quantity, unit price); VAT per rate and the total to pay; payment details (account, KID);
- never changed or deleted (database trigger, migration 048); a mistake = a credit note (kreditnota) for the whole
  invoice, after which the work order can be invoiced again. Kept at least 5 years (bokføringsloven § 13): Carbonara
  never deletes invoices, and seller / buyer / car / lines are copies, so deleting a customer never changes one.
- Parts leave the stock when the invoice is issued (the work order's parts orders are handed out); a credit note puts
  them back (the user's choice).
Invoices are in Norwegian (documents are, like the PDI order and privacy notices).
"""
import csv
import io
import math
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal, Optional

from fastapi import APIRouter, Depends, File, UploadFile
from fastapi.responses import FileResponse, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from ..auth import require_superadmin
from ..common import bad_request, conflict, not_found, order_by, org_no, page_out, paging
from ..config import settings
from ..db import get_conn
from ..worktime import OSLO, today
from . import customers
from .parts import require_parts_editor
from .parts_orders import change_status, sync as sync_parts_order
from .work_orders import _event, _labour, _order as _work_order, require_work_orders

router = APIRouter(tags=["invoices"])

CENT = Decimal("0.01")
UNIT_NO = {"pcs": "stk", "set": "sett", "l": "l", "m": "m", "kg": "kg"}
LIST_LIMIT = 300


def _money(x) -> Decimal:
    return Decimal(x).quantize(CENT, rounding=ROUND_HALF_UP)


def vat_on() -> bool:
    return settings.invoice_vat_registered != "off"


def fmt_account(text: str) -> Optional[str]:
    digits = "".join(ch for ch in (text or "") if ch.isdigit())
    return f"{digits[:4]}.{digits[4:6]}.{digits[6:]}" if len(digits) == 11 else None


def kid(number: int) -> str:
    """The invoice number + a MOD10 (Luhn) check digit."""
    digits = [int(d) for d in str(number)]
    total = 0
    for i, d in enumerate(reversed(digits)):
        if i % 2 == 0:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return f"{number}{(10 - total % 10) % 10}"


def seller() -> dict:
    """The seller: the customer register's company (else System → Company), as printed on the invoice."""
    c = customers.company()
    return {"name": c["company"] or None, "org_no": c["org_no"], "address": c["address"], "phone": c["phone"],
            "email": c["email"], "vat_registered": vat_on(),
            "foretaksregisteret": settings.invoice_foretaksregisteret != "off",
            "bank_account": fmt_account(settings.invoice_bank_account), "footer": settings.invoice_note or None}


def _buyer(conn, customer_id: Optional[int]) -> Optional[dict]:
    if not customer_id:
        return None
    c = conn.execute("SELECT * FROM customers WHERE id = %s", (customer_id,)).fetchone()
    if not c:
        return None
    return {"name": c["name"], "customer_no": c["customer_no"], "kind": c["kind"],
            "org_no": org_no(c["org_no"]) if c["kind"] == "company" and c["org_no"] else None,
            "address": c["address"], "postal_code": c["postal_code"], "city": c["city"]}


def _line(kind: str, text: str, quantity, unit: str, unit_price, vat_rate, part_number=None, discount=None) -> dict:
    """An invoice line; `discount` = percent off the line (0.63.0), shown in its own column on the invoice."""
    q, p = Decimal(str(quantity)), _money(Decimal(str(unit_price or 0)))
    rate = Decimal(str(vat_rate if vat_on() else 0))
    d = Decimal(str(discount)) if discount else Decimal(0)
    line = {"kind": kind, "part_number": part_number, "text": text, "quantity": q, "unit": unit, "unit_price": p,
            "vat_rate": rate, "total_ex": _money(q * p * (100 - d) / 100)}
    if d:
        line["discount"] = d
    return line


def customer_discounts(conn, customer_id: Optional[int]) -> dict:
    """The customer's standing discount in percent (0.63.0): {"parts": …, "labour": …} (None = none)."""
    row = conn.execute("SELECT discount_parts, discount_labour FROM customers WHERE id = %s",
                       (customer_id,)).fetchone() if customer_id else None
    return {"parts": row["discount_parts"] if row else None, "labour": row["discount_labour"] if row else None}


def _pct_text(x) -> str:
    return f"{Decimal(x).normalize():f}".replace(".", ",")


def _total_discount(lines: list[dict], kind: Optional[str], value) -> tuple[list[dict], Decimal]:
    """A discount on the whole order ex VAT (0.63.0): a percent, or an amount in kr (never more than the lines).
    Split over the VAT rates in proportion to each rate's amount, as one "Rabatt" line per rate, so the VAT is right.
    Returns (the discount lines, the discount ex VAT)."""
    if not kind or not value:
        return [], Decimal(0)
    by_rate: dict[Decimal, Decimal] = {}
    for line in lines:
        by_rate[line["vat_rate"]] = by_rate.get(line["vat_rate"], Decimal(0)) + line["total_ex"]
    by_rate = {r: b for r, b in by_rate.items() if b > 0}
    subtotal = sum(by_rate.values(), Decimal(0))
    if subtotal <= 0:
        return [], Decimal(0)
    value = Decimal(str(value))
    amount = _money(subtotal * min(value, Decimal(100)) / 100) if kind == "percent" else min(_money(value), subtotal)
    text = f"Rabatt {_pct_text(value)} %" if kind == "percent" else "Rabatt"
    out, left = [], amount
    rates = sorted(by_rate)
    for i, r in enumerate(rates):
        share = left if i == len(rates) - 1 else _money(amount * by_rate[r] / subtotal)
        left -= share
        if share:
            label = f"{text} (mva {_pct_text(r)} %)" if len(rates) > 1 else text
            out.append({"kind": "discount", "part_number": None, "text": label, "quantity": Decimal(1), "unit": "",
                        "unit_price": -share, "vat_rate": r, "total_ex": -share})
    return out, amount


def _totals(lines: list[dict]) -> dict:
    by_rate: dict[Decimal, Decimal] = {}
    for line in lines:
        by_rate[line["vat_rate"]] = by_rate.get(line["vat_rate"], Decimal(0)) + line["total_ex"]
    vat_lines = [{"rate": r, "base": _money(b), "vat": _money(b * r / 100)} for r, b in sorted(by_rate.items()) if b or r]
    total_ex = _money(sum((line["total_ex"] for line in lines), Decimal(0)))
    vat = _money(sum((v["vat"] for v in vat_lines), Decimal(0)))
    return {"vat_lines": vat_lines, "total_ex": total_ex, "vat": vat, "total_inc": total_ex + vat}


def _seller_missing(s: dict) -> list[str]:
    missing = []
    if not s["name"]:
        missing.append("the company name (System page)")
    if not s["org_no"]:
        missing.append("the organisation number (System page)")
    if not s["address"]:
        missing.append("the company's postal address (System page)")
    return missing


def parts_billing(conn, order: dict) -> dict:
    """What an invoice for a counter sale (a parts order without a work order, 0.60.0) would hold now."""
    rows = conn.execute("SELECT * FROM parts_order_lines WHERE order_id = %s ORDER BY id", (order["id"],)).fetchall()
    cust = customer_discounts(conn, order["customer_id"])
    lines = [_line("part", p["name"], p["quantity"], UNIT_NO.get(p["unit"], p["unit"]) if p["unit"] else "stk",
                   p["unit_price"], p["vat_rate"], p["part_number"],
                   p["discount"] if p["discount"] is not None else cust["parts"]) for p in rows]
    extra, discount = _total_discount(lines, order["total_discount_kind"], order["total_discount"])
    lines += extra
    s = seller()
    missing = _seller_missing(s)
    if not order["customer_id"]:
        missing.append("the customer")
    if not rows:
        missing.append("parts on the order")
    if any(p["unit_price"] is None for p in rows):
        missing.append("a price on every line")
    if any(p["supply"] in ("order", "ordered") for p in rows):
        missing.append("parts that haven't arrived yet")
    return {"lines": lines, **_totals(lines), "missing": missing, "vat_registered": vat_on(), "seller": s,
            "customer_discount": cust, "total_discount": order["total_discount"],
            "total_discount_kind": order["total_discount_kind"], "total_discount_ex": discount}


def billing(conn, wo: dict) -> dict:
    """What an invoice for this work order would hold now: labour, parts, other charges, VAT and totals."""
    clocked = _labour(conn, [wo["id"]]).get(wo["id"], 0)
    suggested = math.ceil(clocked / 60 / 15) * 15 if clocked else 0   # rounded up to a quarter hour
    minutes = wo["billed_minutes"] if wo["billed_minutes"] is not None else suggested
    rate = wo["labour_rate"] if wo["labour_rate"] is not None else Decimal(str(settings.labour_rate or 0))
    cust = customer_discounts(conn, wo["customer_id"])
    labour_discount = wo["labour_discount"] if wo["labour_discount"] is not None else cust["labour"]
    lines = []
    if minutes:
        title = f" – {wo['title']}" if wo.get("title") else ""
        lines.append(_line("labour", f"Arbeid{title}", (Decimal(minutes) / 60).quantize(CENT), "t", rate, 25,
                           discount=labour_discount))
    parts = conn.execute(
        """SELECT l.*, o.status AS order_status FROM parts_order_lines l JOIN parts_orders o ON o.id = l.order_id
            WHERE o.work_order_id = %s AND o.status <> 'cancelled' ORDER BY o.order_no, l.id""", (wo["id"],)).fetchall()
    for p in parts:
        lines.append(_line("part", p["name"], p["quantity"], UNIT_NO.get(p["unit"], p["unit"]), p["unit_price"],
                           p["vat_rate"], p["part_number"],
                           p["discount"] if p["discount"] is not None else cust["parts"]))
    for x in wo["extra_lines"] or []:
        lines.append(_line("other", x.get("text") or "", x.get("quantity") or 1, x.get("unit") or "stk",
                           x.get("unit_price") or 0, x.get("vat_rate", 25), discount=x.get("discount")))
    extra, discount = _total_discount(lines, wo["total_discount_kind"], wo["total_discount"])
    lines += extra
    s = seller()
    missing = _seller_missing(s)
    if not wo["customer_id"]:
        missing.append("the customer")
    if minutes and not rate:
        missing.append("the hourly rate for labour")
    if any(p["supply"] in ("order", "ordered") and p["order_status"] != "done" for p in parts):
        missing.append("parts that haven't arrived yet")
    if not lines:
        missing.append("labour, parts or other charges")
    return {"clocked_seconds": clocked, "suggested_minutes": suggested, "minutes": minutes,
            "billed_minutes": wo["billed_minutes"], "rate": rate, "own_rate": wo["labour_rate"] is not None,
            "default_rate": Decimal(str(settings.labour_rate or 0)), "lines": lines, **_totals(lines),
            "missing": missing, "vat_registered": vat_on(), "seller": s,
            "customer_discount": cust, "labour_discount": labour_discount, "own_labour_discount": wo["labour_discount"] is not None,
            "total_discount": wo["total_discount"], "total_discount_kind": wo["total_discount_kind"],
            "total_discount_ex": discount}


# --------------------------------------------------------------------------- #
# the logo (0.65.0): uploaded on System → Invoicing, printed on invoices
# --------------------------------------------------------------------------- #

LOGO_KEY = "invoice_logo"   # app_settings: the file key of the current logo (not in the SETTINGS registry)


def current_logo(conn) -> Optional[str]:
    row = conn.execute("SELECT value FROM app_settings WHERE key = %s", (LOGO_KEY,)).fetchone()
    return row["value"] if row else None


def _with_logo(conn, s: dict) -> dict:
    """The seller snapshot gets the logo in use when the invoice is issued (old logo files are never deleted, so an
    invoice keeps its logo when a new one is uploaded)."""
    return {**s, "logo": current_logo(conn)}


def _logo_path(key: Optional[str]):
    from .. import pdisheet
    if not key or not key.startswith("logo/") or ".." in key:
        return None
    p = pdisheet.path(key, "png")
    return p if p.exists() else None


@router.get("/invoice-logo")
def get_logo(conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    """The current logo (System page preview)."""
    p = _logo_path(current_logo(conn))
    if not p:
        raise not_found("Logo")
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/system/invoice-logo")
async def upload_logo(file: UploadFile = File(...), conn=Depends(get_conn), staff=Depends(require_superadmin)):
    """A new logo: cropped to its content, at most 1200 px, stored as PNG (white made transparent)."""
    import uuid
    from .. import pdisheet
    data = await file.read()
    if len(data) > settings.max_upload_bytes:
        raise bad_request("The file is too big")
    try:
        png = pdisheet.clean_image(data)
    except pdisheet.SheetError as exc:
        raise bad_request(str(exc))
    key = f"logo/{uuid.uuid4().hex}"
    p = pdisheet.path(key, "png")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(png)
    conn.execute("""INSERT INTO app_settings (key, value, updated_by) VALUES (%s, %s, %s)
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by,
                                                    updated_at = now()""", (LOGO_KEY, key, staff["id"]))
    return {"ok": True}


@router.delete("/system/invoice-logo", status_code=204)
def delete_logo(conn=Depends(get_conn), _staff=Depends(require_superadmin)):
    """No logo on new invoices (the file stays: issued invoices may show it)."""
    conn.execute("DELETE FROM app_settings WHERE key = %s", (LOGO_KEY,))


def _next_number(conn) -> int:
    conn.execute("SELECT pg_advisory_xact_lock(hashtext('invoice_no'))")  # one series, no gaps
    n = conn.execute("SELECT max(number) AS n FROM invoices").fetchone()["n"] or 0
    return max(n + 1, settings.invoice_number_start)


def _jsonb(value):
    import json
    return Jsonb(value, dumps=lambda o: json.dumps(o, default=str))


def _wo_car(conn, wo_id: int) -> dict:
    """The car (from Vehicles or the customer register), the mechanic and the mechanic's reply ("work_done", printed as
    "Utført arbeid", 0.80.4), as printed on a work order's invoice. The internal notes never go on it."""
    return conn.execute(
        """SELECT coalesce(cc.registration_number, v.registration_number) AS registration_number,
                  coalesce(cc.make, v.make) AS make, coalesce(cc.model, v.model) AS model, coalesce(cc.vin, v.vin) AS vin,
                  m.name AS mechanic, nullif(btrim(w.mechanic_note), '') AS work_done
             FROM work_orders w LEFT JOIN vehicles v ON v.id = w.vehicle_id
             LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id LEFT JOIN staff m ON m.id = w.assigned_to
            WHERE w.id = %s""", (wo_id,)).fetchone() or {}


def _parts_car(conn, order: dict) -> dict:
    car = {"parts_order": order["order_no"]}
    if order["car_id"]:
        cc = conn.execute("SELECT registration_number, make, model, vin FROM customer_cars WHERE id = %s",
                          (order["car_id"],)).fetchone()
        car.update(cc or {})
    return car


def _preview_response(conn, b: dict, *, customer_id, car: dict, delivered, note: Optional[str], order_no,
                      download: bool, staff: dict) -> Response:
    """A draft PDF of the invoice as it would be issued now (0.65.2, the user's request: review before it is sent).
    Nothing is saved; marked "UTKAST – IKKE EN FAKTURA" on every page; named "<order> <ddmmyy> utkast.pdf"."""
    from .. import invoicepdf
    issued = today()
    inv = {"kind": "invoice", "number": None, "issue_date": issued, "delivery_date": delivered or issued,
           "due_date": issued + timedelta(days=settings.invoice_due_days), "seller": _with_logo(conn, b["seller"]),
           "buyer": _buyer(conn, customer_id) or {}, "car": {**car, "our_ref": staff["name"]},
           "lines": b["lines"], "vat_lines": b["vat_lines"], "total_ex": b["total_ex"], "vat": b["vat"],
           "total_inc": b["total_inc"], "kid": None, "note": (note or "").strip()[:1000] or None}
    data = invoicepdf.build(inv, _logo_path(inv["seller"].get("logo")), preview=True)
    name = f"{order_no} {issued:%d%m%y} utkast.pdf"
    return Response(data, media_type="application/pdf", headers={
        "Content-Disposition": f'{"attachment" if download else "inline"}; filename="{name}"',
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/work-orders/{wo_id}/invoice-preview")
def preview(wo_id: int, note: str = "", download: bool = False, conn=Depends(get_conn),
            staff=Depends(require_work_orders)):
    wo = _work_order(conn, wo_id)
    delivered = wo["done_at"].astimezone(OSLO).date() if wo["done_at"] else None
    return _preview_response(conn, billing(conn, wo), customer_id=wo["customer_id"],
                             car={**_wo_car(conn, wo_id), "km": wo["km"], "work_order": wo["number"]},
                             delivered=delivered, note=note, order_no=wo["number"], download=download, staff=staff)


@router.get("/parts-orders/{order_id}/invoice-preview")
def preview_parts(order_id: int, note: str = "", download: bool = False, conn=Depends(get_conn),
                  staff=Depends(require_work_orders)):
    order = conn.execute("SELECT * FROM parts_orders WHERE id = %s", (order_id,)).fetchone()
    if not order:
        raise not_found("Parts order")
    return _preview_response(conn, parts_billing(conn, order), customer_id=order["customer_id"],
                             car=_parts_car(conn, order), delivered=None, note=note, order_no=order["order_no"],
                             download=download, staff=staff)


class IssueIn(BaseModel):
    note: Optional[str] = Field(None, max_length=1000)


@router.post("/work-orders/{wo_id}/invoice", status_code=201)
def issue(wo_id: int, body: IssueIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    wo = _work_order(conn, wo_id, lock=True)
    if wo["status"] != "done":
        raise conflict("Mark the work as done before invoicing")
    b = billing(conn, wo)
    if b["missing"]:
        raise bad_request("Missing before invoicing: " + ", ".join(b["missing"]))
    sid = staff["id"]
    # Parts leave the stock now (refused when a part has too little: nothing is saved then).
    handed = []
    for po in conn.execute("SELECT id, status FROM parts_orders WHERE work_order_id = %s AND status <> 'cancelled'",
                           (wo_id,)).fetchall():
        if not conn.execute("SELECT 1 FROM parts_order_lines WHERE order_id = %s", (po["id"],)).fetchone():
            continue
        if po["status"] != "done":
            change_status(conn, po["id"], "done", sid)
            handed.append(po["id"])
    number = _next_number(conn)
    issued = today()
    delivered = wo["done_at"].astimezone(OSLO).date() if wo["done_at"] else issued
    car = _wo_car(conn, wo_id)
    row = conn.execute(
        """INSERT INTO invoices (number, kind, work_order_id, customer_id, issue_date, delivery_date, due_date, seller,
                                 buyer, car, lines, vat_lines, total_ex, vat, total_inc, kid, note, parts_order_ids,
                                 created_by)
           VALUES (%s, 'invoice', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (number, wo_id, wo["customer_id"], issued, delivered, issued + timedelta(days=settings.invoice_due_days),
         _jsonb(_with_logo(conn, b["seller"])), _jsonb(_buyer(conn, wo["customer_id"])),
         _jsonb({**car, "km": wo["km"], "work_order": wo["number"], "our_ref": staff["name"]}), _jsonb(b["lines"]),
         _jsonb(b["vat_lines"]),
         b["total_ex"], b["vat"], b["total_inc"], kid(number) if settings.invoice_kid == "on" else None,
         (body.note or "").strip() or None, handed, sid)).fetchone()
    conn.execute("UPDATE work_orders SET status = 'invoiced', invoice_id = %s, updated_at = now(), updated_by = %s "
                 "WHERE id = %s", (row["id"], sid, wo_id))
    _event(conn, wo_id, "invoiced", sid, {"invoice_id": row["id"], "number": number, "total_inc": b["total_inc"]})
    customers.touch(conn, wo["customer_id"])
    return {"id": row["id"], "number": number}


@router.post("/parts-orders/{order_id}/invoice", status_code=201)
def issue_parts(order_id: int, body: IssueIn, conn=Depends(get_conn), staff=Depends(require_parts_editor)):
    """Invoice a counter sale (0.60.0): the parts are handed out (out of the stock) and the order is locked; a credit
    note puts them back, as for work orders."""
    order = conn.execute("SELECT * FROM parts_orders WHERE id = %s FOR UPDATE", (order_id,)).fetchone()
    if not order:
        raise not_found("Parts order")
    if order["work_order_id"]:
        raise conflict("This parts order belongs to a work order: invoice the work order")
    if order["invoice_id"]:
        raise conflict("The order is already invoiced")
    if order["status"] == "cancelled":
        raise conflict("A cancelled order can't be invoiced")
    b = parts_billing(conn, order)
    if b["missing"]:
        raise bad_request("Missing before invoicing: " + ", ".join(b["missing"]))
    sid = staff["id"]
    if order["status"] != "done":
        change_status(conn, order_id, "done", sid)   # refused (nothing saved) when a part has too little stock
    number = _next_number(conn)
    issued = today()
    car = {**_parts_car(conn, order), "our_ref": staff["name"]}
    row = conn.execute(
        """INSERT INTO invoices (number, kind, customer_id, issue_date, delivery_date, due_date, seller, buyer, car,
                                 lines, vat_lines, total_ex, vat, total_inc, kid, note, parts_order_ids, created_by)
           VALUES (%s, 'invoice', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (number, order["customer_id"], issued, issued, issued + timedelta(days=settings.invoice_due_days),
         _jsonb(_with_logo(conn, b["seller"])), _jsonb(_buyer(conn, order["customer_id"])), _jsonb(car), _jsonb(b["lines"]),
         _jsonb(b["vat_lines"]), b["total_ex"], b["vat"], b["total_inc"],
         kid(number) if settings.invoice_kid == "on" else None, (body.note or "").strip() or None, [order_id],
         sid)).fetchone()
    conn.execute("UPDATE parts_orders SET invoice_id = %s, updated_at = now() WHERE id = %s", (row["id"], order_id))
    customers.event(conn, "order_invoiced", sid, order_id=order_id,
                    data={"invoice_id": row["id"], "number": number, "total_inc": b["total_inc"]})
    customers.touch(conn, order["customer_id"])
    return {"id": row["id"], "number": number}


def _invoice(conn, invoice_id: int) -> dict:
    row = conn.execute("SELECT * FROM invoices WHERE id = %s", (invoice_id,)).fetchone()
    if not row:
        raise not_found("Invoice")
    return row


class CreditIn(BaseModel):
    reason: Optional[str] = Field(None, max_length=500)


@router.post("/invoices/{invoice_id}/credit", status_code=201)
def credit(invoice_id: int, body: CreditIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """A credit note for the whole invoice: the parts go back into the stock and the work order can be changed and
    invoiced again."""
    inv = conn.execute("SELECT * FROM invoices WHERE id = %s FOR UPDATE", (invoice_id,)).fetchone()
    if not inv:
        raise not_found("Invoice")
    if inv["kind"] != "invoice":
        raise conflict("A credit note can't be credited")
    if conn.execute("SELECT 1 FROM invoices WHERE credits_invoice_id = %s", (invoice_id,)).fetchone():
        raise conflict("This invoice has already been credited")
    sid = staff["id"]
    for po in inv["parts_order_ids"] or []:
        row = conn.execute("SELECT status, invoice_id FROM parts_orders WHERE id = %s", (po,)).fetchone()
        if not row:
            continue
        if row["status"] == "done":
            change_status(conn, po, "arrived", sid)
        if row["invoice_id"] == invoice_id:   # a counter sale: open again, can be changed and invoiced again
            conn.execute("UPDATE parts_orders SET invoice_id = NULL, updated_at = now() WHERE id = %s", (po,))
            customers.event(conn, "order_credited", sid, order_id=po,
                            data={"invoice_id": invoice_id, "number": inv["number"]})
        sync_parts_order(conn, po, sid)   # the open status follows the lines again (0.60.0)
    neg = lambda x: -Decimal(str(x))  # noqa: E731
    lines = [{**ln, "quantity": neg(ln["quantity"]), "total_ex": neg(ln["total_ex"])} for ln in inv["lines"]]
    vat_lines = [{**v, "base": neg(v["base"]), "vat": neg(v["vat"])} for v in inv["vat_lines"]]
    number = _next_number(conn)
    issued = today()
    row = conn.execute(
        """INSERT INTO invoices (number, kind, credits_invoice_id, work_order_id, customer_id, issue_date,
                                 delivery_date, due_date, seller, buyer, car, lines, vat_lines, total_ex, vat,
                                 total_inc, note, created_by)
           VALUES (%s, 'credit_note', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
           RETURNING id""",
        (number, invoice_id, inv["work_order_id"], inv["customer_id"], issued, inv["delivery_date"], issued,
         _jsonb(inv["seller"]), _jsonb(inv["buyer"]), _jsonb(inv["car"]), _jsonb(lines), _jsonb(vat_lines),
         -inv["total_ex"], -inv["vat"], -inv["total_inc"], (body.reason or "").strip() or None, sid)).fetchone()
    if inv["work_order_id"]:
        conn.execute("UPDATE work_orders SET status = 'done', invoice_id = NULL, updated_at = now(), updated_by = %s "
                     "WHERE id = %s AND invoice_id = %s", (sid, inv["work_order_id"], invoice_id))
        _event(conn, inv["work_order_id"], "credited", sid,
               {"invoice_id": invoice_id, "number": inv["number"], "credit_note_id": row["id"],
                "credit_note_number": number})
    return {"id": row["id"], "number": number}


class PaidIn(BaseModel):
    paid_at: Optional[str] = None   # ISO date; empty = not paid


@router.put("/invoices/{invoice_id}/paid")
def set_paid(invoice_id: int, body: PaidIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """Record (or remove) the payment. The only change an issued invoice allows."""
    inv = _invoice(conn, invoice_id)
    if inv["kind"] != "invoice":
        raise conflict("A credit note isn't paid")
    try:
        paid = date.fromisoformat(body.paid_at) if body.paid_at else None
    except ValueError:
        raise bad_request("Check the date")
    conn.execute("UPDATE invoices SET paid_at = %s, paid_by = %s, paid_marked_at = now() WHERE id = %s",
                 (paid, staff["id"] if paid else None, invoice_id))
    return {"id": invoice_id}


LIST_SELECT = """SELECT i.id, i.number, i.kind, i.issue_date, i.due_date, i.total_ex, i.vat, i.total_inc, i.paid_at,
                        i.work_order_id, i.credits_invoice_id, i.buyer->>'name' AS buyer_name,
                        i.buyer->>'customer_no' AS customer_no, i.car->>'registration_number' AS registration_number,
                        (i.car->>'work_order') AS work_order_number, (i.car->>'parts_order') AS parts_order_number,
                        (SELECT c.number FROM invoices c WHERE c.credits_invoice_id = i.id) AS credited_by_number,
                        (SELECT c.number FROM invoices c WHERE c.id = i.credits_invoice_id) AS credits_number
                   FROM invoices i"""


@router.get("/invoices")
def list_invoices(show: Literal["unpaid", "paid", "all"] = "all", q: str = "", page: int = 1, size: int = 50,
                  sort: Optional[str] = None, dir: Optional[str] = None, conn=Depends(get_conn),
                  _staff=Depends(require_work_orders)):
    where, params = [], []
    open_sql = ("i.kind = 'invoice' AND i.paid_at IS NULL "
                "AND NOT EXISTS (SELECT 1 FROM invoices c WHERE c.credits_invoice_id = i.id)")
    if show == "unpaid":
        where.append(open_sql)
    elif show == "paid":
        where.append("i.paid_at IS NOT NULL")
    q = q.strip()
    if q:
        digits = "".join(ch for ch in q if ch.isdigit())
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        key = "".join(ch for ch in q.upper() if ch.isalnum())
        conds = ["i.buyer->>'name' ILIKE %s", "i.car->>'registration_number' LIKE %s"]
        params += [like, f"%{key}%"]
        if digits:
            conds += ["i.number::text = %s", "i.buyer->>'customer_no' = %s", "i.car->>'work_order' = %s",
                      "i.car->>'parts_order' = %s"]
            params += [digits, digits, digits, digits]
        where.append("(" + " OR ".join(conds) + ")")
    # 0.80.13: newest first by default, any column sorted on the server, a page at a time.
    size, offset, page = paging(page, size)
    order, sort, dir = order_by(sort, dir, INVOICE_SORT, "number", "i.number DESC")
    base = LIST_SELECT + (" WHERE " + " AND ".join(where) if where else "")
    total = conn.execute("SELECT count(*) AS n FROM (" + base + ") x", params).fetchone()["n"]
    rows = conn.execute(base + f" ORDER BY {order} LIMIT %s OFFSET %s", (*params, size, offset)).fetchall()
    unpaid = conn.execute(f"SELECT count(*) AS n, coalesce(sum(i.total_inc), 0) AS sum FROM invoices i "
                          f"WHERE {open_sql}").fetchone()
    overdue = conn.execute(f"SELECT count(*) AS n FROM invoices i WHERE {open_sql} AND i.due_date < %s",
                           (today(),)).fetchone()
    return {"invoices": rows, "unpaid": unpaid, "overdue": overdue["n"], "today": today(),
            **page_out(total, size, page, sort, dir)}


# The list's sortable columns (0.80.13). Status: unpaid invoices by due date, then paid, then credit notes.
INVOICE_SORT = {
    "number": "i.number",
    "date": "i.issue_date",
    "customer": "lower(i.buyer->>'name')",
    "order": "coalesce((i.car->>'work_order')::bigint, (i.car->>'parts_order')::bigint)",
    "total": "i.total_inc",
    "status": "(CASE WHEN i.kind <> 'invoice' THEN 'c' WHEN i.paid_at IS NOT NULL THEN 'b' || i.paid_at::text"
              " ELSE 'a' || i.due_date::text END)",
}


def _nok(x) -> str:
    return f"{Decimal(x):.2f}".replace(".", ",")


@router.get("/invoices/export")
def export(start: Optional[str] = None, end: Optional[str] = None, conn=Depends(get_conn),
           _staff=Depends(require_work_orders)):
    """Invoices and credit notes for the accountant (CSV: semicolons, decimal commas, BOM)."""
    try:
        d1 = date.fromisoformat(start) if start else today().replace(day=1)
        d2 = date.fromisoformat(end) if end else today()
    except ValueError:
        raise bad_request("Check the dates")
    rows = conn.execute(LIST_SELECT + " WHERE i.issue_date BETWEEN %s AND %s ORDER BY i.number", (d1, d2)).fetchall()
    buf = io.StringIO()
    w = csv.writer(buf, delimiter=";")
    w.writerow(["Nummer", "Type", "Fakturadato", "Forfall", "Kunde", "Kundenr", "Reg.nr", "Arbeidsordre", "Delebestilling",
                "Eks. mva", "Mva", "Inkl. mva", "Betalt", "Krediterer"])
    for r in rows:
        w.writerow([r["number"], "Faktura" if r["kind"] == "invoice" else "Kreditnota",
                    r["issue_date"].strftime("%d.%m.%Y"), r["due_date"].strftime("%d.%m.%Y"), r["buyer_name"] or "",
                    r["customer_no"] or "", r["registration_number"] or "", r["work_order_number"] or "", r["parts_order_number"] or "",
                    _nok(r["total_ex"]), _nok(r["vat"]), _nok(r["total_inc"]),
                    r["paid_at"].strftime("%d.%m.%Y") if r["paid_at"] else "", r["credits_number"] or ""])
    name = f"invoices-{d1.isoformat()}-{d2.isoformat()}.csv"
    return Response("﻿" + buf.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})


@router.get("/invoices/{invoice_id}")
def get_invoice(invoice_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    inv = _invoice(conn, invoice_id)
    extra = conn.execute(
        """SELECT cs.name AS created_by_name, ps.name AS paid_by_name,
                  (SELECT c.id FROM invoices c WHERE c.credits_invoice_id = i.id) AS credited_by_id,
                  (SELECT c.number FROM invoices c WHERE c.credits_invoice_id = i.id) AS credited_by_number,
                  o.number AS credits_number, o.issue_date AS credits_issue_date
             FROM invoices i LEFT JOIN staff cs ON cs.id = i.created_by LEFT JOIN staff ps ON ps.id = i.paid_by
             LEFT JOIN invoices o ON o.id = i.credits_invoice_id
            WHERE i.id = %s""", (invoice_id,)).fetchone()
    return {**inv, **extra, "today": today(), "has_logo": _invoice_logo(conn, inv) is not None,
            "pdf_name": pdf_filename(inv)}


def _invoice_logo(conn, inv: dict):
    """The logo snapshot on the invoice; invoices issued before logos existed show the current one."""
    s = inv["seller"] or {}
    return _logo_path(s.get("logo") if "logo" in s else current_logo(conn))


def pdf_filename(inv: dict) -> str:
    """The user's rule: the order number, a space and the date as ddmmyy, e.g. "51544 121126.pdf" (a credit note gets
    " kreditnota"). The order = the work order, else the parts order, else the invoice number."""
    c = inv["car"] or {}
    order = c.get("work_order") or c.get("parts_order") or inv["number"]
    d = inv["issue_date"]
    return f"{order} {d:%d%m%y}{'' if inv['kind'] == 'invoice' else ' kreditnota'}.pdf"


@router.get("/invoices/{invoice_id}/pdf")
def invoice_pdf(invoice_id: int, download: bool = False, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    """The invoice as an A4 PDF (0.65.0): opened in the browser to print, or downloaded."""
    from .. import invoicepdf
    inv = _invoice(conn, invoice_id)
    credits = conn.execute("SELECT number, issue_date FROM invoices WHERE id = %s",
                           (inv["credits_invoice_id"],)).fetchone() if inv["credits_invoice_id"] else None
    data = invoicepdf.build({**inv, "credits_number": credits["number"] if credits else None,
                             "credits_issue_date": credits["issue_date"] if credits else None},
                            _invoice_logo(conn, inv))
    name = pdf_filename(inv)
    return Response(data, media_type="application/pdf", headers={
        "Content-Disposition": f'{"attachment" if download else "inline"}; filename="{name}"',
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/invoices/{invoice_id}/logo")
def invoice_logo(invoice_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    p = _invoice_logo(conn, _invoice(conn, invoice_id))
    if not p:
        raise not_found("Logo")
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})


def work_order_invoices(conn, wo_id: int) -> list[dict]:
    return conn.execute(LIST_SELECT + " WHERE i.work_order_id = %s ORDER BY i.number", (wo_id,)).fetchall()

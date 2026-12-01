"""Parts from a web shop's cart onto a work order (0.76.0, the user's request: "importing parts, part numbers and price
ex VAT from websites … the licence number shown in the site can identify what work order to put the parts into; if
multiple work orders, show a selection in Carbonara").

Carbonara Sidekick reads the cart page the person has open in their own logged-in tab (the server never visits a shop)
and posts the lines with the reg. no. / VIN the shop shows. The car is looked up in Vehicles and the customer register;
its open / in progress work orders are the matches:
- exactly one: the parts are added to that work order's parts order at once (`POST /parts-cart` answers `applied`);
- none or several: the import is kept (`parts_cart_imports`) and Sidekick opens #/parts-import/<id>, where the person
  picks the work order (the car's first, any other open one by search) and the lines to add.
Lines are free text lines (part number, name, quantity, price ex VAT, 25 % VAT) with supply "Ordered": they were bought
from the shop, never taken from our shelf. A part number already on the work order's parts orders is skipped, so
sending the same cart twice adds nothing twice. Imports are deleted after 14 days.
"""
import json
from decimal import Decimal
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from ..common import bad_request, conflict, not_found
from ..db import get_conn
from ..worktime import local
from .parts import CENT, MAX_PRICE, MAX_QTY
from .parts_orders import LineIn, add_line
from .work_orders import WO_SELECT, parts_order, require_work_orders

router = APIRouter(tags=["parts cart"])

KEEP_DAYS = 14
MAX_LINES = 200


class CartLine(BaseModel):
    part_number: Optional[str] = Field(None, max_length=60)
    name: str = Field(min_length=1, max_length=200)
    quantity: Decimal = Field(gt=0, le=MAX_QTY)
    unit_price: Optional[Decimal] = Field(None, ge=0, le=MAX_PRICE)   # ex VAT
    deposit: bool = False   # a deposit (pant) charged with a part


class CartIn(BaseModel):
    shop: Optional[str] = Field(None, max_length=200)
    registration_number: Optional[str] = Field(None, max_length=20)
    vin: Optional[str] = Field(None, max_length=30)
    lines: list[CartLine] = Field(min_length=1, max_length=MAX_LINES)


def _key(value: Optional[str]) -> str:
    return "".join(ch for ch in (value or "").upper() if ch.isalnum())


def _matches(conn, reg: Optional[str], vin: Optional[str]) -> list[dict]:
    """Open / in progress work orders on the car with this reg. no. or VIN (Vehicles or the customer register)."""
    reg, vin = _key(reg) or None, _key(vin) or None
    if not reg and not vin:
        return []
    rows = conn.execute(
        WO_SELECT + """ WHERE w.status IN ('open', 'in_progress')
                          AND (w.vehicle_id IN (SELECT id FROM vehicles WHERE deleted_at IS NULL
                                                   AND (registration_number = %(reg)s OR vin = %(vin)s))
                               OR w.customer_car_id IN (SELECT id FROM customer_cars
                                                         WHERE registration_number = %(reg)s OR vin = %(vin)s))
                        ORDER BY w.planned_at NULLS LAST, w.number""", {"reg": reg, "vin": vin}).fetchall()
    return [_short(r) for r in rows]


def _short(r: dict) -> dict:
    return {"id": r["id"], "number": r["number"], "status": r["status"], "title": r["title"],
            "planned_at": local(r["planned_at"]), "assigned_name": r["assigned_name"],
            "registration_number": r["registration_number"], "vin": r["vin"], "make": r["make"], "model": r["model"],
            "customer_name": r["customer_name"]}


def _on_order(conn, wo_id: int) -> set[str]:
    """Part numbers already on the work order's parts orders (not cancelled)."""
    rows = conn.execute("""SELECT l.part_number FROM parts_order_lines l JOIN parts_orders o ON o.id = l.order_id
                            WHERE o.work_order_id = %s AND o.status <> 'cancelled' AND l.part_number IS NOT NULL""",
                        (wo_id,)).fetchall()
    return {_key(r["part_number"]) for r in rows}


def _apply(conn, imp: dict, wo_id: int, picked: Optional[list[int]], staff: dict) -> dict:
    wo = conn.execute("SELECT id, number, status FROM work_orders WHERE id = %s", (wo_id,)).fetchone()
    if not wo:
        raise not_found("Work order")
    if wo["status"] not in ("open", "in_progress"):
        raise conflict("Parts can only be added to an open work order")
    order_id = parts_order(wo_id, conn, staff)["id"]
    have = _on_order(conn, wo_id)
    added = skipped = 0
    for i, line in enumerate(imp["lines"]):
        if picked is not None and i not in picked:
            continue
        number = _key(line.get("part_number"))
        if number and not line.get("deposit") and number in have:
            skipped += 1
            continue
        add_line(order_id, LineIn(
            part_number=line.get("part_number"), name=line["name"], quantity=Decimal(str(line["quantity"])),
            unit_price=Decimal(str(line["unit_price"])) if line.get("unit_price") is not None else None,
            vat_rate=Decimal(25), supply="ordered"), conn, staff)
        if number:
            have.add(number)
        added += 1
    conn.execute("UPDATE parts_cart_imports SET applied_at = now(), work_order_id = %s WHERE id = %s",
                 (wo_id, imp["id"]))
    return {"applied": True, "work_order": {"id": wo["id"], "number": wo["number"]}, "added": added,
            "skipped": skipped}


@router.post("/parts-cart", status_code=201)
def import_cart(body: CartIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    conn.execute(f"DELETE FROM parts_cart_imports WHERE created_at < now() - interval '{KEEP_DAYS} days'")
    lines = [{"part_number": (l.part_number or "").strip().upper() or None, "name": " ".join(l.name.split()),
              "quantity": l.quantity.quantize(CENT),
              "unit_price": l.unit_price.quantize(CENT) if l.unit_price is not None else None,
              "deposit": l.deposit} for l in body.lines]
    reg, vin = _key(body.registration_number) or None, _key(body.vin) or None
    imp = conn.execute(
        """INSERT INTO parts_cart_imports (shop, registration_number, vin, lines, created_by)
           VALUES (%s, %s, %s, %s, %s) RETURNING *""",
        (body.shop, reg, vin, Jsonb(lines, dumps=lambda o: json.dumps(o, default=str)),
         staff["id"])).fetchone()
    matches = _matches(conn, reg, vin)
    if len(matches) == 1:
        return {"id": imp["id"], **_apply(conn, imp, matches[0]["id"], None, staff)}
    return {"id": imp["id"], "applied": False, "matches": len(matches)}


def _import(conn, imp_id: int, staff: dict) -> dict:
    imp = conn.execute("SELECT * FROM parts_cart_imports WHERE id = %s", (imp_id,)).fetchone()
    if not imp:
        raise not_found("Parts import")
    if imp["created_by"] != staff["id"] and not staff.get("is_admin"):
        raise HTTPException(403, "Only the person who sent these parts can add them")
    return imp


@router.get("/parts-cart/{imp_id}")
def get_import(imp_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    imp = _import(conn, imp_id, staff)
    matches = _matches(conn, imp["registration_number"], imp["vin"])
    for m in matches:
        m["on_order"] = sorted(_on_order(conn, m["id"]))
    applied = None
    if imp["work_order_id"]:
        row = conn.execute("SELECT id, number FROM work_orders WHERE id = %s", (imp["work_order_id"],)).fetchone()
        applied = dict(row) if row else None
    return {"id": imp["id"], "shop": imp["shop"], "registration_number": imp["registration_number"], "vin": imp["vin"],
            "lines": imp["lines"], "created_at": imp["created_at"], "applied_at": imp["applied_at"],
            "applied_to": applied, "matches": matches}


@router.get("/parts-cart/{imp_id}/on-order/{wo_id}")
def on_order(imp_id: int, wo_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """Part numbers already on another work order (one picked by search), to mark the lines that would be skipped."""
    _import(conn, imp_id, staff)
    return sorted(_on_order(conn, wo_id))


class ApplyIn(BaseModel):
    work_order_id: int
    lines: list[int] = Field(min_length=1, max_length=MAX_LINES)   # indexes into the import's lines


@router.post("/parts-cart/{imp_id}/apply")
def apply_import(imp_id: int, body: ApplyIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    imp = _import(conn, imp_id, staff)
    if imp["applied_at"]:
        raise conflict("These parts were already added to a work order")
    if any(i < 0 or i >= len(imp["lines"]) for i in body.lines):
        raise bad_request("Choose the parts to add")
    return _apply(conn, imp, body.work_order_id, body.lines, staff)

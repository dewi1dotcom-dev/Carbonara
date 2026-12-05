"""Customer approval of work orders (0.67.0, the user's request).

The customer accepts that the work is started at an estimated price, and, for warranty / recall work, that they pay if
it turns out not to be covered. Two editable texts (Settings → Customer approval; Norwegian defaults below, never
company names). Needed when the job type is marked warranty / recall (`job_types.warranty`) or asked for by hand
(`work_orders.approval_required`). Ways to get it:
- on the delivery kiosk: staff press "Send to the kiosk" (the tablet shows it within seconds while nobody is using the
  form), or the kiosk asks by itself right after a customer delivers a booked car whose approval is missing;
- a document to sign (PDF), returned and uploaded on the work order.
Stored in `work_order_approvals` with the text and estimate as shown. A signature is personal data: the picture is only
served to staff with work order access, never logged; events carry ids only.
"""
import datetime as dt
import uuid
from decimal import Decimal
from pathlib import PurePath
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from .. import photostore
from ..auth import require_admin, require_kiosk_or_staff
from ..common import bad_request, cap_name, conflict, not_found
from ..config import settings
from ..db import get_conn
from ..worktime import OSLO
from .work_orders import APPROVAL_NEEDED_SQL, _event, _order, require_work_orders

router = APIRouter(tags=["approvals"])
kiosk_router = APIRouter(prefix="/kiosk", tags=["delivery kiosk"])

TEXT_KEY, WARRANTY_KEY = "approval_text", "approval_warranty_text"
DEFAULT_TEXT = ("Jeg godkjenner at verkstedet setter i gang arbeidet som er beskrevet på arbeidsordre {arbeidsordre} "
                "for bil {regnr}. Anslått pris er {pris} inkl. mva. Endelig pris kan avvike noe. Blir arbeidet "
                "vesentlig dyrere enn anslått, skal verkstedet kontakte meg før det fortsetter.")
DEFAULT_WARRANTY = ("Arbeidet er meldt som garanti / tilbakekalling. Dersom produsenten eller importøren ikke godkjenner "
                    "det som garanti, betaler jeg for feilsøking, arbeid og deler etter verkstedets ordinære priser.")
REQUEST_HOURS = 2           # a "sign on the kiosk" request older than this is dropped
DELIVERY_MINUTES = 30       # the kiosk may ask for the approval this long after the delivery
UPLOAD_TYPES = {"pdf": "application/pdf", "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
                "webp": "image/webp", "heic": "image/heic"}
INLINE = {"pdf", "jpg", "jpeg", "png", "webp"}


# --------------------------------------------------------------------------- #
# texts
# --------------------------------------------------------------------------- #

def _setting(conn, key: str) -> Optional[str]:
    row = conn.execute("SELECT value FROM app_settings WHERE key = %s", (key,)).fetchone()
    return row["value"] if row else None


def texts(conn) -> dict:
    t, w = _setting(conn, TEXT_KEY), _setting(conn, WARRANTY_KEY)
    return {"text": t or DEFAULT_TEXT, "warranty_text": w or DEFAULT_WARRANTY, "own_text": bool(t), "own_warranty": bool(w),
            "default_text": DEFAULT_TEXT, "default_warranty": DEFAULT_WARRANTY}


def kr(x) -> str:
    return f"{Decimal(str(x)):,.2f}".replace(",", " ").replace(".", ",") + " kr"


def _wo_info(conn, wo_id: int) -> dict:
    return conn.execute(
        """SELECT w.id, w.number, w.status, w.title, w.description, w.tasks, w.planned_at, w.km, w.price_estimate,
                  w.approval_required, w.approval_requested_at, w.customer_id, """ + APPROVAL_NEEDED_SQL + """ AS needed,
                  coalesce(jt.warranty, false) AS warranty, jt.name_no AS job_type_no, jt.name AS job_type,
                  coalesce(cc.registration_number, v.registration_number) AS registration_number,
                  coalesce(cc.make, v.make) AS make, coalesce(cc.model, v.model) AS model, coalesce(cc.vin, v.vin) AS vin,
                  c.name AS customer_name, c.customer_no, c.address, c.postal_code, c.city, c.phone
             FROM work_orders w LEFT JOIN vehicles v ON v.id = w.vehicle_id
             LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id LEFT JOIN customers c ON c.id = w.customer_id
             LEFT JOIN job_types jt ON jt.id = w.job_type_id
            WHERE w.id = %s""", (wo_id,)).fetchone() or {}


def render(conn, info: dict) -> str:
    """The text the customer approves: the general text (placeholders filled in) and, for warranty / recall work, the
    warranty text."""
    t = texts(conn)
    reg = info.get("registration_number") or ""
    values = {"pris": kr(info["price_estimate"]) if info.get("price_estimate") is not None else "(ikke oppgitt)",
              "arbeidsordre": str(info.get("number") or ""), "regnr": reg}
    body = t["text"]
    for k, v in values.items():
        body = body.replace("{" + k + "}", v)
    return body + ("\n\n" + t["warranty_text"] if info.get("warranty") else "")


class TextsIn(BaseModel):
    text: Optional[str] = Field(None, max_length=4000)            # empty = the default text
    warranty_text: Optional[str] = Field(None, max_length=4000)


@router.get("/approval-texts")
def get_texts(conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    return texts(conn)


@router.put("/approval-texts")
def save_texts(body: TextsIn, conn=Depends(get_conn), staff=Depends(require_admin)):
    for key, value in ((TEXT_KEY, body.text), (WARRANTY_KEY, body.warranty_text)):
        value = (value or "").strip()
        if value:
            conn.execute("""INSERT INTO app_settings (key, value, updated_by) VALUES (%s, %s, %s)
                            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by,
                                                            updated_at = now()""", (key, value, staff["id"]))
        else:
            conn.execute("DELETE FROM app_settings WHERE key = %s", (key,))
    return texts(conn)


# --------------------------------------------------------------------------- #
# the work order's approval
# --------------------------------------------------------------------------- #

APPROVALS_SELECT = """SELECT a.id, a.method, a.signer_name, a.price_estimate, a.warranty, a.text, a.created_at,
                             a.signature_key IS NOT NULL AS has_signature, a.file_key IS NOT NULL AS has_file, a.file_name,
                             s.name AS created_by_name, k.name AS kiosk_name
                        FROM work_order_approvals a LEFT JOIN staff s ON s.id = a.created_by
                        LEFT JOIN kiosk_devices k ON k.id = a.kiosk_id"""


def status(conn, wo_id: int) -> dict:
    """For the work order page: needed, the approvals, the kiosk request, the estimate (and a suggestion)."""
    from . import invoices  # invoices imports work_orders, which approvals imports
    info = _wo_info(conn, wo_id)
    approvals = conn.execute(APPROVALS_SELECT + " WHERE a.work_order_id = %s ORDER BY a.created_at DESC",
                             (wo_id,)).fetchall()
    requested = info.get("approval_requested_at")
    if requested and requested < dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=REQUEST_HOURS):
        requested = None
    try:
        suggested = invoices.billing(conn, _order(conn, wo_id))["total_inc"]
    except Exception:
        suggested = None
    return {"needed": bool(info.get("needed")), "manual": bool(info.get("approval_required")),
            "warranty": bool(info.get("warranty")), "approvals": approvals, "requested_at": requested,
            "price_estimate": info.get("price_estimate"), "suggested_estimate": suggested,
            "text": render(conn, info), "missing": bool(info.get("needed")) and not approvals}


@router.get("/work-orders/{wo_id}/approval")
def get_approval(wo_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    _order(conn, wo_id)
    return status(conn, wo_id)


class ApprovalSettingsIn(BaseModel):
    approval_required: Optional[bool] = None
    price_estimate: Optional[Decimal] = Field(None, ge=0, le=100_000_000)


@router.put("/work-orders/{wo_id}/approval")
def save_approval_settings(wo_id: int, body: ApprovalSettingsIn, conn=Depends(get_conn),
                           staff=Depends(require_work_orders)):
    """Ask for the customer's approval by hand, and the estimated price shown to the customer (kr inc VAT)."""
    o = _order(conn, wo_id, lock=True)
    sent = body.model_fields_set
    changed = {}
    if "approval_required" in sent and body.approval_required is not None and body.approval_required != o["approval_required"]:
        changed["approval_required"] = body.approval_required
    if "price_estimate" in sent:
        value = body.price_estimate.quantize(Decimal("0.01")) if body.price_estimate is not None else None
        if value != o["price_estimate"]:
            changed["price_estimate"] = value
    if changed:
        sets = ", ".join(f"{k} = %s" for k in changed)   # keys from the model
        conn.execute(f"UPDATE work_orders SET {sets}, updated_at = now(), updated_by = %s WHERE id = %s",
                     (*changed.values(), staff["id"], wo_id))
        _event(conn, wo_id, "approval_settings", staff["id"], {k: v for k, v in changed.items()})
    return status(conn, wo_id)


@router.post("/work-orders/{wo_id}/approval/request")
def request_on_kiosk(wo_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """Show the approval on the delivery kiosk now (the customer is at the counter)."""
    o = _order(conn, wo_id, lock=True)
    if o["status"] in ("cancelled", "invoiced"):
        raise conflict("The work order is closed")
    conn.execute("UPDATE work_orders SET approval_requested_at = now(), approval_requested_by = %s WHERE id = %s",
                 (staff["id"], wo_id))
    _event(conn, wo_id, "approval_requested", staff["id"])
    return status(conn, wo_id)


@router.delete("/work-orders/{wo_id}/approval/request")
def cancel_request(wo_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    _order(conn, wo_id, lock=True)
    conn.execute("UPDATE work_orders SET approval_requested_at = NULL, approval_requested_by = NULL WHERE id = %s",
                 (wo_id,))
    return status(conn, wo_id)


@router.post("/work-orders/{wo_id}/approval/upload", status_code=201)
def upload_signed(wo_id: int, file: UploadFile = File(...), signer_name: Optional[str] = Form(None),
                  conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """The signed document, returned by the customer (PDF or a photo of it)."""
    _order(conn, wo_id, lock=True)
    name = PurePath((file.filename or "").replace("\\", "/")).name[:200]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in UPLOAD_TYPES:
        raise bad_request("Upload a PDF or a photo of the signed document")
    data = file.file.read(settings.max_upload_bytes + 1)
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(413, "File too large")
    if not data:
        raise bad_request("The file is empty")
    key = f"approvals/{dt.datetime.now(dt.timezone.utc):%Y/%m}/{uuid.uuid4().hex}"
    path = photostore.path_for({"file_key": key, "original_ext": ext}, "original")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    info = _wo_info(conn, wo_id)
    try:
        row = conn.execute(
            """INSERT INTO work_order_approvals (work_order_id, method, text, price_estimate, warranty, signer_name,
                                                 file_key, file_ext, file_name, mime_type, created_by)
               VALUES (%s, 'upload', %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (wo_id, render(conn, info), info.get("price_estimate"), bool(info.get("warranty")),
             cap_name(signer_name or "") or None, key, ext, name, UPLOAD_TYPES[ext], staff["id"])).fetchone()
        conn.execute("UPDATE work_orders SET approval_requested_at = NULL WHERE id = %s", (wo_id,))
        _event(conn, wo_id, "approval_uploaded", staff["id"], {"approval_id": row["id"]})
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return status(conn, wo_id)


def _approval(conn, approval_id: int) -> dict:
    row = conn.execute("SELECT * FROM work_order_approvals WHERE id = %s", (approval_id,)).fetchone()
    if not row:
        raise not_found("Approval")
    return row


@router.get("/work-order-approvals/{approval_id}/file")
def approval_file(approval_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    a = _approval(conn, approval_id)
    if not a["file_key"]:
        raise not_found("File")
    path = photostore.path_for({"file_key": a["file_key"], "original_ext": a["file_ext"]}, "original")
    if not path.is_file():
        raise not_found("File")
    return FileResponse(path, media_type=a["mime_type"], filename=a["file_name"] or f"godkjenning.{a['file_ext']}",
                        content_disposition_type="inline" if a["file_ext"] in INLINE else "attachment",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/work-order-approvals/{approval_id}/signature")
def approval_signature(approval_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    from .. import pdisheet
    a = _approval(conn, approval_id)
    path = pdisheet.path(a["signature_key"], "png") if a["signature_key"] else None
    if not path or not path.is_file():
        raise not_found("Signature")
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.delete("/work-order-approvals/{approval_id}", status_code=204)
def delete_approval(approval_id: int, conn=Depends(get_conn), staff=Depends(require_admin)):
    """Admins: remove an approval (e.g. the wrong file was uploaded). The file is deleted after the commit."""
    from .. import pdisheet
    a = _approval(conn, approval_id)
    conn.execute("DELETE FROM work_order_approvals WHERE id = %s", (approval_id,))
    _event(conn, a["work_order_id"], "approval_removed", staff["id"], {"approval_id": approval_id})
    conn.commit()
    if a["file_key"]:
        photostore.path_for({"file_key": a["file_key"], "original_ext": a["file_ext"]}, "original").unlink(missing_ok=True)
    if a["signature_key"]:
        pdisheet.path(a["signature_key"], "png").unlink(missing_ok=True)


@router.get("/work-orders/{wo_id}/approval/pdf")
def approval_pdf(wo_id: int, download: bool = False, blank: bool = False, conn=Depends(get_conn),
                 _staff=Depends(require_work_orders)):
    """The approval as a document to sign (A4, the invoice's letterhead), named "<no> godkjenning.pdf".
    0.88.7 (the user's request): once the customer has signed on the kiosk, the document carries the signature, the
    name and the time, with the text and estimate as they were signed ("<no> godkjenning signert.pdf"); `blank=1`
    still gives the document without a signature."""
    from .. import pdisheet, workorderpdf
    from . import invoices
    _order(conn, wo_id)
    info = _wo_info(conn, wo_id)
    d = {**info, "text": render(conn, info),
         "planned": info["planned_at"].astimezone(OSLO) if info.get("planned_at") else None}
    signed = None
    if not blank:
        a = conn.execute("""SELECT signer_name, signature_key, created_at, text, price_estimate
                              FROM work_order_approvals
                             WHERE work_order_id = %s AND signature_key IS NOT NULL
                             ORDER BY created_at DESC LIMIT 1""", (wo_id,)).fetchone()
        if a:
            signed = {"name": a["signer_name"], "at": a["created_at"].astimezone(OSLO),
                      "signature": pdisheet.path(a["signature_key"], "png")}
            d.update(text=a["text"] or d["text"], price_estimate=a["price_estimate"])   # as the customer signed it
    data = workorderpdf.build_approval(d, invoices.seller(), invoices._logo_path(invoices.current_logo(conn)),
                                       signed=signed)
    name = f"{info['number']} godkjenning{' signert' if signed else ''}.pdf"
    return Response(data, media_type="application/pdf", headers={
        "Content-Disposition": f'{"attachment" if download else "inline"}; filename="{name}"',
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


# --------------------------------------------------------------------------- #
# the kiosk
# --------------------------------------------------------------------------- #

def kiosk_payload(conn, wo_id: int, delivery_id: Optional[int] = None) -> dict:
    """What the kiosk shows: the car, the work order, the estimate and the text. The customer's name only to prefill
    the signer's name (the customer is at the tablet)."""
    info = _wo_info(conn, wo_id)
    return {"work_order_id": wo_id, "number": info.get("number"), "registration_number": info.get("registration_number"),
            "car": " ".join(x for x in (info.get("make"), info.get("model")) if x) or None,
            "customer_name": info.get("customer_name"), "price_estimate": info.get("price_estimate"),
            "warranty": bool(info.get("warranty")), "text": render(conn, info), "delivery_id": delivery_id}


def missing_for(conn, wo_id: int) -> bool:
    row = conn.execute("SELECT " + APPROVAL_NEEDED_SQL + """ AS needed,
                              EXISTS (SELECT 1 FROM work_order_approvals a WHERE a.work_order_id = w.id) AS has
                         FROM work_orders w WHERE w.id = %s""", (wo_id,)).fetchone()
    return bool(row and row["needed"] and not row["has"])


@kiosk_router.get("/approval-request")
def pending_request(who=Depends(require_kiosk_or_staff), conn=Depends(get_conn)):
    """The oldest "sign on the kiosk" request still waiting (staff sent it from the work order), or null."""
    row = conn.execute(
        """SELECT w.id FROM work_orders w
            WHERE w.approval_requested_at > now() - make_interval(hours => %s)
              AND w.status NOT IN ('cancelled', 'invoiced')
              AND NOT EXISTS (SELECT 1 FROM work_order_approvals a WHERE a.work_order_id = w.id)
            ORDER BY w.approval_requested_at LIMIT 1""", (REQUEST_HOURS,)).fetchone()
    return kiosk_payload(conn, row["id"]) if row else None


@kiosk_router.post("/approval-request/{wo_id}/decline")
def decline_request(wo_id: int, who=Depends(require_kiosk_or_staff), conn=Depends(get_conn)):
    """The customer didn't sign ("Not now"): the request is dropped; the work order still shows it as missing."""
    row = conn.execute("UPDATE work_orders SET approval_requested_at = NULL WHERE id = %s AND approval_requested_at "
                       "IS NOT NULL RETURNING id", (wo_id,)).fetchone()
    if row:
        _event(conn, wo_id, "approval_declined", who["staff"]["id"] if who["staff"] else None, {"kiosk": True})
    return {"ok": True}


@kiosk_router.post("/approvals", status_code=201)
def sign_on_kiosk(work_order_id: int = Form(...), signer_name: str = Form(..., max_length=120),
                  delivery_id: Optional[int] = Form(None), signature: UploadFile = File(...),
                  who=Depends(require_kiosk_or_staff), conn=Depends(get_conn)):
    """The customer signed on the kiosk. Only for a work order the kiosk was asked to show (a request from staff, or
    the delivery just registered on this tablet), so a tablet can't sign for any work order."""
    from .. import pdisheet
    o = conn.execute("SELECT id, status, approval_requested_at FROM work_orders WHERE id = %s FOR UPDATE",
                     (work_order_id,)).fetchone()
    if not o:
        raise not_found("Work order")
    now = dt.datetime.now(dt.timezone.utc)
    asked = o["approval_requested_at"] and o["approval_requested_at"] > now - dt.timedelta(hours=REQUEST_HOURS)
    if not asked and delivery_id:
        d = conn.execute("SELECT work_order_id, kiosk_id, created_at FROM car_deliveries WHERE id = %s",
                         (delivery_id,)).fetchone()
        asked = bool(d and d["work_order_id"] == work_order_id and d["created_at"] > now - dt.timedelta(minutes=DELIVERY_MINUTES)
                     and (who["staff"] or d["kiosk_id"] == who["kiosk"]["id"]))
    if not asked:
        raise HTTPException(403, "This approval was not asked for on the kiosk")
    if conn.execute("SELECT 1 FROM work_order_approvals WHERE work_order_id = %s", (work_order_id,)).fetchone():
        return {"ok": True, "already": True}
    name = cap_name(" ".join(signer_name.split()))
    if len(name) < 2:
        raise bad_request("Write your name")
    data = signature.file.read(2 * 1024 * 1024 + 1)
    if len(data) > 2 * 1024 * 1024:
        raise HTTPException(413, "File too large")
    try:
        png = pdisheet.clean_image(data, max_side=900)
    except pdisheet.SheetError:
        raise bad_request("Sign in the box")
    key = f"approvals/sig/{uuid.uuid4().hex}"
    path = pdisheet.path(key, "png")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)
    info = _wo_info(conn, work_order_id)
    try:
        row = conn.execute(
            """INSERT INTO work_order_approvals (work_order_id, method, text, price_estimate, warranty, signer_name,
                                                 signature_key, kiosk_id, created_by)
               VALUES (%s, 'kiosk', %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (work_order_id, render(conn, info), info.get("price_estimate"), bool(info.get("warranty")), name, key,
             who["kiosk"]["id"] if who["kiosk"] else None, who["staff"]["id"] if who["staff"] else None)).fetchone()
        conn.execute("UPDATE work_orders SET approval_requested_at = NULL WHERE id = %s", (work_order_id,))
        _event(conn, work_order_id, "approval_signed", who["staff"]["id"] if who["staff"] else None,
               {"approval_id": row["id"], "kiosk": True})
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return {"ok": True}

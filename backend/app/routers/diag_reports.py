"""Diagnostic reports waiting for a work order (0.79.0; app/diagimport.py does the reading and filing).

A report waits when it had no VIN, or its VIN matched no or several open work orders of the brand. Staff with work order
access see them on #/diag-reports: the file, what was recognised (type, before / after, VIN, print time) and the
candidate work orders; they file it on one (`attach`, before / after can be changed) or discard it (the stored copy is
deleted; the file in the folder is never touched). The page also lists the latest files filed by themselves.
"""
from typing import Literal, Optional

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import diagimport, photostore
from ..common import bad_request, conflict, not_found
from ..db import get_conn
from ..worktime import local
from .doc_requirements import applicable_set
from .work_orders import WO_SELECT, require_work_orders

router = APIRouter(tags=["diagnostic reports"])

SELECT = """SELECT d.*, s.make, c.label AS report_label, c.label_no AS report_label_no
              FROM diag_imports d JOIN doc_requirement_sets s ON s.id = d.set_id
              LEFT JOIN LATERAL (SELECT i.label, i.label_no FROM doc_requirement_items i
                                  WHERE i.set_id = d.set_id AND i.active AND i.kind = 'document'
                                    AND lower(regexp_replace(coalesce(i.auto_match, ''), '[^A-Za-z0-9]', '', 'g')) = d.report
                                  ORDER BY (i.stage IS NOT DISTINCT FROM d.stage) DESC, i.sort LIMIT 1) c ON true"""


def _short(r: dict) -> dict:
    return {"id": r["id"], "number": r["number"], "status": r["status"], "title": r["title"],
            "registration_number": r["registration_number"], "vin": r["vin"], "make": r["make"], "model": r["model"],
            "customer_name": r["customer_name"], "assigned_name": r["assigned_name"], "planned_at": local(r["planned_at"]),
            "job_type_name": r["job_type_name"], "job_type_name_no": r["job_type_name_no"]}


def _row(conn, r: dict) -> dict:
    out = {k: r[k] for k in ("id", "file_name", "status", "report", "stage", "stage_from", "vin", "printed_at", "read_by",
                             "work_order_id", "created_at", "make", "report_label", "report_label_no")}
    if r["status"] == "waiting":
        ids = diagimport.matches(conn, r["set_id"], r["vin"])
        out["candidates"] = [_short(w) for w in conn.execute(WO_SELECT + " WHERE w.id = ANY (%s)", (ids,)).fetchall()] if ids else []
    elif r["work_order_id"]:
        w = conn.execute("SELECT number FROM work_orders WHERE id = %s", (r["work_order_id"],)).fetchone()
        out["work_order_number"] = w["number"] if w else None
    return out


@router.get("/diag-reports")
def list_reports(conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    waiting = conn.execute(SELECT + " WHERE d.status = 'waiting' ORDER BY d.printed_at NULLS LAST, d.id").fetchall()
    recent = conn.execute(SELECT + " WHERE d.status = 'imported' ORDER BY d.updated_at DESC LIMIT 20").fetchall()
    return {"waiting": [_row(conn, r) for r in waiting], "recent": [_row(conn, r) for r in recent]}


@router.get("/diag-reports/count")
def waiting_count(conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    return {"waiting": conn.execute("SELECT count(*) AS n FROM diag_imports WHERE status = 'waiting'").fetchone()["n"]}


def _get(conn, imp_id: int) -> dict:
    row = conn.execute("SELECT * FROM diag_imports WHERE id = %s", (imp_id,)).fetchone()
    if not row:
        raise not_found("Report")
    return row


@router.get("/diag-reports/{imp_id}/file")
def report_file(imp_id: int, conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    row = _get(conn, imp_id)
    if not row["file_key"]:
        raise not_found("File")
    path = photostore.path_for({"file_key": row["file_key"], "original_ext": "pdf"}, "original")
    if not path.is_file():
        raise not_found("File")
    return FileResponse(path, media_type="application/pdf", filename=row["file_name"], content_disposition_type="inline",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


class AttachIn(BaseModel):
    work_order_id: int
    stage: Optional[Literal["before", "after"]] = None   # None = from the file name, else the order on the work order


@router.post("/diag-reports/{imp_id}/attach")
def attach_report(imp_id: int, body: AttachIn, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    imp = _get(conn, imp_id)
    if imp["status"] != "waiting":
        raise conflict("This report has already been handled")
    w = conn.execute("SELECT status FROM work_orders WHERE id = %s", (body.work_order_id,)).fetchone()
    if not w:
        raise not_found("Work order")
    if w["status"] not in ("open", "in_progress"):
        raise conflict("Reports can only be filed on an open work order")
    s = applicable_set(conn, body.work_order_id)
    if not s or s["id"] != imp["set_id"]:
        raise bad_request("The brand's documentation requirements don't apply to that work order")
    try:
        row = diagimport.attach(conn, imp, body.work_order_id, staff["id"], body.stage)
    except ValueError as exc:
        raise bad_request(str(exc))
    return {"work_order_id": row["work_order_id"], "stage": row["stage"]}


@router.post("/diag-reports/{imp_id}/discard")
def discard_report(imp_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    imp = _get(conn, imp_id)
    if imp["status"] != "waiting":
        raise conflict("This report has already been handled")
    conn.execute("UPDATE diag_imports SET status = 'discarded', file_key = NULL, updated_at = now(), updated_by = %s "
                 "WHERE id = %s", (staff["id"], imp_id))
    conn.commit()   # remove the stored copy only once that is final (the file in the folder stays)
    if imp["file_key"]:
        photostore.remove({"file_key": imp["file_key"], "original_ext": "pdf"})
    return {"ok": True}

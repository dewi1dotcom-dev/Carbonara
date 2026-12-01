"""Photos and documents on a work order (0.77.0, the user's request: "for work orders, add the option to add images and
documents").

Anyone with work order access adds them (one file per request; the page sends several one after the other), on any
status, so photos taken after the job or a signed paper can be added later. Pictures go through photostore (original +
1600 / 400 px JPEG, HEIC shown too); PDF, Word, Excel, ODF and text are stored as uploaded (`documents.FILE_TYPES`, max
MAX_UPLOAD_MB). Served with no-store + nosniff; PDFs and pictures open in the browser, the rest downloads. The person
who added a file, or an admin, can delete it (the file is removed after the commit). The history gets `file_added` /
`file_deleted` with the id and whether it is a picture, never the file name or note.

0.78.0: a file can document one of the brand's required items (`requirement_id`, routers/doc_requirements.py): sent
with the upload or assigned afterwards (`PATCH /work-order-files/{id}`). A photo item takes pictures only; a document
item only its file types when it lists any. Diagnostic exports (csv, xml, log, json, zip) are allowed too and always
download.
"""
import datetime as dt
import uuid
from pathlib import PurePath
from typing import Optional

from pydantic import BaseModel

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

from .. import photostore
from ..common import bad_request, not_found
from ..config import settings
from ..db import get_conn
from .dm import IMAGE_EXT
from .doc_requirements import FILE_EXT_EXTRA, item_for
from .documents import FILE_TYPES, INLINE
from .work_orders import _event, require_work_orders

router = APIRouter(tags=["work order files"])

MAX_FILES = 200   # per work order
FILES_SELECT = """SELECT f.id, f.work_order_id, f.original_name, f.original_ext, f.size_bytes, f.is_image, f.note,
                         f.created_at, f.created_by, s.name AS created_by_name, f.requirement_id,
                         i.label AS requirement_label, i.label_no AS requirement_label_no
                    FROM work_order_files f LEFT JOIN staff s ON s.id = f.created_by
                    LEFT JOIN doc_requirement_items i ON i.id = f.requirement_id"""
TYPES = {**FILE_TYPES, **FILE_EXT_EXTRA}


def _check_kind(item: dict, ext: str) -> None:
    if item["kind"] == "photo" and ext not in IMAGE_EXT:
        raise bad_request("This requirement needs a photo")
    if item["kind"] == "document" and item["extensions"] and ext not in item["extensions"]:
        raise bad_request(f"This requirement needs a file of type: {', '.join(item['extensions'])}")


def files_for(conn, wo_id: int, staff: dict) -> list[dict]:
    rows = conn.execute(FILES_SELECT + " WHERE f.work_order_id = %s ORDER BY f.created_at, f.id", (wo_id,)).fetchall()
    for r in rows:
        r["can_delete"] = bool(staff.get("is_admin")) or r["created_by"] == staff["id"]
    return rows


@router.get("/work-orders/{wo_id}/files")
def list_files(wo_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    return files_for(conn, wo_id, staff)


@router.post("/work-orders/{wo_id}/files", status_code=201)
def add_file(wo_id: int, file: UploadFile = File(...), note: Optional[str] = Form(None),
             requirement_id: Optional[int] = Form(None), conn=Depends(get_conn), staff=Depends(require_work_orders)):
    if not conn.execute("SELECT 1 FROM work_orders WHERE id = %s", (wo_id,)).fetchone():
        raise not_found("Work order")
    if conn.execute("SELECT count(*) AS n FROM work_order_files WHERE work_order_id = %s",
                    (wo_id,)).fetchone()["n"] >= MAX_FILES:
        raise bad_request(f"A work order can have at most {MAX_FILES} files")
    text = " ".join((note or "").split())[:300] or None
    name = PurePath((file.filename or "").replace("\\", "/")).name[:200]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in TYPES:
        raise bad_request("This file type is not allowed (use PDF, a photo, Word, Excel, text or a diagnostic export)")
    if requirement_id:
        _check_kind(item_for(conn, wo_id, requirement_id), ext)
    data = file.file.read(settings.max_upload_bytes + 1)
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(413, "File too large")
    if not data:
        raise bad_request("The file is empty")
    if ext in IMAGE_EXT:
        try:
            stored = photostore.store(data)
        except photostore.PhotoError:
            raise bad_request("This picture could not be read")
        meta = {"file_key": stored["file_key"], "original_ext": stored["original_ext"],
                "mime_type": stored["mime_type"], "size_bytes": stored["size_bytes"], "is_image": True}
    else:
        meta = {"file_key": f"workorders/{dt.datetime.now(dt.timezone.utc):%Y/%m}/{uuid.uuid4().hex}",
                "original_ext": ext, "mime_type": TYPES[ext], "size_bytes": len(data), "is_image": False}
        path = photostore.path_for(meta, "original")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    try:
        row = conn.execute(
            """INSERT INTO work_order_files (work_order_id, file_key, original_ext, original_name, mime_type, size_bytes,
                                             is_image, note, created_by, requirement_id)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (wo_id, meta["file_key"], meta["original_ext"], name or None, meta["mime_type"], meta["size_bytes"],
             meta["is_image"], text, staff["id"], requirement_id or None)).fetchone()
        _event(conn, wo_id, "file_added", staff["id"], {"file_id": row["id"], "image": meta["is_image"],
                                                        "requirement_id": requirement_id or None})
    except Exception:
        photostore.remove(meta)
        raise
    return {"id": row["id"]}


def _file(conn, file_id: int) -> dict:
    row = conn.execute("SELECT * FROM work_order_files WHERE id = %s", (file_id,)).fetchone()
    if not row:
        raise not_found("File")
    return row


@router.get("/work-order-files/{file_id}/file")
def get_file(file_id: int, variant: str = "original", conn=Depends(get_conn), _staff=Depends(require_work_orders)):
    """The file. Pictures also come as 'display' (1600 px) and 'thumb' (400 px) JPEGs."""
    row = _file(conn, file_id)
    if variant not in ("original", "display", "thumb") or (variant != "original" and not row["is_image"]):
        raise bad_request("Unknown file variant")
    path = photostore.path_for(row, variant)
    if not path.is_file():
        raise not_found("File")
    headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
    if variant != "original":
        return FileResponse(path, media_type="image/jpeg", headers=headers)
    inline = row["is_image"] or row["original_ext"] in INLINE
    return FileResponse(path, media_type=row["mime_type"], filename=row["original_name"] or f"file.{row['original_ext']}",
                        content_disposition_type="inline" if inline else "attachment", headers=headers)


class FilePatch(BaseModel):
    requirement_id: Optional[int] = None   # None = not documentation for a requirement


@router.patch("/work-order-files/{file_id}")
def assign_file(file_id: int, body: FilePatch, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    """Use an existing file as the documentation for one of the brand's requirements (or for none)."""
    row = _file(conn, file_id)
    if body.requirement_id:
        _check_kind(item_for(conn, row["work_order_id"], body.requirement_id), row["original_ext"])
    conn.execute("UPDATE work_order_files SET requirement_id = %s WHERE id = %s", (body.requirement_id, file_id))
    _event(conn, row["work_order_id"], "file_assigned", staff["id"],
           {"file_id": file_id, "requirement_id": body.requirement_id})
    return {"ok": True}


@router.delete("/work-order-files/{file_id}", status_code=204)
def delete_file(file_id: int, conn=Depends(get_conn), staff=Depends(require_work_orders)):
    row = _file(conn, file_id)
    if not staff.get("is_admin") and row["created_by"] != staff["id"]:
        raise HTTPException(403, "Only the person who added it or an administrator can delete this file")
    conn.execute("DELETE FROM work_order_files WHERE id = %s", (file_id,))
    _event(conn, row["work_order_id"], "file_deleted", staff["id"], {"file_id": file_id, "image": row["is_image"]})
    conn.commit()  # remove the file only once the delete is final
    photostore.remove(row)

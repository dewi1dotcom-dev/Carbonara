"""Required documentation on warranty / recall work orders, per brand (0.78.0; migration 074).

The user's request: "for recalls and campaigns, images and documents might be a requirement … images of the old part,
new part, repaired state, broken state … documents and document types from diagnostic software or other … a per brand
modular system that can be activated one brand at a time by the system admin, so every brand can be customised to what
is required from the factory."

- **System page → Documentation for warranty and recalls** (system admins): one set per brand (`make`, data, never in
  code) with the job types it applies to (new sets start with the job types marked "Customer must sign" = Warranty and
  Recall / campaign) and its items: a photo or a document, required or optional, allowed file types for a document
  (e.g. "pdf, xml" for a diagnostic export; empty = any allowed type), a hint, EN + NO label. Each brand is switched on
  by itself (`active`).
- **Which work orders:** an active set whose make the car's make starts with (case, spaces and punctuation ignored; the
  longest match wins) and whose job types include the work order's job type.
- **On the work order:** `status_for` → `doc_requirements` in `GET /work-orders/{id}`: the items with the files that
  document them (`work_order_files.requirement_id`) and the required ones still missing. Files are added per item
  (routers/work_order_files.py checks kind and file type) or an existing file is assigned to an item. Marking the work
  done with something missing asks first (never blocks: the factory decides).
- 0.79.0: **automatic import of diagnostic reports** (app/diagimport.py): per brand a folder (a sub-folder of the
  server's diagnostics folder) and "import on"; per document requirement the words that recognise its reports
  (`auto_match`) and before / after (`stage`). Switching the import on (or changing the folder) sets `import_since`, so
  only files saved after that are taken.
"""
import re
from typing import Literal, Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from ..auth import require_superadmin
from ..common import bad_request, conflict, not_found
from ..db import get_conn

router = APIRouter(tags=["documentation requirements"])

FILE_EXT_EXTRA = {   # diagnostic exports and logs, besides documents.FILE_TYPES (always downloaded, never shown inline)
    "csv": "text/csv; charset=utf-8", "xml": "application/xml", "log": "text/plain; charset=utf-8",
    "json": "application/json", "zip": "application/zip",
}


def _norm(sql: str) -> str:
    """SQL: a make without case, spaces or punctuation ("MG Motor" -> "mgmotor"), as recall sources match it."""
    return f"lower(regexp_replace(coalesce({sql}, ''), '[^A-Za-z0-9]', '', 'g'))"


def _exts(values: list[str]) -> list[str]:
    out = []
    for v in values:
        e = v.strip().lower().lstrip(".")
        if e and e.isalnum() and len(e) <= 10 and e not in out:
            out.append(e)
    return out


def applicable_set(conn, wo_id: int) -> Optional[dict]:
    return conn.execute(
        f"""SELECT s.id, s.make, s.note FROM work_orders w
              LEFT JOIN vehicles v ON v.id = w.vehicle_id LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id
              JOIN doc_requirement_sets s ON s.active AND w.job_type_id = ANY (s.job_type_ids)
                   AND {_norm('s.make')} <> '' AND {_norm('coalesce(cc.make, v.make)')} LIKE {_norm('s.make')} || '%%'
             WHERE w.id = %s
             ORDER BY length({_norm('s.make')}) DESC LIMIT 1""", (wo_id,)).fetchone()


def item_for(conn, wo_id: int, item_id: int) -> dict:
    """The requirement item, checked to belong to the set that applies to this work order now."""
    s = applicable_set(conn, wo_id)
    row = conn.execute("SELECT * FROM doc_requirement_items WHERE id = %s AND active", (item_id,)).fetchone()
    if not s or not row or row["set_id"] != s["id"]:
        raise bad_request("This documentation requirement doesn't apply to the work order")
    return row


def status_for(conn, wo_id: int, files: list[dict]) -> Optional[dict]:
    """The work order's required documentation (None = no active brand set applies)."""
    s = applicable_set(conn, wo_id)
    if not s:
        return None
    items = conn.execute("SELECT id, label, label_no, kind, required, extensions, hint FROM doc_requirement_items "
                         "WHERE set_id = %s AND active ORDER BY sort, id", (s["id"],)).fetchall()
    for it in items:
        it["file_ids"] = [f["id"] for f in files if f.get("requirement_id") == it["id"]]
    missing = [it["id"] for it in items if it["required"] and not it["file_ids"]]
    return {"set_id": s["id"], "make": s["make"], "note": s["note"], "items": items, "missing": missing}


# ---------------------------------------------------------------- System page (system admins)

class ItemIn(BaseModel):
    id: Optional[int] = None
    label: str = Field(min_length=1, max_length=100)
    label_no: Optional[str] = Field(None, max_length=100)
    kind: Literal["photo", "document"]
    required: bool = True
    extensions: list[str] = Field(default_factory=list, max_length=20)
    hint: Optional[str] = Field(None, max_length=300)
    auto_match: Optional[str] = Field(None, max_length=200)   # 0.79.0: words that recognise its reports
    stage: Optional[Literal["before", "after"]] = None


class SetIn(BaseModel):
    make: str = Field(min_length=1, max_length=60)
    active: bool = False
    job_type_ids: list[int] = Field(default_factory=list, max_length=50)
    note: Optional[str] = Field(None, max_length=500)
    items: list[ItemIn] = Field(default_factory=list, max_length=60)
    import_on: bool = False                                    # 0.79.0: reports from a folder
    import_folder: Optional[str] = Field(None, max_length=200)


def _sets(conn) -> list[dict]:
    sets = conn.execute(
        """SELECT s.id, s.make, s.active, s.job_type_ids, s.note, s.updated_at, s.import_on, s.import_folder,
                  s.import_since, s.import_checked_at, s.import_error,
                  (SELECT count(*) FROM diag_imports d WHERE d.set_id = s.id AND d.status = 'waiting') AS waiting,
                  (SELECT count(*) FROM diag_imports d WHERE d.set_id = s.id AND d.status = 'imported') AS imported
             FROM doc_requirement_sets s ORDER BY lower(s.make)""").fetchall()
    items = conn.execute("SELECT * FROM doc_requirement_items WHERE active ORDER BY sort, id").fetchall()
    for s in sets:
        s["items"] = [i for i in items if i["set_id"] == s["id"]]
    return sets


@router.get("/system/doc-requirements")
def list_sets(conn=Depends(get_conn), _admin=Depends(require_superadmin)):
    job_types = conn.execute("SELECT id, name, name_no, color, active, warranty FROM job_types ORDER BY sort, id").fetchall()
    from ..diagimport import root   # it imports this module
    return {"sets": _sets(conn), "job_types": job_types, "diag_root": str(root())}


def _clean(text: Optional[str]) -> Optional[str]:
    return " ".join((text or "").split()) or None


def _save(conn, set_id: Optional[int], body: SetIn, staff: dict) -> int:
    make = _clean(body.make)
    if not make or not any(ch.isalnum() for ch in make):
        raise bad_request("Type the brand (make) first")
    clash = conn.execute(f"SELECT id FROM doc_requirement_sets WHERE {_norm('make')} = {_norm('%s::text')} AND id <> %s",
                         (make, set_id or 0)).fetchone()
    if clash:
        raise conflict("This brand already has its documentation requirements")
    known = {r["id"] for r in conn.execute("SELECT id FROM job_types").fetchall()}
    job_types = [j for j in dict.fromkeys(body.job_type_ids) if j in known]
    if body.active and not job_types:
        raise bad_request("Tick at least one job type before switching the brand on")
    if body.active and not body.items:
        raise bad_request("Add at least one requirement before switching the brand on")
    folder = "/".join(p for p in re.split(r"[\\/]+", (body.import_folder or "").strip()) if p) or None
    if folder and (".." in folder.split("/") or not re.fullmatch(r"[A-Za-z0-9 _.\-/ÆØÅæøå]+", folder)):
        raise bad_request("Use a plain folder name (letters, digits, spaces, - and _)")
    if body.import_on and not any(it.kind == "document" and (it.auto_match or "").strip() for it in body.items):
        raise bad_request("Give at least one document requirement words to recognise its reports before switching the import on")
    before = conn.execute("SELECT import_on, import_folder FROM doc_requirement_sets WHERE id = %s",
                          (set_id or 0,)).fetchone()
    # Only files saved after the import was switched on (or pointed at another folder) are taken.
    restart = body.import_on and (not before or not before["import_on"] or (before["import_folder"] or None) != folder)
    if set_id is None:
        set_id = conn.execute(
            """INSERT INTO doc_requirement_sets (make, active, job_type_ids, note, updated_by, import_on, import_folder,
                                                 import_since)
               VALUES (%s, %s, %s, %s, %s, %s, %s, CASE WHEN %s THEN now() END) RETURNING id""",
            (make, body.active, job_types, _clean(body.note), staff["id"], body.import_on, folder,
             body.import_on)).fetchone()["id"]
    else:
        conn.execute("""UPDATE doc_requirement_sets SET make = %s, active = %s, job_type_ids = %s, note = %s,
                               updated_at = now(), updated_by = %s, import_on = %s, import_folder = %s,
                               import_since = CASE WHEN %s THEN now() ELSE import_since END,
                               import_error = CASE WHEN %s THEN NULL ELSE import_error END WHERE id = %s""",
                     (make, body.active, job_types, _clean(body.note), staff["id"], body.import_on, folder, restart,
                      restart, set_id))
    old = {r["id"] for r in conn.execute("SELECT id FROM doc_requirement_items WHERE set_id = %s AND active",
                                         (set_id,)).fetchall()}
    kept = set()
    for sort, it in enumerate(body.items):
        is_doc = it.kind == "document"
        values = (_clean(it.label), _clean(it.label_no), it.kind, it.required,
                  _exts(it.extensions) if is_doc else [], _clean(it.hint), sort,
                  _clean(it.auto_match) if is_doc else None, it.stage if is_doc else None)
        if not values[0]:
            raise bad_request("Every requirement needs a name")
        if it.id in old:
            conn.execute("""UPDATE doc_requirement_items SET label = %s, label_no = %s, kind = %s, required = %s,
                                   extensions = %s, hint = %s, sort = %s, auto_match = %s, stage = %s WHERE id = %s""",
                         (*values, it.id))
            kept.add(it.id)
        else:
            conn.execute("""INSERT INTO doc_requirement_items (label, label_no, kind, required, extensions, hint, sort,
                                                               auto_match, stage, set_id)
                            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""", (*values, set_id))
    for gone in old - kept:   # files point to it: switched off (the file keeps its label); else deleted
        if conn.execute("SELECT 1 FROM work_order_files WHERE requirement_id = %s LIMIT 1", (gone,)).fetchone():
            conn.execute("UPDATE doc_requirement_items SET active = false WHERE id = %s", (gone,))
        else:
            conn.execute("DELETE FROM doc_requirement_items WHERE id = %s", (gone,))
    return set_id


@router.post("/system/doc-requirements", status_code=201)
def create_set(body: SetIn, conn=Depends(get_conn), staff=Depends(require_superadmin)):
    return {"id": _save(conn, None, body, staff)}


@router.put("/system/doc-requirements/{set_id}")
def update_set(set_id: int, body: SetIn, conn=Depends(get_conn), staff=Depends(require_superadmin)):
    if not conn.execute("SELECT 1 FROM doc_requirement_sets WHERE id = %s", (set_id,)).fetchone():
        raise not_found("Brand")
    return {"id": _save(conn, set_id, body, staff)}


@router.delete("/system/doc-requirements/{set_id}", status_code=204)
def delete_set(set_id: int, conn=Depends(get_conn), _admin=Depends(require_superadmin)):
    if not conn.execute("SELECT 1 FROM doc_requirement_sets WHERE id = %s", (set_id,)).fetchone():
        raise not_found("Brand")
    if conn.execute("""SELECT 1 FROM work_order_files f JOIN doc_requirement_items i ON i.id = f.requirement_id
                        WHERE i.set_id = %s LIMIT 1""", (set_id,)).fetchone():
        raise conflict("Work orders have documentation filed under this brand: switch it off instead of deleting it")
    conn.execute("DELETE FROM doc_requirement_sets WHERE id = %s", (set_id,))

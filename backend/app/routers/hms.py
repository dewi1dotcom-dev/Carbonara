"""HSE / HMS (helse, miljø og sikkerhet) (0.68.0, the user's request: "a new module that keeps health, environment and
safety, HMS in Norwegian, based on Norwegian law", with the duties per number of employees).

Switched on under System → Modules (`module_hms`, default off); off = every /hms route answers 404 and the menu item
is gone. When on, **everyone** has the HSE page (anyone must be able to report a deviation; auth.menu_for).

- **Requirements overview** (`requirements`): the duties that apply to the number of employees (typed in, since
  Carbonara users aren't the same as employees), each done / missing from what is recorded here:
  internkontrollforskriften § 5 (goals, risk assessment + action plan, deviations, yearly review), arbeidsmiljøloven
  § 3-5 (the employer's training), § 6-1 (safety representative from the first employee; under 5 a written agreement
  on another arrangement may replace it; more than one → a senior safety representative), § 6-5 (training),
  § 2 A-3 (whistleblowing routine from 5), § 7-1 (AMU from 30, from 10 when a party demands it), § 3-3 (occupational
  health service in the industries that must have one).
- **Editors** = admins + the people an admin picks (`hms_profile.editor_ids`): they edit roles, documents, risks and
  handle deviations. Everyone else reads the overview, roles, documents and risk assessment, and reports deviations
  (seeing only their own reports).
- **Personal data:** a deviation can describe an injury. The form says not to write health details; texts are never
  logged (`hms_events` holds ids and field names) and never go into notifications.
"""

import datetime as dt
import uuid
from pathlib import PurePath
from typing import Literal, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from .. import photostore, push
from ..common import bad_request, not_found
from ..config import settings
from ..db import get_conn
from .documents import FILE_TYPES, INLINE

router = APIRouter(tags=["hms"])

ROLE_KINDS = ("verneombud", "hovedverneombud", "amu", "hms_manager", "bht", "other")
DOC_KINDS = ("goals", "whistleblowing", "other_arrangement", "routine", "other")
DEV_KINDS = ("injury", "near_miss", "hazard", "environment", "other")
YEAR_DAYS = 365
ROLE_ENDS_WARN_DAYS = 60
TODAY = "(now() AT TIME ZONE 'Europe/Oslo')::date"


def module_on() -> None:
    if settings.module_hms == "off":
        raise HTTPException(404, "The HSE module is switched off")


def _oslo_today() -> dt.date:
    return dt.datetime.now(ZoneInfo("Europe/Oslo")).date()


def _clean(text: Optional[str], limit: int = 4000) -> Optional[str]:
    text = (text or "").strip()
    if len(text) > limit:
        raise bad_request(f"The text is too long (max {limit} characters)")
    return text or None


def profile(conn) -> dict:
    return conn.execute("SELECT * FROM hms_profile WHERE id = 1").fetchone()


def is_editor(conn, staff: dict) -> bool:
    return bool(staff["is_admin"]) or staff["id"] in (profile(conn)["editor_ids"] or [])


def editor_ids(conn) -> list[int]:
    """Admins + chosen editors (active staff), e.g. for notifications."""
    ids = profile(conn)["editor_ids"] or []
    return [r["id"] for r in conn.execute(
        "SELECT id FROM staff WHERE active AND deleted_at IS NULL AND (is_admin OR id = ANY(%s))", (ids,)).fetchall()]


def _require_editor(conn, staff: dict) -> None:
    if not is_editor(conn, staff):
        raise HTTPException(403, "Only HSE editors can do this")


def _event(conn, kind: str, target: str, target_id: Optional[int], staff_id: int, data: Optional[dict] = None) -> None:
    conn.execute("INSERT INTO hms_events (kind, target, target_id, staff_id, data) VALUES (%s, %s, %s, %s, %s)",
                 (kind, target, target_id, staff_id, Jsonb(data) if data else None))


def _save_file(file: Optional[UploadFile], folder: str) -> dict:
    """An uploaded file stored as it is under PHOTO_DIR/hms/<folder>/yyyy/mm/ (photostore.remove can delete it)."""
    if file is None or not file.filename:
        return {}
    name = PurePath(file.filename.replace("\\", "/")).name[:200]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in FILE_TYPES:
        raise bad_request("This file type is not allowed (use PDF, a photo, Word, Excel or text)")
    data = file.file.read(settings.max_upload_bytes + 1)
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(413, "File too large")
    if not data:
        raise bad_request("The file is empty")
    meta = {"file_key": f"hms/{folder}/{dt.datetime.now(dt.timezone.utc):%Y/%m}/{uuid.uuid4().hex}",
            "original_ext": ext, "original_name": name, "mime_type": FILE_TYPES[ext], "size_bytes": len(data)}
    path = photostore.path_for(meta, "original")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return meta


def _serve(row: dict):
    if not row or not row.get("file_key"):
        raise not_found("File")
    path = photostore.path_for(row, "original")
    if not path.is_file():
        raise not_found("File")
    return FileResponse(path, media_type=row["mime_type"], filename=row["original_name"],
                        content_disposition_type="inline" if row["original_ext"] in INLINE else "attachment",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


def _staff_ok(conn, staff_id: Optional[int]) -> Optional[int]:
    if staff_id is None:
        return None
    if not conn.execute("SELECT 1 FROM staff WHERE id = %s AND deleted_at IS NULL", (staff_id,)).fetchone():
        raise not_found("Staff member")
    return staff_id


# ---------------------------------------------------------------- requirements (the law per number of employees)

ROLE_SELECT = f"""SELECT r.*, coalesce(s.name, r.name) AS display_name, s.name AS staff_name,
                         (r.from_on IS NULL OR r.from_on <= {TODAY}) AND (r.until_on IS NULL OR r.until_on >= {TODAY})
                           AS current,
                         r.until_on - {TODAY} AS ends_in_days
                    FROM hms_roles r LEFT JOIN staff s ON s.id = r.staff_id"""


def requirements(conn, p: dict) -> list[dict]:
    """Each duty: key, title, law, status ok / missing / warn / info / na, detail (+ date / n), tab to fix it."""
    n = p["employees"]
    today = _oslo_today()
    roles = [r for r in conn.execute(ROLE_SELECT).fetchall() if r["current"]]
    docs = {r["kind"] for r in conn.execute("SELECT DISTINCT kind FROM hms_documents WHERE deleted_at IS NULL")}
    risk = conn.execute("SELECT count(*) AS n, max(reviewed_on) AS last FROM hms_risks WHERE deleted_at IS NULL").fetchone()
    vo = [r for r in roles if r["kind"] == "verneombud"]
    out: list[dict] = []

    def add(key, title, law, status, detail=None, tab="overview", date=None, count=None):
        out.append({"key": key, "title": title, "law": law, "status": status, "detail": detail, "tab": tab,
                    "date": date, "n": count})

    if n is None:
        add("employees", "Number of employees", None, "missing", "Type in the number of employees: it decides which "
            "duties apply.", "overview")

    # Internal control: from the first employee.
    add("goals", "HSE goals written down", "Internal Control Regulations § 5 no. 3",
        "ok" if "goals" in docs else "missing", None if "goals" in docs else "Add a document of the kind “HSE goals”.",
        "documents")
    if not risk["n"]:
        add("risk", "Risk assessment with an action plan", "Internal Control Regulations § 5 no. 6", "missing",
            "No risks assessed yet.", "risks")
    elif (today - risk["last"]).days > YEAR_DAYS:
        add("risk", "Risk assessment with an action plan", "Internal Control Regulations § 5 no. 6", "warn",
            "Not reviewed for over a year (last {}).", "risks", date=risk["last"])
    else:
        add("risk", "Risk assessment with an action plan", "Internal Control Regulations § 5 no. 6", "ok",
            "{n} risk(s), last reviewed {}.", "risks", date=risk["last"], count=risk["n"])
    add("deviations", "Routine for deviations", "Internal Control Regulations § 5 no. 7", "ok",
        "Reported and handled under Deviations.", "deviations")
    last = p["last_review_on"]
    add("review", "Yearly review of the HSE work", "Internal Control Regulations § 5 no. 8",
        "missing" if not last else "warn" if (today - last).days > YEAR_DAYS else "ok",
        "Not done yet." if not last else "Last review {}.", "overview", date=last)
    add("training", "The employer's HSE training", "Working Environment Act § 3-5",
        "ok" if p["employer_training_on"] else "missing",
        "Completed {}." if p["employer_training_on"] else "The employer (general manager) must complete HSE training.",
        "overview", date=p["employer_training_on"])

    # Safety representative (§ 6-1).
    if n is None:
        add("verneombud", "Safety representative", "Working Environment Act § 6-1", "na",
            "Type in the number of employees first.", "roles")
    elif n < 5 and "other_arrangement" in docs and not vo:
        add("verneombud", "Safety representative", "Working Environment Act § 6-1", "ok",
            "Another arrangement is agreed in writing (allowed under 5 employees).", "documents")
    elif not vo:
        add("verneombud", "Safety representative", "Working Environment Act § 6-1", "missing",
            "Under 5 employees: a safety representative, or a written agreement on another arrangement signed by "
            "everyone." if n < 5 else "Required from 5 employees (can't be agreed away).", "roles")
    else:
        ending = [r for r in vo if r["ends_in_days"] is not None and r["ends_in_days"] <= ROLE_ENDS_WARN_DAYS]
        untrained = [r for r in vo if not r["training_on"]]
        if ending and len(ending) == len(vo):
            add("verneombud", "Safety representative", "Working Environment Act § 6-1", "warn",
                "The period ends {}: hold a new election.", "roles", date=min(r["until_on"] for r in ending))
        else:
            add("verneombud", "Safety representative", "Working Environment Act § 6-1", "ok", "{n} chosen.", "roles",
                count=len(vo))
        if untrained:
            add("vo_training", "Training for the safety representative", "Working Environment Act § 6-5", "warn",
                "Training not recorded for {n} safety representative(s) (at least 40 hours).", "roles",
                count=len(untrained))
    if len(vo) >= 2:
        hvo = any(r["kind"] == "hovedverneombud" for r in roles)
        add("hovedverneombud", "Senior safety representative", "Working Environment Act § 6-1",
            "ok" if hvo else "missing", None if hvo else "More than one safety representative: choose a senior one.",
            "roles")
    elif n is not None and 10 <= n < 30:
        add("more_vo", "Several safety representatives?", "Working Environment Act § 6-1", "info",
            "Consider more than one when the size, departments or risks call for it.", "roles")

    # Whistleblowing routine (§ 2 A-3).
    if n is not None:
        has = "whistleblowing" in docs
        add("whistleblowing", "Written whistleblowing routine", "Working Environment Act § 2 A-3",
            "ok" if has else "missing" if n >= 5 else "info",
            None if has else "Required from 5 employees." if n >= 5 else "Not required under 5 employees, but "
            "recommended.", "documents")

    # Working environment committee (§ 7-1).
    if n is not None and n >= 10:
        members = sum(1 for r in roles if r["kind"] == "amu")
        needed = n >= 30 or p["amu_demanded"]
        add("amu", "Working environment committee (AMU)", "Working Environment Act § 7-1",
            ("ok" if members >= 2 else "missing") if needed else "na",
            ("{n} member(s)." if members >= 2 else "Required from 30 employees." if n >= 30
             else "Demanded by the employer or the employees: set it up.") if needed
            else "Only when the employer or the employees demand it (10–29 employees).", "roles", count=members)

    # Occupational health service (§ 3-3).
    if p["bht_required"]:
        has = any(r["kind"] == "bht" for r in roles)
        add("bht", "Occupational health service", "Working Environment Act § 3-3", "ok" if has else "missing",
            None if has else "Add the approved occupational health service under Roles.", "roles")
    else:
        add("bht", "Occupational health service", "Working Environment Act § 3-3", "info",
            "Check whether your industry must have one (Arbeidstilsynet's list; car workshops are usually on it).",
            "overview")

    # Chemical register, exposure register, substitution (0.69.0).
    from .hms_chemicals import requirement_items
    out += requirement_items(conn)
    return out


# ---------------------------------------------------------------- overview + profile

ACTIONS_SQL = f"""
    SELECT 'risk' AS source, r.id, NULL::int AS number, r.area AS title, r.measure, r.deadline_on, r.responsible_id,
           s.name AS responsible_name, r.deadline_on < {TODAY} AS overdue
      FROM hms_risks r LEFT JOIN staff s ON s.id = r.responsible_id
     WHERE r.deleted_at IS NULL AND r.measure IS NOT NULL AND r.measure_done_at IS NULL
    UNION ALL
    SELECT 'deviation', d.id, d.number, d.kind, d.measure, d.deadline_on, d.responsible_id, s.name,
           d.deadline_on < {TODAY}
      FROM hms_deviations d LEFT JOIN staff s ON s.id = d.responsible_id
     WHERE d.status <> 'closed' AND d.measure IS NOT NULL
     ORDER BY deadline_on NULLS LAST, id"""


@router.get("/hms", dependencies=[Depends(module_on)])
def overview(request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    p = profile(conn)
    editor = is_editor(conn, me)
    staff = conn.execute("SELECT id, name FROM staff WHERE active AND deleted_at IS NULL ORDER BY name").fetchall()
    counts = conn.execute("""SELECT count(*) FILTER (WHERE status = 'new') AS new,
                                    count(*) FILTER (WHERE status = 'in_progress') AS in_progress
                               FROM hms_deviations""").fetchone()
    return {
        "editor": editor,
        "is_admin": bool(me["is_admin"]),
        "profile": {k: p[k] for k in ("employees", "amu_demanded", "bht_required", "employer_training_on",
                                      "last_review_on", "review_note", "updated_at")},
        "editor_ids": p["editor_ids"] if me["is_admin"] else None,
        "staff": staff,
        "staff_count": len(staff),
        "requirements": requirements(conn, p),
        "actions": conn.execute(ACTIONS_SQL).fetchall(),
        "deviations": counts if editor else None,
    }


class ProfileIn(BaseModel):
    employees: Optional[int] = Field(None, ge=0, le=100000)
    amu_demanded: Optional[bool] = None
    bht_required: Optional[bool] = None
    employer_training_on: Optional[dt.date] = None
    last_review_on: Optional[dt.date] = None
    review_note: Optional[str] = Field(None, max_length=4000)


@router.put("/hms/profile", dependencies=[Depends(module_on)])
def save_profile(body: ProfileIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    sent = body.model_fields_set
    fields = [f for f in ("employees", "amu_demanded", "bht_required", "employer_training_on", "last_review_on",
                          "review_note") if f in sent]
    if fields:
        values = [_clean(body.review_note) if f == "review_note" else
                  (bool(getattr(body, f)) if f in ("amu_demanded", "bht_required") else getattr(body, f))
                  for f in fields]
        conn.execute("UPDATE hms_profile SET " + ", ".join(f"{f} = %s" for f in fields)
                     + ", updated_at = now(), updated_by = %s WHERE id = 1", (*values, me["id"]))
        _event(conn, "profile_updated", "profile", None, me["id"],
               {"fields": fields, **({"employees": body.employees} if "employees" in sent else {})})
    return overview(request, conn)


class EditorsIn(BaseModel):
    staff_ids: list[int] = Field(default_factory=list, max_length=200)


@router.put("/hms/editors", dependencies=[Depends(module_on)])
def save_editors(body: EditorsIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    if not me["is_admin"]:
        raise HTTPException(403, "Only an administrator can do this")
    ids = sorted({r["id"] for r in conn.execute(
        "SELECT id FROM staff WHERE id = ANY(%s) AND active AND deleted_at IS NULL", (body.staff_ids,)).fetchall()})
    conn.execute("UPDATE hms_profile SET editor_ids = %s::int[], updated_at = now(), updated_by = %s WHERE id = 1",
                 (ids, me["id"]))
    _event(conn, "editors_updated", "profile", None, me["id"], {"staff_ids": ids})
    return {"editor_ids": ids}


# ---------------------------------------------------------------- roles

class RoleIn(BaseModel):
    kind: Literal["verneombud", "hovedverneombud", "amu", "hms_manager", "bht", "other"]
    staff_id: Optional[int] = None
    name: Optional[str] = Field(None, max_length=200)
    area: Optional[str] = Field(None, max_length=200)
    from_on: Optional[dt.date] = None
    until_on: Optional[dt.date] = None
    training_on: Optional[dt.date] = None
    note: Optional[str] = Field(None, max_length=2000)


def _role_values(conn, body: RoleIn) -> tuple:
    staff_id = _staff_ok(conn, body.staff_id)
    name = None if staff_id else _clean(body.name, 200)
    if not staff_id and not name:
        raise bad_request("Choose a person or type a name")
    if body.from_on and body.until_on and body.until_on < body.from_on:
        raise bad_request("The end date must be after the start date")
    return (body.kind, staff_id, name, _clean(body.area, 200), body.from_on, body.until_on, body.training_on,
            _clean(body.note, 2000))


@router.get("/hms/roles", dependencies=[Depends(module_on)])
def list_roles(conn=Depends(get_conn)):
    return conn.execute(ROLE_SELECT + " ORDER BY r.kind, (r.until_on IS NOT NULL AND r.until_on < "
                        + TODAY + "), display_name").fetchall()


@router.post("/hms/roles", status_code=201, dependencies=[Depends(module_on)])
def add_role(body: RoleIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute("""INSERT INTO hms_roles (kind, staff_id, name, area, from_on, until_on, training_on, note,
                                                 created_by) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
                       (*_role_values(conn, body), me["id"])).fetchone()
    _event(conn, "role_added", "role", row["id"], me["id"], {"kind": body.kind})
    return {"id": row["id"]}


@router.put("/hms/roles/{role_id}", dependencies=[Depends(module_on)])
def edit_role(role_id: int, body: RoleIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    if not conn.execute("SELECT 1 FROM hms_roles WHERE id = %s", (role_id,)).fetchone():
        raise not_found("Role")
    conn.execute("""UPDATE hms_roles SET kind = %s, staff_id = %s, name = %s, area = %s, from_on = %s, until_on = %s,
                                         training_on = %s, note = %s WHERE id = %s""",
                 (*_role_values(conn, body), role_id))
    _event(conn, "role_updated", "role", role_id, me["id"], {"kind": body.kind})
    return {"id": role_id}


@router.delete("/hms/roles/{role_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_role(role_id: int, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute("DELETE FROM hms_roles WHERE id = %s RETURNING kind", (role_id,)).fetchone()
    if not row:
        raise not_found("Role")
    _event(conn, "role_deleted", "role", role_id, me["id"], {"kind": row["kind"]})


# ---------------------------------------------------------------- documents

DOC_COLUMNS = """d.id, d.kind, d.title, d.body, d.original_name, d.original_ext, d.size_bytes, d.valid_from,
                 d.file_key IS NOT NULL AS has_file, d.created_at, s.name AS created_by_name, d.updated_at,
                 u.name AS updated_by_name
            FROM hms_documents d LEFT JOIN staff s ON s.id = d.created_by LEFT JOIN staff u ON u.id = d.updated_by"""


@router.get("/hms/documents", dependencies=[Depends(module_on)])
def list_documents(conn=Depends(get_conn)):
    return conn.execute("SELECT " + DOC_COLUMNS + " WHERE d.deleted_at IS NULL ORDER BY d.kind, d.title").fetchall()


@router.post("/hms/documents", status_code=201, dependencies=[Depends(module_on)])
def add_document(request: Request, kind: str = Form(...), title: str = Form(...), body: Optional[str] = Form(None),
                 valid_from: Optional[str] = Form(None), file: Optional[UploadFile] = File(None),
                 conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    if kind not in DOC_KINDS:
        raise bad_request(f"kind must be one of {', '.join(DOC_KINDS)}")
    title, text = _clean(title, 200), _clean(body, 20000)
    if not title:
        raise bad_request("Give the document a title")
    try:
        valid = dt.date.fromisoformat(valid_from) if (valid_from or "").strip() else None
    except ValueError:
        raise bad_request("Valid from: not a valid date")
    meta = _save_file(file, "docs")
    if not meta and not text:
        raise bad_request("Add a file or write a text")
    try:
        row = conn.execute(
            """INSERT INTO hms_documents (kind, title, body, file_key, original_ext, original_name, mime_type, size_bytes,
                                          valid_from, created_by)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (kind, title, text, meta.get("file_key"), meta.get("original_ext"), meta.get("original_name"),
             meta.get("mime_type"), meta.get("size_bytes"), valid, me["id"])).fetchone()
        _event(conn, "document_added", "document", row["id"], me["id"], {"kind": kind, "file": bool(meta)})
    except Exception:
        if meta:
            photostore.remove(meta)
        raise
    return {"id": row["id"]}


class DocumentPatch(BaseModel):
    kind: Optional[Literal["goals", "whistleblowing", "other_arrangement", "routine", "other"]] = None
    title: Optional[str] = Field(None, max_length=200)
    body: Optional[str] = Field(None, max_length=20000)
    valid_from: Optional[dt.date] = None


@router.patch("/hms/documents/{doc_id}", dependencies=[Depends(module_on)])
def edit_document(doc_id: int, body: DocumentPatch, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    doc = conn.execute("SELECT * FROM hms_documents WHERE id = %s AND deleted_at IS NULL", (doc_id,)).fetchone()
    if not doc:
        raise not_found("Document")
    sent = body.model_fields_set
    title = _clean(body.title, 200) if "title" in sent else doc["title"]
    text = _clean(body.body, 20000) if "body" in sent else doc["body"]
    if not title:
        raise bad_request("Give the document a title")
    if not text and not doc["file_key"]:
        raise bad_request("Add a file or write a text")
    conn.execute("""UPDATE hms_documents SET kind = %s, title = %s, body = %s, valid_from = %s, updated_at = now(),
                                             updated_by = %s WHERE id = %s""",
                 (body.kind or doc["kind"], title, text, body.valid_from if "valid_from" in sent else doc["valid_from"],
                  me["id"], doc_id))
    _event(conn, "document_updated", "document", doc_id, me["id"], {"fields": sorted(sent)})
    return {"id": doc_id}


@router.delete("/hms/documents/{doc_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_document(doc_id: int, request: Request, conn=Depends(get_conn)):
    """Hidden, not deleted: HSE documents show what was in force when (the file is kept)."""
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute("""UPDATE hms_documents SET deleted_at = now(), deleted_by = %s
                           WHERE id = %s AND deleted_at IS NULL RETURNING kind""", (me["id"], doc_id)).fetchone()
    if not row:
        raise not_found("Document")
    _event(conn, "document_deleted", "document", doc_id, me["id"], {"kind": row["kind"]})


@router.get("/hms/documents/{doc_id}/file", dependencies=[Depends(module_on)])
def document_file(doc_id: int, conn=Depends(get_conn)):
    return _serve(conn.execute("SELECT * FROM hms_documents WHERE id = %s AND deleted_at IS NULL", (doc_id,)).fetchone())


# ---------------------------------------------------------------- deviations (avvik)

DEV_SELECT = f"""SELECT d.id, d.number, d.kind, d.occurred_at, (d.occurred_at AT TIME ZONE 'Europe/Oslo') AS occurred_local,
                        d.place, d.description, d.immediate_action, d.original_name, d.original_ext,
                        d.file_key IS NOT NULL AS has_file, d.reported_by, rs.name AS reported_by_name, d.reported_at,
                        d.status, d.severity, d.cause, d.measure, d.responsible_id, ps.name AS responsible_name,
                        d.deadline_on, d.deadline_on < {TODAY} AND d.status <> 'closed' AS overdue,
                        d.closed_at, cs.name AS closed_by_name, d.closing_note, d.updated_at
                   FROM hms_deviations d LEFT JOIN staff rs ON rs.id = d.reported_by
                   LEFT JOIN staff ps ON ps.id = d.responsible_id LEFT JOIN staff cs ON cs.id = d.closed_by"""


def _deviation(conn, dev_id: int, me: dict) -> dict:
    row = conn.execute(DEV_SELECT + " WHERE d.id = %s", (dev_id,)).fetchone()
    if not row or (row["reported_by"] != me["id"] and not is_editor(conn, me)):
        raise not_found("Deviation report")  # someone else's report looks the same as a missing one
    return row


@router.get("/hms/deviations", dependencies=[Depends(module_on)])
def list_deviations(request: Request, show: str = "open", conn=Depends(get_conn)):
    me = request.state.staff
    editor = is_editor(conn, me)
    where = ["TRUE"]
    args: list = []
    if not editor:
        where.append("d.reported_by = %s")
        args.append(me["id"])
    if show == "open":
        where.append("d.status <> 'closed'")
    elif show == "closed":
        where.append("d.status = 'closed'")
    rows = conn.execute(DEV_SELECT + " WHERE " + " AND ".join(where)
                        + " ORDER BY d.status = 'closed', d.reported_at DESC LIMIT 300", args).fetchall()
    return {"editor": editor, "deviations": rows}


@router.post("/hms/deviations", status_code=201, dependencies=[Depends(module_on)])
def report_deviation(request: Request, kind: str = Form(...), description: str = Form(...),
                     occurred: Optional[str] = Form(None), place: Optional[str] = Form(None),
                     immediate_action: Optional[str] = Form(None), file: Optional[UploadFile] = File(None),
                     conn=Depends(get_conn)):
    """Anyone can report. occurred = "2026-11-30T10:15" (Norwegian local time) or a date."""
    me = request.state.staff
    if kind not in DEV_KINDS:
        raise bad_request(f"kind must be one of {', '.join(DEV_KINDS)}")
    text = _clean(description)
    if not text:
        raise bad_request("Describe what happened")
    when = None
    if (occurred or "").strip():
        try:
            when = dt.datetime.fromisoformat(occurred.strip()).replace(tzinfo=None, second=0, microsecond=0)
        except ValueError:
            raise bad_request("When: not a valid date and time")
    meta = _save_file(file, "deviations")
    try:
        conn.execute("SELECT pg_advisory_xact_lock(hashtext('hms_deviations'))")
        number = conn.execute("SELECT coalesce(max(number), 0) + 1 AS n FROM hms_deviations").fetchone()["n"]
        row = conn.execute(
            """INSERT INTO hms_deviations (number, kind, occurred_at, place, description, immediate_action, file_key,
                                           original_ext, original_name, mime_type, size_bytes, reported_by)
               VALUES (%s, %s, %s::timestamp AT TIME ZONE 'Europe/Oslo', %s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING id""",
            (number, kind, when, _clean(place, 200), text, _clean(immediate_action), meta.get("file_key"),
             meta.get("original_ext"), meta.get("original_name"), meta.get("mime_type"), meta.get("size_bytes"),
             me["id"])).fetchone()
        _event(conn, "deviation_reported", "deviation", row["id"], me["id"], {"kind": kind, "number": number})
    except Exception:
        if meta:
            photostore.remove(meta)
        raise
    # Editors hear about it (only the number and kind: the text may describe an injury).
    push.notify(conn, editor_ids(conn), "hms", exclude=me["id"], url=f"#/hms/deviations/{row['id']}",
                tag=f"hms-dev-{row['id']}",
                en=("New deviation report", f"#{number}: {DEV_LABEL_EN[kind]}"),
                no=("Nytt avvik", f"#{number}: {DEV_LABEL_NO[kind]}"))
    return {"id": row["id"], "number": number}


DEV_LABEL_EN = {"injury": "Injury", "near_miss": "Near miss", "hazard": "Hazard", "environment": "Environment",
                "other": "Other"}
DEV_LABEL_NO = {"injury": "Personskade", "near_miss": "Nestenulykke", "hazard": "Farlig forhold", "environment": "Miljø",
                "other": "Annet"}


@router.get("/hms/deviations/{dev_id}", dependencies=[Depends(module_on)])
def get_deviation(dev_id: int, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    row = _deviation(conn, dev_id, me)
    return {**row, "editor": is_editor(conn, me)}


class DeviationPatch(BaseModel):
    status: Optional[Literal["new", "in_progress", "closed"]] = None
    severity: Optional[Literal["low", "medium", "high"]] = None
    cause: Optional[str] = Field(None, max_length=4000)
    measure: Optional[str] = Field(None, max_length=4000)
    responsible_id: Optional[int] = None
    deadline_on: Optional[dt.date] = None
    closing_note: Optional[str] = Field(None, max_length=4000)


@router.patch("/hms/deviations/{dev_id}", dependencies=[Depends(module_on)])
def handle_deviation(dev_id: int, body: DeviationPatch, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    dev = _deviation(conn, dev_id, me)
    sent = body.model_fields_set
    sets, args = [], []
    for f in ("severity", "deadline_on"):
        if f in sent:
            sets.append(f"{f} = %s")
            args.append(getattr(body, f))
    for f in ("cause", "measure", "closing_note"):
        if f in sent:
            sets.append(f"{f} = %s")
            args.append(_clean(getattr(body, f)))
    if "responsible_id" in sent:
        sets.append("responsible_id = %s")
        args.append(_staff_ok(conn, body.responsible_id))
    status = body.status if "status" in sent and body.status else None
    if status and status != dev["status"]:
        sets.append("status = %s")
        args.append(status)
        if status == "closed":
            sets += ["closed_at = now()", "closed_by = %s"]
            args.append(me["id"])
        else:
            sets += ["closed_at = NULL", "closed_by = NULL"]
    elif dev["status"] == "new" and sent - {"status"}:
        sets.append("status = 'in_progress'")  # someone started handling it
    if sets:
        conn.execute("UPDATE hms_deviations SET " + ", ".join(sets) + ", updated_at = now() WHERE id = %s",
                     (*args, dev_id))
        _event(conn, "deviation_updated", "deviation", dev_id, me["id"],
               {"fields": sorted(sent), **({"status": status} if status else {})})
    if status == "closed" and dev["status"] != "closed" and dev["reported_by"]:
        push.notify(conn, [dev["reported_by"]], "hms", exclude=me["id"], url=f"#/hms/deviations/{dev_id}",
                    tag=f"hms-dev-{dev_id}",
                    en=("Deviation report closed", f"Your report #{dev['number']} has been handled."),
                    no=("Avvik lukket", f"Avviket ditt #{dev['number']} er behandlet."))
    return get_deviation(dev_id, request, conn)


@router.get("/hms/deviations/{dev_id}/file", dependencies=[Depends(module_on)])
def deviation_file(dev_id: int, request: Request, conn=Depends(get_conn)):
    _deviation(conn, dev_id, request.state.staff)  # access check
    return _serve(conn.execute("SELECT * FROM hms_deviations WHERE id = %s", (dev_id,)).fetchone())


# ---------------------------------------------------------------- risk assessment + action plan

RISK_SELECT = f"""SELECT r.*, s.name AS responsible_name, d.name AS measure_done_by_name,
                         r.likelihood * r.consequence AS score,
                         r.likelihood_after * r.consequence_after AS score_after,
                         r.deadline_on < {TODAY} AND r.measure IS NOT NULL AND r.measure_done_at IS NULL AS overdue,
                         {TODAY} - r.reviewed_on > {YEAR_DAYS} AS review_due
                    FROM hms_risks r LEFT JOIN staff s ON s.id = r.responsible_id
                    LEFT JOIN staff d ON d.id = r.measure_done_by"""


@router.get("/hms/risks", dependencies=[Depends(module_on)])
def list_risks(conn=Depends(get_conn)):
    return conn.execute(RISK_SELECT + " WHERE r.deleted_at IS NULL ORDER BY lower(r.area), score DESC, r.id").fetchall()


class RiskIn(BaseModel):
    area: str = Field(..., max_length=200)
    hazard: str = Field(..., max_length=2000)
    likelihood: int = Field(..., ge=1, le=5)
    consequence: int = Field(..., ge=1, le=5)
    existing_measures: Optional[str] = Field(None, max_length=4000)
    measure: Optional[str] = Field(None, max_length=4000)
    responsible_id: Optional[int] = None
    deadline_on: Optional[dt.date] = None
    likelihood_after: Optional[int] = Field(None, ge=1, le=5)
    consequence_after: Optional[int] = Field(None, ge=1, le=5)


def _risk_values(conn, body: RiskIn) -> tuple:
    area, hazard = _clean(body.area, 200), _clean(body.hazard, 2000)
    if not area or not hazard:
        raise bad_request("Fill in the area and the hazard")
    after = (body.likelihood_after, body.consequence_after) if body.likelihood_after and body.consequence_after \
        else (None, None)
    return (area, hazard, body.likelihood, body.consequence, _clean(body.existing_measures), _clean(body.measure),
            _staff_ok(conn, body.responsible_id), body.deadline_on, *after)


@router.post("/hms/risks", status_code=201, dependencies=[Depends(module_on)])
def add_risk(body: RiskIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute(
        """INSERT INTO hms_risks (area, hazard, likelihood, consequence, existing_measures, measure, responsible_id,
                                  deadline_on, likelihood_after, consequence_after, created_by)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (*_risk_values(conn, body), me["id"])).fetchone()
    _event(conn, "risk_added", "risk", row["id"], me["id"], {"score": body.likelihood * body.consequence})
    return {"id": row["id"]}


@router.put("/hms/risks/{risk_id}", dependencies=[Depends(module_on)])
def edit_risk(risk_id: int, body: RiskIn, request: Request, conn=Depends(get_conn)):
    """Saving counts as reviewing it today."""
    me = request.state.staff
    _require_editor(conn, me)
    if not conn.execute("SELECT 1 FROM hms_risks WHERE id = %s AND deleted_at IS NULL", (risk_id,)).fetchone():
        raise not_found("Risk")
    conn.execute(
        f"""UPDATE hms_risks SET area = %s, hazard = %s, likelihood = %s, consequence = %s, existing_measures = %s,
                                measure = %s, responsible_id = %s, deadline_on = %s, likelihood_after = %s,
                                consequence_after = %s, reviewed_on = {TODAY}, updated_at = now(), updated_by = %s
             WHERE id = %s""", (*_risk_values(conn, body), me["id"], risk_id))
    _event(conn, "risk_updated", "risk", risk_id, me["id"], {"score": body.likelihood * body.consequence})
    return {"id": risk_id}


class RiskAction(BaseModel):
    action: Literal["reviewed", "measure_done", "measure_undone"]


@router.post("/hms/risks/{risk_id}/action", dependencies=[Depends(module_on)])
def risk_action(risk_id: int, body: RiskAction, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    if body.action == "reviewed":
        sql = f"UPDATE hms_risks SET reviewed_on = {TODAY} WHERE id = %s AND deleted_at IS NULL RETURNING id"
        args: tuple = (risk_id,)
    elif body.action == "measure_done":
        sql = """UPDATE hms_risks SET measure_done_at = now(), measure_done_by = %s
                  WHERE id = %s AND deleted_at IS NULL AND measure IS NOT NULL RETURNING id"""
        args = (me["id"], risk_id)
    else:
        sql = """UPDATE hms_risks SET measure_done_at = NULL, measure_done_by = NULL
                  WHERE id = %s AND deleted_at IS NULL RETURNING id"""
        args = (risk_id,)
    if not conn.execute(sql, args).fetchone():
        raise not_found("Risk")
    _event(conn, f"risk_{body.action}", "risk", risk_id, me["id"])
    return {"id": risk_id}


@router.delete("/hms/risks/{risk_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_risk(risk_id: int, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    if not conn.execute("""UPDATE hms_risks SET deleted_at = now(), deleted_by = %s
                            WHERE id = %s AND deleted_at IS NULL RETURNING id""", (me["id"], risk_id)).fetchone():
        raise not_found("Risk")
    _event(conn, "risk_deleted", "risk", risk_id, me["id"])


# ---------------------------------------------------------------- Today

def attention(conn, staff: dict) -> Optional[dict]:
    """For Today (editors only): deviation reports not closed, and action plan lines past their deadline."""
    if settings.module_hms == "off" or not is_editor(conn, staff):
        return None
    deviations = conn.execute(DEV_SELECT + " WHERE d.status <> 'closed' ORDER BY d.reported_at LIMIT 20").fetchall()
    overdue = [a for a in conn.execute(ACTIONS_SQL).fetchall() if a["overdue"]]
    return {"deviations": [{k: d[k] for k in ("id", "number", "kind", "status", "reported_at", "deadline_on", "overdue")}
                           for d in deviations],
            "overdue": overdue}

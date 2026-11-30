"""HSE: chemical register / stoffkartotek (0.69.0, the user's request: "a chemical database … the sources where the
chemicals are bought … take images of the labels on the products (barcode or other product number) to identify them
and add them to the database"; "if there are Norwegian laws around this … add features accordingly").

The law it follows (shown in the HSE overview through `requirement_items`):
- **Forskrift om utførelse av arbeid kap. 2:** a stoffkartotek of the hazardous chemicals, with the supplier's safety
  data sheet (in Norwegian, with a revision date) and easy access for the employees (§ 2-4). The register may be
  electronic and / or on paper (§ 2-2): a printout is optional (0.69.1; 0.69.0 wrongly required one, the user pointed it
  out; `hms_profile.chem_printed_on` is no longer used). Data sheets revised before 01.01.2023 predate the
  current format (REACH annex II as amended by 2020/878) and are flagged for a new one from the supplier.
- **Exposure register (§ 31-1 ff.):** who works with chemicals that are carcinogenic, mutagenic or toxic to reproduction
  (category 1: H340 / H350 / H360), kept at least 60 years (`hms_exposures`, never deleted by Carbonara).
- **Substitution (produktkontrolloven § 3a, aml. § 4-5):** for CMR, respiratory sensitisers and organ-toxic products the
  employer must consider a less hazardous one (`substitution_on` + note).
- **Risk assessment** of the chemical work (`risk_assessed_on`). Flammable products are totalled, since the fire rules
  (forskrift om håndtering av farlig stoff) have notification limits for larger amounts.

Suppliers' data sheet pages are **sources** (data: name + URL with {q}); the server never searches them. A data sheet is
uploaded, or fetched from a link someone pasted (one public PDF on request). Its text is read (pypdf) for the revision
date, signal word, H statements and UFI, which fill empty fields. A photo of a label is read for barcodes and text
(vinlib) to find the product in the register or start a new one.
"""

import datetime as dt
import io
import ipaddress
import re
import socket
import uuid
from typing import Literal, Optional
from urllib.parse import parse_qs, urlparse

import httpx
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from .. import photostore
from ..common import bad_request, conflict, not_found
from ..config import settings
from ..db import get_conn
from .hms import _clean, _event, _require_editor, _save_file, _serve, _staff_ok, is_editor, module_on

router = APIRouter(tags=["hms"])

OLD_SDS_BEFORE = dt.date(2023, 1, 1)
CMR1 = ("H340", "H350", "H360")
CMR2 = ("H341", "H351", "H361")
SUBSTITUTE = CMR1 + CMR2 + ("H334", "H370", "H372")
FLAMMABLE = ("H220", "H221", "H222", "H223", "H224", "H225", "H226", "H228")

CHEM_SELECT = """SELECT c.*, s.name AS source_name, s.url AS source_url,
                        (SELECT count(*) FROM hms_exposures e WHERE e.chemical_id = c.id
                          AND (e.until_on IS NULL OR e.until_on >= (now() AT TIME ZONE 'Europe/Oslo')::date)) AS exposures_current,
                        (SELECT count(*) FROM hms_exposures e WHERE e.chemical_id = c.id) AS exposures_total
                   FROM hms_chemicals c LEFT JOIN hms_chem_sources s ON s.id = c.source_id"""
FILE_COLS = ("sds_file_key", "sds_ext", "sds_name", "sds_mime", "sds_size", "label_file_key", "label_ext", "label_name",
             "label_mime", "label_size")


def _has(codes: list[str], prefixes: tuple[str, ...]) -> bool:
    return any(c.startswith(p) for c in codes for p in prefixes)


PORTAL_PATH = "/ehs4customers"


def portal_base(url: Optional[str]) -> Optional[tuple[str, Optional[str]]]:
    """A source whose address is a supplier's EHS customer portal (https, path /ehs4customers): (base address, the
    company code from ?company=, if any). Anything else: None (routers/hms_portal.py)."""
    parts = urlparse(url or "")
    if parts.scheme != "https" or not parts.hostname or PORTAL_PATH not in parts.path:
        return None
    path = parts.path[:parts.path.index(PORTAL_PATH) + len(PORTAL_PATH)]
    company = (parse_qs(parts.query).get("company") or [None])[0]
    return f"https://{parts.netloc}{path}", (company.strip() if company and company.strip().isalnum() else None)


def flags(c: dict) -> list[str]:
    """What needs a look on this product (the frontend words them)."""
    codes = c["h_codes"] or []
    hazardous = bool(codes or c["signal_word"])
    out = []
    if not c["sds_file_key"]:
        out.append("no_sds")
    else:
        if c["sds_revised_on"] and c["sds_revised_on"] < OLD_SDS_BEFORE:
            out.append("sds_old")
        if not c["sds_revised_on"]:
            out.append("sds_no_date")
        if c["sds_norwegian"] is False:
            out.append("sds_not_norwegian")
    if _has(codes, CMR1) and not c["exposures_current"]:
        out.append("exposure_missing")
    if _has(codes, SUBSTITUTE) and not c["substitution_on"]:
        out.append("substitution")
    if hazardous and not c["risk_assessed_on"]:
        out.append("risk")
    if c.get("newer_valid_on") or c.get("newer_url"):
        out.append("sds_newer")
    return out


def _public(c: dict) -> dict:
    codes = c["h_codes"] or []
    out = {k: v for k, v in c.items() if k not in FILE_COLS}
    out.update(has_sds=bool(c["sds_file_key"]), sds_name=c["sds_name"], has_label=bool(c["label_file_key"]),
               cmr1=_has(codes, CMR1), cmr2=_has(codes, CMR2), flammable=_has(codes, FLAMMABLE), flags=flags(c),
               source_portal=bool(portal_base(c.get("source_url"))))
    return out


def _get(conn, chem_id: int) -> dict:
    row = conn.execute(CHEM_SELECT + " WHERE c.id = %s", (chem_id,)).fetchone()
    if not row:
        raise not_found("Chemical")
    return row


# ---------------------------------------------------------------- requirements (for hms.requirements)

def requirement_items(conn) -> list[dict]:
    rows = [_public(r) for r in conn.execute(CHEM_SELECT + " WHERE c.deleted_at IS NULL").fetchall()]
    items = []

    def add(key, title, law, status, detail=None, date=None, count=None):
        items.append({"key": key, "title": title, "law": law, "status": status, "detail": detail, "tab": "chemicals",
                      "date": date, "n": count})

    law = "Regulations concerning the performance of work, chapter 2"
    if not rows:
        add("chemicals", "Chemical register (stoffkartotek)", law, "missing",
            "Add the hazardous chemicals you use, with their safety data sheets.")
        return items
    sds = sum(1 for r in rows if {"no_sds", "sds_old", "sds_not_norwegian", "sds_newer"} & set(r["flags"]))
    add("chemicals", "Chemical register (stoffkartotek)", law, "warn" if sds else "ok",
        "{n} product(s) without a current Norwegian safety data sheet." if sds else "{n} product(s), data sheets in place.",
        count=sds or len(rows))
    exposure = sum(1 for r in rows if "exposure_missing" in r["flags"])
    if any(r["cmr1"] for r in rows):
        add("exposure", "Exposure register", "Regulations concerning the performance of work § 31-1",
            "missing" if exposure else "ok",
            "{n} carcinogenic / mutagenic / reprotoxic product(s) with nobody registered as exposed." if exposure
            else "Kept for products that are carcinogenic, mutagenic or toxic to reproduction.", count=exposure)
    subst = sum(1 for r in rows if "substitution" in r["flags"])
    if subst:
        add("substitution", "Consider less hazardous products", "Product Control Act § 3a", "warn",
            "{n} product(s) where a less hazardous alternative should be considered and recorded.", count=subst)
    risk = sum(1 for r in rows if "risk" in r["flags"])
    if risk:
        add("chem_risk", "Risk assessment of the chemicals", "Working Environment Act § 4-5", "warn",
            "{n} hazardous product(s) without a recorded risk assessment.", count=risk)
    return items


# ---------------------------------------------------------------- sources

class SourceIn(BaseModel):
    name: str = Field(..., max_length=120)
    url: Optional[str] = Field(None, max_length=500)
    note: Optional[str] = Field(None, max_length=1000)
    sort: int = 0


def _source_values(body: SourceIn) -> tuple:
    name = _clean(body.name, 120)
    url = _clean(body.url, 500)
    if not name:
        raise bad_request("Give the source a name")
    if url and not re.match(r"^https?://[^\s]+$", url):
        raise bad_request("The address must start with https://")
    return name, url, _clean(body.note, 1000), body.sort


@router.get("/hms/chemical-sources", dependencies=[Depends(module_on)])
def list_sources(conn=Depends(get_conn)):
    return _sources(conn)


def _sources(conn) -> list[dict]:
    """Active sources; portal = a data sheet search Carbonara can use (routers/hms_portal.py)."""
    return [{**s, "portal": bool(portal_base(s["url"]))} for s in conn.execute(
        "SELECT id, name, url, note, sort FROM hms_chem_sources WHERE active ORDER BY sort, lower(name)").fetchall()]


@router.post("/hms/chemical-sources", status_code=201, dependencies=[Depends(module_on)])
def add_source(body: SourceIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute("INSERT INTO hms_chem_sources (name, url, note, sort, created_by) VALUES (%s, %s, %s, %s, %s) "
                       "RETURNING id", (*_source_values(body), me["id"])).fetchone()
    _event(conn, "chem_source_added", "chem_source", row["id"], me["id"])
    return {"id": row["id"]}


@router.put("/hms/chemical-sources/{source_id}", dependencies=[Depends(module_on)])
def edit_source(source_id: int, body: SourceIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    if not conn.execute("UPDATE hms_chem_sources SET name = %s, url = %s, note = %s, sort = %s WHERE id = %s AND active "
                        "RETURNING id", (*_source_values(body), source_id)).fetchone():
        raise not_found("Source")
    return {"id": source_id}


@router.delete("/hms/chemical-sources/{source_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_source(source_id: int, request: Request, conn=Depends(get_conn)):
    """Hidden (products keep pointing to it)."""
    me = request.state.staff
    _require_editor(conn, me)
    if not conn.execute("UPDATE hms_chem_sources SET active = false WHERE id = %s RETURNING id", (source_id,)).fetchone():
        raise not_found("Source")
    _event(conn, "chem_source_removed", "chem_source", source_id, me["id"])


# ---------------------------------------------------------------- products

@router.get("/hms/chemicals", dependencies=[Depends(module_on)])
def list_chemicals(request: Request, q: str = "", gone: bool = False, conn=Depends(get_conn)):
    """Everyone may read the register (the regulation: easy access for the employees)."""
    where, args = ["c.deleted_at IS NOT NULL" if gone else "c.deleted_at IS NULL"], []
    q = q.strip()
    if q:
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        key = re.sub(r"[^A-Z0-9]", "", q.upper())
        where.append("""(c.name ILIKE %s OR c.supplier ILIKE %s OR c.manufacturer ILIKE %s OR c.location ILIKE %s
                         OR c.used_for ILIKE %s OR s.name ILIKE %s
                         OR (%s <> '' AND (regexp_replace(upper(coalesce(c.product_no, '')), '[^A-Z0-9]', '', 'g') LIKE %s
                                         OR c.barcode = %s)))""")
        args += [like] * 6 + [key, f"%{key}%", key]
    rows = [_public(r) for r in conn.execute(CHEM_SELECT + " WHERE " + " AND ".join(where)
                                             + " ORDER BY lower(c.name)", args).fetchall()]
    flammable = sum(float(r["amount"] or 0) for r in rows if r["flammable"]) if not gone else None
    return {"editor": is_editor(conn, request.state.staff), "chemicals": rows, "flammable_amount": flammable,
            "sources": _sources(conn)}


@router.get("/hms/chemicals/{chem_id}", dependencies=[Depends(module_on)])
def get_chemical(chem_id: int, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    editor = is_editor(conn, me)
    out = _public(_get(conn, chem_id))
    out["editor"] = editor
    # The exposure register names people: editors only.
    out["exposures"] = conn.execute(
        """SELECT e.*, coalesce(s.name, e.name) AS display_name FROM hms_exposures e LEFT JOIN staff s ON s.id = e.staff_id
            WHERE e.chemical_id = %s ORDER BY e.until_on IS NOT NULL, e.from_on DESC NULLS LAST, e.id DESC""",
        (chem_id,)).fetchall() if editor else None
    out["sources"] = _sources(conn)
    return out


class ChemicalIn(BaseModel):
    name: str = Field(..., max_length=200)
    product_no: Optional[str] = Field(None, max_length=60)
    barcode: Optional[str] = Field(None, max_length=60)
    source_id: Optional[int] = None
    supplier: Optional[str] = Field(None, max_length=200)
    manufacturer: Optional[str] = Field(None, max_length=200)
    ufi: Optional[str] = Field(None, max_length=40)
    used_for: Optional[str] = Field(None, max_length=500)
    location: Optional[str] = Field(None, max_length=200)
    quantity: Optional[str] = Field(None, max_length=100)
    amount: Optional[float] = Field(None, ge=0, le=10_000_000)
    signal_word: Optional[Literal["danger", "warning"]] = None
    h_codes: list[str] = Field(default_factory=list, max_length=60)
    ppe: Optional[str] = Field(None, max_length=1000)
    sds_revised_on: Optional[dt.date] = None
    risk_assessed_on: Optional[dt.date] = None
    substitution_on: Optional[dt.date] = None
    substitution_note: Optional[str] = Field(None, max_length=2000)
    note: Optional[str] = Field(None, max_length=2000)


H_CODE = re.compile(r"^(EUH|H)(\d{3})([A-Za-z]{0,3})$", re.I)


def _codes(raw: list[str]) -> list[str]:
    """"h225", "H 350 i", "EUH066" → "H225", "H350i", "EUH066" (the letters after the number are kept as written:
    H360Fd ≠ H360FD)."""
    out = []
    for c in raw:
        m = H_CODE.match(re.sub(r"\s+", "", str(c or "")))
        if not m or (m.group(1).upper() == "H" and m.group(2)[0] not in "234"):
            continue
        code = m.group(1).upper() + m.group(2) + m.group(3).replace("I", "i")
        if code not in out:
            out.append(code)
    return out


def _chem_values(conn, body: ChemicalIn) -> tuple:
    name = _clean(body.name, 200)
    if not name:
        raise bad_request("Give the product a name")
    if body.source_id is not None and not conn.execute("SELECT 1 FROM hms_chem_sources WHERE id = %s",
                                                       (body.source_id,)).fetchone():
        raise not_found("Source")
    barcode = re.sub(r"\s", "", body.barcode or "") or None
    return (name, _clean(body.product_no, 60), barcode, body.source_id, _clean(body.supplier, 200),
            _clean(body.manufacturer, 200), _clean(body.ufi, 40), _clean(body.used_for, 500), _clean(body.location, 200),
            _clean(body.quantity, 100), body.amount, body.signal_word, _codes(body.h_codes), _clean(body.ppe, 1000),
            body.sds_revised_on, body.risk_assessed_on, body.substitution_on, _clean(body.substitution_note, 2000),
            _clean(body.note, 2000))


CHEM_FIELDS = ("name, product_no, barcode, source_id, supplier, manufacturer, ufi, used_for, location, quantity, amount, "
               "signal_word, h_codes, ppe, sds_revised_on, risk_assessed_on, substitution_on, substitution_note, note")


@router.post("/hms/chemicals", status_code=201, dependencies=[Depends(module_on)])
def add_chemical(body: ChemicalIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute(f"INSERT INTO hms_chemicals ({CHEM_FIELDS}, created_by) VALUES ({', '.join(['%s'] * 20)}) "
                       "RETURNING id", (*_chem_values(conn, body), me["id"])).fetchone()
    _event(conn, "chemical_added", "chemical", row["id"], me["id"])
    return {"id": row["id"]}


@router.put("/hms/chemicals/{chem_id}", dependencies=[Depends(module_on)])
def edit_chemical(chem_id: int, body: ChemicalIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    _get(conn, chem_id)
    sets = ", ".join(f"{f.strip()} = %s" for f in CHEM_FIELDS.split(","))
    conn.execute(f"UPDATE hms_chemicals SET {sets}, updated_at = now(), updated_by = %s WHERE id = %s",
                 (*_chem_values(conn, body), me["id"], chem_id))
    _event(conn, "chemical_updated", "chemical", chem_id, me["id"])
    return get_chemical(chem_id, request, conn)


class InUseIn(BaseModel):
    in_use: bool


@router.post("/hms/chemicals/{chem_id}/in-use", dependencies=[Depends(module_on)])
def set_in_use(chem_id: int, body: InUseIn, request: Request, conn=Depends(get_conn)):
    """No longer in use = out of the register (kept, with its data sheet, for the history and the exposure register)."""
    me = request.state.staff
    _require_editor(conn, me)
    _get(conn, chem_id)
    conn.execute("UPDATE hms_chemicals SET deleted_at = CASE WHEN %s THEN NULL ELSE coalesce(deleted_at, now()) END, "
                 "deleted_by = CASE WHEN %s THEN NULL ELSE %s END WHERE id = %s",
                 (body.in_use, body.in_use, me["id"], chem_id))
    _event(conn, "chemical_in_use" if body.in_use else "chemical_retired", "chemical", chem_id, me["id"])
    return {"id": chem_id}


@router.delete("/hms/chemicals/{chem_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_chemical(chem_id: int, request: Request, conn=Depends(get_conn)):
    """Delete a product no longer in use for good, with its data sheet and label photo (0.70.3, the user's request).
    Not while it is in use, and never with people in the exposure register (kept at least 60 years, § 31-1)."""
    me = request.state.staff
    _require_editor(conn, me)
    chem = _get(conn, chem_id)
    if not chem["deleted_at"]:
        raise conflict("Mark it as no longer in use first")
    if chem["exposures_total"]:
        raise conflict("This product has people in the exposure register, which must be kept for 60 years: it can't be "
                       "deleted")
    conn.execute("DELETE FROM hms_chemicals WHERE id = %s", (chem_id,))
    _event(conn, "chemical_deleted", "chemical", chem_id, me["id"])
    conn.commit()  # remove the files only once the delete is final
    for key, ext in ((chem["sds_file_key"], chem["sds_ext"]), (chem["label_file_key"], chem["label_ext"])):
        if key:
            photostore.remove({"file_key": key, "original_ext": ext})


# ---------------------------------------------------------------- safety data sheet: upload / link, read the PDF

def read_sds(data: bytes) -> dict:
    """What the PDF text says: revision date, signal word, H statements, UFI, product name, Norwegian or not."""
    try:
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data))
        text = "\n".join((page.extract_text() or "") for page in reader.pages[:10])
    except Exception:
        return {}
    low = text.lower()
    out: dict = {"norwegian": any(w in low for w in ("sikkerhetsdatablad", "revisjonsdato", "faresetning", "farepiktogram"))}
    m = re.search(r"(revisjonsdato|dato for revisjon|revidert dato|revidert|revision date|date of revision)\s*[:.]?\s*"
                  r"(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})", text, re.I)
    m2 = re.search(r"(revisjonsdato|dato for revisjon|revidert dato|revidert|revision date|date of revision)\s*[:.]?\s*"
                   r"(\d{4})-(\d{2})-(\d{2})", text, re.I)
    try:
        if m2:
            out["revised_on"] = dt.date(int(m2.group(2)), int(m2.group(3)), int(m2.group(4))).isoformat()
        elif m:
            y = int(m.group(4))
            out["revised_on"] = dt.date(y + 2000 if y < 100 else y, int(m.group(3)), int(m.group(2))).isoformat()
    except ValueError:
        pass
    s = re.search(r"(varselord|signalord|signal word)\s*[:.]?\s*(fare|advarsel|danger|warning)", text, re.I)
    if s:
        out["signal_word"] = "danger" if s.group(2).lower() in ("fare", "danger") else "warning"
    codes = []
    for c in re.findall(r"\b(EUH\s?\d{3}[A-Z]?|H\s?[2-4]\d{2}(?:[FDfdi]{1,3})?)(?![\d])", text):
        c = c.replace(" ", "")
        if c not in codes:
            codes.append(c)
    out["h_codes"] = codes[:40]
    u = re.search(r"UFI\s*[:.]?\s*([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})", text)
    if u:
        out["ufi"] = u.group(1)
    n = re.search(r"(produktnavn|handelsnavn|produktbetegnelse|product name|trade name)\s*[:.]?\s*([^\n]{2,120})", text, re.I)
    if n:
        out["name"] = n.group(2).strip(" :.")
    return out


def _store_bytes(data: bytes, name: str, folder: str) -> dict:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else "pdf"
    meta = {"file_key": f"hms/{folder}/{dt.datetime.now(dt.timezone.utc):%Y/%m}/{uuid.uuid4().hex}",
            "original_ext": ext, "original_name": name[:200], "mime_type": "application/pdf", "size_bytes": len(data)}
    path = photostore.path_for(meta, "original")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return meta


def _attach_sds(conn, chem: dict, meta: dict, me: dict, url: Optional[str], portal: Optional[dict] = None) -> dict:
    """Store the new data sheet on the product, fill empty hazard fields from its text, remove the old file after commit."""
    data = photostore.path_for(meta, "original").read_bytes() if meta["original_ext"] == "pdf" else b""
    found = read_sds(data) if data else {}
    revised = dt.date.fromisoformat(found["revised_on"]) if found.get("revised_on") else None
    try:
        conn.execute(
            """UPDATE hms_chemicals SET sds_file_key = %s, sds_ext = %s, sds_name = %s, sds_mime = %s, sds_size = %s,
                      sds_added_at = now(), sds_url = %s, sds_revised_on = coalesce(%s, sds_revised_on),
                      sds_norwegian = %s, signal_word = coalesce(signal_word, %s),
                      h_codes = CASE WHEN cardinality(h_codes) = 0 THEN %s::text[] ELSE h_codes END,
                      ufi = coalesce(ufi, %s), portal_file = %s, portal_valid_on = %s, newer_file = NULL,
                      newer_url = NULL, newer_valid_on = NULL, updated_at = now(), updated_by = %s WHERE id = %s""",
            (meta["file_key"], meta["original_ext"], meta["original_name"], meta["mime_type"], meta["size_bytes"], url,
             revised, found.get("norwegian"), found.get("signal_word"), found.get("h_codes") or [],
             found.get("ufi"), (portal or {}).get("file"), (portal or {}).get("valid_on"), me["id"], chem["id"]))
        _event(conn, "chemical_sds", "chemical", chem["id"], me["id"], {"link": bool(url), "read": bool(found)})
    except Exception:
        photostore.remove(meta)
        raise
    conn.commit()
    if chem["sds_file_key"]:
        photostore.remove({"file_key": chem["sds_file_key"], "original_ext": chem["sds_ext"]})
    return found


@router.post("/hms/chemicals/{chem_id}/sds", dependencies=[Depends(module_on)])
def upload_sds(chem_id: int, request: Request, file: UploadFile = File(...), conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    chem = _get(conn, chem_id)
    meta = _save_file(file, "sds")
    if not meta:
        raise bad_request("Choose the data sheet file")
    found = _attach_sds(conn, chem, meta, me, None)
    return {"read": found, "chemical": get_chemical(chem_id, request, conn)}


class SdsLinkIn(BaseModel):
    url: str = Field(..., max_length=1000)


def _public_host(host: str) -> bool:
    """Never fetch from this network (the server sits on the dealer's LAN)."""
    try:
        for info in socket.getaddrinfo(host, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
        return True
    except (socket.gaierror, ValueError):
        return False


def download_pdf(url: str) -> tuple[bytes, str]:
    """One PDF from a public address (never this network, also after redirects; at most MAX_UPLOAD_MB) and a file
    name for it."""
    parts = urlparse(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or not _public_host(parts.hostname):
        raise bad_request("Paste the full https:// address of the data sheet (PDF)")
    limit = settings.max_upload_bytes
    try:
        with httpx.stream("GET", url, timeout=20, follow_redirects=True,
                          headers={"User-Agent": "Carbonara (safety data sheet download)"}) as r:
            if r.status_code != 200:
                raise bad_request(f"The address answered {r.status_code}: open it in the browser and upload the file instead")
            if r.url.host and not _public_host(r.url.host):
                raise bad_request("Paste the full https:// address of the data sheet (PDF)")
            chunks, size = [], 0
            for chunk in r.iter_bytes():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(413, "File too large")
                chunks.append(chunk)
    except httpx.HTTPError:
        raise bad_request("Could not download it: open the address in the browser and upload the file instead")
    data = b"".join(chunks)
    if not data.startswith(b"%PDF"):
        raise bad_request("That address is not a PDF: open it in the browser, download the data sheet and upload it")
    name = (parts.path.rsplit("/", 1)[-1] or "sikkerhetsdatablad")[:150]
    if not name.lower().endswith(".pdf"):
        name += ".pdf"
    return data, name


@router.post("/hms/chemicals/{chem_id}/sds-link", dependencies=[Depends(module_on)])
def sds_from_link(chem_id: int, body: SdsLinkIn, request: Request, conn=Depends(get_conn)):
    """Fetch one data sheet PDF from a link someone pasted (a public document; nothing is searched or crawled)."""
    me = request.state.staff
    _require_editor(conn, me)
    chem = _get(conn, chem_id)
    url = body.url.strip()
    data, name = download_pdf(url)
    meta = _store_bytes(data, name, "sds")
    found = _attach_sds(conn, chem, meta, me, url)
    return {"read": found, "chemical": get_chemical(chem_id, request, conn)}


@router.get("/hms/chemicals/{chem_id}/sds", dependencies=[Depends(module_on)])
def sds_file(chem_id: int, conn=Depends(get_conn)):
    c = _get(conn, chem_id)
    return _serve({"file_key": c["sds_file_key"], "original_ext": c["sds_ext"], "original_name": c["sds_name"],
                   "mime_type": c["sds_mime"]} if c["sds_file_key"] else None)


# ---------------------------------------------------------------- label photo: identify, keep

def article_candidates(text: str, split: bool = False):
    """Product numbers a text may hold, letters + digits only, the likeliest first (0.70.2). A printed number is often
    framed by other text: "Art. 0893 106 3 086" (the word "Art." and a packaging code after the article no.) must also
    try "08931063" and "0893106", not only "ART08931063086". So each run of digit groups gives the whole run and the
    runs of its first groups (at least 6 digits); runs right after "Art." / "Nr." come first. Tokens mixing a few letters
    with digits ("AB-1234") count as they are. split=True: (after "Art.", the rest)."""
    first: list[str] = []
    rest: list[str] = []
    up = (text or "").upper()
    for m in re.finditer(r"\d[\d .\-/]{2,30}\d|\d{4,18}", up):
        groups = re.findall(r"\d+", m.group(0))
        runs = ["".join(groups[:i]) for i in range(len(groups), 0, -1)]
        target = first if re.search(r"(ART|NR)[ .:\-]*$", up[max(0, m.start() - 12):m.start()]) else rest
        for i, c in enumerate(runs):
            if 4 <= len(c) <= 18 and (i == 0 or len(c) >= 6) and c not in first and c not in rest:
                target.append(c)
        # Read without its spaces ("Art.08931063086", 0.70.4): after "Art." also the digits cut shorter, down to 7, since
        # a packaging code may be glued on.
        if target is first and len(groups) == 1 and len(groups[0]) >= 9:
            for n in range(len(groups[0]) - 1, 6, -1):
                if groups[0][:n] not in first:
                    first.append(groups[0][:n])
    for m in re.findall(r"[A-Z0-9][A-Z0-9 .\-/]{2,20}[A-Z0-9]", up):
        key = re.sub(r"[^A-Z0-9]", "", m)
        letters = sum(ch.isalpha() for ch in key)
        if re.match(r"^(ARTNR|ART|NR)\d", key) or key.isdigit() or letters > 4:
            continue  # the digits are covered above; long words are text, not numbers
        if sum(ch.isdigit() for ch in key) >= 4 and 4 <= len(key) <= 18 and key not in first and key not in rest:
            rest.append(key)
    return (first, rest) if split else first + rest


def lookup_candidates(product_no: str) -> list[str]:
    """For a saved product number that may hold more than the article no. ("ART08931063086"): its candidates, then
    the digits cut shorter one at a time (down to 7)."""
    out = article_candidates(product_no)
    digits = re.sub(r"\D", "", product_no or "")
    for n in range(len(digits) - 1, 6, -1):
        if digits[:n] not in out:
            out.append(digits[:n])
    return out[:8]


def _numbers(texts: list[str]) -> list[str]:
    first: list[str] = []
    rest: list[str] = []
    for t in texts:
        a, b = article_candidates(t, split=True)
        first += [c for c in a if c not in first]
        rest += [c for c in b if c not in rest]
    return first + [c for c in rest if c not in first]


def _find(conn, codes: list[str], numbers: list[str], lines: list[str]) -> dict:
    """The register's products for barcodes / product numbers; else the suppliers' data sheet search (portal sources)."""
    keys = list(dict.fromkeys(numbers + [re.sub(r"[^A-Z0-9]", "", c.upper()) for c in codes]))
    keys = [k for k in keys if k]
    matches = conn.execute(
        """SELECT c.id, c.name, c.product_no, c.barcode, c.location, c.sds_file_key IS NOT NULL AS has_sds,
                  c.deleted_at IS NOT NULL AS retired, s.name AS source_name
             FROM hms_chemicals c LEFT JOIN hms_chem_sources s ON s.id = c.source_id
            WHERE c.barcode = ANY(%s)
               OR regexp_replace(upper(coalesce(c.product_no, '')), '[^A-Z0-9]', '', 'g') = ANY(%s)
            ORDER BY c.deleted_at IS NOT NULL, c.name LIMIT 10""", (codes or [""], keys or [""])).fetchall()
    ean = next((c for c in codes if re.fullmatch(r"\d{8}|\d{12,14}", c)), codes[0] if codes else None)
    # The supplier's search knows article numbers, not barcodes (0.70.6, the user's note): never send the scanned codes,
    # nor barcode digits read as text (EAN / GTIN: 12–14 digits, or a scanned code's digits).
    longs = {re.sub(r"[^A-Z0-9]", "", c.upper()) for c in codes} | {n for n in numbers if re.fullmatch(r"\d{12,14}", n)}
    articles = [n for n in numbers if n not in longs and not any(x.startswith(n) for x in longs)]
    portal = None
    if not matches and articles:
        from .hms_portal import identify_lookup
        partial = next((n for n in articles if n.isdigit() and 7 <= len(n) <= 11), None)
        portal = identify_lookup(conn, articles, partial=partial)
    return {"barcodes": codes, "lines": lines, "numbers": numbers[:8], "matches": matches, "portal": portal,
            "guess": {"barcode": ean, "name": lines[0] if lines else None,
                      "product_no": next((n for n in numbers if n != ean), None)}}


def _clean_codes(raw: list[str]) -> list[str]:
    out = []
    for c in raw:
        c = re.sub(r"[\x00-\x1f]", "", str(c or "")).strip()[:80]
        if c and c not in out:
            out.append(c)
    return out[:10]


@router.post("/hms/chemicals/identify", dependencies=[Depends(module_on)])
def identify(file: UploadFile = File(...), mode: str = Form("full"), conn=Depends(get_conn)):
    """Read a photo of a label: barcodes and text, then find the product. Nothing is stored. mode "barcode" = barcodes
    only (fast; the live camera on devices without the browser's own barcode reader sends a frame now and then)."""
    from PIL import Image, ImageOps

    from .. import vinlib
    data = file.file.read(settings.max_upload_bytes + 1)
    if len(data) > settings.max_upload_bytes:
        raise HTTPException(413, "File too large")
    try:
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    except Exception:
        raise bad_request("Could not read the photo")
    if max(img.size) > 2400:
        img.thumbnail((2400, 2400))
    codes = _clean_codes(vinlib._barcodes(img) + vinlib._barcodes(img.convert("L")))
    if mode == "barcode":
        if not codes:
            return {"barcodes": [], "lines": [], "numbers": [], "matches": [], "portal": None, "guess": {}}
        return _find(conn, codes, [], [])
    items = _read_text(img)
    texts = _texts(items)
    # A label photographed at a slant (0.70.6, the user's test photos): the text reader splits the art. no. or drops a
    # digit, and the barcode isn't found. Turn the picture so the "Art." line (else the tallest text) lies level and
    # read it again; the level reading comes first.
    angle = _line_angle(items)
    if angle is not None and abs(angle) > 5:
        turned = img.rotate(angle, expand=True, fillcolor=(255, 255, 255))
        codes = _clean_codes(codes + vinlib._barcodes(turned) + vinlib._barcodes(turned.convert("L")))
        level = _read_text(turned)
        if level:
            texts = _texts(level) + texts
            items = level + items
    lines = list(dict.fromkeys(i["text"].strip() for i in sorted(items, key=lambda i: -i["height"])))[:15]
    return _find(conn, codes, _numbers(texts), lines)


ART_WORD = re.compile(r"\b(ART|ARTNR|NR)\b")  # "Art.", "Art.-Nr.", "Nr." in a label's text


def _read_text(img) -> list[dict]:
    from .. import vinlib
    try:
        items = vinlib.scene_text(img, log_text=False)
    except Exception:
        return []
    return [i for i in items if i["score"] >= 0.6 and len(i["text"].strip()) >= 1]


def _texts(items: list[dict]) -> list[str]:
    """The texts to look for numbers in: largest first (the article no. is usually printed big and bold), then the
    same line put together from its pieces ("Art." + "0893" + "106 3")."""
    from .. import vinlib
    big = [i for i in sorted(items, key=lambda i: -i["height"]) if len(i["text"].strip()) >= 2]
    joined = sorted(vinlib.joined_lines([i for i in items if i["height"] > 0]), key=lambda i: (-i["height"], -len(i["text"])))
    return [i["text"] for i in joined if ART_WORD.search(i["text"].upper())] + [i["text"] for i in big] + \
        [i["text"] for i in joined]


def _line_angle(items: list[dict]) -> Optional[float]:
    """The reading direction (degrees in the picture, y down) of the "Art." text, else of the tallest text."""
    import math
    art = [i for i in items if ART_WORD.search(i["text"].upper())]
    pick = max(art or items, key=lambda i: i["height"], default=None)
    if not pick:
        return None
    return math.degrees(math.atan2(pick["uy"], pick["ux"]))


class FindIn(BaseModel):
    codes: list[str] = Field(default_factory=list, max_length=10)
    text: Optional[str] = Field(None, max_length=200)


@router.post("/hms/chemicals/find", dependencies=[Depends(module_on)])
def find(body: FindIn, conn=Depends(get_conn)):
    """Barcodes read by the browser's own reader (live camera), and / or a typed article number."""
    numbers = _numbers([body.text]) if body.text else []
    return _find(conn, _clean_codes(body.codes), numbers, [])


@router.post("/hms/chemicals/{chem_id}/label", dependencies=[Depends(module_on)])
def upload_label(chem_id: int, request: Request, file: UploadFile = File(...), conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    chem = _get(conn, chem_id)
    meta = _save_file(file, "labels")
    if not meta:
        raise bad_request("Choose a photo")
    try:
        conn.execute("""UPDATE hms_chemicals SET label_file_key = %s, label_ext = %s, label_name = %s, label_mime = %s,
                               label_size = %s WHERE id = %s""",
                     (meta["file_key"], meta["original_ext"], meta["original_name"], meta["mime_type"], meta["size_bytes"],
                      chem_id))
    except Exception:
        photostore.remove(meta)
        raise
    conn.commit()
    if chem["label_file_key"]:
        photostore.remove({"file_key": chem["label_file_key"], "original_ext": chem["label_ext"]})
    return {"id": chem_id}


@router.get("/hms/chemicals/{chem_id}/label", dependencies=[Depends(module_on)])
def label_file(chem_id: int, conn=Depends(get_conn)):
    c = _get(conn, chem_id)
    return _serve({"file_key": c["label_file_key"], "original_ext": c["label_ext"], "original_name": c["label_name"],
                   "mime_type": c["label_mime"]} if c["label_file_key"] else None)


# ---------------------------------------------------------------- exposure register

class ExposureIn(BaseModel):
    staff_id: Optional[int] = None
    name: Optional[str] = Field(None, max_length=200)
    from_on: Optional[dt.date] = None
    until_on: Optional[dt.date] = None
    task: Optional[str] = Field(None, max_length=500)
    frequency: Optional[str] = Field(None, max_length=200)
    measures: Optional[str] = Field(None, max_length=1000)


def _exposure_values(conn, body: ExposureIn) -> tuple:
    staff_id = _staff_ok(conn, body.staff_id)
    name = None if staff_id else _clean(body.name, 200)
    if not staff_id and not name:
        raise bad_request("Choose a person or type a name")
    if body.from_on and body.until_on and body.until_on < body.from_on:
        raise bad_request("The end date must be after the start date")
    return (staff_id, name, body.from_on, body.until_on, _clean(body.task, 500), _clean(body.frequency, 200),
            _clean(body.measures, 1000))


@router.post("/hms/chemicals/{chem_id}/exposures", status_code=201, dependencies=[Depends(module_on)])
def add_exposure(chem_id: int, body: ExposureIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    _get(conn, chem_id)
    row = conn.execute("""INSERT INTO hms_exposures (chemical_id, staff_id, name, from_on, until_on, task, frequency,
                                                     measures, created_by)
                          VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
                       (chem_id, *_exposure_values(conn, body), me["id"])).fetchone()
    _event(conn, "exposure_added", "chemical", chem_id, me["id"], {"exposure_id": row["id"]})
    return {"id": row["id"]}


@router.put("/hms/exposures/{exp_id}", dependencies=[Depends(module_on)])
def edit_exposure(exp_id: int, body: ExposureIn, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    row = conn.execute("""UPDATE hms_exposures SET staff_id = %s, name = %s, from_on = %s, until_on = %s, task = %s,
                                 frequency = %s, measures = %s WHERE id = %s RETURNING chemical_id""",
                       (*_exposure_values(conn, body), exp_id)).fetchone()
    if not row:
        raise not_found("Exposure")
    _event(conn, "exposure_updated", "chemical", row["chemical_id"], me["id"], {"exposure_id": exp_id})
    return {"id": exp_id}


@router.delete("/hms/exposures/{exp_id}", status_code=204, dependencies=[Depends(module_on)])
def delete_exposure(exp_id: int, request: Request, conn=Depends(get_conn)):
    """Admins only, for a row made by mistake: the register must otherwise be kept for 60 years."""
    me = request.state.staff
    if not me["is_admin"]:
        raise HTTPException(403, "Only an administrator can do this")
    row = conn.execute("DELETE FROM hms_exposures WHERE id = %s RETURNING chemical_id", (exp_id,)).fetchone()
    if not row:
        raise not_found("Exposure")
    _event(conn, "exposure_deleted", "chemical", row["chemical_id"], me["id"], {"exposure_id": exp_id})

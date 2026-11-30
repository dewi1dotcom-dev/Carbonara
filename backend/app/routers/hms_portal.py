"""HSE chemical register: safety data sheets from a supplier's EHS customer portal (0.70.0, the user's request: "scan a
product to find its datablad and add it to Carbonara … activates when adding the link as a source").

**Which portal:** a chemical source whose address is an https address with the path `/ehs4customers` (the portal
software one supplier uses; the address itself is data on the Sources card, never in code). `?company=<code>` in the
address picks that company's documents first. The portal's own search is used, as its page does:
`POST <base>/api/materials` `{countryIsoCode: "NO", language: "no", searchValues: [article no.], onlyExactMatches}` →
a list of products (`productNameLocal`, `articleSearchNumber`, `companyCode`, `validityDate`, `documentContainers` per
language → `typeContainers` per document type → `documents` with `companyName`, `fileName`, `fileUrl` relative to the
base). The data sheet = type "SDS" (or a type with "SDB" / "SDS" in it), Norwegian first, the preferred company first,
the newest "valid from" first. It has no EAN, so a label is found by the article number printed on it.

**Only on a person's action, plus a gentle monthly check:** a scan, "Get from …", "Check for a newer data sheet", and the
worker's `check_due` (products from such a source not checked for 30 days, at most 40 a day, 2 s apart). The portal's
search is undocumented and may change: any failure falls back to opening the source's page (`{q}` link).
"""

import datetime as dt
import logging
import re
import time
from typing import Optional
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from ..common import bad_request, conflict, not_found
from ..db import get_conn
from .hms import _event, _require_editor, module_on
from .hms_chemicals import (_attach_sds, _get, _public_host, _store_bytes, download_pdf,
                            get_chemical, lookup_candidates, portal_base)

router = APIRouter(tags=["hms"])
log = logging.getLogger("carbonara.hms_portal")

CHECK_DAYS = 30
CHECK_PER_DAY = 40
CHECK_PAUSE_S = 2


class PortalError(Exception):
    pass


def _source(conn, source_id: int) -> dict:
    row = conn.execute("SELECT * FROM hms_chem_sources WHERE id = %s AND active", (source_id,)).fetchone()
    if not row:
        raise not_found("Source")
    if not portal_base(row["url"]):
        raise bad_request("This source has no data sheet search Carbonara can use")
    return row


def portal_sources(conn) -> list[dict]:
    return [s for s in conn.execute("SELECT * FROM hms_chem_sources WHERE active ORDER BY sort, lower(name)").fetchall()
            if portal_base(s["url"])]


def _date(value) -> Optional[str]:
    try:
        return dt.date.fromisoformat(str(value)[:10]).isoformat()
    except (ValueError, TypeError):
        return None


def _is_sds(doc_type: str) -> int:
    """0 = not a data sheet; 2 = "SDS"; 1 = another data sheet type (e.g. "IND_SDB_NO")."""
    t = (doc_type or "").upper()
    if t == "SDS":
        return 2
    return 1 if ("SDB" in t or "SDS" in t) else 0


def lookup(source: dict, values: list[str], exact: bool = True) -> list[dict]:
    """The portal's products for these article numbers, best first; each with its best data sheet."""
    base, company = portal_base(source["url"])
    host = urlparse(base).hostname
    if not _public_host(host):
        raise PortalError("not a public address")
    values = [v for v in dict.fromkeys(v.strip() for v in values if v and v.strip())][:8]
    if not values:
        return []
    try:
        r = httpx.post(f"{base}/api/materials", timeout=15,
                       json={"countryIsoCode": "NO", "language": "no", "searchValues": values, "onlyExactMatches": exact},
                       headers={"Accept": "application/json", "User-Agent": "Carbonara (safety data sheet lookup)"})
        r.raise_for_status()
        items = r.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise PortalError(type(exc).__name__)
    if not isinstance(items, list):
        raise PortalError("unexpected answer")
    out: dict[tuple, dict] = {}
    for m in items:
        if not isinstance(m, dict):
            continue
        best = None
        for lang_box in m.get("documentContainers") or []:
            lang = lang_box.get("languageIsoCode")
            for type_box in lang_box.get("typeContainers") or []:
                kind = _is_sds(type_box.get("documentType"))
                if not kind:
                    continue
                for d in type_box.get("documents") or []:
                    if not d.get("fileUrl"):
                        continue
                    rank = (lang == "no", kind)
                    if best is None or rank > best["rank"]:
                        best = {"rank": rank, "language": lang, "doc_type": type_box.get("documentType"),
                                "company_name": d.get("companyName"), "file": d.get("fileName") or d["fileUrl"],
                                "url": f"{base}/{str(d['fileUrl']).lstrip('/')}"}
        if not best:
            continue
        article = (m.get("articleSearchNumber") or "").strip()
        result = {
            "article": article, "name": (m.get("productNameLocal") or "").strip() or article,
            "company_code": str(m.get("companyCode") or ""), "company_name": best["company_name"],
            "valid_on": _date(m.get("validityDate")), "language": best["language"], "doc_type": best["doc_type"],
            "file": best["file"], "url": best["url"], "norwegian": best["language"] == "no",
        }
        key = (re.sub(r"[^A-Z0-9]", "", article.upper()), result["company_code"])
        if key not in out or (result["valid_on"] or "") > (out[key]["valid_on"] or ""):
            out[key] = result
    results = list(out.values())
    results.sort(key=lambda x: (company is not None and x["company_code"] == company, x["norwegian"], x["valid_on"] or ""),
                 reverse=True)
    # Then (stable) the product of the first number searched first: the likeliest reading of the label.
    order = [re.sub(r"[^A-Z0-9]", "", v.upper()) for v in values]
    results.sort(key=lambda x: next((i for i, k in enumerate(order) if k == re.sub(r"[^A-Z0-9]", "", x["article"].upper())),
                                    len(order)))
    return results


def identify_lookup(conn, numbers: list[str], partial: Optional[str] = None) -> Optional[dict]:
    """For the label scan: the first portal source that knows one of the numbers read (None = no portal source). When
    none does, `partial` (the likeliest number, maybe missing its last digits, e.g. "0893106" of "0893 106 3") goes to
    the portal's loose search, which lists the products whose number starts with it ("partial": the person picks)."""
    sources = portal_sources(conn)
    if not sources or not numbers:
        return None
    for s in sources:
        try:
            results = lookup(s, numbers)
        except PortalError as exc:
            return {"source_id": s["id"], "source_name": s["name"], "results": [], "error": str(exc)}
        if results:
            return {"source_id": s["id"], "source_name": s["name"], "results": results[:6]}
    if partial:
        for s in sources:
            try:
                results = lookup(s, [partial], exact=False)
            except PortalError:
                continue
            if results:
                return {"source_id": s["id"], "source_name": s["name"], "results": results[:12], "partial": partial}
    return {"source_id": sources[0]["id"], "source_name": sources[0]["name"], "results": []}


# ---------------------------------------------------------------- endpoints

class LookupIn(BaseModel):
    source_id: int
    article: str = Field(..., max_length=60)


@router.post("/hms/chemical-portal/lookup", dependencies=[Depends(module_on)])
def portal_lookup(body: LookupIn, conn=Depends(get_conn)):
    source = _source(conn, body.source_id)
    try:
        results = lookup(source, [body.article])
        if not results:
            results = lookup(source, [body.article], exact=False)[:10]
    except PortalError:
        raise bad_request("The supplier's data sheet search did not answer: open their page instead")
    return {"source_id": source["id"], "source_name": source["name"], "results": results}


class FromPortalIn(BaseModel):
    source_id: int
    article: str = Field(..., max_length=60)
    name: str = Field(..., max_length=200)
    url: str = Field(..., max_length=1000)
    file: Optional[str] = Field(None, max_length=200)
    valid_on: Optional[dt.date] = None
    norwegian: Optional[bool] = None
    barcode: Optional[str] = Field(None, max_length=60)   # the barcode scanned on the product, kept for next time


def _check_url(source: dict, url: str) -> None:
    """The data sheet must come from the source's own portal."""
    base, _ = portal_base(source["url"])
    if not url.startswith(base + "/"):
        raise bad_request("That data sheet is not from this source")


def _take_sheet(conn, chem: dict, source: dict, body_url: str, file: Optional[str], valid_on: Optional[dt.date],
                me: dict) -> dict:
    _check_url(source, body_url)
    data, _ = download_pdf(body_url)
    meta = _store_bytes(data, f"sikkerhetsdatablad {chem['product_no'] or chem['name']}.pdf"[:150], "sds")
    return _attach_sds(conn, chem, meta, me, body_url, portal={"file": file, "valid_on": valid_on})


@router.post("/hms/chemical-portal/add", status_code=201, dependencies=[Depends(module_on)])
def add_from_portal(body: FromPortalIn, request: Request, conn=Depends(get_conn)):
    """A new product from the portal's answer, with its data sheet fetched and read."""
    me = request.state.staff
    _require_editor(conn, me)
    source = _source(conn, body.source_id)
    _check_url(source, body.url)
    key = re.sub(r"[^A-Z0-9]", "", body.article.upper())
    dup = conn.execute("""SELECT id FROM hms_chemicals WHERE deleted_at IS NULL AND source_id = %s
                           AND regexp_replace(upper(coalesce(product_no, '')), '[^A-Z0-9]', '', 'g') = %s""",
                       (source["id"], key)).fetchone()
    if dup:
        raise conflict("This product is already in the register")
    barcode = re.sub(r"\s", "", body.barcode or "") or None
    row = conn.execute("""INSERT INTO hms_chemicals (name, product_no, barcode, source_id, created_by)
                          VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                       (body.name.strip()[:200] or body.article, body.article.strip()[:60], barcode, source["id"],
                        me["id"])).fetchone()
    _event(conn, "chemical_added", "chemical", row["id"], me["id"], {"portal": True})
    chem = _get(conn, row["id"])
    found = _take_sheet(conn, chem, source, body.url, body.file, body.valid_on, me)  # commits
    conn.execute("UPDATE hms_chemicals SET portal_checked_at = now() WHERE id = %s", (row["id"],))
    return {"id": row["id"], "read": found}


def check(conn, chem_id: int) -> dict:
    """Ask the portal for the product's data sheet; remember a newer one (or that there is none)."""
    chem = _get(conn, chem_id)
    if not chem["source_id"] or not chem["product_no"]:
        raise bad_request("This product has no source with a data sheet search, or no product number")
    source = _source(conn, chem["source_id"])
    try:
        results = lookup(source, [chem["product_no"], *lookup_candidates(chem["product_no"])])
    except PortalError as exc:
        conn.execute("UPDATE hms_chemicals SET portal_checked_at = now(), portal_error = %s WHERE id = %s",
                     (str(exc)[:200], chem_id))
        return {"error": True}
    best = results[0] if results else None
    if best and best["article"]:
        _correct_number(conn, chem, best)
    # Compared with the portal sheet in use, else with the revision date of a sheet uploaded by hand.
    current = chem["portal_valid_on"] or (None if chem["portal_file"] else chem["sds_revised_on"])
    newer = None
    if best and best["file"] != chem["portal_file"] and (
            not chem["sds_file_key"] or not current or (best["valid_on"] or "") > current.isoformat()):
        newer = best
    conn.execute("""UPDATE hms_chemicals SET portal_checked_at = now(), portal_error = NULL,
                           newer_file = %s, newer_url = %s, newer_valid_on = %s WHERE id = %s""",
                 (newer and newer["file"], newer and newer["url"],
                  dt.date.fromisoformat(newer["valid_on"]) if newer and newer["valid_on"] else None, chem_id))
    return {"found": bool(best), "newer": newer}


def _key(text: Optional[str]) -> str:
    return re.sub(r"[^A-Z0-9]", "", (text or "").upper())


def _correct_number(conn, chem: dict, best: dict) -> None:
    """The portal found the product under another form of its number (e.g. "ART08931063086" → "0893 106 3"): save the
    portal's article no.; a name that is only that number (typed or read from the label) gets the portal's name."""
    if _key(chem["product_no"]) == _key(best["article"]):
        return
    name_is_number = re.sub(r"^(ARTNR|ART|NR)", "", _key(chem["name"])) in (
        _key(chem["product_no"]), re.sub(r"^(ARTNR|ART|NR)", "", _key(chem["product_no"])))
    conn.execute("UPDATE hms_chemicals SET product_no = %s, name = CASE WHEN %s THEN %s ELSE name END WHERE id = %s",
                 (best["article"][:60], name_is_number, best["name"][:200], chem["id"]))
    _event(conn, "chemical_number_corrected", "chemical", chem["id"], None, {"name": name_is_number})


@router.post("/hms/chemicals/{chem_id}/portal-check", dependencies=[Depends(module_on)])
def portal_check(chem_id: int, request: Request, conn=Depends(get_conn)):
    me = request.state.staff
    _require_editor(conn, me)
    result = check(conn, chem_id)
    if result.get("error"):
        raise bad_request("The supplier's data sheet search did not answer: open their page instead")
    return {**result, "chemical": get_chemical(chem_id, request, conn)}


@router.post("/hms/chemicals/{chem_id}/portal-update", dependencies=[Depends(module_on)])
def portal_update(chem_id: int, request: Request, conn=Depends(get_conn)):
    """Take the newer data sheet the check found (or the portal's current one when the product has none from it)."""
    me = request.state.staff
    _require_editor(conn, me)
    chem = _get(conn, chem_id)
    if not chem["newer_url"]:
        check(conn, chem_id)
        chem = _get(conn, chem_id)
    if not chem["newer_url"]:
        raise bad_request("No newer data sheet found at the supplier")
    source = _source(conn, chem["source_id"])
    found = _take_sheet(conn, chem, source, chem["newer_url"], chem["newer_file"], chem["newer_valid_on"], me)
    _event(conn, "chemical_sds_portal", "chemical", chem_id, me["id"], {"valid_on": chem["newer_valid_on"]})
    return {"read": found, "chemical": get_chemical(chem_id, request, conn)}


# ---------------------------------------------------------------- worker (sync_worker.housekeeping)

def check_due(conn_factory) -> int:
    """Monthly: products from a portal source not checked for CHECK_DAYS. conn_factory() = a new connection each."""
    with conn_factory() as conn:
        ids = [r["id"] for r in conn.execute(
            """SELECT c.id, s.url FROM hms_chemicals c JOIN hms_chem_sources s ON s.id = c.source_id AND s.active
                WHERE c.deleted_at IS NULL AND c.product_no IS NOT NULL
                  AND (c.portal_checked_at IS NULL OR c.portal_checked_at < now() - make_interval(days => %s))
                ORDER BY c.portal_checked_at NULLS FIRST LIMIT 200""", (CHECK_DAYS,)).fetchall()
            if portal_base(r["url"])][:CHECK_PER_DAY]
    for chem_id in ids:
        try:
            with conn_factory() as conn:
                check(conn, chem_id)
        except Exception:
            log.exception("chemical %s: portal check failed", chem_id)
        time.sleep(CHECK_PAUSE_S)
    return len(ids)

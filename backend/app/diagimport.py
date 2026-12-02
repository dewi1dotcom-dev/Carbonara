"""Diagnostic reports from a folder onto work orders (0.79.0; migration 075).

The user's request: a brand requires two PDF reports when parts are programmed or replaced, each read out before and
after the work. The diagnostic programs save them in a folder; Carbonara keeps checking it, recognises new files, and
files them on the work order of the car (VIN) under the right requirement (report type + before / after).

Everything brand specific is data on the brand's documentation set (routers/doc_requirements.py):
- the folder: a sub-folder of DIAG_ROOT (the server's diagnostics folder, mounted into the worker: docker-compose.yml
  `DIAG_DIR`), and "import on"; only files changed after it was switched on (`import_since`) are taken.
- per document requirement: `auto_match` (words found in the file's text or name, alternatives separated by commas, e.g.
  "VDSIII, VDS") and `stage` (before / after).

Reading a file (`read_report`), cheapest first: the file name, then the PDF's text (pypdf, first pages), then OCR of the
first page (pypdfium2 + RapidOCR; some reports are printed to PDF as pictures only). From it: the report type (the
requirement whose words are found: in the text first, the longest match wins), the VIN (a valid 17-character VIN, the
name first), the print time ("Print time: 2026/10/21 10:12:35"), and before / after from words in the file name
(før / foer / before, etter / after). Without a stage in the name, the first report of that type on the work order is
"before" and the next "after" (files are handled oldest print time first).

Matching (`matches`): open / in progress work orders on a car with that VIN to which this brand's set applies; when there
are none, any open / in progress work order of the car (0.80.0: the same reports are made at PDIs and services). Exactly
one → filed at once (`work_order_files`, with `requirement_id` only when the set applies, else under Photos and
documents; `created_by` NULL, history `file_added` {auto: true}). None or several, or no VIN → `waiting` on
#/diag-reports (routers/diag_reports.py), where staff pick the work order or discard it; waiting files are matched again
every round, so one goes on by itself once its work order exists. A PDF of no known type is
`ignored` (not copied). A file is known by its name, size and time. Report texts are never logged.

The folder (0.80.0, the user's request; before, it was only read):
- Renamed when filed (System → Diagnostic reports → `diag_rename`): one program puts the VIN in the name, the other
  always uses the same name. A filed report is called "<reg. no.> <report> før|etter <ddmmyy> <VIN>.pdf" (`nice_name`)
  on the work order and in the folder. Filing may happen in the app (staff on #/diag-reports), which has no folder, so
  `attach` only sets `new_name` and the worker renames the file in its next round (`_rename_files`). Waiting reports are named too (`_name_waiting`; reg. no. from a car in Carbonara with the VIN, before / after guessed from earlier reports that day), so a program that always uses the same name never overwrites one; `file_name` then
  holds the new name, so the file is still known and never taken twice. Renaming keeps the file's time.
- Cleaned up (`diag_keep_days`, 0 = never): files of any kind directly in a brand's folder older than that (by the
  file's time) are deleted. Carbonara keeps its own copy of every filed or waiting report.
"""
import datetime as dt
import logging
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

import psycopg
from psycopg.types.json import Jsonb

from . import photostore, vinlib
from .config import settings
from .routers.doc_requirements import applicable_set

log = logging.getLogger("carbonara.diagimport")

MAX_PER_ROUND = 20          # new files read per round (OCR takes a few seconds each)
SETTLE_SECONDS = 30         # a file changed this recently may still be being written
KEEP_DONE_DAYS = 90         # rows for discarded / ignored files are forgotten after this
VIN_RE = re.compile(r"[A-HJ-NPR-Z0-9]{17}")
BEFORE_RE = re.compile(r"(?<![a-zæøå])(før|foer|before)(?![a-zæøå])", re.I)
AFTER_RE = re.compile(r"(?<![a-zæøå])(etter|after)(?![a-zæøå])", re.I)
PRINTED_RE = re.compile(r"print\s*time\s*:?\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\D{1,3}(\d{1,2}):(\d{2})(?::(\d{2}))?", re.I)
OSLO = ZoneInfo("Europe/Oslo")   # the reports' print times are local


def root() -> Path:
    return Path(os.environ.get("DIAG_ROOT", "/data/diagnostics"))


def folder_for(sub: Optional[str]) -> Path:
    """The brand's folder: a sub-folder of DIAG_ROOT (never outside it)."""
    base = root().resolve()
    parts = [p for p in re.split(r"[\\/]+", sub or "") if p and p not in (".", "..")]
    path = base.joinpath(*parts).resolve() if parts else base
    if path != base and base not in path.parents:
        raise ValueError("outside the diagnostics folder")
    return path


def norm(text: Optional[str]) -> str:
    return re.sub(r"[^a-z0-9]", "", (text or "").lower())


def alternatives(auto_match: Optional[str]) -> list[str]:
    return [a for a in (norm(x) for x in re.split(r"[,;|]", auto_match or "")) if len(a) >= 2]


# ---------------------------------------------------------------- reading a file

def _pdf_text(path: Path, pages: int = 3) -> str:
    try:
        from pypdf import PdfReader
        reader = PdfReader(str(path))
        return "\n".join((reader.pages[i].extract_text() or "") for i in range(min(pages, len(reader.pages))))
    except Exception:
        log.warning("PDF text of a diagnostic report could not be read", exc_info=True)
        return ""


def _ocr_text(path: Path) -> str:
    try:
        import pypdfium2 as pdfium
        from .pdisheet import _pdfium_lock
        with _pdfium_lock:
            pdf = pdfium.PdfDocument(str(path))
            try:
                page = pdf[0]
                img = page.render(scale=1500 / page.get_width()).to_pil().convert("RGB")
            finally:
                pdf.close()
        items = vinlib.scene_text(img, log_text=False)
        items.sort(key=lambda i: (round(i["cy"] / 12), i["cx"]))
        return "\n".join(i["text"] for i in items)
    except Exception:
        log.warning("OCR of a diagnostic report failed", exc_info=True)
        return ""


def _vin(text: str) -> Optional[str]:
    for m in VIN_RE.finditer(text.upper()):
        v = m.group(0)
        if vinlib.is_valid_format(v) and any(c.isdigit() for c in v) and any(c.isalpha() for c in v):
            return v
    return None


def _report_type(groups: dict[str, list[str]], text_n: str, name_n: str) -> Optional[str]:
    """The group (auto_match text) whose words are found: in the content first, then the name; longest match wins."""
    for hay in (text_n, name_n):
        best = None
        for group, alts in groups.items():
            for a in alts:
                if a in hay and (best is None or len(a) > best[1]):
                    best = (group, len(a))
        if best:
            return best[0]
    return None


def _printed(text: str) -> Optional[dt.datetime]:
    m = PRINTED_RE.search(text)
    if not m:
        return None
    y, mo, d, hh, mm, ss = (int(x) if x else 0 for x in m.groups())
    try:
        return dt.datetime(y, mo, d, hh, mm, ss, tzinfo=OSLO)
    except ValueError:
        return None


def read_report(path: Path, groups: dict[str, list[str]]) -> dict:
    """What the file is: {report, vin, stage, printed_at, read_by}. report None = not one of the brand's reports."""
    name = path.name
    stage = "before" if BEFORE_RE.search(name) else "after" if AFTER_RE.search(name) else None
    name_n = norm(name)
    vin = _vin(name)
    # The content is always read: it says the type for certain (renamed files may not) and gives the print time.
    read_by = "name"
    text = _pdf_text(path)
    if norm(text):
        read_by = "text"
    else:   # printed to PDF as pictures only
        text = _ocr_text(path)
        if text:
            read_by = "ocr"
    report = _report_type(groups, norm(text), name_n)
    vin = vin or _vin(text.replace(" ", "")) or _vin(text)
    return {"report": report, "vin": vin, "stage": stage, "printed_at": _printed(text), "read_by": read_by}


# ---------------------------------------------------------------- matching and filing

def matches(conn, set_id: int, vin: Optional[str]) -> list[int]:
    """The work orders a report of this car can go on: the open / in progress ones on a car with this VIN to which this
    brand's set applies (warranty / recall: filed under its requirement); when there are none, any open / in progress
    work order of the car (0.80.0, the user's choice: the same reports are made at PDIs and services; filed under
    Photos and documents, no requirement)."""
    if not vin:
        return []
    rows = conn.execute(
        """SELECT w.id FROM work_orders w LEFT JOIN vehicles v ON v.id = w.vehicle_id
             LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id
            WHERE w.status IN ('open', 'in_progress') AND coalesce(cc.vin, v.vin) = %s
            ORDER BY w.created_at DESC""", (vin,)).fetchall()
    ids = [r["id"] for r in rows]
    mine = [i for i in ids if _set_applies(conn, i, set_id)]
    return mine or ids


def _set_applies(conn, wo_id: int, set_id: int) -> bool:
    s = applicable_set(conn, wo_id)
    return bool(s and s["id"] == set_id)


def _items(conn, set_id: int) -> list[dict]:
    return conn.execute("""SELECT id, auto_match, stage FROM doc_requirement_items
                            WHERE set_id = %s AND active AND kind = 'document' AND coalesce(auto_match, '') <> ''
                            ORDER BY sort, id""", (set_id,)).fetchall()


def groups_for(conn, set_id: int) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for it in _items(conn, set_id):
        alts = alternatives(it["auto_match"])
        if alts:
            out.setdefault(norm(it["auto_match"]), alts)
    return out


def attach(conn, imp: dict, wo_id: int, staff_id: Optional[int] = None, stage: Optional[str] = None) -> dict:
    """File the import on the work order: under its requirement when the brand's set applies to the work order, else
    (a PDI, a service …) under Photos and documents. Returns the updated import row."""
    group = [it for it in _items(conn, imp["set_id"]) if norm(it["auto_match"]) == imp["report"]]
    if not group:
        raise ValueError("The report type is no longer one of the brand's requirements")
    applies = _set_applies(conn, wo_id, imp["set_id"])
    stage_from = "staff" if stage else ("name" if imp["stage"] else "order")
    stage = stage or imp["stage"]
    if not stage:   # the first report of this type on the work order is "before", the next "after"
        if applies:
            before_ids = [it["id"] for it in group if it["stage"] == "before"]
            had = before_ids and conn.execute(
                "SELECT 1 FROM work_order_files WHERE work_order_id = %s AND requirement_id = ANY (%s)",
                (wo_id, before_ids)).fetchone()
        else:
            had = conn.execute("SELECT 1 FROM diag_imports WHERE work_order_id = %s AND report = %s "
                               "AND status = 'imported' AND id <> %s", (wo_id, imp["report"], imp["id"])).fetchone()
        stage = "after" if had else "before"
    item = ((next((it for it in group if it["stage"] == stage), None)
             or next((it for it in group if not it["stage"]), None) or group[0]) if applies else None)
    req_id = item["id"] if item else None
    new_name = (nice_name(conn, imp, _report_word(group[0]["auto_match"]), stage, wo_id)
                if settings.diag_rename == "on" else None)
    path = photostore.path_for({"file_key": imp["file_key"], "original_ext": "pdf"}, "original")
    size = path.stat().st_size if path.is_file() else imp["size_bytes"]
    row = conn.execute(
        """INSERT INTO work_order_files (work_order_id, file_key, original_ext, original_name, mime_type, size_bytes,
                                         is_image, created_by, requirement_id)
           VALUES (%s, %s, 'pdf', %s, 'application/pdf', %s, false, %s, %s) RETURNING id""",
        (wo_id, imp["file_key"], (new_name or imp["file_name"])[:200], size, staff_id, req_id)).fetchone()
    conn.execute("INSERT INTO work_order_events (work_order_id, kind, data, created_by) VALUES (%s, 'file_added', %s, %s)",
                 (wo_id, Jsonb({"file_id": row["id"], "image": False, "requirement_id": req_id, "auto": staff_id is None,
                                "diag_import_id": imp["id"]}), staff_id))
    return conn.execute(
        """UPDATE diag_imports SET status = 'imported', work_order_id = %s, file_id = %s, stage = %s, stage_from = %s,
                  new_name = %s, updated_at = now(), updated_by = %s WHERE id = %s RETURNING *""",
        (wo_id, row["id"], stage, stage_from, new_name, staff_id, imp["id"])).fetchone()


def _report_word(auto_match: Optional[str]) -> str:
    """The report's short name for file names: the shortest "recognise by" alternative as typed ("VDSIII, VDS" → VDS)."""
    alts = [a.strip() for a in re.split(r"[,;|]", auto_match or "") if len(norm(a)) >= 2]
    return min(alts, key=len) if alts else ""


def nice_name(conn, imp: dict, word: str, stage: Optional[str], wo_id: Optional[int] = None) -> str:
    """"<reg. no.> <report> før|etter <ddmmyy> <VIN>.pdf" (the user's order; the date = the report's print time).
    The stage words are the Norwegian ones the reader understands in a name, like the user's own file names. The reg.
    no. is the work order's car, else (a waiting report) a car in Carbonara with the VIN; parts not known are left out."""
    if wo_id:
        car = conn.execute(
            """SELECT coalesce(cc.registration_number, v.registration_number) AS reg, coalesce(cc.vin, v.vin) AS vin
                 FROM work_orders w LEFT JOIN vehicles v ON v.id = w.vehicle_id
                 LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id WHERE w.id = %s""", (wo_id,)).fetchone()
    elif imp["vin"]:
        car = conn.execute(
            """SELECT registration_number AS reg, vin FROM customer_cars WHERE vin = %s AND registration_number IS NOT NULL
               UNION ALL
               SELECT registration_number, vin FROM vehicles
                WHERE vin = %s AND deleted_at IS NULL AND registration_number IS NOT NULL
               LIMIT 1""", (imp["vin"], imp["vin"])).fetchone()
    else:
        car = None
    car = car or {}
    when = imp["printed_at"] or imp["mtime"]
    parts = [car.get("reg"), word, {"before": "før", "after": "etter"}.get(stage),
             when.astimezone(OSLO).strftime("%d%m%y") if when else None, imp["vin"] or car.get("vin")]
    name = " ".join(p for p in parts if p)
    name = re.sub(r"\s+", " ", re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", name)).strip()[:180]
    return f"{name}.pdf" if name else imp["file_name"]


def _copy_in(path: Path) -> str:
    key = f"workorders/{dt.datetime.now(dt.timezone.utc):%Y/%m}/{uuid.uuid4().hex}"
    dest = photostore.path_for({"file_key": key, "original_ext": "pdf"}, "original")
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(path, dest)
    return key


def scan(conn) -> int:
    """One round over every brand with import on. Returns the number of files filed on work orders."""
    conn.execute(f"""DELETE FROM diag_imports WHERE status IN ('discarded', 'ignored')
                      AND updated_at < now() - interval '{KEEP_DONE_DAYS} days'""")
    filed = 0
    cleaned: set[Path] = set()   # brands sharing a folder clean it once a round
    sets = conn.execute("SELECT * FROM doc_requirement_sets WHERE active AND import_on").fetchall()
    for s in sets:
        error = None
        try:
            filed += _scan_set(conn, s, cleaned)
        except FileNotFoundError:
            error = "folder_not_found"
        except PermissionError:
            error = "no_access"
        except Exception as exc:
            log.exception("diagnostic report import failed")
            error = type(exc).__name__
        if error:
            conn.rollback()   # a failed statement leaves the transaction unusable
        conn.execute("UPDATE doc_requirement_sets SET import_checked_at = now(), import_error = %s WHERE id = %s",
                     (error, s["id"]))
        conn.commit()
    return filed


def _scan_set(conn, s: dict, cleaned: set) -> int:
    folder = folder_for(s["import_folder"])
    if not folder.is_dir():
        raise FileNotFoundError(str(folder))
    groups = groups_for(conn, s["id"])
    filed = 0
    if groups:
        since = (s["import_since"] or dt.datetime.now(dt.timezone.utc)).timestamp()
        now = dt.datetime.now().timestamp()
        new = []
        for p in folder.iterdir():
            if not p.is_file() or p.suffix.lower() != ".pdf":
                continue
            st = p.stat()
            if st.st_mtime < since or now - st.st_mtime < SETTLE_SECONDS:
                continue
            mtime = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).replace(microsecond=0)
            known = conn.execute("SELECT 1 FROM diag_imports WHERE set_id = %s AND file_name = %s AND size_bytes = %s "
                                 "AND mtime = %s", (s["id"], p.name, st.st_size, mtime)).fetchone()
            if not known:
                new.append((p, st.st_size, mtime))
        found = []
        for p, size, mtime in sorted(new, key=lambda x: x[2])[:MAX_PER_ROUND]:
            info = read_report(p, groups)
            if not info["report"]:
                conn.execute("""INSERT INTO diag_imports (set_id, file_name, size_bytes, mtime, status, read_by)
                                VALUES (%s, %s, %s, %s, 'ignored', %s) ON CONFLICT DO NOTHING""",
                             (s["id"], p.name, size, mtime, info["read_by"]))
                conn.commit()
                continue
            key = _copy_in(p)
            imp = conn.execute(
                """INSERT INTO diag_imports (set_id, file_name, size_bytes, mtime, status, report, stage, vin, printed_at,
                                             read_by, file_key)
                   VALUES (%s, %s, %s, %s, 'waiting', %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING RETURNING *""",
                (s["id"], p.name, size, mtime, info["report"], info["stage"], info["vin"],
                 info["printed_at"] or mtime, info["read_by"], key)).fetchone()
            conn.commit()
            if imp:
                found.append(imp)
            else:   # another round took it meanwhile
                photostore.remove({"file_key": key, "original_ext": "pdf"})
        if found:
            log.info("Diagnostic reports: %d new file(s) recognised", len(found))
    # New and earlier waiting files, oldest print time first (so "before" comes before "after").
    waiting = conn.execute("SELECT * FROM diag_imports WHERE set_id = %s AND status = 'waiting' AND vin IS NOT NULL "
                           "ORDER BY printed_at NULLS LAST, id", (s["id"],)).fetchall()
    for imp in waiting:
        wo = matches(conn, s["id"], imp["vin"])
        if len(wo) == 1:
            try:
                attach(conn, imp, wo[0])
                conn.commit()
                filed += 1
            except ValueError:
                conn.rollback()
    _name_waiting(conn, s["id"])
    # Also the ones staff filed in the app since the last round.
    _rename_files(conn, s["id"], folder)
    if folder not in cleaned:
        cleaned.add(folder)
        _clean_folder(folder, settings.diag_keep_days)
    return filed


def _free_name(folder: Path, name: str, own: Path) -> Path:
    """name, or "name (2).pdf" … when another file already has it (`own` = the file being renamed, which may have it)."""
    target = folder / name
    stem, ext = os.path.splitext(name)
    n = 2
    while target.exists() and target != own and n < 100:
        target = folder / f"{stem} ({n}){ext}"
        n += 1
    return target


def _guess_stage(conn, r: dict) -> Optional[str]:
    """Before / after for a waiting report's name when the file name doesn't say: an earlier report of the same kind
    for the car the same day → after, else before (filing decides again by the work order)."""
    when = r["printed_at"] or r["mtime"]
    if not r["vin"] or not when:
        return None
    earlier = conn.execute(
        """SELECT 1 FROM diag_imports WHERE set_id = %s AND vin = %s AND report = %s AND id <> %s
              AND status IN ('waiting', 'imported') AND coalesce(printed_at, mtime) < %s
              AND (coalesce(printed_at, mtime) AT TIME ZONE 'Europe/Oslo')::date
                  = (%s::timestamptz AT TIME ZONE 'Europe/Oslo')::date""",
        (r["set_id"], r["vin"], r["report"], r["id"], when, when)).fetchone()
    return "after" if earlier else "before"


def _name_waiting(conn, set_id: int) -> None:
    """Reports with no work order to go on get their new name too (the user's choice: "just rename them and let them
    sit"), so a program that always uses the same name never overwrites one. Filing later names them again."""
    if settings.diag_rename != "on":
        return
    rows = conn.execute("SELECT * FROM diag_imports WHERE set_id = %s AND status = 'waiting' AND new_name IS NULL "
                        "ORDER BY coalesce(printed_at, mtime), id", (set_id,)).fetchall()
    if not rows:
        return
    words = {}
    for it in _items(conn, set_id):
        words.setdefault(norm(it["auto_match"]), _report_word(it["auto_match"]))
    for r in rows:
        name = nice_name(conn, r, words.get(r["report"], ""), r["stage"] or _guess_stage(conn, r))
        conn.execute("UPDATE diag_imports SET new_name = %s WHERE id = %s", (name, r["id"]))
    conn.commit()


def _rename_files(conn, set_id: int, folder: Path) -> None:
    """Give reports their new name in the folder (`new_name`, set by `attach` / `_name_waiting`). A file that is gone or
    changed is left; new_name = file_name afterwards means "nothing (more) to do"."""
    rows = conn.execute(
        """SELECT * FROM diag_imports WHERE set_id = %s AND status IN ('imported', 'waiting') AND new_name IS NOT NULL
              AND new_name <> file_name AND updated_at > now() - interval '30 days'
            ORDER BY id""", (set_id,)).fetchall()
    for r in rows:
        src = folder / r["file_name"]
        try:
            st = src.stat() if src.is_file() else None
            same = (st is not None and st.st_size == r["size_bytes"]
                    and int(st.st_mtime) == int(r["mtime"].timestamp()))
            if not same:   # deleted or replaced by another file of the same name: nothing to rename
                conn.execute("UPDATE diag_imports SET new_name = file_name WHERE id = %s", (r["id"],))
                conn.commit()
                continue
            target = _free_name(folder, r["new_name"], src)
            if target == src:   # it already has that name ("name (2)" from an earlier round)
                conn.execute("UPDATE diag_imports SET new_name = file_name WHERE id = %s", (r["id"],))
                conn.commit()
                continue
            with conn.transaction():   # the row follows the file only if the rename worked
                conn.execute("""UPDATE diag_imports SET file_name = %s, new_name = %s,
                                       original_name = coalesce(original_name, file_name), renamed_at = now()
                                 WHERE id = %s""", (target.name, target.name, r["id"]))
                os.rename(src, target)   # keeps the file's time, so it stays known
            conn.commit()
        except (OSError, psycopg.Error):
            log.warning("A diagnostic report could not be renamed in the folder", exc_info=True)
            conn.rollback()
            # don't try every round
            conn.execute("UPDATE diag_imports SET new_name = file_name WHERE id = %s", (r["id"],))
            conn.commit()


def _clean_folder(folder: Path, days: int) -> None:
    """Delete files directly in the folder older than `days` (by the file's time). 0 = keep everything."""
    if not days or days <= 0:
        return
    cutoff = dt.datetime.now().timestamp() - days * 86400
    removed = 0
    for p in folder.iterdir():
        try:
            if p.is_file() and p.stat().st_mtime < cutoff:
                p.unlink()
                removed += 1
        except OSError:
            log.warning("An old file in the diagnostics folder could not be deleted", exc_info=True)
    if removed:
        log.info("Diagnostics folder: %d file(s) older than %d days deleted", removed, days)

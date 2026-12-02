"""Work hours (0.49.0): start and end of each person's working day, and the clock on work orders.

- Everyone starts / ends their own day and stops their own clock (⏱ in the top bar, `/hours/me`). Admins see and
  correct everyone's hours (`/hours` list, corrections, export); since 0.80.8 everyone else sees their own, read-only.
- Breaks: the System page's fixed breaks are copied onto the day when it starts; an admin can change one day's breaks.
  They are taken off the worked time and off the time on work orders (worktime.py).
- One running clock per person (unique index); ending the day stops it. Work days are deleted after retention_years
  by the worker (`purge_old_days`); time on work orders stays with the order.
"""
import csv
import io
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from .. import worktime
from ..auth import require_admin, require_staff
from ..common import bad_request, conflict, not_found
from ..config import settings
from ..db import get_conn
from ..worktime import OSLO, local

router = APIRouter(tags=["hours"])

MAX_RANGE_DAYS = 366   # a whole year (0.80.9; was 62)


def enabled() -> bool:
    return settings.work_hours != "off"


def _require_enabled() -> None:
    if not enabled():
        raise HTTPException(404, "Work hours are switched off (System page)")


def stop_running(conn, staff_id: int, at: Optional[datetime] = None) -> Optional[dict]:
    """Stop this person's running clock (if any). A clock stopped within a minute of starting is dropped."""
    row = conn.execute("SELECT * FROM work_time WHERE staff_id = %s AND ended_at IS NULL FOR UPDATE",
                       (staff_id,)).fetchone()
    if not row:
        return None
    at = at or datetime.now(OSLO)
    if at - row["started_at"] < timedelta(minutes=1):
        conn.execute("DELETE FROM work_time WHERE id = %s", (row["id"],))
    else:
        conn.execute("UPDATE work_time SET ended_at = %s WHERE id = %s", (at, row["id"]))
    return row


def start_day(conn, staff_id: int, at: Optional[datetime] = None) -> dict:
    """Today's work day for this person, started now if it isn't yet (an ended day is opened again)."""
    at = at or datetime.now(OSLO)
    day = at.astimezone(OSLO).date()
    row = conn.execute("SELECT * FROM work_days WHERE staff_id = %s AND day = %s FOR UPDATE", (staff_id, day)).fetchone()
    if row:
        if row["ended_at"]:
            row = conn.execute("UPDATE work_days SET ended_at = NULL WHERE id = %s RETURNING *", (row["id"],)).fetchone()
        return row
    return conn.execute(
        "INSERT INTO work_days (staff_id, day, started_at, breaks) VALUES (%s, %s, %s, %s) RETURNING *",
        (staff_id, day, at, Jsonb(worktime.default_breaks()))).fetchone()


def _day_out(conn, row: dict) -> dict:
    breaks_for = worktime.static_breaks(list(row["breaks"]))
    return {
        "id": row["id"], "day": row["day"], "start": local(row["started_at"]), "end": local(row["ended_at"]),
        "breaks": list(row["breaks"]), "note": row.get("note"),
        "worked_seconds": worktime.worked_seconds(row["started_at"], row["ended_at"], breaks_for),
        "break_seconds": worktime.break_seconds(row["started_at"], row["ended_at"] or datetime.now(OSLO), breaks_for),
        "edited_at": row.get("edited_at"), "edited_by": row.get("edited_by"),
    }


RUNNING_SELECT = """SELECT t.id, t.started_at, t.work_order_id, w.number, w.title, w.estimated_minutes,
                           coalesce(cc.registration_number, v.registration_number) AS registration_number,
                           coalesce(cc.make, v.make) AS make, coalesce(cc.model, v.model) AS model
                      FROM work_time t JOIN work_orders w ON w.id = t.work_order_id
                      LEFT JOIN vehicles v ON v.id = w.vehicle_id LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id
                     WHERE t.staff_id = %s AND t.ended_at IS NULL"""


# --------------------------------------------------------------------------- #
# Within working hours (0.80.8, the user's rules): everyone starts and ends their day within their working hours
# (their own work period, 👤 → Notifications, else the System page's working day; working days only).
# - logged in during working hours without a started day → a reminder bar (`remind_start`);
# - "End my day" more than LATE_END_MINUTES after the end of working hours → the browser asks: now, the end of
#   working hours, or another time (`POST /hours/day/end` {end});
# - a day not ended (`open_days`) or a clock left running from an earlier day (`stale_clock`) → asked the next time
#   the person opens Carbonara: when did the work end (`/hours/close-day`, `/hours/close-clock`).
# Times set that way are marked as changed afterwards (edited_at / edited_by = the person), shown with * on #/hours.
# --------------------------------------------------------------------------- #

LATE_END_MINUTES = 60


def _period(conn, staff_id: int) -> tuple[int, int]:
    from ..push import work_period   # push imports nothing from here
    row = conn.execute("SELECT push_prefs FROM staff WHERE id = %s", (staff_id,)).fetchone() or {}
    return work_period({"push_prefs": row.get("push_prefs")})


def _at(day: date, minutes: int) -> datetime:
    return datetime.combine(day, datetime.min.time(), OSLO) + timedelta(minutes=minutes)


def _hhmm(minutes: int) -> str:
    minutes = max(0, min(minutes, 23 * 60 + 59))   # a suggestion after a start just before midnight stays valid
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


@router.get("/hours/me")
def my_state(conn=Depends(get_conn), staff=Depends(require_staff)):
    """Today's state for the ⏱ button: day started / ended, the running work order clock, and what needs an answer
    (reminder to start, earlier days not ended, a clock left running). No history."""
    today = worktime.today()
    row = conn.execute("SELECT * FROM work_days WHERE staff_id = %s AND day = %s", (staff["id"], today)).fetchone()
    running = conn.execute(RUNNING_SELECT, (staff["id"],)).fetchone()
    start_min, end_min = _period(conn, staff["id"])
    now = datetime.now(OSLO)
    working_day = worktime.is_working_day(today)
    stale = None
    if running:
        started = running.pop("started_at")
        running["start"] = local(started)
        sday = started.astimezone(OSLO).date()
        if sday < today:   # left running from an earlier day
            stale = {**running, "suggested_end": _hhmm(max(end_min, started.astimezone(OSLO).hour * 60
                                                            + started.astimezone(OSLO).minute + 1)),
                     "day": sday.isoformat()}
    open_days = []
    for d in conn.execute("SELECT * FROM work_days WHERE staff_id = %s AND day < %s AND ended_at IS NULL "
                          "ORDER BY day", (staff["id"], today)).fetchall():
        s = d["started_at"].astimezone(OSLO)
        open_days.append({"id": d["id"], "day": d["day"].isoformat(), "start": local(d["started_at"]),
                          "suggested_end": _hhmm(max(end_min, s.hour * 60 + s.minute + 1))})
    mins = now.hour * 60 + now.minute
    return {"enabled": enabled(), "day": _day_out(conn, row) if row else None, "running": running,
            "default_breaks": worktime.default_breaks(),
            "period": {"start": _hhmm(start_min), "end": _hhmm(end_min)}, "working_day": working_day,
            "remind_start": enabled() and working_day and not row and start_min <= mins < end_min,
            "late_end": enabled() and bool(row) and not (row or {}).get("ended_at")
                        and mins > end_min + LATE_END_MINUTES,
            "open_days": open_days if enabled() else [], "stale_clock": stale}


@router.post("/hours/day/start")
def day_start(conn=Depends(get_conn), staff=Depends(require_staff)):
    _require_enabled()
    start_day(conn, staff["id"])
    return my_state(conn, staff)


class EndIn(BaseModel):
    end: Optional[str] = None   # "hh:mm" today, earlier than now (asked when ending late); None = now


@router.post("/hours/day/end")
def day_end(body: Optional[EndIn] = None, conn=Depends(get_conn), staff=Depends(require_staff)):
    _require_enabled()
    row = conn.execute("SELECT * FROM work_days WHERE staff_id = %s AND day = %s FOR UPDATE",
                       (staff["id"], worktime.today())).fetchone()
    if not row or row["ended_at"]:
        raise conflict("Your working day hasn't been started today")
    now = datetime.now(OSLO)
    at, edited = now, False
    if body and (body.end or "").strip():
        at = _end_time(row["day"], body.end, row["started_at"])
        edited = at < now - timedelta(minutes=1)
    stop_running(conn, staff["id"], at)
    if at - row["started_at"] < timedelta(minutes=1):
        conn.execute("DELETE FROM work_days WHERE id = %s", (row["id"],))  # started by mistake
    elif edited:   # an end time chosen afterwards: marked * on #/hours
        conn.execute("UPDATE work_days SET ended_at = %s, edited_at = now(), edited_by = %s WHERE id = %s",
                     (at, staff["id"], row["id"]))
    else:
        conn.execute("UPDATE work_days SET ended_at = %s WHERE id = %s", (at, row["id"]))
    return my_state(conn, staff)


def _end_time(day: date, hhmm: str, started: datetime) -> datetime:
    """An end time chosen afterwards: on that day, after the start, not in the future."""
    try:
        at = worktime.parse_local(day.isoformat(), hhmm)
    except ValueError as exc:
        raise bad_request(str(exc))
    if at <= started:
        raise bad_request("The end must be after the start")
    if at > datetime.now(OSLO):
        raise bad_request("The end can't be later than now")
    return at


class CloseIn(BaseModel):
    id: int
    end: str   # "hh:mm" on that day


@router.post("/hours/close-day")
def close_day(body: CloseIn, conn=Depends(get_conn), staff=Depends(require_staff)):
    """A day of mine from an earlier date that wasn't ended: when did the work end (marked as changed afterwards).
    A clock of mine still running from that day stops at the same time, unless it started later."""
    row = conn.execute("SELECT * FROM work_days WHERE id = %s AND staff_id = %s FOR UPDATE",
                       (body.id, staff["id"])).fetchone()
    if not row:
        raise not_found("Work day")
    if row["ended_at"]:
        return my_state(conn, staff)
    at = _end_time(row["day"], body.end, row["started_at"])
    conn.execute("UPDATE work_days SET ended_at = %s, edited_at = now(), edited_by = %s WHERE id = %s",
                 (at, staff["id"], row["id"]))
    clock = conn.execute("SELECT id, started_at FROM work_time WHERE staff_id = %s AND ended_at IS NULL FOR UPDATE",
                         (staff["id"],)).fetchone()
    if clock and clock["started_at"].astimezone(OSLO).date() == row["day"] and clock["started_at"] < at:
        conn.execute("UPDATE work_time SET ended_at = %s, edited_at = now(), edited_by = %s WHERE id = %s",
                     (at, staff["id"], clock["id"]))
    return my_state(conn, staff)


class CloseClockIn(BaseModel):
    id: int
    day: Optional[str] = None   # ISO date; default the day the clock started
    end: str


@router.post("/hours/close-clock")
def close_clock(body: CloseClockIn, conn=Depends(get_conn), staff=Depends(require_staff)):
    """My clock on a work order left running from an earlier day: when did the work end."""
    row = conn.execute("SELECT * FROM work_time WHERE id = %s AND staff_id = %s FOR UPDATE",
                       (body.id, staff["id"])).fetchone()
    if not row:
        raise not_found("Time entry")
    if row["ended_at"]:
        return my_state(conn, staff)
    try:
        day = date.fromisoformat(body.day) if body.day else row["started_at"].astimezone(OSLO).date()
    except ValueError:
        raise bad_request("Check the dates")
    at = _end_time(day, body.end, row["started_at"])
    conn.execute("UPDATE work_time SET ended_at = %s, edited_at = now(), edited_by = %s WHERE id = %s",
                 (at, staff["id"], row["id"]))
    return my_state(conn, staff)


@router.post("/hours/clock/stop")
def clock_stop(conn=Depends(get_conn), staff=Depends(require_staff)):
    stop_running(conn, staff["id"])
    return my_state(conn, staff)


# --------------------------------------------------------------------------- #
# admins: the hours of everyone, corrections, export
# --------------------------------------------------------------------------- #

def _range(start: Optional[str], end: Optional[str]) -> tuple[date, date]:
    try:
        d1 = date.fromisoformat(start) if start else worktime.today() - timedelta(days=worktime.today().weekday())
        d2 = date.fromisoformat(end) if end else d1 + timedelta(days=6)
    except ValueError:
        raise bad_request("Check the dates")
    if d2 < d1:
        d1, d2 = d2, d1
    if (d2 - d1).days >= MAX_RANGE_DAYS:
        raise bad_request(f"Choose at most {MAX_RANGE_DAYS} days")
    return d1, d2


def _report(conn, d1: date, d2: date, staff_id: Optional[int]) -> list[dict]:
    lo = datetime.combine(d1, datetime.min.time(), OSLO)
    hi = datetime.combine(d2 + timedelta(days=1), datetime.min.time(), OSLO)
    who = " AND staff_id = %s" if staff_id else ""
    days = conn.execute(f"SELECT * FROM work_days WHERE day BETWEEN %s AND %s{who} ORDER BY day",
                        (d1, d2, *([staff_id] if staff_id else []))).fetchall()
    entries = conn.execute(
        f"""SELECT t.*, w.number, w.title FROM work_time t JOIN work_orders w ON w.id = t.work_order_id
             WHERE t.started_at >= %s AND t.started_at < %s{who.replace('staff_id', 't.staff_id')}
             ORDER BY t.started_at""", (lo, hi, *([staff_id] if staff_id else []))).fetchall()
    ids = {r["staff_id"] for r in days} | {r["staff_id"] for r in entries}
    editors = {r["edited_by"] for r in days + entries if r.get("edited_by")}   # * changed afterwards (0.80.8)
    names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM staff WHERE id = ANY(%s)",
                                                      (list(ids | editors),)).fetchall()}
    people: dict[int, dict] = {}
    for sid in ids:
        people[sid] = {"staff_id": sid, "name": names.get(sid, "?"), "days": {}, "worked_seconds": 0,
                       "order_seconds": 0}
    for r in days:
        p = people[r["staff_id"]]
        p["days"][r["day"]] = {**_day_out(conn, r), "entries": [], "order_seconds": 0,
                               "edited_by_name": names.get(r["edited_by"]) if r.get("edited_by") else None}
    breaks_cache: dict[int, worktime.BreaksFor] = {}
    for t in entries:
        p = people[t["staff_id"]]
        bf = breaks_cache.setdefault(t["staff_id"], worktime.person_breaks(conn, t["staff_id"]))
        d = t["started_at"].astimezone(OSLO).date()
        day = p["days"].setdefault(d, {"id": None, "day": d, "start": None, "end": None, "breaks": [], "note": None,
                                       "worked_seconds": 0, "break_seconds": 0, "entries": [], "order_seconds": 0})
        secs = worktime.worked_seconds(t["started_at"], t["ended_at"], bf)
        day["entries"].append({"id": t["id"], "work_order_id": t["work_order_id"], "number": t["number"],
                               "title": t["title"], "start": local(t["started_at"]), "end": local(t["ended_at"]),
                               "seconds": secs, "note": t["note"], "running": t["ended_at"] is None,
                               "edited_at": t.get("edited_at"),
                               "edited_by_name": names.get(t["edited_by"]) if t.get("edited_by") else None})
        day["order_seconds"] += secs
    out = []
    for p in people.values():
        p["days"] = [p["days"][k] for k in sorted(p["days"])]
        p["worked_seconds"] = sum(d["worked_seconds"] for d in p["days"])
        p["order_seconds"] = sum(d["order_seconds"] for d in p["days"])
        out.append(p)
    return sorted(out, key=lambda p: p["name"].lower())


@router.get("/hours")
def hours_report(start: Optional[str] = None, end: Optional[str] = None, staff_id: Optional[int] = None,
                 conn=Depends(get_conn), me=Depends(require_staff)):
    """Admins: everyone's hours. Everyone else (0.80.8, the user's request): only their own, read-only."""
    d1, d2 = _range(start, end)
    admin = bool(me.get("is_admin"))
    if not admin:
        staff_id = me["id"]
    staff = (conn.execute("SELECT id, name FROM staff WHERE deleted_at IS NULL AND active ORDER BY lower(name)").fetchall()
             if admin else [{"id": me["id"], "name": me["name"]}])
    return {"start": d1, "end": d2, "people": _report(conn, d1, d2, staff_id), "staff": staff, "admin": admin,
            "default_breaks": worktime.default_breaks(), "enabled": enabled()}


# --------------------------------------------------------------------------- #
# Key figures (0.80.10, the user's request: "efficiency and other stats with work hours: hours logged, on work orders,
# paid hours and other relevant data"). Per person and in total for the chosen period:
# - expected: working days × the person's working hours, minus breaks and absences (planner), up to today
# - worked: attendance (⏱ day start–end, breaks off); on_orders: clocked on work orders
# - invoiced: the labour hours on each work order's invoice, shared out by who clocked the time on it: a person's
#   share = their clocked time on it in the period ÷ all clocked time on it (any person, any time), so the period's
#   figures add up across periods. paid: the same on invoices marked as paid. revenue: the labour lines' kr ex VAT
#   (after discounts), shared the same way; admins only.
# - invoiced_clocked: the clocked time on those invoiced work orders (efficiency = invoiced ÷ invoiced_clocked);
#   not_invoiced: clocked on work orders not invoiced yet (cancelled ones apart)
# --------------------------------------------------------------------------- #

def _available(conn, staff_id: int, d1: date, d2: date) -> tuple[int, dict]:
    """Expected working seconds in [d1, d2] (not after today) and the absence seconds by kind inside them."""
    start_min, end_min = _period(conn, staff_id)
    breaks = worktime.default_breaks()
    last = min(d2, worktime.today())
    lo = datetime.combine(d1, datetime.min.time(), OSLO)
    hi = datetime.combine(last + timedelta(days=1), datetime.min.time(), OSLO)
    absences = conn.execute("SELECT kind, starts_at, ends_at FROM absences WHERE staff_id = %s AND ends_at > %s "
                            "AND starts_at < %s", (staff_id, lo, hi)).fetchall()
    total, away = 0, {}
    day = d1
    while day <= last:
        for a, b in worktime.free_intervals(day, breaks, (start_min, end_min)):
            secs = int((b - a).total_seconds())
            for ab in absences:
                o = int((min(b, ab["ends_at"]) - max(a, ab["starts_at"])).total_seconds())
                if o > 0:
                    away[ab["kind"]] = away.get(ab["kind"], 0) + o
                    secs -= o
            total += max(0, secs)
        day += timedelta(days=1)
    return total, away


@router.get("/hours/stats")
def hours_stats(start: Optional[str] = None, end: Optional[str] = None, staff_id: Optional[int] = None,
                conn=Depends(get_conn), me=Depends(require_staff)):
    d1, d2 = _range(start, end)
    admin = bool(me.get("is_admin"))
    if not admin:
        staff_id = me["id"]
    report = {p["staff_id"]: p for p in _report(conn, d1, d2, staff_id)}
    lo = datetime.combine(d1, datetime.min.time(), OSLO)
    hi = datetime.combine(d2 + timedelta(days=1), datetime.min.time(), OSLO)
    who = " AND t.staff_id = %s" if staff_id else ""
    entries = conn.execute(
        f"""SELECT t.staff_id, t.work_order_id, t.started_at, t.ended_at, w.status, w.invoice_id, w.number, w.title,
                   w.estimated_minutes, i.paid_at
              FROM work_time t JOIN work_orders w ON w.id = t.work_order_id LEFT JOIN invoices i ON i.id = w.invoice_id
             WHERE t.started_at >= %s AND t.started_at < %s{who}""",
        (lo, hi, *([staff_id] if staff_id else []))).fetchall()
    from .work_orders import _labour   # work_orders doesn't import hours at load time
    wo_ids = list({e["work_order_id"] for e in entries})
    total_clocked = _labour(conn, wo_ids)   # all time, everyone: the denominator of the shares
    labour = {}   # invoiced work order → (hours, kr ex VAT) from its invoice's labour lines
    for r in conn.execute("SELECT w.id, i.lines FROM work_orders w JOIN invoices i ON i.id = w.invoice_id "
                          "WHERE w.id = ANY(%s)", (wo_ids,)).fetchall():
        hrs = sum(float(ln.get("quantity") or 0) for ln in r["lines"] or [] if ln.get("kind") == "labour")
        kr = sum(float(ln.get("total_ex") or 0) for ln in r["lines"] or [] if ln.get("kind") == "labour")
        labour[r["id"]] = (hrs, kr)
    bf_cache: dict[int, worktime.BreaksFor] = {}
    per: dict[int, dict] = {}
    for e in entries:
        bf = bf_cache.setdefault(e["staff_id"], worktime.person_breaks(conn, e["staff_id"]))
        secs = worktime.worked_seconds(e["started_at"], e["ended_at"], bf)
        p = per.setdefault(e["staff_id"], {"orders": {}})
        o = p["orders"].setdefault(e["work_order_id"], {
            "id": e["work_order_id"], "number": e["number"], "title": e["title"], "status": e["status"],
            "estimated_minutes": e["estimated_minutes"], "invoiced": bool(e["invoice_id"]), "paid": bool(e["paid_at"]),
            "clocked_seconds": 0})
        o["clocked_seconds"] += secs
    people = []
    names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM staff WHERE id = ANY(%s)",
                                                      (list(set(report) | set(per)),)).fetchall()}
    for sid in sorted(set(report) | set(per), key=lambda s: (names.get(s) or "").lower()):
        rp, pp = report.get(sid, {}), per.get(sid, {"orders": {}})
        expected, away = _available(conn, sid, d1, d2)
        s = {"staff_id": sid, "name": names.get(sid, "?"), "expected_seconds": expected, "absence_seconds": away,
             "worked_seconds": rp.get("worked_seconds", 0), "on_orders_seconds": 0, "invoiced_seconds": 0,
             "invoiced_clocked_seconds": 0, "paid_seconds": 0, "not_invoiced_seconds": 0, "cancelled_seconds": 0,
             "revenue": 0.0, "orders": []}
        for o in pp["orders"].values():
            s["on_orders_seconds"] += o["clocked_seconds"]
            whole = total_clocked.get(o["id"]) or o["clocked_seconds"] or 1
            share = o["clocked_seconds"] / whole
            hrs, kr = labour.get(o["id"], (0.0, 0.0))
            o["invoiced_seconds"] = round(hrs * 3600 * share) if o["invoiced"] else 0
            if o["invoiced"]:
                s["invoiced_seconds"] += o["invoiced_seconds"]
                s["invoiced_clocked_seconds"] += o["clocked_seconds"]
                s["revenue"] += kr * share
                if o["paid"]:
                    s["paid_seconds"] += o["invoiced_seconds"]
            elif o["status"] == "cancelled":
                s["cancelled_seconds"] += o["clocked_seconds"]
            else:
                s["not_invoiced_seconds"] += o["clocked_seconds"]
            s["orders"].append(o)
        s["orders"].sort(key=lambda o: -o["number"])
        s["revenue"] = round(s["revenue"], 2) if admin else None
        people.append(s)
    keys = ("expected_seconds", "worked_seconds", "on_orders_seconds", "invoiced_seconds", "invoiced_clocked_seconds",
            "paid_seconds", "not_invoiced_seconds", "cancelled_seconds")
    total = {k: sum(p[k] for p in people) for k in keys}
    total["revenue"] = round(sum(p["revenue"] or 0 for p in people), 2) if admin else None
    return {"start": d1, "end": d2, "admin": admin, "people": people, "total": total}


def _hours(seconds: int) -> str:
    return f"{seconds / 3600:.2f}".replace(".", ",")


@router.get("/hours/export")
def hours_export(start: Optional[str] = None, end: Optional[str] = None, staff_id: Optional[int] = None,
                 conn=Depends(get_conn), me=Depends(require_staff)):
    """CSV for payroll (semicolons, decimal commas, BOM: opens in Excel). Non-admins: their own hours only."""
    d1, d2 = _range(start, end)
    if not me.get("is_admin"):
        staff_id = me["id"]
    buf = io.StringIO()
    w = csv.writer(buf, delimiter=";")
    w.writerow(["Name", "Date", "Start", "End", "Breaks", "Hours worked", "Hours on work orders", "Note",
                "Changed afterwards"])
    for p in _report(conn, d1, d2, staff_id):
        for d in p["days"]:
            w.writerow([p["name"], d["day"].strftime("%d.%m.%Y"), (d["start"] or "")[11:], (d["end"] or "")[11:],
                        ", ".join(d["breaks"]), _hours(d["worked_seconds"]), _hours(d["order_seconds"]),
                        (d["note"] or "").replace("\n", " "), "*" if d.get("edited_at") else ""])
        w.writerow([p["name"], "Total", "", "", "", _hours(p["worked_seconds"]), _hours(p["order_seconds"]), ""])
    name = f"work-hours-{d1.isoformat()}-{d2.isoformat()}.csv"
    return Response("﻿" + buf.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})


def _times(day: str, start: str, end: Optional[str]) -> tuple[datetime, Optional[datetime]]:
    """Local date + "hh:mm" start / end → aware datetimes; an end before the start is the next day."""
    try:
        s = worktime.parse_local(day, start)
        e = worktime.parse_local(day, end) if (end or "").strip() else None
    except ValueError as exc:
        raise bad_request(str(exc))
    if e is not None and e <= s:
        e += timedelta(days=1)
    return s, e


def _breaks(value) -> list[str]:
    try:
        return worktime.parse_breaks(value)
    except ValueError as exc:
        raise bad_request(str(exc))


class DayIn(BaseModel):
    staff_id: Optional[int] = None   # new days only
    day: str
    start: str
    end: Optional[str] = None
    breaks: list[str] = Field(default_factory=list, max_length=20)
    note: Optional[str] = Field(None, max_length=500)


@router.post("/hours/days", status_code=201)
def add_day(body: DayIn, conn=Depends(get_conn), admin=Depends(require_admin)):
    if not body.staff_id or not conn.execute("SELECT 1 FROM staff WHERE id = %s", (body.staff_id,)).fetchone():
        raise not_found("Person")
    s, e = _times(body.day, body.start, body.end)
    if conn.execute("SELECT 1 FROM work_days WHERE staff_id = %s AND day = %s", (body.staff_id, s.date())).fetchone():
        raise conflict("That person already has that day: change it instead")
    row = conn.execute(
        """INSERT INTO work_days (staff_id, day, started_at, ended_at, breaks, note, edited_at, edited_by)
           VALUES (%s, %s, %s, %s, %s, %s, now(), %s) RETURNING *""",
        (body.staff_id, s.date(), s, e, Jsonb(_breaks(body.breaks)), (body.note or "").strip() or None,
         admin["id"])).fetchone()
    return _day_out(conn, row)


@router.put("/hours/days/{day_id}")
def edit_day(day_id: int, body: DayIn, conn=Depends(get_conn), admin=Depends(require_admin)):
    row = conn.execute("SELECT * FROM work_days WHERE id = %s FOR UPDATE", (day_id,)).fetchone()
    if not row:
        raise not_found("Work day")
    s, e = _times(row["day"].isoformat(), body.start, body.end)
    row = conn.execute(
        """UPDATE work_days SET started_at = %s, ended_at = %s, breaks = %s, note = %s, edited_at = now(),
                                edited_by = %s WHERE id = %s RETURNING *""",
        (s, e, Jsonb(_breaks(body.breaks)), (body.note or "").strip() or None, admin["id"], day_id)).fetchone()
    return _day_out(conn, row)


@router.delete("/hours/days/{day_id}", status_code=204)
def delete_day(day_id: int, conn=Depends(get_conn), _admin=Depends(require_admin)):
    if not conn.execute("DELETE FROM work_days WHERE id = %s RETURNING id", (day_id,)).fetchone():
        raise not_found("Work day")


class EntryIn(BaseModel):
    work_order_number: Optional[int] = None   # new entries only
    staff_id: Optional[int] = None            # new entries only
    day: str
    start: str
    end: str
    note: Optional[str] = Field(None, max_length=500)


@router.post("/hours/entries", status_code=201)
def add_entry(body: EntryIn, conn=Depends(get_conn), admin=Depends(require_admin)):
    wo = conn.execute("SELECT id FROM work_orders WHERE number = %s", (body.work_order_number,)).fetchone()
    if not wo:
        raise not_found("Work order")
    if not body.staff_id or not conn.execute("SELECT 1 FROM staff WHERE id = %s", (body.staff_id,)).fetchone():
        raise not_found("Person")
    s, e = _times(body.day, body.start, body.end)
    if e is None:
        raise bad_request("Enter the end time")
    row = conn.execute(
        """INSERT INTO work_time (work_order_id, staff_id, started_at, ended_at, note, edited_at, edited_by)
           VALUES (%s, %s, %s, %s, %s, now(), %s) RETURNING id""",
        (wo["id"], body.staff_id, s, e, (body.note or "").strip() or None, admin["id"])).fetchone()
    return {"id": row["id"]}


@router.put("/hours/entries/{entry_id}")
def edit_entry(entry_id: int, body: EntryIn, conn=Depends(get_conn), admin=Depends(require_admin)):
    row = conn.execute("SELECT * FROM work_time WHERE id = %s FOR UPDATE", (entry_id,)).fetchone()
    if not row:
        raise not_found("Time entry")
    s, e = _times(body.day, body.start, body.end)
    if e is None:
        raise bad_request("Enter the end time")
    conn.execute("UPDATE work_time SET started_at = %s, ended_at = %s, note = %s, edited_at = now(), edited_by = %s "
                 "WHERE id = %s", (s, e, (body.note or "").strip() or None, admin["id"], entry_id))
    return {"id": entry_id}


@router.delete("/hours/entries/{entry_id}", status_code=204)
def delete_entry(entry_id: int, conn=Depends(get_conn), _admin=Depends(require_admin)):
    if not conn.execute("DELETE FROM work_time WHERE id = %s RETURNING id", (entry_id,)).fetchone():
        raise not_found("Time entry")


def purge_old_days(conn, years: int) -> int:
    """Work days older than `years` (worker housekeeping; personal data)."""
    return conn.execute("DELETE FROM work_days WHERE day < (now() AT TIME ZONE 'Europe/Oslo')::date "
                        "- make_interval(years => %s)", (years,)).rowcount

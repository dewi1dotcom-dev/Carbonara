"""Planner bookings that aren't work orders (0.73.0, migration 069; the user's request: teams without work orders, e.g.
sales, plan "customizable pre-set job types like everyday tasks, book test drives with cars and meetings").

- Booking types are each team's own list (`booking_types`; the user's choice), with flags: a car from stock, the
  customer's name + phone, test drive (car + customer, double-booking warnings, "Start test drive").
- A booking sits on a person's or a place's line at its clock time (`starts_at` + `minutes`); it counts as planned time
  in the planner's capacity. Anyone who can plan the booking's team changes it (`planner._check_team`).
- The customer's name and phone are personal data: never logged or sent in notifications; wiped by the worker
  `trash_days` after the booking ends (`purge_booking_customers`); bookings are deleted a year after they end.
- Starting a test drive from a booking (`#/test-drive/new/<car>?booking=<id>`) links it (`test_drive_id`).
"""
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from .. import worktime
from ..common import bad_request, cap_name, clean_phone, not_found
from ..config import settings
from ..db import get_conn
from .planner import BOOKING_SELECT, _check_team, booking_out, booking_types, places, require_planner, rows

router = APIRouter(tags=["planner"])

MAX_MINUTES = 14400   # 10 days
KEEP_DAYS = 365


def _types(conn, team_id: int) -> dict[int, dict]:
    return {t["id"]: t for t in booking_types(conn, team_id)}


class BookingTypeIn(BaseModel):
    id: Optional[int] = None
    name: str = Field(min_length=1, max_length=60)
    name_no: Optional[str] = Field(None, max_length=60)
    color: str = Field(pattern=r"^#[0-9A-Fa-f]{6}$")
    active: bool = True
    needs_car: bool = False
    needs_customer: bool = False
    test_drive: bool = False


class BookingTypesIn(BaseModel):
    types: list[BookingTypeIn] = Field(max_length=60)


@router.put("/planner/{team_id}/booking-types")
def save_booking_types(team_id: int, body: BookingTypesIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """The team's booking types, in order (anyone who can plan the team). A type left out is only switched off, so
    its bookings keep their colour and name."""
    _check_team(conn, staff, team_id)
    old = set(_types(conn, team_id))
    kept = set()
    for i, t in enumerate(body.types):
        name = " ".join(t.name.split())
        name_no = " ".join((t.name_no or "").split()) or None
        if not name:
            raise bad_request("Give the booking type a name")
        car = t.needs_car or t.test_drive          # a test drive always has a car and a customer
        cust = t.needs_customer or t.test_drive
        if t.id in old:
            conn.execute("""UPDATE booking_types SET name = %s, name_no = %s, color = %s, sort = %s, active = %s,
                                   needs_car = %s, needs_customer = %s, test_drive = %s WHERE id = %s""",
                         (name, name_no, t.color.upper(), i, t.active, car, cust, t.test_drive, t.id))
            kept.add(t.id)
        else:
            conn.execute("""INSERT INTO booking_types (team_id, name, name_no, color, sort, active, needs_car,
                                                       needs_customer, test_drive)
                            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                         (team_id, name, name_no, t.color.upper(), i, t.active, car, cust, t.test_drive))
    gone = list(old - kept)
    if gone:
        conn.execute("UPDATE booking_types SET active = false WHERE id = ANY(%s)", (gone,))
    return booking_types(conn, team_id)


@router.get("/planner/cars")
def find_cars(q: str = "", conn=Depends(get_conn), _staff=Depends(require_planner)):
    """Cars in stock for a booking (reg. no. or VIN, make / model)."""
    key = "".join(ch for ch in q.upper() if ch.isalnum())
    if len(key) < 2:
        return []
    like = "%" + q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    return conn.execute(
        """SELECT id, registration_number, vin, make, model, status FROM vehicles
            WHERE deleted_at IS NULL AND status <> 'off_site'
              AND (registration_number LIKE %s OR vin LIKE %s OR concat_ws(' ', make, model) ILIKE %s)
            ORDER BY registration_number NULLS LAST LIMIT 12""", (f"%{key}%", f"%{key}%", like)).fetchall()


def _parse_start(text: str) -> datetime:
    try:
        return worktime.parse_local(*str(text).split("T"))
    except (ValueError, TypeError):
        raise bad_request("Check the date and time")


def car_warnings(conn, vehicle_id: Optional[int], start: datetime, minutes: int,
                 exclude_id: Optional[int] = None) -> list[str]:
    """Why a car may not be free for a booking: booked already at that time, out on a test drive, not in stock.
    Warnings only (the user's choice: warn, never block)."""
    if not vehicle_id:
        return []
    out = []
    car = conn.execute("SELECT status, deleted_at FROM vehicles WHERE id = %s", (vehicle_id,)).fetchone()
    if not car or car["deleted_at"]:
        return ["The car has been deleted"]
    if car["status"] == "off_site":
        out.append("The car is not in storage (off site)")
    end = start + timedelta(minutes=minutes)
    for b in conn.execute(
            """SELECT b.starts_at, b.minutes, bt.name, bt.name_no FROM planner_bookings b
                 LEFT JOIN booking_types bt ON bt.id = b.type_id
                WHERE b.vehicle_id = %s AND b.id <> coalesce(%s, 0)
                  AND b.starts_at < %s AND b.starts_at + make_interval(mins => b.minutes) > %s
                ORDER BY b.starts_at LIMIT 5""", (vehicle_id, exclude_id, end, start)).fetchall():
        s = b["starts_at"]
        s = s.astimezone(worktime.OSLO)
        out.append(f"The car is already booked {s:%d.%m.%Y %H:%M}–{s + timedelta(minutes=b['minutes']):%H:%M}")
    if conn.execute("SELECT 1 FROM test_drives WHERE vehicle_id = %s AND status = 'out'", (vehicle_id,)).fetchone() \
            and start < datetime.now(worktime.OSLO) + timedelta(hours=12):
        out.append("The car is out on a test drive now")
    return out


@router.get("/planner/bookings/check")
def check(vehicle_id: int, start: str, minutes: int = 60, exclude: Optional[int] = None,
          conn=Depends(get_conn), _staff=Depends(require_planner)):
    return {"warnings": car_warnings(conn, vehicle_id, _parse_start(start), max(1, min(minutes, MAX_MINUTES)), exclude)}


class BookingIn(BaseModel):
    team_id: Optional[int] = None          # required when making one
    type_id: Optional[int] = None
    staff_id: Optional[int] = None
    place_id: Optional[int] = None
    start: Optional[str] = None            # local "2026-11-25T10:00"
    minutes: Optional[int] = Field(None, gt=0, le=MAX_MINUTES)
    title: Optional[str] = Field(None, max_length=120)
    note: Optional[str] = Field(None, max_length=1000)
    vehicle_id: Optional[int] = None
    customer_name: Optional[str] = Field(None, max_length=120)
    customer_phone: Optional[str] = Field(None, max_length=30)


def _get(conn, booking_id: int) -> dict:
    b = conn.execute("SELECT * FROM planner_bookings WHERE id = %s", (booking_id,)).fetchone()
    if not b:
        raise not_found("Booking")
    return b


def _clean(conn, team_id: int, v: dict) -> dict:
    """Check a booking's values (all fields, after a change merged in)."""
    t = _types(conn, team_id).get(v["type_id"]) if v.get("type_id") else None
    if not t and not v.get("pdi_order_id"):   # a PDI preparation (0.74.0) has no booking type
        raise bad_request("Choose the booking type")
    t = t or {"needs_car": False, "needs_customer": False, "test_drive": False}
    if not v.get("staff_id") and not v.get("place_id"):
        raise bad_request("Choose the person or the place")
    if v.get("staff_id") and not conn.execute("SELECT 1 FROM staff WHERE id = %s AND deleted_at IS NULL",
                                              (v["staff_id"],)).fetchone():
        raise bad_request("Unknown or inactive staff member")
    if v.get("place_id") and not conn.execute("SELECT 1 FROM workshop_places WHERE id = %s AND deleted_at IS NULL",
                                              (v["place_id"],)).fetchone():
        raise bad_request("Unknown place")
    v["title"] = " ".join((v.get("title") or "").split()) or None
    v["note"] = (v.get("note") or "").strip() or None
    if t["needs_car"] or t["test_drive"]:
        if not v.get("vehicle_id"):
            raise bad_request("Choose the car")
    if v.get("vehicle_id") and not conn.execute("SELECT 1 FROM vehicles WHERE id = %s AND deleted_at IS NULL",
                                                (v["vehicle_id"],)).fetchone():
        raise not_found("Vehicle")
    name = cap_name(v.get("customer_name") or "").strip() or None
    phone = clean_phone(v["customer_phone"]) if (v.get("customer_phone") or "").strip() else None
    if (t["needs_customer"] or t["test_drive"]) and not name:
        raise bad_request("Enter the customer's name")
    v["customer_name"], v["customer_phone"] = name, phone
    return v


@router.post("/planner/bookings", status_code=201)
def add_booking(body: BookingIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    if not body.team_id:
        raise bad_request("Choose the team")
    _check_team(conn, staff, body.team_id)
    if not body.start:
        raise bad_request("Check the date and time")
    start = _parse_start(body.start)
    v = _clean(conn, body.team_id, body.model_dump())
    minutes = body.minutes or 60
    row = conn.execute(
        """INSERT INTO planner_bookings (team_id, type_id, staff_id, place_id, starts_at, minutes, title, note,
                                         vehicle_id, customer_name, customer_phone, created_by)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (body.team_id, v["type_id"], v.get("staff_id"), v.get("place_id"), start, minutes, v["title"], v["note"],
         v.get("vehicle_id"), v["customer_name"], v["customer_phone"], staff["id"])).fetchone()
    return {"id": row["id"], "warnings": car_warnings(conn, v.get("vehicle_id"), start, minutes, row["id"])}


@router.get("/planner/bookings/{booking_id}")
def get_booking(booking_id: int, conn=Depends(get_conn), staff=Depends(require_planner)):
    """One booking (e.g. to fill in the test drive start form)."""
    b = conn.execute(BOOKING_SELECT + " WHERE b.id = %s", (booking_id,)).fetchone()
    if not b:
        raise not_found("Booking")
    _check_team(conn, staff, b["team_id"])
    return booking_out(b)


@router.patch("/planner/bookings/{booking_id}")
def edit_booking(booking_id: int, body: BookingIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Change a booking; only the fields sent (dragging sends start + line, stretching sends minutes)."""
    old = _get(conn, booking_id)
    _check_team(conn, staff, old["team_id"])
    sent = body.model_dump(exclude_unset=True)
    sent.pop("team_id", None)
    start = _parse_start(sent.pop("start")) if sent.get("start") else old["starts_at"]
    v = _clean(conn, old["team_id"], {**old, **sent})
    minutes = sent.get("minutes") or old["minutes"]
    if old["pdi_order_id"] and (late := prep_too_late(conn, old["pdi_order_id"], start, minutes)):
        # 0.74.4 (the user's rule): a PDI Prep must be done before the PDI: back to Not planned, with a warning
        conn.execute("DELETE FROM planner_bookings WHERE id = %s", (booking_id,))
        return late
    conn.execute(
        """UPDATE planner_bookings SET type_id = %s, staff_id = %s, place_id = %s, starts_at = %s, minutes = %s,
                  title = %s, note = %s, vehicle_id = %s, customer_name = %s, customer_phone = %s,
                  updated_at = now(), updated_by = %s WHERE id = %s""",
        (v["type_id"], v.get("staff_id"), v.get("place_id"), start, minutes, v["title"], v["note"],
         v.get("vehicle_id"), v["customer_name"], v["customer_phone"], staff["id"], booking_id))
    return {"id": booking_id, "warnings": car_warnings(conn, v.get("vehicle_id"), start, minutes, booking_id)}


@router.delete("/planner/bookings/{booking_id}", status_code=204)
def delete_booking(booking_id: int, conn=Depends(get_conn), staff=Depends(require_planner)):
    old = _get(conn, booking_id)
    _check_team(conn, staff, old["team_id"])
    conn.execute("DELETE FROM planner_bookings WHERE id = %s", (booking_id,))


# --------------------------------------------------------------------------- #
# The preparation of a booked PDI on a planner (0.74.0, migration 070; the user's request: "when a PDI is booked, make
# it possible to add the preparation to the Planner for all teams"): any team's planner, whoever books the PDI.
# --------------------------------------------------------------------------- #

def prep_too_late(conn, order_id: int, start: datetime, minutes: int) -> Optional[dict]:
    """0.74.4 (the user's rule): the car must be prepared before the time of the PDI. A PDI Prep that would end after
    it isn't kept on the planner (it goes back to Not planned); the answer says so, with the PDI's date and time."""
    o = conn.execute("SELECT pdi_at FROM pdi_orders WHERE id = %s", (order_id,)).fetchone()
    if not o or not o["pdi_at"] or start + timedelta(minutes=minutes) <= o["pdi_at"]:
        return None
    return {"id": None, "back_to_unplanned": True,
            "pdi_local": o["pdi_at"].astimezone(worktime.OSLO).strftime("%Y-%m-%dT%H:%M")}


def _pdi(conn, order_id: int) -> dict:
    o = conn.execute("SELECT id, vehicle_id, status, pdi_at FROM pdi_orders WHERE id = %s", (order_id,)).fetchone()
    if not o:
        raise not_found("PDI order")
    return o


@router.get("/pdi/{order_id}/prep-planner")
def prep_planner_options(order_id: int, conn=Depends(get_conn)):
    """Every team with its lines (people + places), the suggested start (the PDI date minus `pdi_prep_days` working
    days, at the start of the working day) and the preparation already on a planner."""
    o = _pdi(conn, order_id)
    teams = conn.execute("SELECT id, name FROM teams ORDER BY lower(name)").fetchall()
    for t in teams:
        t["rows"], t["places"] = rows(conn, t["id"]), places(conn, t["id"])
    start = None
    if o["pdi_at"]:
        day = worktime.sub_working_days(o["pdi_at"].astimezone(worktime.OSLO).date(), settings.pdi_prep_days)
        w0 = worktime.day_window()[0]
        start = f"{day.isoformat()}T{w0 // 60:02d}:{w0 % 60:02d}"
    b = conn.execute("SELECT id, team_id, staff_id, place_id, starts_at, minutes FROM planner_bookings "
                     "WHERE pdi_order_id = %s", (order_id,)).fetchone()
    if b:
        s = b.pop("starts_at").astimezone(worktime.OSLO)
        b["start"] = s.strftime("%Y-%m-%dT%H:%M")
    return {"teams": teams, "start": start, "minutes": 60, "booking": b}


class PrepPlannerIn(BaseModel):
    team_id: int
    staff_id: Optional[int] = None
    place_id: Optional[int] = None
    start: str
    minutes: int = Field(60, gt=0, le=MAX_MINUTES)


@router.put("/pdi/{order_id}/prep-planner")
def save_prep_planner(order_id: int, body: PrepPlannerIn, request: Request, conn=Depends(get_conn)):
    """Put the preparation on a team's planner, or move it (one per PDI order)."""
    o = _pdi(conn, order_id)
    if o["status"] not in ("draft", "sent", "booked"):
        raise bad_request("The PDI order is no longer open")
    if not conn.execute("SELECT 1 FROM teams WHERE id = %s", (body.team_id,)).fetchone():
        raise not_found("Team")
    start = _parse_start(body.start)
    v = _clean(conn, body.team_id, {"pdi_order_id": order_id, "staff_id": body.staff_id, "place_id": body.place_id,
                                    "vehicle_id": o["vehicle_id"]})
    me = request.state.staff["id"]
    old = conn.execute("SELECT id FROM planner_bookings WHERE pdi_order_id = %s FOR UPDATE", (order_id,)).fetchone()
    if late := prep_too_late(conn, order_id, start, body.minutes):
        # 0.74.4: not after the PDI: (back) in Not planned, with a warning
        conn.execute("DELETE FROM planner_bookings WHERE pdi_order_id = %s", (order_id,))
        return late
    if old:
        conn.execute("""UPDATE planner_bookings SET team_id = %s, staff_id = %s, place_id = %s, starts_at = %s,
                               minutes = %s, updated_at = now(), updated_by = %s WHERE id = %s""",
                     (body.team_id, v.get("staff_id"), v.get("place_id"), start, body.minutes, me, old["id"]))
        return {"id": old["id"]}
    row = conn.execute(
        """INSERT INTO planner_bookings (team_id, staff_id, place_id, starts_at, minutes, vehicle_id, pdi_order_id,
                                         created_by)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (body.team_id, v.get("staff_id"), v.get("place_id"), start, body.minutes, o["vehicle_id"], order_id, me)
    ).fetchone()
    return {"id": row["id"]}


@router.delete("/pdi/{order_id}/prep-planner", status_code=204)
def delete_prep_planner(order_id: int, conn=Depends(get_conn)):
    _pdi(conn, order_id)
    conn.execute("DELETE FROM planner_bookings WHERE pdi_order_id = %s", (order_id,))


def link_test_drive(conn, booking_id: Optional[int], vehicle_id: int, drive_id: int) -> None:
    """A test drive started from a booking (routers/testdrives.py): the booking points to it."""
    if booking_id:
        conn.execute("UPDATE planner_bookings SET test_drive_id = %s WHERE id = %s AND vehicle_id = %s "
                     "AND test_drive_id IS NULL", (drive_id, booking_id, vehicle_id))


def purge_booking_customers(conn) -> int:
    """Worker housekeeping: customer details wiped `trash_days` after the booking ended; bookings deleted a year after."""
    n = conn.execute(
        """UPDATE planner_bookings SET customer_name = NULL, customer_phone = NULL, customer_wiped_at = now()
            WHERE (customer_name IS NOT NULL OR customer_phone IS NOT NULL)
              AND starts_at + make_interval(mins => minutes) < now() - make_interval(days => %s)""",
        (settings.trash_days,)).rowcount
    conn.execute("DELETE FROM planner_bookings WHERE starts_at + make_interval(mins => minutes) "
                 "< now() - make_interval(days => %s)", (KEEP_DAYS,))
    return n

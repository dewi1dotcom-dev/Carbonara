"""Planner (0.51.0): one calendar per team. Each person has a line; their work orders are laid out over the working day
(System page → Work hours: day start / end, breaks), one after another, with absences.

- Lines = the team's members + people added to its planner − people taken off it (`planner_rows`).
- A work order is on a line when it is assigned to that person and has a planned start; its length is the estimate
  (1 hour when none), laid out by `worktime.work_segments` (breaks, evenings and weekends skipped).
- Moving / stretching a job saves the work order (planned start, mechanic, estimate) through `PATCH /work-orders/{id}`.
- Who: admins plan every team; others plan their own team, and need access to work orders (`work_orders._access`).
  Everyone in the team can change it (the user's rule).
- Places (0.55.0; shared by every team since 0.82.0, each planner picks its own in `planner_places`): workshop places
  (lifts / bays) are lines too (`workshop_places`); a job is drawn on its mechanic's
  line and on its place's line. Job types (`job_types`, admin-managed colours) fill the jobs.
- `/planner/load`: planned / available hours per day for the month calendar and the 7-day chart.
- Absences: holiday / away / course / other; no health information ("away", not "sick"). Deleted by the worker a year
  after they end (`purge_old_absences`).
"""
from datetime import date, datetime, timedelta
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .. import worktime
from ..common import bad_request, not_found
from ..config import settings
from ..db import get_conn
from ..worktime import OSLO, local
from ..auth import require_staff
from .work_orders import APPROVAL_MISSING_SQL, HAS_PARTS_SQL, _access as work_order_access
from .recalls import covered_sql, sources_for_make

RECALL_COVERED = covered_sql("coalesce(cc.make, v.make)")

router = APIRouter(tags=["planner"])

DEFAULT_MINUTES = 60   # a job without an estimate is drawn as one hour
MAX_DAYS = 14
MAX_LOAD_DAYS = 62   # the month calendar (6 weeks) + the 7-day chart
ABSENCE_KEEP_DAYS = 365


def planner_access(staff: dict) -> bool:
    """0.73.0 (the user's request: teams that need the planner but not work orders): Planner in the menu is enough;
    work order access (as before 0.73.0) still opens it too."""
    return bool(staff.get("is_admin") or "planner" in (staff.get("menu") or []) or work_order_access(staff))


def require_planner(staff: dict = Depends(require_staff)) -> dict:
    if not planner_access(staff):
        raise HTTPException(403, "Only staff with access to the planner can do this")
    return staff


# Work order fields that hold customer details: left out for people who see the planner without work order access.
CUSTOMER_FIELDS = ("customer_name", "customer_phone", "delivery", "recall_sources")


def _check_team(conn, staff: dict, team_id: int) -> dict:
    team = conn.execute("SELECT id, name FROM teams WHERE id = %s", (team_id,)).fetchone()
    if not team:
        raise not_found("Team")
    if not (_all_teams(staff) or team_id in _my_teams(staff)):
        raise HTTPException(403, "You can only plan your own team")
    return team


def _all_teams(staff: dict) -> bool:
    """Every team's planner: system admins only (0.88.0, the user's rule; before, every admin)."""
    return bool(staff.get("is_superadmin"))


def _my_teams(staff: dict) -> list[int]:
    """Own team + teams whose planner has a line for this person (0.56.2, the user's rule: everyone on a team's
    planner sees it, its places included, also people added from another team or without a team). An admin also
    gets the planners a system admin granted them (0.88.0, `staff.planner_grant_ids`)."""
    grants = (staff.get("planner_grant_ids") or []) if staff.get("is_admin") else []
    return list(dict.fromkeys(t for t in [staff.get("team_id"), *(staff.get("planner_teams") or []), *grants] if t))


# Each team's planner options (0.86.9, migration 083): the legend items always visible (None = the job types) and
# whether Saturday and Sunday show. Sent with the team list, since the board needs them before it is fetched.
TEAM_COLS = "id, name, planner_legend AS legend, planner_show_weekends AS show_weekends"


@router.get("/planner/teams")
def teams(conn=Depends(get_conn), staff=Depends(require_planner)):
    """The teams this person can plan: every team for system admins, else their own, those they have a line on and
    (admins) those a system admin granted them (0.88.0)."""
    if _all_teams(staff):
        return conn.execute(f"SELECT {TEAM_COLS} FROM teams ORDER BY lower(name)").fetchall()
    return conn.execute(f"SELECT {TEAM_COLS} FROM teams WHERE id = ANY(%s) ORDER BY lower(name)",
                        (_my_teams(staff),)).fetchall()


def rows(conn, team_id: int) -> list[dict]:
    """The people lines of a team's planner."""
    return conn.execute(
        """SELECT s.id AS staff_id, s.name
             FROM staff s LEFT JOIN planner_rows r ON r.team_id = %s AND r.staff_id = s.id
            WHERE s.deleted_at IS NULL AND s.active
              AND ((s.team_id = %s AND NOT coalesce(r.hidden, false)) OR (r.staff_id IS NOT NULL AND NOT r.hidden))
            ORDER BY coalesce(r.sort, 1000), lower(s.name)""", (team_id, team_id)).fetchall()


def places(conn, team_id: int) -> list[dict]:
    """The workshop places (lifts / bays) on a team's planner (0.55.0), drawn under the people. 0.82.0: places are
    shared by the whole workshop; `planner_places` says which are lines on this planner, in what order."""
    return conn.execute(
        """SELECT p.id AS place_id, p.name
             FROM planner_places pp JOIN workshop_places p ON p.id = pp.place_id
            WHERE pp.team_id = %s AND p.deleted_at IS NULL
            ORDER BY pp.sort, lower(p.name)""", (team_id,)).fetchall()


def all_places(conn) -> list[dict]:
    """Every shared place, with the planners (teams) it is a line on (0.82.0)."""
    return conn.execute(
        """SELECT p.id AS place_id, p.name,
                  coalesce((SELECT array_agg(t.name ORDER BY lower(t.name)) FROM planner_places pp
                              JOIN teams t ON t.id = pp.team_id WHERE pp.place_id = p.id), '{}') AS teams
             FROM workshop_places p WHERE p.deleted_at IS NULL ORDER BY lower(p.name)""").fetchall()


ORDER_SELECT = """SELECT w.id, w.number, w.status, w.title, w.assigned_to, w.planned_at, w.estimated_minutes,
                         coalesce(cc.registration_number, v.registration_number) AS registration_number,
                         coalesce(cc.make, v.make) AS make, coalesce(cc.model, v.model) AS model,
                         coalesce(cc.vin, v.vin) AS vin,
                         c.name AS customer_name, w.pdi_order_id, w.arrived_at, w.place_id, w.job_type_id,
                         jsonb_array_length(w.tasks) AS task_count,
                         (SELECT count(*) FROM jsonb_array_elements(w.tasks) x WHERE (x->>'done')::boolean) AS tasks_done,
                         (SELECT count(*) FROM work_time t WHERE t.work_order_id = w.id AND t.ended_at IS NULL)
                             AS clocks_running,
                         -- parts (0.55.1): "waiting for parts" until someone ticks "Parts arrived and ready"
                         w.parts_ready_at, """ + HAS_PARTS_SQL + """ AS has_parts,
                         -- the customer's approval is needed and not stored yet (0.67.0)
                         """ + APPROVAL_MISSING_SQL + """ AS approval_missing,
                         -- the car's make is covered by a recall source and the work order isn't checked yet (0.57.0)
                         (w.recall_checked_at IS NULL AND w.status IN ('open', 'in_progress') AND """ + RECALL_COVERED + """) AS recall_due,
                         -- the kiosk delivery tied to this job: where the customer parked and left the key
                         (SELECT jsonb_build_object('id', d.id, 'created_at', d.created_at, 'map_id', d.map_id,
                                     'map_name', m.name, 'map_name_no', m.name_no, 'pin_x', d.pin_x, 'pin_y', d.pin_y,
                                     'key_place', d.key_place)
                            FROM car_deliveries d LEFT JOIN delivery_maps m ON m.id = d.map_id
                           WHERE d.work_order_id = w.id ORDER BY d.created_at DESC LIMIT 1) AS delivery
                    FROM work_orders w LEFT JOIN vehicles v ON v.id = w.vehicle_id
                    LEFT JOIN customer_cars cc ON cc.id = w.customer_car_id
                    LEFT JOIN customers c ON c.id = w.customer_id"""


# Bookings that aren't work orders (0.73.0; routers/bookings.py changes them).
BOOKING_SELECT = """SELECT b.id, b.team_id, b.type_id, b.staff_id, b.place_id, b.starts_at, b.minutes, b.title, b.note,
                           b.vehicle_id, b.customer_name, b.customer_phone, b.test_drive_id, b.pdi_order_id,
                           po.prepared_at IS NOT NULL AS pdi_prepared,
                           nullif(concat_ws(' ', v.customer_first_name, v.customer_last_name), '') AS vehicle_customer,
                           v.registration_number, v.vin, v.make, v.model, v.status AS vehicle_status, v.deleted_at AS vehicle_deleted,
                           t.status AS test_drive_status,
                           bt.name AS type_name, bt.name_no AS type_name_no, bt.color AS type_color,
                           coalesce(bt.test_drive, false) AS type_test_drive
                      FROM planner_bookings b
                      LEFT JOIN booking_types bt ON bt.id = b.type_id
                      LEFT JOIN vehicles v ON v.id = b.vehicle_id
                      LEFT JOIN test_drives t ON t.id = b.test_drive_id
                      LEFT JOIN pdi_orders po ON po.id = b.pdi_order_id"""


def booking_out(b: dict) -> dict:
    """Local start / end for the frontend (in place)."""
    s = b.pop("starts_at")
    b["start"], b["end"] = local(s), local(s + timedelta(minutes=b["minutes"]))
    b["vehicle_deleted"] = b["vehicle_deleted"] is not None
    return b


def booking_types(conn, team_id: int) -> list[dict]:
    return conn.execute("SELECT id, name, name_no, color, sort, active, needs_car, needs_customer, test_drive "
                        "FROM booking_types WHERE team_id = %s ORDER BY sort, id", (team_id,)).fetchall()


def _layout(conn, team_id: int, d1: date, days: int, with_details: bool = True) -> dict:
    """The lines, the jobs laid out over the days d1 … d1 + days − 1, the absences and the capacity per line and day
    (available = working day − breaks − absences; planned = the jobs' working time that day)."""
    d2 = d1 + timedelta(days=days - 1)
    lo = datetime.combine(d1, datetime.min.time(), OSLO)
    hi = datetime.combine(d2 + timedelta(days=1), datetime.min.time(), OSLO)
    people, spots = rows(conn, team_id), places(conn, team_id)
    ids = [r["staff_id"] for r in people]
    pids = [p["place_id"] for p in spots]
    window = worktime.day_window()

    # Work orders on these lines that may reach into the range (a job can run over several days).
    orders = conn.execute(
        (ORDER_SELECT if with_details else
         "SELECT w.id, w.assigned_to, w.place_id, w.planned_at, w.estimated_minutes FROM work_orders w")
        + """ WHERE (w.assigned_to = ANY(%s) OR w.place_id = ANY(%s)) AND w.planned_at IS NOT NULL
               AND w.status <> 'cancelled' AND w.planned_at < %s AND w.planned_at > %s - interval '60 days'
             ORDER BY w.planned_at""", (ids, pids, hi, lo)).fetchall()
    cache: dict = {}

    def breaks_of(sid):
        return cache.setdefault(sid, worktime.person_breaks(conn, sid))

    shown = []
    for o in orders:
        segs = worktime.work_segments(o["planned_at"], o["estimated_minutes"] or DEFAULT_MINUTES,
                                      breaks_of(o["assigned_to"]), window)
        if not segs or segs[-1][1] <= lo:
            continue
        o["segments"] = [[local(s), local(e)] for s, e in segs if e > lo and s < hi]
        o["planned_local"] = local(o.pop("planned_at"))
        o["end_local"] = local(segs[-1][1])
        shown.append(o)
    absences = conn.execute(
        """SELECT id, staff_id, kind, starts_at, ends_at, note FROM absences
            WHERE staff_id = ANY(%s) AND starts_at < %s AND ends_at > %s ORDER BY starts_at""", (ids, hi, lo)).fetchall()
    for a in absences:
        a["start"], a["end"] = local(a.pop("starts_at")), local(a.pop("ends_at"))
    # Bookings that aren't work orders (0.73.0): at their clock time on a person's or a place's line.
    bookings = conn.execute(
        BOOKING_SELECT + """ WHERE (b.staff_id = ANY(%s) OR b.place_id = ANY(%s))
                               AND b.starts_at < %s AND b.starts_at + make_interval(mins => b.minutes) > %s
                             ORDER BY b.starts_at""", (ids, pids, hi, lo)).fetchall()
    for b in bookings:
        booking_out(b)

    day_list = [d1 + timedelta(days=i) for i in range(days)]

    def booked_on(match, free) -> float:
        """Seconds of matching bookings inside a day's working time (they count as planned, like jobs)."""
        total = 0.0
        for b in bookings:
            if match(b):
                bs = datetime.fromisoformat(b["start"]).replace(tzinfo=OSLO)
                be = datetime.fromisoformat(b["end"]).replace(tzinfo=OSLO)
                total += sum(max(0.0, (min(e, be) - max(s, bs)).total_seconds()) for s, e in free)
        return total

    def planned_on(match, d: date) -> float:
        total = 0.0
        for o in shown:
            if match(o):
                for s, e in o["segments"]:
                    if s[:10] == d.isoformat():
                        total += (datetime.fromisoformat(e) - datetime.fromisoformat(s)).total_seconds()
        return total

    capacity = {}
    for line in people:
        sid = line["staff_id"]
        for d in day_list:
            free = worktime.free_intervals(d, breaks_of(sid)(d), window)
            avail = sum((e - s).total_seconds() for s, e in free)
            for a in absences:
                if a["staff_id"] != sid:
                    continue
                a_s = datetime.fromisoformat(a["start"]).replace(tzinfo=OSLO)
                a_e = datetime.fromisoformat(a["end"]).replace(tzinfo=OSLO)
                for s, e in free:
                    avail -= max(0.0, (min(e, a_e) - max(s, a_s)).total_seconds())
            capacity[f"s{sid}:{d.isoformat()}"] = {
                "available": int(max(0, avail)),
                "planned": int(planned_on(lambda o: o["assigned_to"] == sid, d)
                               + booked_on(lambda b: b["staff_id"] == sid, free))}
    default = worktime.default_breaks()
    for spot in spots:
        pid = spot["place_id"]
        for d in day_list:
            free = worktime.free_intervals(d, default, window)
            avail = sum((e - s).total_seconds() for s, e in free)
            capacity[f"p{pid}:{d.isoformat()}"] = {
                "available": int(avail),
                "planned": int(planned_on(lambda o: o["place_id"] == pid, d)
                               + booked_on(lambda b: b["place_id"] == pid, free))}
    countries = worktime.active_countries()
    holidays = {d.isoformat(): hs for d in day_list if (hs := worktime.holidays_on(d, countries))}
    return {"people": people, "places": spots, "ids": ids, "pids": pids, "days": day_list, "window": window,
            "orders": shown, "absences": absences, "capacity": capacity, "holidays": holidays, "bookings": bookings}


def _start_date(start: Optional[str]) -> date:
    try:
        return date.fromisoformat(start) if start else worktime.today()
    except ValueError:
        raise bad_request("Check the date")


def pdi_preps(conn) -> list[dict]:
    """0.74.2 (the user's rule): every booked PDI whose car isn't prepared and whose preparation isn't on a planner yet
    is a "PDI Prep" in "Not planned" on every team's planner, to drag onto a line (→ `PUT /pdi/{id}/prep-planner`).
    `suggest` = the PDI date minus `pdi_prep_days` working days, at the start of the working day."""
    rows_ = conn.execute(
        """SELECT o.id AS pdi_order_id, o.vehicle_id, o.pdi_at, v.registration_number, v.vin, v.make, v.model,
                  nullif(concat_ws(' ', v.customer_first_name, v.customer_last_name), '') AS customer_name
             FROM pdi_orders o JOIN vehicles v ON v.id = o.vehicle_id
            WHERE o.status = 'booked' AND o.prepared_at IS NULL AND v.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM planner_bookings b WHERE b.pdi_order_id = o.id)
            ORDER BY o.pdi_at LIMIT 100""").fetchall()
    w0 = worktime.day_window()[0]
    for r in rows_:
        at = r.pop("pdi_at")
        r["pdi_local"] = local(at)
        day = worktime.sub_working_days(at.astimezone(OSLO).date(), settings.pdi_prep_days) if at else worktime.today()
        r["suggest"] = f"{day.isoformat()}T{w0 // 60:02d}:{w0 % 60:02d}"
    return rows_


def visibility(conn, team_id: int) -> dict:
    """What this team's planner shows (0.81.0, migration 080): job types hidden, work orders without a type, PDI Prep."""
    row = conn.execute("SELECT planner_hidden_types, planner_hide_untyped, planner_hide_pdi_prep FROM teams WHERE id = %s",
                       (team_id,)).fetchone() or {}
    return {"hidden_types": list(row.get("planner_hidden_types") or []),
            "hide_untyped": bool(row.get("planner_hide_untyped")),
            "hide_pdi_prep": bool(row.get("planner_hide_pdi_prep"))}


def shows_order(vis: dict, o: dict) -> bool:
    t = o.get("job_type_id")
    return not vis["hide_untyped"] if t is None else t not in vis["hidden_types"]


def job_types(conn) -> list[dict]:
    return conn.execute("SELECT id, name, name_no, color, sort, active, warranty FROM job_types ORDER BY sort, id").fetchall()


@router.get("/planner")
def planner(team_id: int, start: Optional[str] = None, days: int = 1, conn=Depends(get_conn),
            staff=Depends(require_planner)):
    team = _check_team(conn, staff, team_id)
    lay = _layout(conn, team_id, _start_date(start), max(1, min(days, MAX_DAYS)))
    ids, pids = lay["ids"], lay["pids"]
    unplanned = conn.execute(
        ORDER_SELECT + """ WHERE w.status IN ('open', 'in_progress')
                             AND (w.planned_at IS NULL OR NOT (coalesce(w.assigned_to = ANY(%s), false)
                                                              OR coalesce(w.place_id = ANY(%s), false)))
                             AND (w.assigned_to IS NULL OR w.assigned_to = ANY(%s) OR w.place_id = ANY(%s))
                           ORDER BY w.created_at LIMIT 100""", (ids, pids, ids, pids)).fetchall()
    for o in unplanned:
        o["planned_local"] = local(o.pop("planned_at"))
    # jobs that need a recall check get their sources, so "Check for recalls" opens the source's site (0.57.1)
    by_make: dict = {}
    for o in [*lay["orders"], *unplanned]:
        if o.get("recall_due"):
            key = (o.get("make") or "").lower()
            o["recall_sources"] = by_make.setdefault(key, [s for s in sources_for_make(conn, o.get("make")) if s["url"]])
    # 0.81.0: job types / PDI Prep this team doesn't want on its planner are left out (after the capacity was worked
    # out in _layout, so a person busy with a hidden job isn't shown as free).
    vis = visibility(conn, team_id)
    lay["orders"] = [o for o in lay["orders"] if shows_order(vis, o)]
    unplanned = [o for o in unplanned if shows_order(vis, o)]
    if vis["hide_pdi_prep"]:
        lay["bookings"] = [b for b in lay["bookings"] if not b.get("pdi_order_id")]
    lines = [{"kind": "staff", "key": f"s{r['staff_id']}", **r} for r in lay["people"]] + \
            [{"kind": "place", "key": f"p{p['place_id']}", **p} for p in lay["places"]]
    wo_access = work_order_access(staff)
    if not wo_access:
        # 0.73.0: the planner without work order access: work orders are blocks only (reg. no., type, time), no
        # customer details, nothing to plan from "Not planned".
        unplanned = []
        for o in lay["orders"]:
            for k in CUSTOMER_FIELDS:
                o.pop(k, None)
    return {"team": team, "rows": lines, "days": lay["days"], "window": lay["window"],
            "breaks": worktime.default_breaks(), "orders": lay["orders"], "absences": lay["absences"],
            "unplanned": unplanned, "capacity": lay["capacity"], "today": worktime.today(),
            "holidays": lay["holidays"], "weekend_work": worktime.weekend_work(),
            "job_types": job_types(conn), "can_edit": wo_access, "wo_access": wo_access,
            "bookings": lay["bookings"], "booking_types": booking_types(conn, team_id),
            "pdi_preps": [] if vis["hide_pdi_prep"] else pdi_preps(conn), "visibility": vis,
            "my_teams": [] if _all_teams(staff) else _my_teams(staff), "all_teams": _all_teams(staff),
            "is_admin": bool(staff.get("is_admin"))}


@router.get("/planner/load")
def load(team_id: int, start: str, days: int = 42, conn=Depends(get_conn), staff=Depends(require_planner)):
    """How full each day is (the people lines: planned / available seconds), for the month calendar and the
    7-day chart (0.55.0)."""
    _check_team(conn, staff, team_id)
    lay = _layout(conn, team_id, _start_date(start), max(1, min(days, MAX_LOAD_DAYS)), with_details=False)
    out = []
    for d in lay["days"]:
        cells = [lay["capacity"][f"s{sid}:{d.isoformat()}"] for sid in lay["ids"]]
        out.append({"date": d, "available": sum(c["available"] for c in cells),
                    "planned": sum(c["planned"] for c in cells),
                    "holidays": lay["holidays"].get(d.isoformat(), [])})
    return out


class RowsIn(BaseModel):
    staff_ids: list[int] = Field(max_length=200)


@router.put("/planner/{team_id}/rows")
def save_rows(team_id: int, body: RowsIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """The lines of the team's planner, in order. Members left out are taken off; others in the list are added."""
    _check_team(conn, staff, team_id)
    wanted = list(dict.fromkeys(body.staff_ids))
    found = {r["id"] for r in conn.execute("SELECT id FROM staff WHERE id = ANY(%s) AND deleted_at IS NULL",
                                           (wanted,)).fetchall()}
    wanted = [s for s in wanted if s in found]
    members = {r["id"] for r in conn.execute("SELECT id FROM staff WHERE team_id = %s", (team_id,)).fetchall()}
    conn.execute("DELETE FROM planner_rows WHERE team_id = %s", (team_id,))
    for i, sid in enumerate(wanted):
        conn.execute("INSERT INTO planner_rows (team_id, staff_id, sort, hidden) VALUES (%s, %s, %s, false)",
                     (team_id, sid, i))
    for sid in members - set(wanted):
        conn.execute("INSERT INTO planner_rows (team_id, staff_id, sort, hidden) VALUES (%s, %s, 1000, true)",
                     (team_id, sid))
    return {"rows": rows(conn, team_id)}


class PlaceIn(BaseModel):
    id: Optional[int] = None
    name: str = Field(min_length=1, max_length=60)


class PlacesIn(BaseModel):
    places: list[PlaceIn] = Field(max_length=100)


_key = lambda name: "".join(ch for ch in name.lower() if ch.isalnum())


@router.get("/planner/places")
def list_places(conn=Depends(get_conn), _staff=Depends(require_planner)):
    """All shared places, for "Add a place" in the Lines dialog (0.82.0)."""
    return all_places(conn)


@router.put("/planner/{team_id}/places")
def save_places(team_id: int, body: PlacesIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """The places on the team's planner, in order (0.82.0: shared places). A place with an id is an existing shared
    place (its name may be changed: for every planner); one without is made and put on this planner. Places left out
    are only taken off this planner: other planners keep them, and so do their jobs."""
    _check_team(conn, staff, team_id)
    existing = {p["place_id"]: p for p in all_places(conn)}
    names = {_key(p["name"]): pid for pid, p in existing.items()}
    wanted: list[int] = []
    for p in body.places:
        name = " ".join(p.name.split())
        if not name:
            raise bad_request("Give the place a name")
        if p.id is not None:
            if p.id not in existing:
                raise not_found("Place")
            if name != existing[p.id]["name"]:
                # a new name may not be another place's (0.82.1: places that already share a name, from before
                # places were shared, can still be saved unchanged)
                if _key(name) != _key(existing[p.id]["name"]) and names.get(_key(name)) not in (None, p.id):
                    raise bad_request(f"There is already a place called {name}")
                conn.execute("UPDATE workshop_places SET name = %s WHERE id = %s", (name, p.id))
                names = {k: v for k, v in names.items() if v != p.id} | {_key(name): p.id}
            pid = p.id
        elif _key(name) in names:   # the same name as a shared place: use that one (no duplicate lifts)
            pid = names[_key(name)]
        else:
            pid = conn.execute("INSERT INTO workshop_places (team_id, name) VALUES (%s, %s) RETURNING id",
                               (team_id, name)).fetchone()["id"]
            names[_key(name)] = pid
        if pid not in wanted:
            wanted.append(pid)
    conn.execute("DELETE FROM planner_places WHERE team_id = %s", (team_id,))
    for i, pid in enumerate(wanted):
        conn.execute("INSERT INTO planner_places (team_id, place_id, sort) VALUES (%s, %s, %s)", (team_id, pid, i))
    return {"places": places(conn, team_id)}


@router.delete("/planner/places/{place_id}")
def delete_place(place_id: int, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Admins: remove a shared place from every planner (hidden; jobs that are finished keep the name)."""
    if not staff.get("is_admin"):
        raise HTTPException(403, "Only admins can delete a place for every planner")
    if not conn.execute("UPDATE workshop_places SET deleted_at = now() WHERE id = %s AND deleted_at IS NULL RETURNING id",
                        (place_id,)).fetchone():
        raise not_found("Place")
    conn.execute("DELETE FROM planner_places WHERE place_id = %s", (place_id,))
    # planned jobs that aren't finished leave the removed place (still on their mechanic's line)
    conn.execute("UPDATE work_orders SET place_id = NULL WHERE place_id = %s AND status IN ('open', 'in_progress')",
                 (place_id,))
    return {"ok": True}


class VisibilityIn(BaseModel):
    hidden_types: list[int] = Field(default_factory=list, max_length=200)
    hide_untyped: bool = False
    hide_pdi_prep: bool = False


@router.put("/planner/{team_id}/visibility")
def save_visibility(team_id: int, body: VisibilityIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Admins (like the job types): which work orders this team's planner shows (0.81.0)."""
    if not staff.get("is_admin"):
        raise HTTPException(403, "Only admins can choose what a planner shows")
    _check_team(conn, staff, team_id)
    known = {t["id"] for t in job_types(conn)}
    hidden = sorted({t for t in body.hidden_types if t in known})
    conn.execute("""UPDATE teams SET planner_hidden_types = %s, planner_hide_untyped = %s, planner_hide_pdi_prep = %s
                     WHERE id = %s""", (hidden, body.hide_untyped, body.hide_pdi_prep, team_id))
    return visibility(conn, team_id)


class PlannerOptionsIn(BaseModel):
    legend: Optional[list[str]] = Field(None, max_length=300)   # None = back to the default (the job types)
    show_weekends: bool = True


@router.put("/planner/{team_id}/options")
def save_options(team_id: int, body: PlannerOptionsIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Admins: the team's planner options (0.86.9), the same for everyone who opens that team's planner."""
    if not staff.get("is_admin"):
        raise HTTPException(403, "Only admins can change the planner options")
    _check_team(conn, staff, team_id)
    legend = None if body.legend is None else sorted({k[:40] for k in body.legend if k})
    conn.execute("UPDATE teams SET planner_legend = %s, planner_show_weekends = %s WHERE id = %s",
                 (legend, body.show_weekends, team_id))
    return conn.execute(f"SELECT {TEAM_COLS} FROM teams WHERE id = %s", (team_id,)).fetchone()


@router.get("/job-types")
def list_job_types(conn=Depends(get_conn), _staff=Depends(require_planner)):
    return job_types(conn)


class JobTypeIn(BaseModel):
    id: Optional[int] = None
    name: str = Field(min_length=1, max_length=60)
    name_no: Optional[str] = Field(None, max_length=60)
    color: str = Field(pattern=r"^#[0-9A-Fa-f]{6}$")
    active: bool = True
    warranty: Optional[bool] = None   # 0.67.0: warranty / recall: the customer must approve (None = unchanged)


class JobTypesIn(BaseModel):
    types: list[JobTypeIn] = Field(max_length=60)


@router.put("/job-types")
def save_job_types(body: JobTypesIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Admins: the job types and their colours, in order. A type left out is only switched off (work orders keep it)."""
    if not staff.get("is_admin"):
        raise HTTPException(403, "Only admins can change the job types")
    old = {t["id"] for t in job_types(conn)}
    kept = set()
    for i, t in enumerate(body.types):
        name = " ".join(t.name.split())
        name_no = " ".join((t.name_no or "").split()) or None
        if not name:
            raise bad_request("Give the job type a name")
        if t.id in old:
            conn.execute("UPDATE job_types SET name = %s, name_no = %s, color = %s, sort = %s, active = %s, "
                         "warranty = coalesce(%s, warranty) WHERE id = %s",
                         (name, name_no, t.color.upper(), i, t.active, t.warranty, t.id))
            kept.add(t.id)
        else:
            conn.execute("INSERT INTO job_types (name, name_no, color, sort, active, warranty) "
                         "VALUES (%s, %s, %s, %s, %s, %s)", (name, name_no, t.color.upper(), i, t.active, bool(t.warranty)))
    gone = list(old - kept)
    if gone:
        conn.execute("UPDATE job_types SET active = false WHERE id = ANY(%s)", (gone,))
    return job_types(conn)


@router.get("/planner/{team_id}/people")
def people(team_id: int, conn=Depends(get_conn), staff=Depends(require_planner)):
    """Everyone who can be given a line (active staff)."""
    _check_team(conn, staff, team_id)
    return conn.execute("SELECT id, name, team_id FROM staff WHERE deleted_at IS NULL AND active "
                        "ORDER BY lower(name)").fetchall()


class AbsenceIn(BaseModel):
    staff_id: int
    kind: Literal["holiday", "away", "course", "other"]
    start: str   # local "2026-11-25T07:00"
    end: str
    note: Optional[str] = Field(None, max_length=200)


def _absence_times(body: AbsenceIn) -> tuple[datetime, datetime]:
    try:
        s = worktime.parse_local(*body.start.split("T"))
        e = worktime.parse_local(*body.end.split("T"))
    except (ValueError, TypeError):
        raise bad_request("Check the dates and times")
    if e <= s:
        raise bad_request("The end must be after the start")
    return s, e


def _check_person(conn, staff: dict, staff_id: int) -> None:
    """Absences are set for people with a line in a planner the user can change."""
    if _all_teams(staff):
        return
    if not any(staff_id in {r["staff_id"] for r in rows(conn, t)} for t in _my_teams(staff)):
        raise HTTPException(403, "You can only plan your own team")


@router.post("/planner/absences", status_code=201)
def add_absence(body: AbsenceIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    _check_person(conn, staff, body.staff_id)
    s, e = _absence_times(body)
    row = conn.execute(
        "INSERT INTO absences (staff_id, kind, starts_at, ends_at, note, created_by) VALUES (%s, %s, %s, %s, %s, %s) "
        "RETURNING id", (body.staff_id, body.kind, s, e, (body.note or "").strip() or None, staff["id"])).fetchone()
    return {"id": row["id"]}


@router.put("/planner/absences/{absence_id}")
def edit_absence(absence_id: int, body: AbsenceIn, conn=Depends(get_conn), staff=Depends(require_planner)):
    old = conn.execute("SELECT staff_id FROM absences WHERE id = %s", (absence_id,)).fetchone()
    if not old:
        raise not_found("Absence")
    _check_person(conn, staff, old["staff_id"])
    _check_person(conn, staff, body.staff_id)
    s, e = _absence_times(body)
    conn.execute("UPDATE absences SET staff_id = %s, kind = %s, starts_at = %s, ends_at = %s, note = %s WHERE id = %s",
                 (body.staff_id, body.kind, s, e, (body.note or "").strip() or None, absence_id))
    return {"id": absence_id}


@router.delete("/planner/absences/{absence_id}", status_code=204)
def delete_absence(absence_id: int, conn=Depends(get_conn), staff=Depends(require_planner)):
    old = conn.execute("SELECT staff_id FROM absences WHERE id = %s", (absence_id,)).fetchone()
    if not old:
        raise not_found("Absence")
    _check_person(conn, staff, old["staff_id"])
    conn.execute("DELETE FROM absences WHERE id = %s", (absence_id,))


def purge_old_absences(conn) -> int:
    """Absences that ended more than a year ago (worker housekeeping)."""
    return conn.execute("DELETE FROM absences WHERE ends_at < now() - make_interval(days => %s)",
                        (ABSENCE_KEEP_DAYS,)).rowcount

import datetime as dt
import logging
from urllib.parse import urlencode
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request

from .. import photostore, vegvesen, vinlib
from ..common import (READY_SQL, RETENTION_DUE_SQL, RIGHT_PHOTO_SQL, add_tyre_warnings, bad_request, check_staff, conflict, log_event, not_found, patch_fields,
                      place_in_location, purge_vehicle, service_due, similar_vehicles, soft_delete_vehicle,
                      update_row)
from ..config import settings
from ..db import get_conn
from .recalls import OPEN_COUNT_SQL
from .vehicle_photos import AD_PHOTO_SQL
from ..schemas import MarkRegisteredIn, MoveIn, RepairIn, ResolveMismatchIn, VehicleDetails, VinCorrectionIn

log = logging.getLogger("carbonara.vehicles")
router = APIRouter(tags=["vehicles"])


def me(request: Request) -> int:
    """The logged-in staff member: who did it is always the session user (0.73.2, the user's rule), never a staff id
    sent by the browser."""
    return request.state.staff["id"]

# The latest recorded mileage, from wherever it was entered: arrival inspection, service, test drive
# (out and back) or PDI done. Newest date wins (a service has a date only: midnight that day).
LATEST_KM_SQL = """
SELECT km, at, source FROM (
    SELECT odometer_km AS km, coalesce(completed_at, started_at) AS at, 'inspection' AS source
      FROM inspections WHERE vehicle_id = %(v)s AND status <> 'cancelled' AND odometer_km IS NOT NULL
    UNION ALL
    SELECT last_service_km, last_service_date::timestamptz, 'service'
      FROM vehicles WHERE id = %(v)s AND last_service_km IS NOT NULL AND last_service_date IS NOT NULL
    UNION ALL
    SELECT odometer_out, started_at, 'test_drive'
      FROM test_drives WHERE vehicle_id = %(v)s AND odometer_out IS NOT NULL
    UNION ALL
    SELECT odometer_in, returned_at, 'test_drive'
      FROM test_drives WHERE vehicle_id = %(v)s AND odometer_in IS NOT NULL AND returned_at IS NOT NULL
    UNION ALL
    SELECT done_km, done_at, 'pdi'
      FROM pdi_orders WHERE vehicle_id = %(v)s AND done_km IS NOT NULL AND done_at IS NOT NULL
    UNION ALL
    SELECT listed_km, listed_km_at, 'ad'  -- the car's ad (0.45.0)
      FROM vehicles WHERE id = %(v)s AND listed_km IS NOT NULL AND listed_km_at IS NOT NULL
    UNION ALL
    SELECT km, km_at, 'work_order'  -- a work order on the car in stock, e.g. its PDI (0.80.3)
      FROM work_orders WHERE vehicle_id = %(v)s AND km IS NOT NULL AND km_at IS NOT NULL AND status <> 'cancelled'
) m
ORDER BY at DESC, km DESC
LIMIT 1"""

REGISTRY_COLUMNS = """r.sync_status, r.next_sync_at, r.last_attempt_at, r.last_success_at,
    r.failures, r.last_error, r.registration_number, r.registration_status,
    r.first_registered_norway, r.first_registered, r.eu_control_due, r.eu_control_last_approved,
    r.make, r.model, r.type_designation, r.vehicle_class, r.body_type, r.color, r.fuel,
    r.power_kw, r.engine_cc, r.seats, r.curb_weight_kg, r.total_weight_kg"""


@router.get("/registry/status", tags=["registry"])
def registry_status(conn=Depends(get_conn)):
    counts = conn.execute(
        """SELECT count(*) FILTER (WHERE r.sync_status = 'ok')        AS ok,
                  count(*) FILTER (WHERE r.sync_status = 'pending')   AS pending,
                  count(*) FILTER (WHERE r.sync_status = 'not_found') AS not_found,
                  count(*) FILTER (WHERE r.sync_status = 'error')     AS error,
                  count(*) FILTER (WHERE r.next_sync_at <= now())     AS due
             FROM vehicle_registry r JOIN vehicles v ON v.id = r.vehicle_id
            WHERE v.registered_marked_at IS NOT NULL AND v.deleted_at IS NULL"""
    ).fetchone()
    last_error = conn.execute(
        """SELECT last_error, last_attempt_at FROM vehicle_registry
            WHERE sync_status = 'error' ORDER BY last_attempt_at DESC NULLS LAST LIMIT 1"""
    ).fetchone()
    key = vegvesen.settings.vegvesen_api_key
    return {"configured": vegvesen.is_configured(), "sync_days": vegvesen.settings.vegvesen_sync_days,
            # Only the last 4 characters, so staff can confirm which key is active after replacing it.
            "key_hint": key[-4:] if len(key) >= 8 else None,
            **counts, "last_error": last_error}


@router.get("/registry/lookup", tags=["registry"])
def registry_lookup(vin: Optional[str] = None, regnr: Optional[str] = None, conn=Depends(get_conn)):
    """Look a car up in Statens vegvesen by VIN or registration number, before
    an arrival inspection starts. Also reports differences from a car we know."""
    if not vegvesen.is_configured():
        return {"configured": False, "found": False}
    if not (vin or regnr):
        raise bad_request("Give a VIN or a registration number")
    try:
        item = vegvesen.fetch_by_vin(vinlib.normalize(vin)) if vin else vegvesen.fetch_by_regnr(regnr)
    except vegvesen.NotFound as exc:
        return {"configured": True, "found": False, "message": str(exc)}
    except vegvesen.RegistryError as exc:
        return {"configured": True, "found": False, "error": True, "message": str(exc)}

    info = vegvesen.summary(item)
    vehicle = info["vin"] and conn.execute(
        "SELECT * FROM vehicles WHERE vin = %s AND deleted_at IS NULL", (info["vin"],)).fetchone()
    mismatches = []
    if vehicle:
        reg = conn.execute("SELECT kept_values FROM vehicle_registry WHERE vehicle_id = %s",
                           (vehicle["id"],)).fetchone()
        mismatches = vegvesen.mismatch_list(vehicle, item, reg["kept_values"] if reg else None)
    # The plate already on another car in Carbonara (different VIN): probably
    # the same car entered earlier with a mistyped VIN.
    reg_matches = [s for s in similar_vehicles(conn, info["vin"] or "", info["values"].get("registration_number"),
                                               vehicle["id"] if vehicle else None)
                   if s["reason"] == "same_reg"] if info["values"].get("registration_number") else []
    return {"configured": True, "found": True, **info,
            "existing_vehicle_id": vehicle["id"] if vehicle else None, "mismatches": mismatches,
            "reg_matches": reg_matches}


@router.get("/vehicles")
def list_vehicles(q: Optional[str] = None, status: Optional[str] = None, condition: Optional[str] = None,
                  limit: int = 100, conn=Depends(get_conn)):
    # condition: 'new' (factory new), 'used', or 'unset' (not chosen yet)
    # status: a vehicles.status value, or 'ready' (ready for registration and delivery)
    term = f"%{q.strip()}%" if q and q.strip() else None
    # Reg. numbers are stored without spaces, so "EB 82655" must find "EB82655".
    regterm = f"%{vegvesen.normalize_regnr(q)}%" if q and vegvesen.normalize_regnr(q) else None
    rows = conn.execute(
        f"""SELECT v.*, l.code AS location_code, l.zone AS location_zone, {READY_SQL} AS ready_for_delivery,
                  r.sync_status AS registry_status, r.eu_control_due,
                  r.registration_status,
                  coalesce(r.first_registered, r.first_registered_norway) AS first_registered,
                  r.data -> 'registrering' -> 'registreringsstatus' ->> 'kodeVerdi' AS registration_status_code,
                  (SELECT t.id FROM test_drives t WHERE t.vehicle_id = v.id AND t.status = 'out') AS test_drive_id,
                  po.status AS pdi_status, po.pdi_at, {RIGHT_PHOTO_SQL}, {AD_PHOTO_SQL}, {OPEN_COUNT_SQL} AS open_recalls,
                  NOT EXISTS (SELECT 1 FROM inspections ai WHERE ai.vehicle_id = v.id AND ai.kind = 'arrival'
                               AND ai.status = 'completed') AS no_arrival
             FROM vehicles v
             LEFT JOIN pdi_orders po ON po.vehicle_id = v.id AND po.status NOT IN ('done', 'cancelled')
             LEFT JOIN storage_assignments a ON a.vehicle_id = v.id AND a.removed_at IS NULL
             LEFT JOIN storage_spots l ON l.id = a.location_id
             LEFT JOIN vehicle_registry r ON r.vehicle_id = v.id
            WHERE v.deleted_at IS NULL
              AND (%(status)s::text IS NULL OR v.status = %(status)s
                   OR (%(status)s = 'ready' AND {READY_SQL}))
              AND (%(condition)s::text IS NULL OR v.condition = %(condition)s
                   OR (%(condition)s = 'unset' AND v.condition IS NULL))
              AND (%(term)s::text IS NULL
                   OR v.vin ILIKE %(term)s OR v.make ILIKE %(term)s OR v.model ILIKE %(term)s
                   OR v.variant ILIKE %(term)s OR v.color ILIKE %(term)s
                   OR concat_ws(' ', v.make, v.model, v.variant) ILIKE %(term)s
                   OR v.registration_number ILIKE %(regterm)s OR l.code ILIKE %(term)s)
            ORDER BY v.updated_at DESC
            LIMIT %(limit)s""",
        {"status": status, "condition": condition or None, "term": term, "regterm": regterm or term, "limit": max(1, min(limit, 500))},
    ).fetchall()
    for row in rows:
        row["service"] = service_due(row, row["first_registered"])
    return add_tyre_warnings(rows)


# Before /vehicles/{vehicle_id}, so "prices" isn't read as a car id. (The query lives further down.)
@router.get("/vehicles/prices")
def stock_prices(conn=Depends(get_conn)):
    return stock_prices_list(conn)


@router.get("/vehicles/{vehicle_id}")
def get_vehicle(vehicle_id: int, conn=Depends(get_conn)):
    vehicle = conn.execute(f"SELECT v.*, {READY_SQL} AS ready_for_delivery, {OPEN_COUNT_SQL} AS open_recalls "
                           "FROM vehicles v WHERE v.id = %s AND v.deleted_at IS NULL", (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    location = conn.execute(
        """SELECT l.id, l.code, l.zone, a.placed_at
             FROM storage_assignments a JOIN storage_spots l ON l.id = a.location_id
            WHERE a.vehicle_id = %s AND a.removed_at IS NULL""",
        (vehicle_id,),
    ).fetchone()
    inspections = conn.execute(
        """SELECT i.id, i.kind, i.status, i.started_at, i.completed_at, i.odometer_km,
                  s.name AS inspector_name,
                  (SELECT count(*) FROM damages d WHERE d.inspection_id = i.id) AS damage_count,
                  (SELECT p.id FROM inspection_photos p
                    WHERE p.inspection_id = i.id AND p.kind = 'front') AS front_photo_id
             FROM inspections i LEFT JOIN staff s ON s.id = i.inspector_id
            WHERE i.vehicle_id = %s
            ORDER BY i.started_at DESC""",
        (vehicle_id,),
    ).fetchall()
    open_damages = conn.execute(
        """SELECT d.*, i.started_at AS inspected_at
             FROM damages d JOIN inspections i ON i.id = d.inspection_id
            WHERE d.vehicle_id = %s AND d.repaired_at IS NULL AND i.status = 'completed'
            ORDER BY d.id""",
        (vehicle_id,),
    ).fetchall()
    events = conn.execute(
        """SELECT e.*, s.name AS staff_name
             FROM vehicle_events e LEFT JOIN staff s ON s.id = e.staff_id
            WHERE e.vehicle_id = %s
            ORDER BY e.occurred_at DESC, e.id DESC""",
        (vehicle_id,),
    ).fetchall()
    repaired_damages = conn.execute(
        """SELECT d.*, i.started_at AS inspected_at
             FROM damages d JOIN inspections i ON i.id = d.inspection_id
            WHERE d.vehicle_id = %s AND d.repaired_at IS NOT NULL
            ORDER BY d.repaired_at DESC""",
        (vehicle_id,),
    ).fetchall()
    registry = conn.execute(
        f"SELECT {REGISTRY_COLUMNS}, r.data, r.kept_values FROM vehicle_registry r WHERE r.vehicle_id = %s",
        (vehicle_id,),
    ).fetchone()
    details, values, mismatches = [], {}, []
    if registry:
        raw, kept = registry.pop("data"), registry.pop("kept_values")
        registry |= vegvesen.overview(raw)
        details = vegvesen.details(raw)
        values = vegvesen.vehicle_values(raw)
        mismatches = vegvesen.mismatch_list(vehicle, raw, kept)
    test_drive = conn.execute(
        """SELECT t.id, t.started_at, t.customer_name, t.customer_phone, t.removed_items, t.added_items,
                  tp.name AS trade_plate_name, t.plate_moved_at
             FROM test_drives t LEFT JOIN trade_plates tp ON tp.id = t.trade_plate_id
            WHERE t.vehicle_id = %s AND t.status = 'out'""",
        (vehicle_id,),
    ).fetchone()
    # Photos from the latest completed arrival inspection that has any (a car that came back
    # has several). Cancelled ones are skipped; one in progress is used only if none is completed.
    arrival_photos = conn.execute(
        """SELECT p.id, p.kind, p.uploaded_at, i.id AS inspection_id, i.started_at AS inspected_at
             FROM inspection_photos p JOIN inspections i ON i.id = p.inspection_id
            WHERE i.id = (SELECT i2.id FROM inspections i2
                           WHERE i2.vehicle_id = %s AND i2.kind = 'arrival' AND i2.status <> 'cancelled'
                             AND EXISTS (SELECT 1 FROM inspection_photos p2 WHERE p2.inspection_id = i2.id)
                           ORDER BY (i2.status = 'completed') DESC, i2.started_at DESC LIMIT 1)
            ORDER BY array_position(ARRAY['front','rear','left','right','vin','damage','other'], p.kind), p.uploaded_at""",
        (vehicle_id,),
    ).fetchall()
    marked_by = vehicle["registered_marked_by"] and conn.execute(
        "SELECT name FROM staff WHERE id = %s", (vehicle["registered_marked_by"],)
    ).fetchone()
    return {
        **vehicle,
        "registered_marked_by_name": marked_by["name"] if marked_by else None,
        "vin_info": vinlib.describe(vehicle["vin"]),
        "current_location": location,
        "active_test_drive": test_drive,
        "inspections": inspections,
        "arrival_photos": arrival_photos,
        "open_damages": open_damages,
        "events": events,
        "registry": registry,
        "repaired_damages": repaired_damages,
        "registry_details": details,
        "registry_values": values,          # what Statens vegvesen says, for hints in the edit form
        "registry_mismatches": mismatches,  # differences waiting for staff to confirm
        "registry_configured": vegvesen.is_configured(),
        "service": service_due(vehicle, registry and (registry["first_registered"] or registry["first_registered_norway"])),
        "possible_duplicates": similar_vehicles(conn, vehicle["vin"], vehicle["registration_number"], vehicle_id),
        "tyre_warning": add_tyre_warnings([vehicle])[0]["tyre_warning"],  # summer / winter wheels vs. the season
        "mileage": conn.execute(LATEST_KM_SQL, {"v": vehicle_id}).fetchone(),  # {km, at, source} or None
        "finn_search_url": finn_search_url(vehicle),  # "Find on finn.no" (None until the FINN org id is set)
        "price_peers": price_peers(conn, vehicle),  # same make + model in stock, for the price comparison
    }


def finn_search_url(vehicle: dict) -> Optional[str]:
    """The dealer's own ads on finn.no for this make and model, opened in the person's own browser. Carbonara
    never searches finn.no itself (crawling is forbidden there); with FINN's API agreement this can become an
    automatic lookup on the server."""
    org = settings.finn_org_id
    if not org:
        return None
    query = " ".join(str(p) for p in (vehicle.get("make"), vehicle.get("model")) if p)
    return f"https://www.finn.no/mobility/search/car?{urlencode({'orgId': org, **({'q': query} if query else {})})}"


# --------------------------------------------------------------------------- #
# Deleting: Recently deleted (restorable for TRASH_DAYS), then gone for good
# --------------------------------------------------------------------------- #

@router.delete("/vehicles/{vehicle_id}", status_code=204)
def delete_vehicle(vehicle_id: int, request: Request, conn=Depends(get_conn)):
    """Move a car to Recently deleted. It is removed for good, with photos,
    after TRASH_DAYS unless it is restored."""
    staff_id = me(request)
    vehicle = conn.execute(
        "SELECT * FROM vehicles WHERE id = %s AND deleted_at IS NULL FOR UPDATE", (vehicle_id,)
    ).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    check_staff(conn, staff_id)
    if conn.execute("SELECT 1 FROM test_drives WHERE vehicle_id = %s AND status = 'out'", (vehicle_id,)).fetchone():
        raise conflict("The car is out on a test drive. Register it as returned first.")
    soft_delete_vehicle(conn, vehicle_id, reason="manual", staff_id=staff_id)
    log.info("Vehicle %s (VIN %s) moved to Recently deleted", vehicle_id, vehicle["vin"])


@router.get("/vehicles-deleted")
def list_deleted(conn=Depends(get_conn)):
    """Recently deleted cars, newest first, with the date they'll be removed for good."""
    return conn.execute(
        """SELECT v.id, v.vin, v.make, v.model, v.model_year, v.color, v.registration_number,
                  v.deleted_at, v.deleted_reason, s.name AS deleted_by_name,
                  v.deleted_at + make_interval(days => %s) AS purge_at
             FROM vehicles v LEFT JOIN staff s ON s.id = v.deleted_by
            WHERE v.deleted_at IS NOT NULL
            ORDER BY v.deleted_at DESC""",
        (settings.trash_days,),
    ).fetchall()


@router.post("/vehicles/{vehicle_id}/restore")
def restore_vehicle(vehicle_id: int, request: Request, conn=Depends(get_conn)):
    """Bring a car back from Recently deleted, into its old spot if there is room."""
    staff_id = me(request)
    vehicle = conn.execute(
        "SELECT * FROM vehicles WHERE id = %s AND deleted_at IS NOT NULL FOR UPDATE", (vehicle_id,)
    ).fetchone()
    if not vehicle:
        raise not_found("Deleted vehicle")
    check_staff(conn, staff_id)
    if conn.execute("SELECT 1 FROM vehicles WHERE vin = %s AND deleted_at IS NULL AND id <> %s",
                    (vehicle["vin"], vehicle_id)).fetchone():
        raise conflict("A car with this VIN has been added again since; it can't be restored")
    conn.execute("UPDATE vehicles SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL WHERE id = %s",
                 (vehicle_id,))
    last = conn.execute(
        "SELECT data FROM vehicle_events WHERE vehicle_id = %s AND event_type = 'deleted' ORDER BY occurred_at DESC LIMIT 1",
        (vehicle_id,),
    ).fetchone()
    spot_id = (last["data"] or {}).get("location_id") if last else None
    placed = None
    if vehicle["status"] == "in_storage" and spot_id:
        try:
            with conn.transaction():
                placed = place_in_location(conn, vehicle_id, spot_id, staff_id)
        except HTTPException:
            placed = None  # spot gone or full
    if vehicle["status"] == "in_storage" and not placed:
        conn.execute("UPDATE vehicles SET status = 'off_site' WHERE id = %s", (vehicle_id,))
    log_event(conn, vehicle_id, "restored", staff_id=staff_id,
              data={"location_code": placed["code"] if placed else None})
    return get_vehicle(vehicle_id, conn)


@router.delete("/vehicles/{vehicle_id}/permanent", status_code=204)
def purge_vehicle_now(vehicle_id: int, conn=Depends(get_conn)):
    """Remove a car from Recently deleted for good, with all data and photos."""
    vehicle = conn.execute(
        "SELECT * FROM vehicles WHERE id = %s AND deleted_at IS NOT NULL FOR UPDATE", (vehicle_id,)
    ).fetchone()
    if not vehicle:
        raise not_found("Deleted vehicle")
    photos = purge_vehicle(conn, vehicle_id)
    conn.commit()  # remove files only once the database delete is final
    for row in photos:
        photostore.remove(row)
    log.info("Vehicle %s (VIN %s) deleted permanently, %d photo(s)", vehicle_id, vehicle["vin"], len(photos))


@router.get("/retention")
def retention_info(conn=Depends(get_conn)):
    """The retention policy and what it will do soon, for the Settings page."""
    soon = 0
    if settings.retention_years > 0:
        soon = conn.execute(
            "SELECT count(*) AS n FROM (" + RETENTION_DUE_SQL.replace(
                "now() - make_interval(years => %s)", "now() + interval '30 days' - make_interval(years => %s)")
            + ") x",
            (settings.retention_years,),
        ).fetchone()["n"]
    trash = conn.execute("SELECT count(*) AS n FROM vehicles WHERE deleted_at IS NOT NULL").fetchone()["n"]
    return {"trash_days": settings.trash_days, "retention_years": settings.retention_years,
            "due_within_30_days": soon, "in_trash": trash}


# --------------------------------------------------------------------------- #
# Registration in Norway / Statens vegvesen sync
# --------------------------------------------------------------------------- #

@router.post("/vehicles/{vehicle_id}/registered")
def mark_registered(vehicle_id: int, body: MarkRegisteredIn, request: Request, conn=Depends(get_conn)):
    """Sales marks the car as registered in Norway. This enables registry sync
    and runs a first sync immediately when an API key is configured."""
    body.staff_id = me(request)
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s FOR UPDATE", (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    if vehicle["registered_marked_at"]:
        raise conflict("Vehicle is already marked as registered")
    check_staff(conn, body.staff_id)
    conn.execute(
        "UPDATE vehicles SET registered_marked_at = now(), registered_marked_by = %s WHERE id = %s",
        (body.staff_id, vehicle_id),
    )
    conn.execute(
        """INSERT INTO vehicle_registry (vehicle_id) VALUES (%s)
           ON CONFLICT (vehicle_id) DO UPDATE SET next_sync_at = now(), failures = 0""",
        (vehicle_id,),
    )
    log_event(conn, vehicle_id, "marked_registered", staff_id=body.staff_id)
    if vegvesen.is_configured():
        vegvesen.sync_vehicle(conn, vehicle_id)
    return get_vehicle(vehicle_id, conn)


@router.delete("/vehicles/{vehicle_id}/registered")
def unmark_registered(vehicle_id: int, request: Request, conn=Depends(get_conn)):
    """Undo a mistaken 'registered' mark. Registry data already fetched is kept."""
    staff_id = me(request)
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s FOR UPDATE", (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    if not vehicle["registered_marked_at"]:
        raise conflict("Vehicle is not marked as registered")
    check_staff(conn, staff_id)
    conn.execute(
        "UPDATE vehicles SET registered_marked_at = NULL, registered_marked_by = NULL WHERE id = %s",
        (vehicle_id,),
    )
    log_event(conn, vehicle_id, "registered_mark_removed", staff_id=staff_id)
    return get_vehicle(vehicle_id, conn)


@router.post("/vehicles/{vehicle_id}/registry/sync")
def sync_now(vehicle_id: int, request: Request, conn=Depends(get_conn)):
    """Fetch Statens vegvesen data now, for any car. For a car not marked as
    registered this is a one-off lookup (the worker only re-syncs registered
    cars), unless the registry says it is registered: then it is marked, as
    at arrival, and regular syncing starts."""
    vehicle = conn.execute("SELECT registered_marked_at FROM vehicles WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
                           (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    if not vegvesen.is_configured():
        raise HTTPException(503, "Statens vegvesen API key is not configured on the server")
    result = vegvesen.sync_vehicle(conn, vehicle_id)
    marked = False
    if result.get("status_code") == "REGISTRERT" and not vehicle["registered_marked_at"]:
        staff_id = request.state.staff["id"]
        conn.execute("UPDATE vehicles SET registered_marked_at = now(), registered_marked_by = %s WHERE id = %s",
                     (staff_id, vehicle_id))
        log_event(conn, vehicle_id, "marked_registered", staff_id=staff_id, data={"source": "statens_vegvesen"})
        marked = True
    return {"result": result, "marked_registered": marked, "vehicle": get_vehicle(vehicle_id, conn)}


@router.post("/vehicles/{vehicle_id}/vin-correction")
def correct_vin(vehicle_id: int, body: VinCorrectionIn, request: Request, conn=Depends(get_conn)):
    """The VIN is the car's identity and never edited (0.86.0, the user's rule); a VIN typed wrong is corrected
    only to the one Statens vegvesen has for the car's registration number (vegvesen.vin_correction)."""
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
                           (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    try:
        found = vegvesen.vin_correction(body.registration_number, vehicle["vin"], vehicle["registration_number"])
    except ValueError as exc:
        raise bad_request(str(exc))
    other = conn.execute("SELECT id FROM vehicles WHERE vin = %s AND deleted_at IS NULL AND id <> %s",
                         (found["vin"], vehicle_id)).fetchone()
    if other:
        raise conflict("Another car in stock already has this VIN")
    if not body.confirm:
        return {"old_vin": vehicle["vin"], **found}
    conn.execute("""UPDATE vehicles SET vin = %s, vin_nonstandard = %s,
                           registration_number = coalesce(registration_number, %s), updated_at = now()
                     WHERE id = %s""",
                 (found["vin"], not vinlib.is_valid_format(found["vin"]), found["registration_number"], vehicle_id))
    log_event(conn, vehicle_id, "vin_corrected", staff_id=me(request),
              data={"from": vehicle["vin"], "to": found["vin"], "registration_number": found["registration_number"]})
    vegvesen.sync_vehicle(conn, vehicle_id)
    return {"vehicle": get_vehicle(vehicle_id, conn)}


# --------------------------------------------------------------------------- #
# Cars in storage: move, take off site, mark damage repaired
# --------------------------------------------------------------------------- #

@router.post("/vehicles/{vehicle_id}/move")
def move_vehicle(vehicle_id: int, body: MoveIn, request: Request, conn=Depends(get_conn)):
    staff_id = request.state.staff["id"]  # the logged-in user is the one moving the car
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s FOR UPDATE", (vehicle_id,)).fetchone()
    if not vehicle:
        raise not_found("Vehicle")
    if vehicle["status"] == "intake":
        raise conflict("Finish the arrival inspection first; it places the car in storage")
    current = conn.execute(
        """SELECT a.id, l.id AS location_id, l.code FROM storage_assignments a
             JOIN storage_spots l ON l.id = a.location_id
            WHERE a.vehicle_id = %s AND a.removed_at IS NULL""",
        (vehicle_id,),
    ).fetchone()

    from_code = current["code"] if current else None
    if body.location_id is not None:
        if current and current["location_id"] == body.location_id:
            raise conflict(f"The car is already at {current['code']}")
        location = place_in_location(conn, vehicle_id, body.location_id, staff_id)
        conn.execute("UPDATE vehicles SET status = 'in_storage' WHERE id = %s", (vehicle_id,))
        log_event(conn, vehicle_id, "moved", staff_id=staff_id, data={
            "from": from_code, "to": location["code"], "location_id": location["id"], "note": body.note,
        })
    else:
        if vehicle["status"] == "off_site":
            raise conflict("The car is already off site")
        if current:
            conn.execute(
                "UPDATE storage_assignments SET removed_at = now(), removed_by = %s WHERE id = %s",
                (staff_id, current["id"]),
            )
        conn.execute("UPDATE vehicles SET status = 'off_site' WHERE id = %s", (vehicle_id,))
        log_event(conn, vehicle_id, "moved_off_site", staff_id=staff_id,
                  data={"from": from_code, "note": body.note})
    return get_vehicle(vehicle_id, conn)


@router.post("/damages/{damage_id}/repaired")
def mark_damage_repaired(damage_id: int, body: RepairIn, request: Request, conn=Depends(get_conn)):
    body.staff_id = me(request)
    damage = conn.execute("SELECT * FROM damages WHERE id = %s FOR UPDATE", (damage_id,)).fetchone()
    if not damage:
        raise not_found("Damage")
    if damage["repaired_at"]:
        raise conflict("This damage is already marked as repaired")
    check_staff(conn, body.staff_id)
    conn.execute("UPDATE damages SET repaired_at = now(), repair_note = %s WHERE id = %s",
                 (body.note, damage_id))
    log_event(conn, damage["vehicle_id"], "damage_repaired", staff_id=body.staff_id, data={
        "damage_id": damage_id, "panel": damage["panel"], "damage_type": damage["damage_type"],
        "severity": damage["severity"], "note": body.note,
    })
    return get_vehicle(damage["vehicle_id"], conn)


@router.delete("/damages/{damage_id}/repaired")
def undo_damage_repaired(damage_id: int, request: Request, conn=Depends(get_conn)):
    """Undo a repair marked by mistake: the damage is open again."""
    staff_id = me(request)
    damage = conn.execute("SELECT * FROM damages WHERE id = %s FOR UPDATE", (damage_id,)).fetchone()
    if not damage:
        raise not_found("Damage")
    if not damage["repaired_at"]:
        raise conflict("This damage is not marked as repaired")
    check_staff(conn, staff_id)
    conn.execute("UPDATE damages SET repaired_at = NULL, repair_note = NULL WHERE id = %s", (damage_id,))
    log_event(conn, damage["vehicle_id"], "damage_repair_undone", staff_id=staff_id, data={
        "damage_id": damage_id, "panel": damage["panel"], "damage_type": damage["damage_type"],
        "severity": damage["severity"], "note": damage["repair_note"],
    })
    return get_vehicle(damage["vehicle_id"], conn)


@router.post("/vehicles/{vehicle_id}/registry/resolve")
def resolve_registry_mismatch(vehicle_id: int, body: ResolveMismatchIn, request: Request, conn=Depends(get_conn)):
    """Staff confirm differences from Statens vegvesen: use theirs or keep ours."""
    body.staff_id = me(request)
    if not conn.execute("SELECT 1 FROM vehicles WHERE id = %s", (vehicle_id,)).fetchone():
        raise not_found("Vehicle")
    check_staff(conn, body.staff_id)
    vegvesen.resolve_mismatches(conn, vehicle_id, use=body.use, keep=body.keep, staff_id=body.staff_id)
    return get_vehicle(vehicle_id, conn)


@router.get("/vehicles/{vehicle_id}/registry/raw")
def registry_raw(vehicle_id: int, conn=Depends(get_conn)):
    current = conn.execute(
        "SELECT data, last_success_at FROM vehicle_registry WHERE vehicle_id = %s", (vehicle_id,)
    ).fetchone()
    snapshots = conn.execute(
        "SELECT id, fetched_at FROM vehicle_registry_snapshots WHERE vehicle_id = %s ORDER BY fetched_at DESC",
        (vehicle_id,),
    ).fetchall()
    return {"current": current, "snapshots": snapshots}


@router.patch("/vehicles/{vehicle_id}")
def patch_vehicle(vehicle_id: int, body: VehicleDetails, conn=Depends(get_conn)):
    before = conn.execute("SELECT * FROM vehicles WHERE id = %s FOR UPDATE", (vehicle_id,)).fetchone()
    if not before:
        raise not_found("Vehicle")
    sent = patch_fields(body)
    fields = {k: v for k, v in sent.items() if before[k] != v and k != "asking_price_source"}
    changes = {k: [before[k], v] for k, v in fields.items()}
    # Asking price (0.44.0): saving it again, even unchanged, records when (and from where) it was last checked.
    if "asking_price" in sent:
        price = sent["asking_price"]
        fields["asking_price"] = price
        fields["asking_price_at"] = dt.datetime.now(dt.timezone.utc) if price is not None else None
        fields["asking_price_source"] = (sent.get("asking_price_source") or "manual") if price is not None else None
    if "listed_km" in sent:  # the ad's mileage: when it was read
        fields["listed_km"] = sent["listed_km"]
        fields["listed_km_at"] = dt.datetime.now(dt.timezone.utc) if sent["listed_km"] is not None else None
    if not fields:
        return before
    row = update_row(conn, "vehicles", vehicle_id, fields)
    if changes:
        log_event(conn, vehicle_id, "vehicle_details_updated", data={"changes": changes})
    return row


# --------------------------------------------------------------------------- #
# Asking prices compared within the stock (0.44.0)
# --------------------------------------------------------------------------- #

def _norm_sql(col: str) -> str:
    return f"lower(regexp_replace(coalesce({col}, ''), '[^A-Za-z0-9]', '', 'g'))"


PRICE_BASE = f"""
    SELECT v.id, v.vin, v.registration_number, v.make, v.model, v.variant, v.model_year, v.condition, v.status,
           v.fuel_type, v.color, v.finn_code, v.asking_price, v.asking_price_at, v.asking_price_source,
           extract(year FROM coalesce(r.first_registered, r.first_registered_norway))::int AS first_reg_year,
           km.km, l.code AS location_code
      FROM vehicles v
      LEFT JOIN vehicle_registry r ON r.vehicle_id = v.id
      LEFT JOIN storage_assignments a ON a.vehicle_id = v.id AND a.removed_at IS NULL
      LEFT JOIN storage_spots l ON l.id = a.location_id
      LEFT JOIN LATERAL ({LATEST_KM_SQL.replace('%(v)s', 'v.id')}) km ON true
     WHERE v.deleted_at IS NULL"""
# In stock: not off site.
PRICE_SELECT = PRICE_BASE + " AND v.status <> 'off_site'"


def stock_prices_list(conn) -> list[dict]:
    """Every car in stock with its asking price, year and latest mileage (GET /vehicles/prices)."""
    return conn.execute(PRICE_SELECT + " ORDER BY lower(v.make), lower(v.model), v.asking_price NULLS LAST").fetchall()


def price_peers(conn, vehicle: dict) -> list[dict]:
    """The other cars in stock of the same make and model (ignoring case, spaces and punctuation)."""
    if not (vehicle.get("make") and vehicle.get("model")):
        return []
    return conn.execute(
        PRICE_SELECT + f""" AND v.id <> %s AND {_norm_sql('v.make')} = {_norm_sql('%s')}
                             AND {_norm_sql('v.model')} = {_norm_sql('%s')}
                           ORDER BY v.asking_price NULLS LAST""",
        (vehicle["id"], vehicle["make"], vehicle["model"])).fetchall()

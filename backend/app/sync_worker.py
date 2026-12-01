"""Background worker.

Run with:  python -m app.sync_worker

1. Keeps Statens vegvesen data fresh for registered vehicles: picks vehicles
   whose vehicle_registry.next_sync_at is due, one at a time (row-locked with
   SKIP LOCKED, so several workers/the API can't collide).
2. Once a day, data retention:
   - cars off site with no activity for RETENTION_YEARS -> Recently deleted;
   - cars in Recently deleted for more than TRASH_DAYS -> removed for good,
     including their photo files;
   - test drive customer details (name, phone, licence photo) in the trash
     for more than TRASH_DAYS -> wiped for good;
   - rental customer details in the trash for more than TRASH_DAYS -> wiped;
   - rental cars re-checked at Statens vegvesen (EU-kontroll) every
     vegvesen_sync_days;
   - customer car deliveries received more than TRASH_DAYS ago -> deleted;
   - kiosk tablets stopped more than 30 days ago -> deleted.
3. Every round: diagnostic reports from the brands' folders onto work orders (diagimport.py, 0.79.0).
"""

import logging
import time

import psycopg
from psycopg.rows import dict_row

from . import diagimport, photostore, vegvesen, workerstatus
from .common import (RETENTION_DUE_SQL, TEST_DRIVE_PURGE_DUE_SQL, purge_test_drive_customer, purge_vehicle,
                     soft_delete_vehicle)
from .config import settings
from .migrate import run_migrations
from .routers.customers import purge_inactive as purge_inactive_customers
from .routers.hours import purge_old_days as purge_old_work_days
from .routers.planner import purge_old_absences
from .routers.bookings import purge_booking_customers
from .routers.deliveries import purge_stopped_kiosks
from .routers.dm import purge_expired as purge_expired_private_messages
from .routers.messages import DELETE_EXPIRED_SQL as MESSAGES_EXPIRED_SQL
from .routers.notes import DONE_PURGE_SQL as NOTES_DONE_PURGE_SQL
from .routers.rentals import RENTAL_PURGE_DUE_SQL, purge_rental_customer, refresh_due_rental_cars

log = logging.getLogger("carbonara.sync_worker")
IDLE_SECONDS = 60
HOUSEKEEPING_EVERY_S = 24 * 3600


def housekeeping() -> None:
    """Apply the retention policy. Each car is handled in its own transaction."""
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        expired = []
        if settings.retention_years > 0:
            expired = conn.execute(RETENTION_DUE_SQL, (settings.retention_years,)).fetchall()
        trash = conn.execute(
            "SELECT id, vin FROM vehicles WHERE deleted_at < now() - make_interval(days => %s)",
            (settings.trash_days,),
        ).fetchall()

    for car in expired:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            soft_delete_vehicle(conn, car["id"], reason="retention")
        log.info("Retention: vehicle %s (VIN %s) inactive since %s -> Recently deleted",
                 car["id"], car["vin"], car["last_activity"])

    for car in trash:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            photos = purge_vehicle(conn, car["id"])
            conn.commit()
        for row in photos:
            photostore.remove(row)
        log.info("Removed vehicle %s (VIN %s) for good, %d photo(s)", car["id"], car["vin"], len(photos))

    # Test drive customer details (name, phone, licence photo) in the trash too long.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        drives = conn.execute(TEST_DRIVE_PURGE_DUE_SQL, (settings.trash_days,)).fetchall()
    for drive in drives:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            photo = purge_test_drive_customer(conn, drive["id"])
            conn.commit()
        if photo:
            photostore.remove(photo)
        log.info("Test drive %s (vehicle %s): customer details deleted for good", drive["id"], drive["vehicle_id"])

    # Rental customer details (name, phone, licence photo) in the trash too long.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        rentals = conn.execute(RENTAL_PURGE_DUE_SQL, (settings.trash_days,)).fetchall()
    for rental in rentals:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            photo = purge_rental_customer(conn, rental["id"])
            conn.commit()
        if photo:
            photostore.remove(photo)
        log.info("Rental %s: customer details deleted for good", rental["id"])

    # Rental cars: EU-kontroll etc. from Statens vegvesen every vegvesen_sync_days.
    try:
        refresh_due_rental_cars(lambda: psycopg.connect(settings.database_url, row_factory=dict_row))
    except Exception:
        log.exception("rental car registry refresh failed")

    # Customer register cars: EU-kontroll and the owner date from Statens vegvesen every vegvesen_sync_days (0.59.0).
    try:
        from .routers.customers import refresh_due_customer_cars
        refresh_due_customer_cars(lambda: psycopg.connect(settings.database_url, row_factory=dict_row))
    except Exception:
        log.exception("customer car registry refresh failed")

    # HSE chemicals from a supplier's data sheet portal: is there a newer data sheet? (monthly per product, 0.70.0)
    try:
        from .routers.hms_portal import check_due
        if settings.module_hms != "off":
            check_due(lambda: psycopg.connect(settings.database_url, row_factory=dict_row))
    except Exception:
        log.exception("chemical data sheet check failed")

    # Customer car deliveries (name, phone, message) received more than TRASH_DAYS ago.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        gone = conn.execute("DELETE FROM car_deliveries WHERE received_at < now() - make_interval(days => %s) "
                            "RETURNING id", (settings.trash_days,)).fetchall()
    if gone:
        log.info("Deleted %d received customer deliveries for good", len(gone))

    # Kiosk tablets stopped more than 30 days ago.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        n = purge_stopped_kiosks(conn)
    if n:
        log.info("Deleted %d stopped kiosk tablet(s)", n)

    # Today page messages older than 24 hours (also deleted whenever someone opens Today).
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        conn.execute(MESSAGES_EXPIRED_SQL)

    # Customers with no activity for RETENTION_YEARS (customer register, 0.48.0).
    if settings.retention_years > 0:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            n = purge_inactive_customers(conn, settings.retention_years)
        if n:
            log.info("Retention: deleted %d inactive customer(s)", n)
        # Work days (start / end / breaks per person, 0.49.0) older than RETENTION_YEARS.
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            n = purge_old_work_days(conn, settings.retention_years)
        if n:
            log.info("Retention: deleted %d old work day(s)", n)

    # Planner absences that ended more than a year ago (0.51.0).
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        purge_old_absences(conn)

    # Planner bookings (0.73.0): customer name / phone wiped TRASH_DAYS after the booking, bookings after a year.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        n = purge_booking_customers(conn)
        if n:
            log.info("Retention: wiped the customer on %d planner booking(s)", n)

    # My notes ticked off as done more than TRASH_DAYS ago.
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        conn.execute(NOTES_DONE_PURGE_SQL, (settings.trash_days,))


def expire_private_messages() -> None:
    """Private messages and their files, 72 working hours after sending. Runs every loop
    (about once a minute), not just with the daily housekeeping, so they go on time."""
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        files = purge_expired_private_messages(conn)
        conn.commit()  # remove the files only once the delete is final
    for row in files:
        photostore.remove(row)
    if files:
        log.info("Deleted %d expired private message file(s)", len(files))


def import_diag_reports() -> None:
    """Diagnostic reports saved in the brands' folders: recognised and filed on their work orders (diagimport.py)."""
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        filed = diagimport.scan(conn)
        conn.commit()
    if filed:
        log.info("Diagnostic reports: %d filed on work orders", filed)


def run_once(max_vehicles: int = 50) -> int:
    done = 0
    while done < max_vehicles:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            row = conn.execute(vegvesen.due_vehicle_ids_sql()).fetchone()
            if not row:
                break
            result = vegvesen.sync_vehicle(conn, row["vehicle_id"])
            log.info("vehicle %s: %s", row["vehicle_id"], result["status"])
        done += 1
        time.sleep(settings.vegvesen_call_interval_s)
    return done


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    run_migrations()
    if not vegvesen.is_configured():
        log.warning("VEGVESEN_API_KEY is not set – registry sync is disabled until it is configured")
    log.info("Retention: %s; deleted cars kept %d days",
             f"{settings.retention_years} years" if settings.retention_years > 0 else "off", settings.trash_days)
    last_housekeeping = 0.0
    while True:
        failed = []  # "step:ErrorType" for this round, shown to system admins (no personal data)
        try:
            expire_private_messages()
        except Exception as exc:
            log.exception("deleting expired private messages failed")
            failed.append(f"private_messages:{type(exc).__name__}")
        try:
            import_diag_reports()
        except Exception as exc:
            log.exception("importing diagnostic reports failed")
            failed.append(f"diag_reports:{type(exc).__name__}")
        if time.monotonic() - last_housekeeping >= HOUSEKEEPING_EVERY_S or not last_housekeeping:
            try:
                housekeeping()
                _report("housekeeping")
            except Exception as exc:
                log.exception("housekeeping failed")
                _report("housekeeping", ok=False, detail=type(exc).__name__)
            last_housekeeping = time.monotonic()
        if vegvesen.is_configured():
            try:
                run_once()
            except Exception as exc:
                log.exception("sync run failed")
                failed.append(f"registry_sync:{type(exc).__name__}")
        _report("loop", ok=not failed, detail=",".join(failed))
        time.sleep(IDLE_SECONDS)


def _report(name: str, ok: bool = True, detail: str | None = None) -> None:
    """Tell the System page / Today that the worker is alive (workerstatus.status)."""
    try:
        with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
            workerstatus.report(conn, name, ok, detail)
    except Exception:
        log.exception("could not write the worker status")


if __name__ == "__main__":
    main()

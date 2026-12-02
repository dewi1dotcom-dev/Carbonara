import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _read_text(path: Path, default: str) -> str:
    try:
        return path.read_text(encoding="utf-8").strip() or default
    except OSError:
        return default


log = logging.getLogger("carbonara.config")


# --------------------------------------------------------------------------- #
# Settings that a system admin can change on the System page. Each one is read
# from (1) the value saved in the database (app_settings), else (2) the server
# environment (.env / Portainer stack), else (3) the default here.
# To add a setting later: add one Setting(...) line and use settings.<name>.
# --------------------------------------------------------------------------- #

@dataclass(frozen=True)
class Setting:
    name: str            # attribute: settings.<name>; env var is NAME upper-cased
    label: str
    group: str
    type: type = str     # str | int | float
    default: object = ""
    secret: bool = False  # never sent to the browser (only the last 4 characters)
    help: str = ""
    choices: tuple = ()
    min: float | None = None
    max: float | None = None
    pattern: str = ""        # str settings: the whole value must match (re.fullmatch)
    pattern_error: str = ""

    @property
    def env(self) -> str:
        return self.name.upper()


# An IPv4 address or a host name (letters, digits, hyphens, dots); no scheme, port or path.
HOST_PATTERN = r"(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*"
# A Norwegian organisation number: 9 digits, spaces allowed ("123 456 789").
ORG_NO_PATTERN = r"[0-9]{3} ?[0-9]{3} ?[0-9]{3}"
TIME_PATTERN = r"([01]?[0-9]|2[0-3])[:.][0-5][0-9]"
# Norwegian bank account: 11 digits, written 1234.56.78901 or with spaces / without.
BANK_ACCOUNT_PATTERN = r"[0-9]{4}[ .]?[0-9]{2}[ .]?[0-9]{5}"
# Breaks: "11:30-12:00" or several separated by commas (worktime.parse_breaks checks the times themselves).
BREAKS_PATTERN = r"\s*[0-2]?\d[:.][0-5]\d\s*-\s*[0-2]?\d[:.][0-5]\d\s*(,\s*[0-2]?\d[:.][0-5]\d\s*-\s*[0-2]?\d[:.][0-5]\d\s*)*"
ORG_NO_ERROR = "9 digits, e.g. 123 456 789"

SETTINGS: tuple[Setting, ...] = (
    # Statens vegvesen – "Enkeltoppslag kjøretøydata"
    Setting("vegvesen_api_key", "API key", "Statens vegvesen", secret=True,
            help="Key for 'API for tekniske kjøretøyopplysninger' (apply at vegvesen.no)."),
    Setting("vegvesen_sync_days", "Re-sync registered cars every (days)", "Statens vegvesen", int, 7, min=1, max=365),
    Setting("vegvesen_api_url", "API address", "Statens vegvesen",
            default="https://akfell-datautlevering.atlas.vegvesen.no/enkeltoppslag/kjoretoydata",
            help="Only change if Statens vegvesen changes their API."),
    Setting("vegvesen_auth_header", "Auth header name", "Statens vegvesen", default="SVV-Authorization"),
    Setting("vegvesen_auth_scheme", "Auth scheme", "Statens vegvesen", default="Apikey"),
    Setting("vegvesen_call_interval_s", "Pause between API calls (seconds)", "Statens vegvesen", float, 1.5, min=0, max=60),
    # Outgoing e-mail
    Setting("smtp_host", "Mail server (SMTP host)", "E-mail",
            help="Empty = not set up; staff send from their own e-mail app. Gmail: smtp.gmail.com"),
    Setting("smtp_port", "Port", "E-mail", int, 587, min=1, max=65535),
    Setting("smtp_security", "Security", "E-mail", default="starttls", choices=("starttls", "ssl", "none"),
            help="starttls for port 587, ssl for port 465."),
    Setting("smtp_user", "Username", "E-mail"),
    Setting("smtp_password", "Password", "E-mail", secret=True, help="Gmail: an app password, not the normal password."),
    Setting("smtp_from", "Sender", "E-mail", help='e.g. Company name <post@example.com>'),
    # Company (privacy notice, PDI e-mails, storage reports)
    Setting("privacy_company", "Company name", "Company",
            help="Shown on the privacy notice, PDI e-mails and storage reports."),
    Setting("privacy_org_no", "Organisation number", "Company",
            pattern=ORG_NO_PATTERN, pattern_error=ORG_NO_ERROR,
            help="Shown with the company name on the privacy notices, PDI orders and storage reports."),
    Setting("dealer_number", "Dealer number (Forh. nr.)", "Company",
            help="Printed on the storage maintenance report."),
    # finn.no: the dealer's ads, for the car page's "Find on finn.no" (opens finn.no in the person's own browser;
    # Carbonara itself never searches finn.no, which forbids crawling).
    Setting("finn_org_id", "FINN organisation id", "Company", pattern=r"\d{4,15}",
            pattern_error="digits only (the number after orgId= in the address of your ads on finn.no)",
            help="Your dealership's number on finn.no (orgId= in the address when you look at your own ads). "
                 "The car page's \"Find on finn.no\" then shows your ads for that make and model."),
    # Contact details shown to test drive customers on the privacy notice (each on its own line).
    Setting("privacy_contact", "Phone for customers", "Company",
            help="Shown to test drive customers on the privacy notice."),
    Setting("privacy_email", "E-mail for customers", "Company",
            help="Shown to test drive customers on the privacy notice."),
    Setting("privacy_address", "Postal address", "Company",
            help="Shown on the privacy notice: street, postcode and town."),
    # The delivery kiosk's privacy notice can name another company (e.g. the workshop).
    # Used only when delivery_company is set; otherwise the Company group above applies.
    Setting("delivery_company", "Company name", "Customer deliveries (kiosk)",
            help="Responsible for the data on the kiosk's privacy notice. Empty = the Company details above are used."),
    Setting("delivery_org_no", "Organisation number", "Customer deliveries (kiosk)",
            pattern=ORG_NO_PATTERN, pattern_error=ORG_NO_ERROR,
            help="Shown with the company name on the kiosk's privacy notice."),
    Setting("delivery_phone", "Phone for customers", "Customer deliveries (kiosk)",
            help="Shown on the kiosk's privacy notice."),
    Setting("delivery_email", "E-mail for customers", "Customer deliveries (kiosk)",
            help="Shown on the kiosk's privacy notice."),
    Setting("delivery_address", "Postal address", "Customer deliveries (kiosk)",
            help="Shown on the kiosk's privacy notice."),
    # Same for the rental cars' privacy notice (the rental business can be another company).
    Setting("rental_company", "Company name", "Rental cars",
            help="Responsible for the data on the rental privacy notice. Empty = the Company details above are used."),
    Setting("rental_org_no", "Organisation number", "Rental cars",
            pattern=ORG_NO_PATTERN, pattern_error=ORG_NO_ERROR,
            help="Shown with the company name on the rental privacy notice."),
    Setting("rental_phone", "Phone for customers", "Rental cars",
            help="Shown on the rental privacy notice."),
    Setting("rental_email", "E-mail for customers", "Rental cars",
            help="Shown on the rental privacy notice."),
    Setting("rental_address", "Postal address", "Rental cars",
            help="Shown on the rental privacy notice."),
    # HTTPS: the address staff type at this location; the caddy container makes its certificate for it
    # (caddyhost.py → caddy/start.sh). Saved here, it survives redeploys; the env var is the stack fallback.
    Setting("carbonara_host", "Server address", "HTTPS", pattern=HOST_PATTERN,
            pattern_error="type an IP address (e.g. 192.168.1.20) or a host name, without http:// or a port",
            help="The address staff type to open Carbonara here, e.g. the server's IP address. The HTTPS "
                 "certificate is made for it. A change takes effect within half a minute; installed "
                 "certificates keep working."),
    # Modules (0.48.0): which parts of Carbonara this install uses (auth.MODULE_ITEMS). Off = the menu items are gone
    # for everyone; the data is kept. Also chosen at first-time setup.
    Setting("module_cars", "Car sales and stock", "Modules", default="on", choices=("on", "off"),
            help="Arrivals, Cars in stock, PDI orders, Storage and Test drive."),
    Setting("module_workshop", "Workshop customers and parts", "Modules", default="on", choices=("on", "off"),
            help="Customers (customer register), Work orders, Parts (parts store and parts orders) and customer car "
                 "Deliveries."),
    Setting("module_rental", "Rental cars", "Modules", default="on", choices=("on", "off"),
            help="The Rental cars page."),
    Setting("module_hms", "HSE (health, safety and environment)", "Modules", default="off", choices=("on", "off"),
            help="The HSE page: the duties for your number of employees, roles, documents, deviation reports and the "
                 "risk assessment with its action plan. Everyone can report a deviation."),
    # Market data (routers/market.py, 0.46.0): imported listings (CSV) compared with our asking prices. Under Modules
    # since 0.80.1 (the user's request; "(test)" dropped from the name).
    Setting("market_data", "Market data", "Modules", default="off", choices=("off", "on"),
            help="Import a file of car listings (CSV) on the Market prices page and compare the cars' asking prices "
                 "with the market by make, model, year and mileage. Off hides the page and the car page card; "
                 "imported data is kept."),
    # Recalls (routers/recalls.py): a module of its own since 0.80.1 (the user's request), with how often a car in
    # storage is due for a new recall check.
    Setting("module_recalls", "Recalls and campaigns", "Modules", default="on", choices=("on", "off"),
            help="Recall checks of cars in stock and on work orders, open recalls on Today, the PDI and the car, and "
                 "Settings → Recall sources. Off hides all of it; the recalls and checks are kept."),
    Setting("recall_check_days", "Check cars in storage for recalls every (days)", "Modules", int, 30, min=1, max=365,
            help="Also checked after the arrival inspection and when a PDI is booked. Only cars whose make has a "
                 "recall source (Settings → Recall sources) are checked."),
    # Summer / winter wheels warnings (common.tyre_warning); under Modules since 0.80.2 (the user's request; the
    # "Wheels" card of its own is gone).
    Setting("tyre_region", "Studded tyre region", "Modules", default="south", choices=("south", "north"),
            help="The studded tyre season for the summer / winter wheels warnings. South and Central Norway: "
                 "1 November to the first Sunday after Easter Monday. Nordland, Troms and Finnmark: "
                 "16 October to 30 April."),
    # Customer register (routers/customers.py, 0.48.0). Can belong to another company than the car stock (e.g. the
    # workshop next door): its name is shown on the register and in the consent when a car is copied into it.
    Setting("customers_company", "Company name", "Customer register",
            help="The company the customer register belongs to. Empty = the Company details above are used."),
    Setting("customers_org_no", "Organisation number", "Customer register",
            pattern=ORG_NO_PATTERN, pattern_error=ORG_NO_ERROR,
            help="Shown with the company name on the customer register and its privacy notice."),
    Setting("customers_phone", "Phone for customers", "Customer register",
            help="Shown on the customer register's privacy notice."),
    Setting("customers_email", "E-mail for customers", "Customer register",
            help="Shown on the customer register's privacy notice."),
    Setting("customers_address", "Postal address", "Customer register",
            help="Shown on the customer register's privacy notice."),
    Setting("customer_number_start", "First customer number", "Customer register", int, 10000, min=1, max=99999999,
            help="New customers get the next free number from here (higher than any number in use)."),
    # Work hours and work orders (worktime.py, routers/hours.py, routers/work_orders.py; 0.49.0).
    Setting("work_hours", "Work hours", "Working days and hours", default="on", choices=("on", "off"),
            help="On: everyone starts and ends their working day with the ⏱ button at the top. Only admins see the "
                 "hours."),
    Setting("work_breaks", "Breaks", "Working days and hours", default="11:30-12:00", pattern=BREAKS_PATTERN,
            pattern_error="write the breaks as 11:30-12:00, separated by commas",
            help="Fixed breaks every working day, e.g. 11:30-12:00, 14:00-14:15. They are taken off the working day "
                 "and off the time on work orders (a 2 hour job started at 11:00 is done at 13:30 with lunch "
                 "11:30-12:00). An admin can change them for one person's day."),
    Setting("planner_day_start", "Working day starts", "Working days and hours", default="07:00", pattern=TIME_PATTERN,
            pattern_error="write the time as 07:00",
            help="The Planner shows the day from here, and a job planned past the end of the day goes on the next "
                 "working day (Monday to Friday, plus Saturday / Sunday when they are turned on below)."),
    Setting("planner_day_end", "Working day ends", "Working days and hours", default="15:30", pattern=TIME_PATTERN,
            pattern_error="write the time as 15:30"),
    # PDI preparation (0.74.0): how early the reminder to prepare the car comes, in working days.
    Setting("pdi_prep_days", "Prepare the car: working days before the PDI", "Working days and hours", int, 1, min=0, max=10,
            help="The reminder to prepare the car for its PDI (the 🔔 bar, the phone notification) comes this many "
                 "working days before the PDI date, and the preparation is suggested for that day in the Planner. 0 = on "
                 "the day. Weekends, public holidays and weekend work follow the settings above and below."),
    # Weekend work (0.72.0, worktime.free_intervals): Saturday / Sunday as working days in the Planner, same hours.
    Setting("work_saturday", "Saturday is a working day", "Working days and hours", default="off", choices=("on", "off"),
            help="On: work can be booked on Saturdays in the Planner, with the same working day and breaks."),
    Setting("work_sunday", "Sunday is a working day", "Working days and hours", default="off", choices=("on", "off"),
            help="On: work can be booked on Sundays in the Planner, with the same working day and breaks."),
    # Public holidays (0.71.0, worktime.holidays_on): days off in the Planner, like Saturdays and Sundays. Each country on
    # its own; several on = the days of all of them.
    Setting("holidays_no", "Public holidays: Norway", "Working days and hours", default="off", choices=("on", "off"),
            help="On: Norway’s public holidays are days off in the Planner (no jobs laid out, no available hours)."),
    Setting("holidays_se", "Public holidays: Sweden", "Working days and hours", default="off", choices=("on", "off"),
            help="On: Sweden’s public holidays are days off in the Planner."),
    Setting("holidays_dk", "Public holidays: Denmark", "Working days and hours", default="off", choices=("on", "off"),
            help="On: Denmark’s public holidays are days off in the Planner."),

    # Work orders that aren't forgotten (0.61.0): no activity for this long = amber / red, listed on Today.
    Setting("work_order_quiet_warn_days", "Quiet work order: amber after (days)", "Work orders", int, 14, min=1, max=365,
            help="An open work order with no activity (changes, clock, parts, notes) for this many days is marked and listed on Today."),
    Setting("work_order_quiet_bad_days", "Quiet work order: red after (days)", "Work orders", int, 30, min=1, max=730),
    # 0.80.1 (the user's request): the number series under their own group (was under Work hours).
    Setting("work_order_number_start", "First work order number", "Work orders", int, 1000, min=1, max=99999999,
            help="New work orders get the next free number from here (higher than any number in use)."),
    Setting("parts_order_number_start", "First parts order number", "Parts", int, 1, min=1, max=99999999,
            help="New parts orders (counter sales and parts on work orders) get the next free number from here "
                 "(higher than any number in use)."),
    # Invoicing (routers/invoices.py, 0.50.0). The seller is the Customer register company (else Company above).
    Setting("labour_rate", "Hourly rate for labour (kr ex VAT)", "Invoicing", float, 0, min=0, max=100000,
            help="Used for the labour on work orders unless a work order has its own rate."),
    Setting("invoice_due_days", "Days to pay", "Invoicing", int, 14, min=0, max=120,
            help="The due date is the invoice date plus this many days."),
    Setting("invoice_bank_account", "Bank account number", "Invoicing", pattern=BANK_ACCOUNT_PATTERN,
            pattern_error="11 digits, e.g. 1234.56.78901",
            help="Printed on the invoices for payment."),
    Setting("invoice_vat_registered", "Registered for VAT (MVA)", "Invoicing", default="on", choices=("on", "off"),
            help="On: the invoices add VAT and show \"MVA\" after the organisation number. Off: no VAT is charged."),
    Setting("invoice_foretaksregisteret", "Registered in Foretaksregisteret", "Invoicing", default="on",
            choices=("on", "off"),
            help="On: \"Foretaksregisteret\" is printed after the organisation number (required for e.g. AS)."),
    Setting("invoice_kid", "KID number on invoices", "Invoicing", default="off", choices=("on", "off"),
            help="On: each invoice gets a KID (the invoice number + a MOD10 check digit). Needs a KID agreement with "
                 "the bank."),
    Setting("invoice_number_start", "First invoice number", "Invoicing", int, 10000, min=1, max=99999999,
            help="The first invoice gets this number; then they follow one by one without gaps."),
    Setting("invoice_note", "Text at the bottom of invoices", "Invoicing",
            help="E.g. \"Ved for sen betaling beregnes forsinkelsesrente etter forsinkelsesrenteloven.\" "
                 "Printed as written (invoices are in Norwegian)."),
    # Diagnostic reports from the brands' folders (diagimport.py, 0.80.0).
    Setting("diag_rename", "Rename filed reports", "Diagnostic reports", default="on", choices=("on", "off"),
            help="On: a report filed on a work order is renamed \"reg. no., report, before / after, date, VIN\" on the work "
                 "order and in the folder."),
    Setting("diag_keep_days", "Delete files in the diagnostics folder after (days)", "Diagnostic reports", int, 30,
            min=0, max=3650,
            help="Files in the brands' folders older than this are deleted (Carbonara keeps its own copy of every "
                 "report it took). 0 = never."),
    # Data retention
    Setting("trash_days", "Keep deleted data (days)", "Data retention", int, 30, min=1, max=3650,
            help="Recently deleted cars and returned test drive customers."),
    Setting("retention_years", "Delete inactive off-site cars and customers after (years)", "Data retention", int, 5,
            min=0, max=100,
            help="Cars that are off site and customers with no orders or changes in that time. 0 = never."),
)
BY_NAME = {s.name: s for s in SETTINGS}
CACHE_SECONDS = 20


def convert(s: Setting, raw):
    """Text -> the setting's type; raises ValueError with a readable message."""
    if s.type is str:
        value = str(raw).strip()
        if s.choices and value not in s.choices:
            raise ValueError(f"{s.label}: choose one of {', '.join(s.choices)}")
        if s.pattern and value and not re.fullmatch(s.pattern, value):
            raise ValueError(f"{s.label}: {s.pattern_error or 'not valid'}")
        return value
    try:
        value = s.type(str(raw).strip().replace(",", "."))
    except ValueError:
        raise ValueError(f"{s.label}: not a number")
    if (s.min is not None and value < s.min) or (s.max is not None and value > s.max):
        raise ValueError(f"{s.label}: must be between {s.min:g} and {s.max:g}")
    return value


class Settings:
    # Bump VERSION (repo root) for each release; BUILD_TIME is stamped by the
    # Dockerfile so two builds of the same version can be told apart.
    version = _read_text(ROOT / "VERSION", "dev")
    build_time = _read_text(ROOT / "BUILD_TIME", "")

    # Fixed at start (environment only).
    database_url = os.environ.get(
        "DATABASE_URL", "postgresql://carbonara:carbonara@localhost:5432/carbonara"
    )
    photo_dir = Path(os.environ.get("PHOTO_DIR", ROOT / "data" / "photos"))
    frontend_dir = Path(os.environ.get("FRONTEND_DIR", ROOT / "frontend"))
    migrations_dir = Path(__file__).resolve().parents[1] / "migrations"
    max_upload_bytes = int(os.environ.get("MAX_UPLOAD_MB", "30")) * 1024 * 1024
    # HTTPS (the caddy service): its port, and its local root certificate (caddy_data, mounted read-only).
    https_port = int(os.environ.get("HTTPS_PORT", "8443") or 8443)
    ca_root = Path(os.environ.get("CA_ROOT", "/caddy-data/caddy/pki/authorities/local/root.crt"))

    def __init__(self):
        self._db: dict[str, str] = {}
        self._loaded = 0.0
        self._lock = threading.Lock()

    def _saved(self) -> dict[str, str]:
        """Values saved on the System page, cached for CACHE_SECONDS (API and worker)."""
        if time.monotonic() - self._loaded > CACHE_SECONDS:
            with self._lock:
                if time.monotonic() - self._loaded > CACHE_SECONDS:
                    try:
                        import psycopg

                        with psycopg.connect(self.database_url, connect_timeout=3) as conn:
                            self._db = dict(conn.execute("SELECT key, value FROM app_settings").fetchall())
                    except Exception as exc:  # table not there yet / DB down: keep what we had
                        log.debug("app_settings not read: %s", exc)
                    self._loaded = time.monotonic()
        return self._db

    def reload(self) -> None:
        self._loaded = 0.0

    def source(self, name: str) -> str:
        s = BY_NAME[name]
        if name in self._saved():
            return "saved"
        return "environment" if os.environ.get(s.env, "").strip() != "" else "default"

    def __getattr__(self, name: str):
        s = BY_NAME.get(name)
        if s is None:
            raise AttributeError(name)
        saved = self._saved()
        for raw in (saved.get(name), os.environ.get(s.env)):
            if raw is not None and str(raw).strip() != "":
                try:
                    return convert(s, raw)
                except ValueError:
                    log.warning("ignoring invalid value for %s", s.env)
        return s.default


settings = Settings()
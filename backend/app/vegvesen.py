"""Statens vegvesen – technical vehicle data ("Enkeltoppslag kjøretøydata").

Only used for vehicles that sales has marked as registered. Lookup is by VIN
(understellsnummer). The complete response is stored, so if Vegvesen renames
or moves a field, only `extract()` needs adjusting – no data is lost.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import re
from decimal import Decimal

import httpx
from psycopg import sql
from psycopg.types.json import Jsonb

from .common import log_event, update_row
from .config import settings

log = logging.getLogger("carbonara.vegvesen")


class RegistryError(Exception):
    """Temporary or configuration problem; retried with backoff."""


class NotConfigured(RegistryError):
    pass


class NotFound(Exception):
    """Vegvesen has no vehicle with this VIN (yet)."""


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #

def is_configured() -> bool:
    return bool(settings.vegvesen_api_key)


def normalize_regnr(regnr: str) -> str:
    """'eb 82655' -> 'EB82655' (the registry's lookup format)."""
    return "".join(ch for ch in (regnr or "").upper() if ch.isalnum())


def _fetch(params: dict) -> list:
    """Raw lookup; returns the list of vehicle elements (never empty)."""
    if not is_configured():
        raise NotConfigured("VEGVESEN_API_KEY is not set")
    headers = {
        settings.vegvesen_auth_header:
            f"{settings.vegvesen_auth_scheme} {settings.vegvesen_api_key}".strip(),
        "Accept": "application/json",
    }
    try:
        r = httpx.get(settings.vegvesen_api_url, params=params, headers=headers, timeout=15)
    except httpx.HTTPError as exc:
        raise RegistryError(f"Network error: {exc}") from exc

    if r.status_code in (204, 404):
        raise NotFound("Not found in the vehicle registry")
    if r.status_code in (401, 403):
        raise RegistryError(f"API key rejected by Statens vegvesen (HTTP {r.status_code})")
    if r.status_code == 429:
        raise RegistryError("Rate limit / daily quota reached")
    if r.status_code >= 400:
        raise RegistryError(f"HTTP {r.status_code}: {r.text[:300]}")
    try:
        body = r.json()
    except ValueError as exc:
        raise RegistryError("Response was not JSON") from exc

    items = body.get("kjoretoydataListe") or []
    if not items:
        raise NotFound(body.get("feilmelding") or "Not found in the vehicle registry")
    return items


def fetch_by_regnr(regnr: str) -> dict:
    regnr = normalize_regnr(regnr)
    items = _fetch({"kjennemerke": regnr})
    for item in items:
        if normalize_regnr(dig(item, "kjoretoyId", "kjennemerke") or "") == regnr:
            return item
    return items[0]


def chassis_key(value: str) -> str:
    """A chassis number compared without spaces, dashes and dots (older ones are written with them)."""
    return re.sub(r"[\s\-.]", "", value or "").upper()


def verify_chassis(chassis: str, regnr: str) -> None:
    """An older chassis number (not the 17-character VIN) is accepted only when Statens vegvesen has exactly this
    chassis number for this registration number (0.54.0). Raises ValueError with the reason."""
    if not is_configured():
        raise ValueError("An older chassis number can only be checked with Statens vegvesen, which is not set up")
    if not normalize_regnr(regnr):
        raise ValueError("Find the car by its registration number first (Statens vegvesen gives the chassis number)")
    try:
        item = fetch_by_regnr(regnr)
    except NotFound:
        raise ValueError("Statens vegvesen does not know this registration number")
    except RegistryError as exc:
        raise ValueError(f"Statens vegvesen: {exc}")
    if chassis_key(dig(item, "kjoretoyId", "understellsnummer") or "") != chassis_key(chassis):
        raise ValueError("The chassis number differs from the one Statens vegvesen has for this registration number")


VIN_CORRECTION_MAX_DIFF = 3   # characters; more than that is a different car, not a typo


def _edit_distance(a: str, b: str) -> int:
    """Characters to change, add or remove to turn a into b (a typo dropping or adding a character counts as one)."""
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def vin_correction(regnr: str, current_vin: str | None, current_reg: str | None) -> dict:
    """A VIN is the car's identity and never changed (0.86.0, the user's rule). The one exception: a VIN typed wrong,
    corrected after the car is registered. The new VIN is never typed: it is the one Statens vegvesen has for the
    registration number the person types, which must be the car's own reg. no. when it has one, and it may differ
    from the old VIN by at most VIN_CORRECTION_MAX_DIFF characters (else it is another car).
    Returns {vin, registration_number, make, model}; raises ValueError with the reason."""
    if not is_configured():
        raise ValueError("A VIN can only be corrected with Statens vegvesen, which is not set up")
    reg = normalize_regnr(regnr or "")
    if not 2 <= len(reg) <= 8:
        raise ValueError("Type the car's registration number")
    if current_reg and normalize_regnr(current_reg) != reg:
        raise ValueError(f"Type this car's own registration number ({current_reg})")
    try:
        item = fetch_by_regnr(reg)
    except NotFound:
        raise ValueError("Statens vegvesen does not know this registration number. "
                         "A VIN can only be corrected once the car is registered")
    except RegistryError as exc:
        raise ValueError(f"Statens vegvesen: {exc}")
    found = chassis_key(dig(item, "kjoretoyId", "understellsnummer") or "")
    if not found:
        raise ValueError("Statens vegvesen has no VIN for this registration number")
    if found == chassis_key(current_vin or ""):
        raise ValueError("The VIN already matches Statens vegvesen")
    if current_vin and _edit_distance(chassis_key(current_vin), found) > VIN_CORRECTION_MAX_DIFF:
        raise ValueError(f"Statens vegvesen's VIN for {reg} ({found}) differs from this car's in more than "
                         f"{VIN_CORRECTION_MAX_DIFF} characters: it is a different car, not a typing error")
    values = vehicle_values(item)
    return {"vin": found, "registration_number": values.get("registration_number") or reg,
            "make": values.get("make"), "model": values.get("model")}


def fetch_by_vin(vin: str) -> dict:
    items = _fetch({"understellsnummer": vin})
    for item in items:
        if chassis_key(dig(item, "kjoretoyId", "understellsnummer") or "") == chassis_key(vin):
            return item
    if len(items) == 1 and not dig(items[0], "kjoretoyId", "understellsnummer"):
        return items[0]
    raise RegistryError("Response did not contain this VIN")


# --------------------------------------------------------------------------- #
# Field extraction (tolerant: missing paths give None)
# --------------------------------------------------------------------------- #

def dig(obj, *path):
    for p in path:
        if isinstance(p, int):
            if not isinstance(obj, list) or len(obj) <= p:
                return None
        elif not isinstance(obj, dict):
            return None
        obj = obj[p] if isinstance(p, int) else obj.get(p)
        if obj is None:
            return None
    return obj


def _text(v, key=None):
    """Code objects look like {kodeVerdi, kodeNavn, kodeBeskrivelse}; some
    lists hold plain strings, others dicts with a named key.

    kodeNavn is the display name ("Rød", "Kombikupé (AB)"); kodeBeskrivelse is
    often a side note ("herunder: Burgunder"), so it is only a fallback."""
    if isinstance(v, dict):
        if key and v.get(key):
            return str(v[key])
        return v.get("kodeNavn") or v.get("kodeBeskrivelse") or v.get("kodeVerdi")
    return str(v) if v not in (None, "") else None


def _date(v):
    if isinstance(v, str) and len(v) >= 10:
        try:
            return dt.date.fromisoformat(v[:10])
        except ValueError:
            return None
    return None


def _int(v):
    try:
        return int(round(float(v))) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def _dec(v):
    try:
        return Decimal(str(round(float(v), 1))) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def extract(item: dict) -> dict:
    td = dig(item, "godkjenning", "tekniskGodkjenning", "tekniskeData") or {}
    motor = dig(td, "motorOgDrivverk", "motor", 0) or {}
    fuel0 = dig(motor, "drivstoff", 0) or {}
    return {
        # Stored without spaces: "EB 82655" -> "EB82655".
        "registration_number": normalize_regnr(_text(dig(item, "kjoretoyId", "kjennemerke"))
                                               or _text(dig(item, "kjennemerke", 0), "kjennemerke")) or None,
        "registration_status": _text(dig(item, "registrering", "registreringsstatus")),
        "first_registered_norway": _date(dig(item, "forstegangsregistrering", "registrertForstegangNorgeDato")),
        "first_registered": _date(dig(item, "godkjenning", "forstegangsGodkjenning", "forstegangRegistrertDato")),
        "eu_control_due": _date(dig(item, "periodiskKjoretoyKontroll", "kontrollfrist")),
        "eu_control_last_approved": _date(dig(item, "periodiskKjoretoyKontroll", "sistGodkjent")),
        "make": _text(dig(td, "generelt", "merke", 0), "merke"),
        "model": _text(dig(td, "generelt", "handelsbetegnelse", 0)),
        "type_designation": _text(dig(td, "generelt", "typebetegnelse")),
        "vehicle_class": _text(dig(item, "godkjenning", "tekniskGodkjenning", "kjoretoyklassifisering"), "beskrivelse"),
        "body_type": _text(dig(td, "karosseriOgLasteplan", "karosseritype")),
        "color": _text(dig(td, "karosseriOgLasteplan", "rFarge", 0)),
        "fuel": _text(dig(fuel0, "drivstoffKode")),
        "power_kw": _dec(fuel0.get("maksNettoEffekt")),
        "engine_cc": _int(motor.get("slagvolum")),
        "seats": _int(dig(td, "persontall", "sitteplasserTotalt")),
        "curb_weight_kg": _int(dig(td, "vekter", "egenvekt")),
        "total_weight_kg": _int(dig(td, "vekter", "tillattTotalvekt")),
    }


def overview(item: dict | None) -> dict:
    """Extra key facts for the top of the vehicle page, read from raw data."""
    item = item or {}
    body = dig(item, "godkjenning", "tekniskGodkjenning", "tekniskeData", "karosseriOgLasteplan") or {}
    return {
        # Machine-readable status, e.g. REGISTRERT / AVREGISTRERT / VRAKET.
        "status_code": dig(item, "registrering", "registreringsstatus", "kodeVerdi"),
        # A car can have the VIN in several places (e.g. "Instrumentpanel" and
        # "Kupé - gulv høyre side"): show them all, not just the first.
        "vin_location": ", ".join(
            t for t in (_text(p) for p in (body.get("plasseringUnderstellsnummer") or [])) if t
        ) or None,
    }


# --------------------------------------------------------------------------- #
# Owner (not sent yet)
# --------------------------------------------------------------------------- #
# The technical-data API Carbonara uses today has no owner. Statens vegvesen may
# later send the registered owner too (a separate agreement). Its exact field
# names are not known yet, so owner() tries the likely places; when real data
# arrives, adjust OWNER_PATHS / _owner_from() here and nothing else.

OWNER_PATHS = (("eierskap", "eier"), ("registrering", "eier"), ("eier",), ("registrertEier",),
               ("eierskap",), ("eiere",))
COMPANY_KEYS = ("foretak", "virksomhet", "organisasjon", "firma", "juridiskPerson")
PERSON_KEYS = ("person", "privatperson", "fysiskPerson")
COMPANY_SUFFIX = (" as", " asa", " ans", " da", " sa", " ba", " enk", " nuf", " ks")


def _owner_from(o: dict) -> dict | None:
    for key in PERSON_KEYS:
        if isinstance(o.get(key), dict):
            found = _owner_from(o[key])
            if found:
                return {**found, "kind": "person"}
    for key in COMPANY_KEYS:
        if isinstance(o.get(key), dict):
            name = o[key].get("navn") or o[key].get("organisasjonsnavn") or o[key].get("foretaksnavn")
            if name:
                return {"name": str(name), "kind": "company"}
    parts = [o.get(k) for k in ("fornavn", "mellomnavn", "etternavn")]
    if any(isinstance(p, str) and p.strip() for p in parts):
        return {"name": " ".join(p.strip() for p in parts if isinstance(p, str) and p.strip()), "kind": "person"}
    name = o.get("navn") or o.get("organisasjonsnavn") or o.get("foretaksnavn")
    if isinstance(name, str) and name.strip():
        company = bool(o.get("organisasjonsnummer") or o.get("orgnr")) or name.lower().endswith(COMPANY_SUFFIX)
        return {"name": name, "kind": "company" if company else "person"}
    return None


def owner(item: dict | None) -> dict | None:
    """The registered owner, {'name': 'NORDMANN OLA', 'kind': 'person' | 'company'}, or None."""
    for path in OWNER_PATHS:
        o = dig(item or {}, *path)
        if isinstance(o, list):
            o = o[0] if o else None
        if isinstance(o, dict):
            found = _owner_from(o)
            if found:
                return found
    return None


def _num(v, unit=""):
    if v in (None, ""):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    s = f"{f:,.1f}".rstrip("0").rstrip(".").replace(",", " ")
    return f"{s} {unit}".strip()


def _tyres(td: dict) -> list:
    """One row per approved tyre/rim combination, e.g. '205/60R16 on 6.5J'."""
    rows = []
    for i, combo in enumerate(dig(td, "dekkOgFelg", "akselDekkOgFelgKombinasjon") or [], 1):
        per_axle = []
        for a in combo.get("akselDekkOgFelg") or []:
            text = " on ".join(filter(None, [(a.get("dekkdimensjon") or "").strip(),
                                             (a.get("felgdimensjon") or "").strip()]))
            if text and text not in per_axle:
                per_axle.append(text)
        if per_axle:
            rows.append([f"Option {i}", " / ".join(per_axle) if len(per_axle) > 1 else per_axle[0]])
    return rows


def details(item: dict | None) -> list:
    """All other useful registry data, grouped for the 'All vehicle data'
    section. Rows are [label, value] or [label, iso_date, "date"]; empty and
    not-applicable values are left out."""
    if not item:
        return []
    appr = dig(item, "godkjenning", "tekniskGodkjenning") or {}
    td = appr.get("tekniskeData") or {}
    gen = td.get("generelt") or {}
    body = td.get("karosseriOgLasteplan") or {}
    weights = td.get("vekter") or {}
    drive = td.get("motorOgDrivverk") or {}
    motor = dig(drive, "motor", 0) or {}
    fuel0 = dig(motor, "drivstoff", 0) or {}
    env = dig(td, "miljodata", "miljoOgdrivstoffGruppe", 0) or {}
    use = dig(env, "forbrukOgUtslipp", 0) or {}
    dims = td.get("dimensjoner") or {}
    reg = item.get("registrering") or {}

    hybrid = dig(drive, "hybridKategori")
    euro = dig(td, "miljodata", "euroKlasse", "kodeVerdi")
    braked, unbraked = weights.get("tillattTilhengervektMedBrems"), weights.get("tillattTilhengervektUtenBrems")
    towing = ([["Towing", "Not allowed"]] if not braked and not unbraked else
              [["Trailer with brakes", _num(braked, "kg")], ["Trailer without brakes", _num(unbraked, "kg")]])
    if dims.get("lengde"):
        size = " × ".join(str(dims[k]) for k in ("lengde", "bredde", "hoyde") if dims.get(k)) + " mm"
    else:
        size = None
    # Remarks sit on godkjenning itself, next to tekniskGodkjenning.
    remarks = dig(item, "godkjenning", "kjoretoymerknad") or []
    notes = "; ".join(n.get("merknad") for n in remarks if isinstance(n, dict) and n.get("merknad")) or None

    sections = [
        ("Registration", [
            ["Status", _text(reg.get("registreringsstatus"))],
            ["First registered in Norway",
             dig(item, "forstegangsregistrering", "registrertForstegangNorgeDato"), "date"],
            ["First registered", dig(item, "godkjenning", "forstegangsGodkjenning", "forstegangRegistrertDato"), "date"],
            ["Current owner since", reg.get("registrertForstegangPaEierskap"), "date"],
            ["Use", _text(reg.get("kjoringensArt"))],
            ["Plate type", _text(dig(item, "kjennemerke", 0, "kjennemerketype"))],
        ]),
        ("Vehicle", [
            ["Make", _text(dig(gen, "merke", 0), "merke")],
            ["Model", _text(dig(gen, "handelsbetegnelse", 0))],
            ["Type designation", _text(gen.get("typebetegnelse"))],
            ["Class", _text(appr.get("kjoretoyklassifisering"), "beskrivelse")],
            ["Body", _text(body.get("karosseritype"))],
            ["Doors", _text(body.get("plasseringAvDorer"))],
            ["Seats", _num(dig(td, "persontall", "sitteplasserTotalt"))],
            ["Length × width × height", size],
            ["Manufacturer", _text(dig(gen, "fabrikant", 0), "fabrikantNavn")],
            ["Type plate location", _text(dig(body, "plasseringFabrikasjonsplate", 0))],
        ]),
        ("Drivetrain and environment", [
            ["Fuel", _text(fuel0.get("drivstoffKode"))],
            ["Power", _num(fuel0.get("maksNettoEffekt"), "kW")],
            ["Engine", _num(motor.get("slagvolum"), "cc")],
            ["Gearbox", _text(drive.get("girkassetype"))],
            ["Hybrid", _text(hybrid) if hybrid and hybrid.get("kodeVerdi") != "INGEN" else None],
            ["Top speed", _num(dig(drive, "maksimumHastighet", 0), "km/h")],
            ["Range (WLTP)", _num(use.get("rekkeviddeKm"), "km")],
            ["Energy use", _num(use.get("elEnergiforbruk"), "Wh/km")],
            ["Fuel consumption", _num(use.get("forbrukBlandetKjoring"), "l/100 km")],
            ["CO₂", _num(use.get("co2BlandetKjoring"), "g/km")],
            ["Euro class", f"Euro {euro}" if euro else None],
            ["Engine code", _text(motor.get("motorKode"))],
        ]),
        ("Weights and towing", [
            ["Curb weight", _num(weights.get("egenvekt"), "kg")],
            ["Payload", _num(weights.get("nyttelast"), "kg")],
            ["Max total weight", _num(weights.get("tillattTotalvekt"), "kg")],
            *towing,
            ["Max train weight", _num(weights.get("tillattVogntogvekt") or None, "kg")],
        ]),
        ("Tyres and rims", _tyres(td)),
        ("Approval", [
            ["EU type approval", _text(dig(appr, "kjoretoyklassifisering", "efTypegodkjenning", "typegodkjenningNrTekst"))],
            ["Notes", notes],
        ]),
    ]
    out = []
    for title, rows in sections:
        rows = [r for r in rows if r[1] not in (None, "")]
        if rows:
            out.append({"title": title, "rows": rows})
    return out


# Fields whose change is worth a line in the vehicle's history.
TRACKED = ("registration_number", "registration_status", "eu_control_due",
           "eu_control_last_approved", "color")

# Vehicle fields Statens vegvesen also knows. Blanks are filled automatically;
# real differences are shown to staff to confirm (see compare()).
FUEL_EN = {"bensin": "Petrol", "diesel": "Diesel", "elektrisk": "Electric", "hydrogen": "Hydrogen"}


def _fuel_en(item: dict, fuel: str | None) -> str | None:
    """Registry fuel in the app's own vocabulary (see FUEL_TYPES in the UI)."""
    hybrid = dig(item, "godkjenning", "tekniskGodkjenning", "tekniskeData", "motorOgDrivverk", "hybridKategori")
    if isinstance(hybrid, dict) and hybrid.get("kodeVerdi") not in (None, "", "INGEN"):
        name = (_text(hybrid) or "").lower()
        return "Plug-in hybrid" if ("ladbar" in name and "ikke" not in name) or "plug" in name else "Hybrid"
    if not fuel:
        return None
    return FUEL_EN.get(fuel.strip().lower(), fuel)


def vehicle_values(item: dict | None) -> dict:
    """The vehicle-record values according to Statens vegvesen, e.g. for an MG ZS EV:
    {registration_number: 'EB82655', make: 'MG', model: 'ZS EV', color: 'Rød',
    fuel_type: 'Electric'}. Missing values are None."""
    if not item:
        return {}
    f = extract(item)
    make, model = f["make"], f["model"]
    if make and model and model.lower().startswith(make.lower() + " "):
        model = model[len(make) + 1:]  # "MG ZS EV" -> "ZS EV", so the title isn't "MG MG ZS EV"
    return {"registration_number": f["registration_number"], "make": make, "model": model,
            "color": f["color"], "fuel_type": _fuel_en(item, f["fuel"])}


def summary(item: dict) -> dict:
    """What the arrival screen shows right after a lookup."""
    f = extract(item)
    return {
        "vin": (dig(item, "kjoretoyId", "understellsnummer") or "").upper() or None,
        "values": vehicle_values(item),
        "registration_status": f["registration_status"],
        "eu_control_due": f["eu_control_due"],
        "eu_control_last_approved": f["eu_control_last_approved"],
        **overview(item),
    }


def _same(field: str, a, b) -> bool:
    """Equal apart from case/spacing (and dashes in reg. numbers)."""
    def norm(v):
        s = " ".join(str(v or "").lower().split())
        return s.replace(" ", "").replace("-", "") if field == "registration_number" else s
    return norm(a) == norm(b)


def compare(vehicle: dict, item: dict | None, kept: dict | None = None) -> tuple[dict, dict]:
    """Split registry values into (auto, mismatches):
    - auto: safe to apply silently — the field is blank, or only formatting differs
      ("eb-82655" -> "EB82655").
    - mismatches: a real difference staff must confirm, unless they already chose
      to keep their own value for this exact registry value (`kept`)."""
    auto, mismatches = {}, {}
    for field, val in vehicle_values(item).items():
        cur = vehicle.get(field)
        if not val or cur == val:
            continue
        if not cur or _same(field, cur, val):
            auto[field] = val
        elif (kept or {}).get(field) != val:
            mismatches[field] = val
    return auto, mismatches


def mismatch_list(vehicle: dict, item: dict | None, kept: dict | None) -> list:
    _, mism = compare(vehicle, item, kept)
    return [{"field": f, "current": vehicle.get(f), "registry": v} for f, v in mism.items()]


def _plain(v):
    if isinstance(v, (dt.date, dt.datetime)):
        return v.isoformat()
    if isinstance(v, Decimal):
        return float(v)
    return v


# --------------------------------------------------------------------------- #
# Sync
# --------------------------------------------------------------------------- #

def _set_registry(conn, vehicle_id: int, fields: dict) -> None:
    update_row(conn, "vehicle_registry", vehicle_id, fields, key="vehicle_id")


def sync_vehicle(conn, vehicle_id: int, accept=()) -> dict:
    """Fetch and store registry data for one vehicle. Never raises for API
    problems – the outcome is recorded on the vehicle_registry row.

    Blank vehicle fields are filled from the registry; real differences are
    left for staff to confirm, except fields listed in `accept` (already
    confirmed, e.g. on the arrival screen), which take the registry value."""
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s", (vehicle_id,)).fetchone()
    conn.execute(
        "INSERT INTO vehicle_registry (vehicle_id) VALUES (%s) ON CONFLICT (vehicle_id) DO NOTHING",
        (vehicle_id,),
    )
    prev = conn.execute(
        "SELECT * FROM vehicle_registry WHERE vehicle_id = %s FOR UPDATE", (vehicle_id,)
    ).fetchone()
    now = dt.datetime.now(dt.timezone.utc)

    try:
        if vehicle.get("vin_nonstandard") and vehicle.get("registration_number"):
            # An older chassis number (0.54.0): looked up by the reg. no., then checked against the chassis number.
            item = fetch_by_regnr(vehicle["registration_number"])
            if chassis_key(dig(item, "kjoretoyId", "understellsnummer") or "") != chassis_key(vehicle["vin"]):
                raise RegistryError("The registration number now belongs to another chassis number")
        else:
            item = fetch_by_vin(vehicle["vin"])
    except NotFound as exc:
        _set_registry(conn, vehicle_id, {
            "sync_status": "not_found", "last_attempt_at": now, "last_error": str(exc),
            "failures": prev["failures"] + 1, "next_sync_at": now + dt.timedelta(days=1),
        })
        return {"status": "not_found", "message": str(exc)}
    except RegistryError as exc:
        failures = prev["failures"] + 1
        backoff = min(dt.timedelta(hours=24), dt.timedelta(minutes=15) * 2 ** min(failures, 10))
        _set_registry(conn, vehicle_id, {
            "sync_status": "error", "last_attempt_at": now, "last_error": str(exc),
            "failures": failures, "next_sync_at": now + backoff,
        })
        log.warning("Vegvesen sync failed for vehicle %s: %s", vehicle_id, exc)
        return {"status": "error", "message": str(exc)}

    fields = extract(item)
    digest = hashlib.sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
    last = conn.execute(
        "SELECT data_hash FROM vehicle_registry_snapshots WHERE vehicle_id = %s "
        "ORDER BY fetched_at DESC, id DESC LIMIT 1",
        (vehicle_id,),
    ).fetchone()
    if not last or last["data_hash"] != digest:
        conn.execute(
            "INSERT INTO vehicle_registry_snapshots (vehicle_id, data_hash, data) VALUES (%s, %s, %s)",
            (vehicle_id, digest, Jsonb(item)),
        )

    _set_registry(conn, vehicle_id, {
        **fields, "data": Jsonb(item), "sync_status": "ok", "last_attempt_at": now,
        "last_success_at": now, "failures": 0, "last_error": None,
        "next_sync_at": now + dt.timedelta(days=settings.vegvesen_sync_days),
    })

    # Copy into the vehicle record: blanks/formatting automatically, real
    # differences only when already confirmed; the rest wait for staff.
    auto, mismatches = compare(vehicle, item, prev["kept_values"])
    updates = auto | {f: v for f, v in mismatches.items() if f in set(accept)}
    if updates:
        update_row(conn, "vehicles", vehicle_id, updates)

    vehicle_changes = {k: [_plain(vehicle[k]), _plain(v)] for k, v in updates.items()}
    if prev["last_success_at"] is None:
        log_event(conn, vehicle_id, "registry_first_sync", data={
            "registration_number": fields["registration_number"],
            "eu_control_due": _plain(fields["eu_control_due"]),
            "vehicle_changes": vehicle_changes,
        })
    else:
        changes = {k: [_plain(prev[k]), _plain(fields[k])] for k in TRACKED if prev[k] != fields[k]}
        if changes or vehicle_changes:
            log_event(conn, vehicle_id, "registry_changed",
                      data={"changes": changes, "vehicle_changes": vehicle_changes})
    return {"status": "ok", "status_code": dig(item, "registrering", "registreringsstatus", "kodeVerdi")}


def resolve_mismatches(conn, vehicle_id: int, use=(), keep=(), staff_id=None) -> None:
    """Staff decision on differences: `use` takes the registry value, `keep`
    keeps ours and remembers the declined registry value."""
    vehicle = conn.execute("SELECT * FROM vehicles WHERE id = %s FOR UPDATE", (vehicle_id,)).fetchone()
    reg = conn.execute(
        "SELECT data, kept_values FROM vehicle_registry WHERE vehicle_id = %s FOR UPDATE", (vehicle_id,)
    ).fetchone()
    if not vehicle or not reg or not reg["data"]:
        return
    _, mismatches = compare(vehicle, reg["data"], reg["kept_values"])
    used = {f: mismatches[f] for f in use if f in mismatches}
    kept = {f: mismatches[f] for f in keep if f in mismatches and f not in used}
    if used:
        update_row(conn, "vehicles", vehicle_id, used)
    if kept:
        conn.execute("UPDATE vehicle_registry SET kept_values = kept_values || %s WHERE vehicle_id = %s",
                     (Jsonb(kept), vehicle_id))
    if used or kept:
        log_event(conn, vehicle_id, "registry_mismatch_resolved", staff_id=staff_id, data={
            "used": {f: [vehicle[f], v] for f, v in used.items()},
            "kept": {f: [vehicle[f], v] for f, v in kept.items()},
        })


def due_vehicle_ids_sql():
    return sql.SQL(
        """SELECT r.vehicle_id
             FROM vehicle_registry r JOIN vehicles v ON v.id = r.vehicle_id
            WHERE v.registered_marked_at IS NOT NULL AND v.deleted_at IS NULL AND r.next_sync_at <= now()
            ORDER BY r.next_sync_at
            LIMIT 1
            FOR UPDATE OF r SKIP LOCKED"""
    )

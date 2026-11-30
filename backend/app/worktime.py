"""Work time arithmetic (0.49.0): breaks are taken off worked time, and skipped when working out when a job is done.

Breaks are local Oslo times written "11:30-12:00" (System page → Work hours, `settings.work_breaks`; each work day keeps
its own copy, which an admin can change for that day). Example: a 2 hour job started at 11:00 with lunch 11:30-12:00
is done at 13:30, and a clock running 11:00-13:30 counts 2 hours.
"""
import re
from datetime import date, datetime, time, timedelta
from typing import Callable, Optional
from zoneinfo import ZoneInfo

from .common import easter_sunday
from .config import settings

OSLO = ZoneInfo("Europe/Oslo")
MAX_BREAKS = 10
BREAK_RE = re.compile(r"([0-2]?\d)[:.]([0-5]\d)\s*-\s*([0-2]?\d)[:.]([0-5]\d)")

BreaksFor = Callable[[date], list[str]]


def parse_breaks(text) -> list[str]:
    """ "11:30-12:00, 14:00-14:15" (or a list of such) → sorted ["11:30-12:00", "14:00-14:15"]. Raises ValueError."""
    parts = text if isinstance(text, list) else re.split(r"[,;\n]+", str(text or ""))
    out = []
    for part in parts:
        part = str(part or "").strip()
        if not part:
            continue
        m = BREAK_RE.fullmatch(part)
        if not m:
            raise ValueError(f"Break \"{part}\": write it as 11:30-12:00")
        a, b = int(m[1]) * 60 + int(m[2]), int(m[3]) * 60 + int(m[4])
        if a >= 24 * 60 or b > 24 * 60 or b <= a:
            raise ValueError(f"Break \"{part}\": the end must be after the start")
        out.append(f"{a // 60:02d}:{a % 60:02d}-{b // 60:02d}:{b % 60:02d}")
    if len(out) > MAX_BREAKS:
        raise ValueError(f"At most {MAX_BREAKS} breaks")
    return sorted(set(out))


def default_breaks() -> list[str]:
    try:
        return parse_breaks(settings.work_breaks)
    except ValueError:
        return []


def _intervals(day: date, breaks: list[str]) -> list[tuple[datetime, datetime]]:
    out = []
    for b in breaks or []:
        m = BREAK_RE.fullmatch(b)
        if not m:
            continue
        start = datetime.combine(day, time(int(m[1]), int(m[2])), OSLO)
        end_min = int(m[3]) * 60 + int(m[4])
        end = datetime.combine(day, time(0), OSLO) + timedelta(minutes=end_min)
        out.append((start, end))
    return sorted(out)


def _days(start: datetime, end: datetime):
    d = start.astimezone(OSLO).date()
    last = end.astimezone(OSLO).date()
    while d <= last:
        yield d
        d += timedelta(days=1)


def break_seconds(start: datetime, end: datetime, breaks_for: BreaksFor) -> int:
    """Seconds of breaks inside start…end."""
    total = 0
    for d in _days(start, end):
        for bs, be in _intervals(d, breaks_for(d)):
            overlap = (min(end, be) - max(start, bs)).total_seconds()
            if overlap > 0:
                total += overlap
    return int(total)


def worked_seconds(start: datetime, end: Optional[datetime], breaks_for: BreaksFor,
                   now: Optional[datetime] = None) -> int:
    """Seconds from start to end (or now, while running), breaks taken off."""
    end = end or now or datetime.now(OSLO)
    if end <= start:
        return 0
    return max(0, int((end - start).total_seconds()) - break_seconds(start, end, breaks_for))


def add_work(start: datetime, minutes: float, breaks_for: BreaksFor) -> datetime:
    """When `minutes` of work started at `start` is done, skipping the breaks."""
    t = start.astimezone(OSLO)
    left = timedelta(minutes=max(0.0, minutes))
    for _ in range(366):  # one day at a time; a year is plenty
        d = t.date()
        midnight = datetime.combine(d + timedelta(days=1), time(0), OSLO)
        for bs, be in _intervals(d, breaks_for(d)):
            if be <= t:
                continue
            if bs > t:
                chunk = min(left, bs - t)
                t += chunk
                left -= chunk
                if not left:
                    return t
            t = max(t, be)  # inside a break: work starts again when it ends
        chunk = min(left, midnight - t)
        t += chunk
        left -= chunk
        if not left:
            return t
    return t


def _minutes(text: str, fallback: int) -> int:
    m = re.fullmatch(r"([0-2]?\d)[:.]([0-5]\d)", str(text or "").strip())
    return int(m[1]) * 60 + int(m[2]) if m and int(m[1]) < 24 else fallback


def day_window() -> tuple[int, int]:
    """The working day (System page → Work hours) as minutes after midnight: (start, end)."""
    start = _minutes(settings.planner_day_start, 7 * 60)
    end = _minutes(settings.planner_day_end, 15 * 60 + 30)
    return (start, end) if end > start else (7 * 60, 15 * 60 + 30)


def _saturday_between(year: int, month: int, first: int) -> date:
    """The Saturday in the 7 days from `first` (Swedish Midsummer Day, All Saints' Day)."""
    d = date(year, month, first)
    return d + timedelta(days=(5 - d.weekday()) % 7)


# The official public holidays (days off by law) per country, as (English, Norwegian) names. Not the customary days
# off that aren't public holidays (Christmas Eve, New Year's Eve, Midsummer Eve, Constitution Day in Denmark).
HOLIDAY_COUNTRIES = ("no", "se", "dk")


def _country_holidays(country: str, year: int) -> dict[date, tuple[str, str]]:
    e = easter_sunday(year)
    ed = lambda n: e + timedelta(days=n)  # noqa: E731
    if country == "no":
        days = {
            date(year, 1, 1): ("New Year's Day", "Første nyttårsdag"),
            ed(-3): ("Maundy Thursday", "Skjærtorsdag"),
            ed(-2): ("Good Friday", "Langfredag"),
            e: ("Easter Sunday", "Første påskedag"),
            ed(1): ("Easter Monday", "Andre påskedag"),
            date(year, 5, 1): ("Labour Day", "Arbeidernes dag"),
            date(year, 5, 17): ("Constitution Day", "Grunnlovsdag"),
            ed(39): ("Ascension Day", "Kristi himmelfartsdag"),
            ed(49): ("Whit Sunday", "Første pinsedag"),
            ed(50): ("Whit Monday", "Andre pinsedag"),
            date(year, 12, 25): ("Christmas Day", "Første juledag"),
            date(year, 12, 26): ("Boxing Day", "Andre juledag"),
        }
    elif country == "se":
        days = {
            date(year, 1, 1): ("New Year's Day", "Første nyttårsdag"),
            date(year, 1, 6): ("Epiphany", "Trettendedag jul"),
            ed(-2): ("Good Friday", "Langfredag"),
            e: ("Easter Sunday", "Første påskedag"),
            ed(1): ("Easter Monday", "Andre påskedag"),
            date(year, 5, 1): ("May Day", "Første mai"),
            ed(39): ("Ascension Day", "Kristi himmelfartsdag"),
            ed(49): ("Whit Sunday", "Første pinsedag"),
            date(year, 6, 6): ("National Day of Sweden", "Sveriges nasjonaldag"),
            _saturday_between(year, 6, 20): ("Midsummer Day", "Midtsommerdag"),
            _saturday_between(year, 10, 31): ("All Saints' Day", "Allehelgensdag"),
            date(year, 12, 25): ("Christmas Day", "Første juledag"),
            date(year, 12, 26): ("Boxing Day", "Andre juledag"),
        }
    elif country == "dk":
        days = {
            date(year, 1, 1): ("New Year's Day", "Første nyttårsdag"),
            ed(-3): ("Maundy Thursday", "Skjærtorsdag"),
            ed(-2): ("Good Friday", "Langfredag"),
            e: ("Easter Sunday", "Første påskedag"),
            ed(1): ("Easter Monday", "Andre påskedag"),
            ed(39): ("Ascension Day", "Kristi himmelfartsdag"),
            ed(49): ("Whit Sunday", "Første pinsedag"),
            ed(50): ("Whit Monday", "Andre pinsedag"),
            date(year, 12, 25): ("Christmas Day", "Første juledag"),
            date(year, 12, 26): ("Boxing Day", "Andre juledag"),
        }
        if year < 2024:  # Great Prayer Day was abolished from 2024
            days[ed(26)] = ("Great Prayer Day", "Store bededag")
    else:
        days = {}
    return days


_holiday_cache: dict[tuple[str, int], dict] = {}


def active_countries() -> list[str]:
    """The countries ticked on the System page (read at call time: settings may change)."""
    return [c for c in HOLIDAY_COUNTRIES if getattr(settings, f"holidays_{c}", "off") == "on"]


def holidays_on(day: date, countries: Optional[list[str]] = None) -> list[dict]:
    """The public holidays on a day in the active countries: [{country, en, no}] (empty = a normal day)."""
    out = []
    for c in active_countries() if countries is None else countries:
        key = (c, day.year)
        if key not in _holiday_cache:
            _holiday_cache[key] = _country_holidays(c, day.year)
        names = _holiday_cache[key].get(day)
        if names:
            out.append({"country": c.upper(), "en": names[0], "no": names[1]})
    return out


def weekend_work() -> dict[str, bool]:
    """Saturday / Sunday turned on as working days on the System page (0.72.0; read at call time)."""
    return {"sat": settings.work_saturday == "on", "sun": settings.work_sunday == "on"}


def is_work_weekday(day: date) -> bool:
    """Monday to Friday, or a Saturday / Sunday turned on as a working day (public holidays not counted here)."""
    wd = day.weekday()
    if wd < 5:
        return True
    return weekend_work()["sat" if wd == 5 else "sun"]


def is_working_day(day: date) -> bool:
    """Monday–Friday (+ Saturday / Sunday when turned on), not a public holiday of the ticked countries (0.74.0)."""
    return is_work_weekday(day) and not holidays_on(day)


def add_working_days(day: date, n: int) -> date:
    """`n` working days after `day` (0 = `day` itself)."""
    for _ in range(400):
        if n <= 0:
            break
        day += timedelta(days=1)
        if is_working_day(day):
            n -= 1
    return day


def sub_working_days(day: date, n: int) -> date:
    """`n` working days before `day` (0 = `day` itself)."""
    for _ in range(400):
        if n <= 0:
            break
        day -= timedelta(days=1)
        if is_working_day(day):
            n -= 1
    return day


def free_intervals(day: date, breaks: list[str], window: tuple[int, int],
                   countries: Optional[list[str]] = None) -> list[tuple[datetime, datetime]]:
    """Working time of a day: the window minus the breaks; nothing on Saturdays and Sundays (unless turned on as working
    days, 0.72.0) and the public holidays of the countries ticked on the System page (0.71.0)."""
    if not is_work_weekday(day) or holidays_on(day, countries):
        return []
    midnight = datetime.combine(day, time(0), OSLO)
    out, t = [], midnight + timedelta(minutes=window[0])
    end = midnight + timedelta(minutes=window[1])
    for bs, be in _intervals(day, breaks):
        if be <= t or bs >= end:
            continue
        if bs > t:
            out.append((t, bs))
        t = max(t, be)
    if t < end:
        out.append((t, end))
    return out


def work_segments(start: datetime, minutes: float, breaks_for: BreaksFor,
                  window: Optional[tuple[int, int]] = None) -> list[tuple[datetime, datetime]]:
    """The pieces of working time a job of `minutes` started at `start` fills: breaks, evenings and weekends skipped
    (the Planner draws these; the last piece's end = when it is done)."""
    window = window or day_window()
    t = start.astimezone(OSLO)
    left = timedelta(minutes=max(0.0, minutes))
    out = []
    if not left:
        return out
    for _ in range(400):  # days; plenty for any job
        d = t.date()
        for fs, fe in free_intervals(d, breaks_for(d), window):
            if fe <= t:
                continue
            s = max(t, fs)
            chunk = min(left, fe - s)
            out.append((s, s + chunk))
            left -= chunk
            t = s + chunk
            if not left:
                return out
        t = datetime.combine(d + timedelta(days=1), time(0), OSLO)
    return out


def static_breaks(breaks: list[str]) -> BreaksFor:
    return lambda _d: breaks


def person_breaks(conn, staff_id: Optional[int]) -> BreaksFor:
    """The breaks of a person's work days (their day's own list, else the System page's), cached per day."""
    cache: dict[date, list[str]] = {}
    default = default_breaks()

    def get(d: date) -> list[str]:
        if d not in cache:
            row = conn.execute("SELECT breaks FROM work_days WHERE staff_id = %s AND day = %s",
                               (staff_id, d)).fetchone() if staff_id else None
            cache[d] = list(row["breaks"]) if row else default
        return cache[d]
    return get


def local(dt: Optional[datetime]) -> Optional[str]:
    """ISO local Oslo time without offset ("2026-11-25T11:30"), for the frontend's date / time inputs."""
    return dt.astimezone(OSLO).strftime("%Y-%m-%dT%H:%M") if dt else None


def parse_local(day: str, hhmm: str) -> datetime:
    """A local Oslo date "2026-11-25" + time "11:30" → aware datetime. Raises ValueError."""
    d = date.fromisoformat(str(day))
    m = re.fullmatch(r"([0-2]?\d)[:.]([0-5]\d)", str(hhmm or "").strip())
    if not m or int(m[1]) > 23:
        raise ValueError("Write the time as hh:mm")
    return datetime.combine(d, time(int(m[1]), int(m[2])), OSLO)


def today() -> date:
    return datetime.now(OSLO).date()

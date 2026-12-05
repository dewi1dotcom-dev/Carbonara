"""The work order as an A4 PDF (0.66.1, the user's request: "when clicking to print work order, make it in the same
style as the invoice"). Same letterhead, footer and page numbers as the invoice (app/invoicepdf.py).

Page 1: logo + company, the customer at the envelope window, ARBEIDSORDRE with a box (number, created, planned,
customer no., mechanic, estimate), a grey box with the car (reg. no., model, km, job type, VIN, place, arrived).
Then: the title, the work to perform, the tasks (ticked or an empty box), the parts (number, name, quantity, shelf,
supply), the mechanic's reply (or ruled lines to write on) and a signature line. Always Norwegian.
"""
from __future__ import annotations

import io
from pathlib import Path
from typing import Optional
from xml.sax.saxutils import escape

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (BaseDocTemplate, Flowable, Frame, KeepTogether, NextPageTemplate, PageTemplate,
                                Paragraph, Spacer, Table, TableStyle)

from .invoicepdf import (BOTTOM, FIRST_TOP, GREY, H, INK, LATER_TOP, LEFT, RIGHT, RIGHT_COL, RULE, SHADE, W,
                         _NumberedCanvas, draw_footer, label_value, letterhead, line, load_logo, qty)

UNIT_NO = {"pcs": "stk", "set": "sett", "l": "l", "m": "m", "kg": "kg"}
SUPPLY_NO = {"stock": "På lager", "order": "Må bestilles", "ordered": "Bestilt", "arrived": "Ankommet"}
STATUS_NO = {"open": "Åpen", "in_progress": "Pågår", "done": "Ferdig", "invoiced": "Fakturert", "cancelled": "Kansellert"}

BODY = ParagraphStyle("wbody", fontName="Helvetica", fontSize=10, leading=13, textColor=INK)
SMALL = ParagraphStyle("wsmall", parent=BODY, fontSize=8, leading=10, textColor=GREY)
HEAD = ParagraphStyle("whead", fontName="Helvetica-Bold", fontSize=8, leading=10, textColor=GREY)
TITLE = ParagraphStyle("wtitle", fontName="Helvetica-Bold", fontSize=13, leading=16, textColor=INK)


def _p(text, style=BODY) -> Paragraph:
    return Paragraph(escape(str(text or "")).replace("\n", "<br/>"), style)


def _section(text: str) -> list:
    return [Spacer(0, 5 * mm), Paragraph(text.upper(), HEAD), Spacer(0, 1.5 * mm)]


class _Box(Flowable):
    """A tick box, ticked (✔ drawn as two lines) when the task is done."""

    def __init__(self, done: bool):
        super().__init__()
        self.done = done

    def wrap(self, aw, ah):
        return 6 * mm, 5.5 * mm

    def draw(self):
        c = self.canv
        c.setStrokeColor(INK)
        c.setLineWidth(1)
        c.roundRect(0, 0, 5 * mm, 5 * mm, 0.8 * mm, stroke=1, fill=0)
        if self.done:
            c.setLineWidth(1.6)
            c.line(1 * mm, 2.6 * mm, 2.1 * mm, 1.2 * mm)
            c.line(2.1 * mm, 1.2 * mm, 4.2 * mm, 4 * mm)


class _Ruled(Flowable):
    """Empty ruled lines to write on."""

    def __init__(self, rows: int):
        super().__init__()
        self.rows = rows

    def wrap(self, aw, ah):
        self.width = aw
        return aw, self.rows * 8 * mm

    def draw(self):
        c = self.canv
        c.setStrokeColor(RULE)
        c.setLineWidth(0.6)
        for i in range(self.rows):
            c.line(0, i * 8 * mm, self.width, i * 8 * mm)


def _hours(minutes) -> Optional[str]:
    if not minutes:
        return None
    h, m = divmod(int(minutes), 60)
    return f"{h} t {m:02d} min" if m else f"{h} t"


def build(d: dict, logo: Optional[Path] = None) -> bytes:
    """`d`: number, status, title, description, tasks [{text, done, done_by}], mechanic_note, created (datetime),
    planned (datetime) or None, estimated_minutes, mechanic, job_type, place, arrived (datetime) or None, km,
    customer {name, customer_no, address, postal_code, city, phone} or None, car {registration_number, make, model,
    vin}, lines [{part_number, name, quantity, unit, location, supply}], seller (as on invoices)."""
    s = d.get("seller") or {}
    cust = d.get("customer") or {}
    car = d.get("car") or {}
    logo_img = load_logo(logo)

    def first_page(cv, _doc):
        cv.saveState()
        letterhead(cv, s, logo_img)
        # The customer at the envelope window.
        cv.setFont("Helvetica-Bold", 6.8)
        cv.setFillColor(GREY)
        cv.drawString(LEFT + 2 * mm, H - 50 * mm, "KUNDE")
        cv.setFillColor(INK)
        cv.setFont("Helvetica-Bold", 11)
        cv.drawString(LEFT + 2 * mm, H - 55.5 * mm, (cust.get("name") or "–")[:45])
        cv.setFont("Helvetica", 10)
        by = 55.5 * mm
        for r in [x for x in (cust.get("address") or "").split("\n") if x.strip()][:2] + \
                [" ".join(x for x in (cust.get("postal_code"), cust.get("city")) if x)] + \
                ([f"Tlf. {cust['phone']}"] if cust.get("phone") else []):
            if r.strip():
                by += 4.8 * mm
                cv.drawString(LEFT + 2 * mm, H - by, r[:50])
        # Title + the box of work order details.
        cv.setFont("Helvetica-Bold", 22)
        cv.drawString(RIGHT_COL, H - 56 * mm, "ARBEIDSORDRE")
        box_top, box_h = 61 * mm, 25 * mm
        cv.setStrokeColor(RULE)
        cv.setLineWidth(0.8)
        cv.roundRect(RIGHT_COL, H - box_top - box_h, W - RIGHT - RIGHT_COL, box_h, 2 * mm, stroke=1, fill=0)
        col = (W - RIGHT - RIGHT_COL - 6 * mm) / 3
        x0 = RIGHT_COL + 3 * mm
        label_value(cv, x0, box_top + 5 * mm, "Arbeidsordre", d.get("number"), bold=True)
        label_value(cv, x0 + col, box_top + 5 * mm, "Opprettet", f"{d['created']:%d.%m.%Y}" if d.get("created") else None)
        label_value(cv, x0 + 2 * col, box_top + 5 * mm, "Planlagt",
                    f"{d['planned']:%d.%m.%Y %H:%M}" if d.get("planned") else None, bold=bool(d.get("planned")),
                    size=8.5 if d.get("planned") else 9.5)
        label_value(cv, x0, box_top + 15.5 * mm, "Kundenr.", cust.get("customer_no"))
        label_value(cv, x0 + col, box_top + 15.5 * mm, "Mekaniker", d.get("mechanic"), size=8.5, max_chars=18)
        label_value(cv, x0 + 2 * col, box_top + 15.5 * mm, "Estimert tid", _hours(d.get("estimated_minutes")))
        # The car.
        top, h = 94 * mm, 21 * mm
        cv.setFillColor(SHADE)
        cv.roundRect(LEFT, H - top - h, W - LEFT - RIGHT, h, 2 * mm, stroke=0, fill=1)
        model = " ".join(x for x in (car.get("make"), car.get("model")) if x)
        x = LEFT + 4 * mm
        label_value(cv, x, top + 5 * mm, "Reg.nr.", car.get("registration_number"), bold=True, max_chars=18)
        label_value(cv, x + 42 * mm, top + 5 * mm, "Bilmodell", model, max_chars=30)
        label_value(cv, x + 98 * mm, top + 5 * mm, "Km-stand", qty(d["km"]) if d.get("km") is not None else None)
        label_value(cv, x + 140 * mm, top + 5 * mm, "Status", STATUS_NO.get(d.get("status"), d.get("status")))
        label_value(cv, x, top + 14.5 * mm, "Understellsnr. (VIN)", car.get("vin"), mono=True, size=9, max_chars=30)
        label_value(cv, x + 98 * mm, top + 14.5 * mm, "Jobbtype", d.get("job_type"), size=9, max_chars=20)
        label_value(cv, x + 140 * mm, top + 14.5 * mm, "Plass", d.get("place"), size=9, max_chars=16)
        draw_footer(cv, s)
        cv.restoreState()

    def later_page(cv, _doc):
        cv.saveState()
        cv.setFont("Helvetica-Bold", 10)
        cv.setFillColor(INK)
        cv.drawString(LEFT, H - 17 * mm, f"Arbeidsordre {d.get('number')}")
        cv.setFont("Helvetica", 9)
        cv.drawRightString(W - RIGHT, H - 17 * mm, " · ".join(x for x in (cust.get("name"), car.get("registration_number")) if x))
        line(cv, 21 * mm)
        draw_footer(cv, s)
        cv.restoreState()

    out = io.BytesIO()
    doc = BaseDocTemplate(out, pagesize=A4, leftMargin=LEFT, rightMargin=RIGHT, topMargin=LATER_TOP, bottomMargin=BOTTOM,
                          title=f"Arbeidsordre {d.get('number')}", author=s.get("name") or "", subject="Arbeidsordre")
    width = W - LEFT - RIGHT
    doc.addPageTemplates([
        PageTemplate("first", [Frame(LEFT, BOTTOM, width, H - FIRST_TOP - BOTTOM, 0, 0, 0, 0)], onPage=first_page),
        PageTemplate("later", [Frame(LEFT, BOTTOM, width, H - LATER_TOP - BOTTOM, 0, 0, 0, 0)], onPage=later_page),
    ])
    story = [NextPageTemplate("later")]
    if d.get("title"):
        story.append(_p(d["title"], TITLE))

    # The work to perform: the free text and the tasks.
    tasks = d.get("tasks") or []
    if d.get("description") or tasks:
        story += _section("Arbeid som skal utføres")
        if d.get("description"):
            story += [_p(d["description"]), Spacer(0, 2 * mm)]
        if tasks:
            rows = [[_Box(bool(t.get("done"))), _p(t.get("text")), _p(t.get("done_by") or "", SMALL)] for t in tasks]
            tt = Table(rows, colWidths=[9 * mm, width - 9 * mm - 40 * mm, 40 * mm])
            tt.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LINEBELOW", (0, 0), (-1, -1), 0.4, RULE),
                                    ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
                                    ("LEFTPADDING", (0, 0), (-1, -1), 2)]))
            story.append(tt)

    # The parts.
    lines = d.get("lines") or []
    if lines:
        story += _section(f"Deler ({len(lines)})")
        hstyle = ParagraphStyle("ph", parent=HEAD, fontSize=7.5)
        hright = ParagraphStyle("phr", parent=hstyle, alignment=2)
        data = [[Paragraph("VARENR.", hstyle), Paragraph("BESKRIVELSE", hstyle), Paragraph("ANTALL", hright),
                 Paragraph("LAGERPLASS", hstyle), Paragraph("STATUS", hstyle)]]
        for ln in lines:
            unit = UNIT_NO.get(ln.get("unit") or "pcs", ln.get("unit") or "stk")
            data.append([_p(ln.get("part_number") or "–", ParagraphStyle("pn", parent=BODY, fontName="Courier-Bold", fontSize=9.5)),
                         _p(ln.get("name")), f"{qty(ln.get('quantity'))} {unit}", ln.get("location") or "",
                         SUPPLY_NO.get(ln.get("supply"), "")])
        fixed = [36 * mm, 20 * mm, 24 * mm, 26 * mm]
        pt = Table(data, colWidths=[fixed[0], width - sum(fixed), *fixed[1:]], repeatRows=1)
        pt.setStyle(TableStyle([
            ("FONT", (2, 1), (-1, -1), "Helvetica", 9.5), ("TEXTCOLOR", (3, 1), (-1, -1), GREY),
            ("BACKGROUND", (0, 0), (-1, 0), SHADE), ("LINEBELOW", (0, 0), (-1, 0), 0.8, INK),
            ("LINEBELOW", (0, 1), (-1, -1), 0.4, RULE), ("ALIGN", (2, 0), (2, -1), "RIGHT"),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("TOPPADDING", (0, 0), (-1, -1), 3.2),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3.2), ("LEFTPADDING", (0, 0), (-1, -1), 3),
            ("RIGHTPADDING", (0, 0), (-1, -1), 3)]))
        story.append(pt)

    # The mechanic's reply (or lines to write on), and the signature.
    reply = [*_section("Mekanikerens svar"),
             _p(d["mechanic_note"]) if d.get("mechanic_note") else _Ruled(5)]
    sign = Table([["Utført av", "", "Dato", ""]], colWidths=[22 * mm, 80 * mm, 14 * mm, width - 116 * mm])
    sign.setStyle(TableStyle([("FONT", (0, 0), (-1, -1), "Helvetica", 9), ("TEXTCOLOR", (0, 0), (-1, -1), GREY),
                              ("LINEBELOW", (1, 0), (1, 0), 0.6, INK), ("LINEBELOW", (3, 0), (3, 0), 0.6, INK),
                              ("VALIGN", (0, 0), (-1, -1), "BOTTOM"), ("TOPPADDING", (0, 0), (-1, -1), 10)]))
    story.append(KeepTogether([*reply, Spacer(0, 8 * mm), sign]))
    doc.build(story, canvasmaker=_NumberedCanvas)
    return out.getvalue()


def build_approval(d: dict, seller: dict, logo: Optional[Path] = None, signed: Optional[dict] = None) -> bytes:
    """The customer's approval as a document to sign and return (0.67.0): letterhead, the customer at the envelope
    window, GODKJENNING AV ARBEID with the work order, the car, the work, the estimated price, the text(s) and lines
    for place / date, name and signature. `d` = approvals._wo_info + text + planned.
    `signed` (0.88.7, the user's request) = a kiosk signature {name, at (Oslo time), signature (PNG path)}: the date, the
    name and the signature picture are put on the lines, and the note says it was signed on the tablet."""
    s = seller or {}
    logo_img = load_logo(logo)

    def first_page(cv, _doc):
        cv.saveState()
        letterhead(cv, s, logo_img)
        cv.setFont("Helvetica-Bold", 6.8)
        cv.setFillColor(GREY)
        cv.drawString(LEFT + 2 * mm, H - 50 * mm, "KUNDE")
        cv.setFillColor(INK)
        cv.setFont("Helvetica-Bold", 11)
        cv.drawString(LEFT + 2 * mm, H - 55.5 * mm, (d.get("customer_name") or "–")[:45])
        cv.setFont("Helvetica", 10)
        by = 55.5 * mm
        for r in [x for x in (d.get("address") or "").split("\n") if x.strip()][:2] + \
                [" ".join(x for x in (d.get("postal_code"), d.get("city")) if x)]:
            if r.strip():
                by += 4.8 * mm
                cv.drawString(LEFT + 2 * mm, H - by, r[:50])
        cv.setFont("Helvetica-Bold", 17)
        cv.drawString(RIGHT_COL, H - 56 * mm, "GODKJENNING AV ARBEID")
        box_top, box_h = 61 * mm, 25 * mm
        cv.setStrokeColor(RULE)
        cv.setLineWidth(0.8)
        cv.roundRect(RIGHT_COL, H - box_top - box_h, W - RIGHT - RIGHT_COL, box_h, 2 * mm, stroke=1, fill=0)
        col = (W - RIGHT - RIGHT_COL - 6 * mm) / 3
        x0 = RIGHT_COL + 3 * mm
        label_value(cv, x0, box_top + 5 * mm, "Arbeidsordre", d.get("number"), bold=True)
        label_value(cv, x0 + col, box_top + 5 * mm, "Kundenr.", d.get("customer_no"))
        label_value(cv, x0 + 2 * col, box_top + 5 * mm, "Planlagt",
                    f"{d['planned']:%d.%m.%Y %H:%M}" if d.get("planned") else None, size=8.5)
        label_value(cv, x0, box_top + 15.5 * mm, "Jobbtype", d.get("job_type_no") or d.get("job_type"), size=8.5,
                    max_chars=40)
        top, h = 94 * mm, 21 * mm
        cv.setFillColor(SHADE)
        cv.roundRect(LEFT, H - top - h, W - LEFT - RIGHT, h, 2 * mm, stroke=0, fill=1)
        model = " ".join(x for x in (d.get("make"), d.get("model")) if x)
        x = LEFT + 4 * mm
        label_value(cv, x, top + 5 * mm, "Reg.nr.", d.get("registration_number"), bold=True, max_chars=18)
        label_value(cv, x + 42 * mm, top + 5 * mm, "Bilmodell", model, max_chars=30)
        label_value(cv, x + 98 * mm, top + 5 * mm, "Km-stand", qty(d["km"]) if d.get("km") is not None else None)
        label_value(cv, x, top + 14.5 * mm, "Understellsnr. (VIN)", d.get("vin"), mono=True, size=9, max_chars=30)
        draw_footer(cv, s)
        cv.restoreState()

    def later_page(cv, _doc):
        cv.saveState()
        cv.setFont("Helvetica-Bold", 10)
        cv.setFillColor(INK)
        cv.drawString(LEFT, H - 17 * mm, f"Godkjenning av arbeid · arbeidsordre {d.get('number')}")
        line(cv, 21 * mm)
        draw_footer(cv, s)
        cv.restoreState()

    out = io.BytesIO()
    doc = BaseDocTemplate(out, pagesize=A4, leftMargin=LEFT, rightMargin=RIGHT, topMargin=LATER_TOP, bottomMargin=BOTTOM,
                          title=f"Godkjenning av arbeid {d.get('number')}", author=s.get("name") or "")
    width = W - LEFT - RIGHT
    doc.addPageTemplates([
        PageTemplate("first", [Frame(LEFT, BOTTOM, width, H - FIRST_TOP - BOTTOM, 0, 0, 0, 0)], onPage=first_page),
        PageTemplate("later", [Frame(LEFT, BOTTOM, width, H - LATER_TOP - BOTTOM, 0, 0, 0, 0)], onPage=later_page),
    ])
    story = [NextPageTemplate("later")]
    if d.get("title"):
        story.append(_p(d["title"], TITLE))
    tasks = d.get("tasks") or []
    if d.get("description") or tasks:
        story += _section("Arbeid som skal utføres")
        if d.get("description"):
            story.append(_p(d["description"]))
        for t in tasks:
            story.append(_p(f"• {t.get('text') or ''}"))
    story += _section("Anslått pris")
    story.append(Paragraph(f"<b>{escape(_kr(d['price_estimate']))}</b> inkl. mva" if d.get("price_estimate") is not None
                           else "Ikke oppgitt", ParagraphStyle("price", parent=BODY, fontSize=12, leading=15)))
    story += _section("Godkjenning")
    for part in (d.get("text") or "").split("\n\n"):
        story += [_p(part), Spacer(0, 2.5 * mm)]
    date_txt, name_txt, sig_cell, sig_h = "", "", "", 14 * mm
    note = "Signert dokument leveres eller sendes tilbake til verkstedet."
    if signed:
        at = signed.get("at")
        date_txt = f"{at:%d.%m.%Y %H:%M}" if at else ""
        name_txt = (signed.get("name") or "")[:40]
        sig_h = 22 * mm
        sig_cell = _signature_image(signed.get("signature"), width - 26 * mm, sig_h - 2 * mm) or ""
        note = f"Signert elektronisk av kunden på verkstedets nettbrett {date_txt}.".replace(" .", ".")
    sign = Table([["Sted og dato", date_txt, "Navn (blokkbokstaver)", name_txt], ["", "", "", ""],
                  ["Signatur", sig_cell, "", ""]],
                 colWidths=[26 * mm, 54 * mm, 38 * mm, width - 118 * mm], rowHeights=[12 * mm, 4 * mm, sig_h])
    sign.setStyle(TableStyle([("FONT", (0, 0), (-1, -1), "Helvetica", 9), ("TEXTCOLOR", (0, 0), (-1, -1), GREY),
                              ("FONT", (1, 0), (1, 0), "Helvetica-Bold", 10), ("FONT", (3, 0), (3, 0), "Helvetica-Bold", 10),
                              ("TEXTCOLOR", (1, 0), (1, 0), INK), ("TEXTCOLOR", (3, 0), (3, 0), INK),
                              ("VALIGN", (0, 0), (-1, -1), "BOTTOM"), ("ALIGN", (1, 2), (1, 2), "LEFT"),
                              ("LINEBELOW", (1, 0), (1, 0), 0.6, INK), ("LINEBELOW", (3, 0), (3, 0), 0.6, INK),
                              ("SPAN", (1, 2), (3, 2)), ("LINEBELOW", (1, 2), (3, 2), 0.6, INK)]))
    story.append(KeepTogether([Spacer(0, 8 * mm), sign, Spacer(0, 6 * mm), _p(note, SMALL)]))
    doc.build(story, canvasmaker=_NumberedCanvas)
    return out.getvalue()


def _signature_image(path: Optional[Path], max_w: float, max_h: float):
    """The kiosk signature (a transparent PNG) scaled to fit the signature line, or None when it can't be read."""
    from reportlab.lib.utils import ImageReader
    from reportlab.platypus import Image
    if not path or not Path(path).is_file():
        return None
    try:
        iw, ih = ImageReader(str(path)).getSize()
        scale = min(max_w / iw, max_h / ih)
        img = Image(str(path), width=iw * scale, height=ih * scale)
        img.hAlign = "LEFT"
        return img
    except Exception:
        return None


def _kr(x) -> str:
    from decimal import Decimal
    return f"{Decimal(str(x)):,.2f}".replace(",", " ").replace(".", ",") + " kr"

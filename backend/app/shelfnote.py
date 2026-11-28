"""The shelf note ("hyllelapp", 0.66.0, the user's request): an A4 sheet for the parts of a booked work order once they
have arrived, placed with the parts on the delivery shelf.

Top: "DELER KLAR FOR LEVERING", the work order, booked time, printed time; the car and the mechanic; the parts (part
number, name, quantity, shelf location, a box to tick). Bottom, on every page: the customer's name, the registration
number in a number-plate box and the work order number, big and bold, so the right shelf is found at a glance.
Always Norwegian, like the other documents.
"""
from __future__ import annotations

import io
from decimal import Decimal
from typing import Optional
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.platypus import BaseDocTemplate, Flowable, Frame, PageTemplate, Paragraph, Table, TableStyle

W, H = A4
SIDE = 16 * mm
INK = colors.HexColor("#1C1B19")
GREY = colors.HexColor("#6B6B6B")
RULE = colors.HexColor("#D9D9D9")
SHADE = colors.HexColor("#F1F1F1")
GOOD = colors.HexColor("#1E7B34")
UNIT_NO = {"pcs": "stk", "set": "sett", "l": "l", "m": "m", "kg": "kg"}
TOP = 38 * mm            # the parts table starts here (from the top)
BOTTOM_BLOCK = 84 * mm   # the customer / reg. no. / work order block (from the bottom)


def _qty(x) -> str:
    d = Decimal(str(x or 0))
    s = f"{d:,.0f}" if d == d.to_integral() else f"{d:,.2f}".rstrip("0").rstrip(".")
    return s.replace(",", " ").replace(".", ",")


def plate(reg: Optional[str]) -> str:
    """AB12345 → "AB 12345" (standard plates); anything else as it is."""
    r = (reg or "").upper()
    if len(r) >= 6 and r[:2].isalpha() and r[2:].isdigit():
        return f"{r[:2]} {r[2:]}"
    return r


class _Tick(Flowable):
    """An empty box to tick when the part is on the shelf."""

    def wrap(self, aw, ah):
        return 7 * mm, 7 * mm

    def draw(self):
        self.canv.setStrokeColor(INK)
        self.canv.setLineWidth(1.1)
        self.canv.roundRect(0, 0, 6.5 * mm, 6.5 * mm, 1 * mm, stroke=1, fill=0)


def _fit(text: str, font: str, size: float, width: float) -> float:
    """The font size (at most `size`) that makes `text` fit in `width`."""
    w = stringWidth(text, font, size)
    return size if w <= width else max(18.0, size * width / w)


def build(d: dict) -> bytes:
    """`d`: number, planned (datetime, Oslo) or None, printed (datetime), car (make model), registration_number,
    mechanic, customer_name, lines [{part_number, name, quantity, unit, location}]."""

    def page(cv, _doc):
        cv.saveState()
        # Header.
        cv.setFillColor(INK)
        cv.setFont("Helvetica-Bold", 14)
        cv.drawString(SIDE, H - 20 * mm, "DELER KLAR FOR LEVERING")
        cv.setFont("Helvetica", 8.5)
        cv.setFillColor(GREY)
        first = f"Arbeidsordre {d['number']}"
        if d.get("planned"):
            first += f" · Bestilt time {d['planned']:%d.%m.%Y %H:%M}"
        cv.drawRightString(W - SIDE, H - 17 * mm, first)
        cv.drawRightString(W - SIDE, H - 21 * mm, f"Skrevet ut {d['printed']:%d.%m.%Y %H:%M}")
        cv.setStrokeColor(INK)
        cv.setLineWidth(1.2)
        cv.line(SIDE, H - 24.5 * mm, W - SIDE, H - 24.5 * mm)
        # Status line: "Alle deler er ankommet · car · Mekaniker: name".
        x, y = SIDE, H - 31 * mm
        for text, font, color in (("Alle deler er ", "Helvetica", INK), ("ankommet", "Helvetica-Bold", GOOD),
                                  *([(f" · {d['car']}", "Helvetica", INK)] if d.get("car") else []),
                                  *([(f" · Mekaniker: {d['mechanic']}", "Helvetica", INK)] if d.get("mechanic") else [])):
            cv.setFont(font, 10)
            cv.setFillColor(color)
            cv.drawString(x, y, text)
            x += stringWidth(text, font, 10)
        # Bottom block: customer, reg. no., work order no.
        cv.setStrokeColor(INK)
        cv.setLineWidth(2)
        cv.line(SIDE, BOTTOM_BLOCK - 6 * mm, W - SIDE, BOTTOM_BLOCK - 6 * mm)
        cv.setFont("Helvetica", 7.5)
        cv.setFillColor(GREY)
        cv.drawString(SIDE, BOTTOM_BLOCK - 13 * mm, "KUNDE")
        name = d.get("customer_name") or "–"
        size = _fit(name, "Helvetica-Bold", 30, W - 2 * SIDE)
        cv.setFont("Helvetica-Bold", size)
        cv.setFillColor(INK)
        cv.drawString(SIDE, BOTTOM_BLOCK - 25 * mm, name)
        reg = plate(d.get("registration_number")) or "–"
        wo = str(d["number"])
        avail = W - 2 * SIDE - 14 * mm          # room for both, with the box padding and a gap
        big = min(54.0, 54.0 * avail / (stringWidth(reg, "Helvetica-Bold", 54) + stringWidth(wo, "Helvetica-Bold", 54)))
        cv.setFont("Helvetica", 7.5)
        cv.setFillColor(GREY)
        cv.drawString(SIDE, 47 * mm, "REG.NR.")
        cv.drawRightString(W - SIDE, 47 * mm, "ARBEIDSORDRE")
        box_w = stringWidth(reg, "Helvetica-Bold", big) + 10 * mm
        cv.setStrokeColor(INK)
        cv.setLineWidth(2.2)
        cv.roundRect(SIDE, 18 * mm, box_w, 26 * mm, 3 * mm, stroke=1, fill=0)
        cv.setFillColor(INK)
        cv.setFont("Helvetica-Bold", big)
        cv.drawString(SIDE + 5 * mm, 18 * mm + (26 * mm - big * 0.72) / 2, reg)
        cv.drawRightString(W - SIDE, 18 * mm + (26 * mm - big * 0.72) / 2, wo)
        cv.restoreState()

    out = io.BytesIO()
    doc = BaseDocTemplate(out, pagesize=A4, leftMargin=SIDE, rightMargin=SIDE, topMargin=TOP, bottomMargin=BOTTOM_BLOCK,
                          title=f"Hyllelapp {d['number']}", subject="Hyllelapp")
    width = W - 2 * SIDE
    doc.addPageTemplates([PageTemplate("all", [Frame(SIDE, BOTTOM_BLOCK, width, H - TOP - BOTTOM_BLOCK, 0, 0, 0, 0)],
                                       onPage=page)])
    head = ParagraphStyle("h", fontName="Helvetica-Bold", fontSize=7.5, leading=9, textColor=GREY)
    head_r = ParagraphStyle("hr", parent=head, alignment=2)
    body = ParagraphStyle("b", fontName="Helvetica", fontSize=11, leading=13.5, textColor=INK)
    lines = d.get("lines") or []
    data = [[Paragraph(f"DELER PÅ ORDREN ({len(lines)})", head), "", "", "", ""],
            [Paragraph("DELENUMMER", head), Paragraph("BESKRIVELSE", head), Paragraph("ANTALL", head_r),
             Paragraph("LAGERPLASS", head), ""]]
    for ln in lines:
        unit = UNIT_NO.get(ln.get("unit") or "pcs", ln.get("unit") or "stk")
        data.append([ln.get("part_number") or "–", Paragraph(escape(ln.get("name") or ""), body),
                     f"{_qty(ln.get('quantity'))} {unit}", ln.get("location") or "", _Tick()])
    if not lines:
        data.append(["", Paragraph("Ingen deler på ordren.", body), "", "", ""])
    fixed = [44 * mm, 22 * mm, 28 * mm, 12 * mm]
    table = Table(data, colWidths=[fixed[0], width - sum(fixed), *fixed[1:]], repeatRows=2)
    table.setStyle(TableStyle([
        ("SPAN", (0, 0), (-1, 0)),
        ("BOTTOMPADDING", (0, 0), (-1, 0), 4),
        ("BACKGROUND", (0, 1), (-1, 1), SHADE),
        ("LINEBELOW", (0, 1), (-1, 1), 1, INK),
        ("FONT", (0, 2), (0, -1), "Courier-Bold", 13),
        ("FONT", (2, 2), (2, -1), "Helvetica", 11),
        ("FONT", (3, 2), (3, -1), "Helvetica", 9.5),
        ("TEXTCOLOR", (3, 2), (3, -1), GREY),
        ("ALIGN", (2, 1), (2, -1), "RIGHT"),
        ("VALIGN", (0, 2), (-1, -1), "MIDDLE"),
        ("LINEBELOW", (0, 2), (-1, -1), 0.5, RULE),
        ("TOPPADDING", (0, 1), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 1), (-1, -1), 5),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
    ]))
    doc.build([table])
    return out.getvalue()

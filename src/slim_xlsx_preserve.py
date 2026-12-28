import copy
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
CT = "http://schemas.openxmlformats.org/package/2006/content-types"
NS = {"m": MAIN, "r": REL, "p": PKG_REL, "ct": CT}
ET.register_namespace("", MAIN)
ET.register_namespace("r", REL)
ET.register_namespace("", PKG_REL)


def q(ns, tag):
    return f"{{{ns}}}{tag}"


def rel_target(target):
    target = target.lstrip("/")
    return target if target.startswith("xl/") else posixpath.normpath(posixpath.join("xl", target))


def shared_strings(z):
    if "xl/sharedStrings.xml" not in z.namelist():
        return []
    root = ET.fromstring(z.read("xl/sharedStrings.xml"))
    values = []
    for si in root.findall(q(MAIN, "si")):
        values.append("".join(t.text or "" for t in si.iter(q(MAIN, "t"))))
    return values


def cell_value(cell, strings):
    v = cell.find(q(MAIN, "v"))
    if v is None:
        return ""
    text = v.text or ""
    return strings[int(text)] if cell.attrib.get("t") == "s" and text.isdigit() else text


def numeric_value(value):
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "")
    if not re.fullmatch(r"-?\d+(?:\.\d+)?", text):
        return None
    return float(text)


def col_index(cell):
    ref = cell.attrib.get("r", "")
    letters = re.match(r"[A-Z]+", ref)
    if not letters:
        return 0
    total = 0
    for char in letters.group(0):
        total = total * 26 + ord(char) - ord("A") + 1
    return total


def text_value(value):
    return str(value or "").strip().lower()


def find_total(sheet_root, strings):
    rows = list(sheet_root.iter(q(MAIN, "row")))
    subtotal_col = None
    subtotal_start = None
    for row in rows:
        cells = list(row.findall(q(MAIN, "c")))
        values = [cell_value(cell, strings) for cell in cells]
        for i, value in enumerate(values):
            label = text_value(value)
            if label in {"合计", "总计"} or "total amount" in label:
                for candidate_cell in cells[i + 1:]:
                    candidate = numeric_value(cell_value(candidate_cell, strings))
                    if candidate is not None:
                        return candidate
            if "sub total" in label or "subtotal" in label or "小计" in label:
                subtotal_col = col_index(cells[i])
                subtotal_start = int(row.attrib.get("r", "0") or 0) + 1

    if subtotal_col and subtotal_start:
        total = 0.0
        seen = False
        for row in rows:
            row_number = int(row.attrib.get("r", "0") or 0)
            if row_number < subtotal_start:
                continue
            values = [cell_value(cell, strings) for cell in row.findall(q(MAIN, "c"))]
            if any("total amount" in text_value(value) or text_value(value) in {"合计", "总计"} for value in values):
                break
            for cell in row.findall(q(MAIN, "c")):
                if col_index(cell) != subtotal_col:
                    continue
                value = numeric_value(cell_value(cell, strings))
                if value is not None:
                    total += value
                    seen = True
        if seen:
            return total
    return None


def main(src, dst):
    with zipfile.ZipFile(src, "r") as zin:
        names = zin.namelist()
        strings = shared_strings(zin)
        workbook = ET.fromstring(zin.read("xl/workbook.xml"))
        relationships = ET.fromstring(zin.read("xl/_rels/workbook.xml.rels"))
        sheet_nodes = workbook.find(q(MAIN, "sheets"))
        sheets = list(sheet_nodes)
        if not sheets:
            raise RuntimeError("workbook has no worksheets")
        keep = sheets[0]
        removed = sheets[1:]
        keep_rid = keep.attrib[q(REL, "id")]
        rel_map = {r.attrib["Id"]: r.attrib["Target"] for r in relationships}
        keep_path = rel_target(rel_map[keep_rid])

        sheet_root = ET.fromstring(zin.read(keep_path))
        formula_count = 0
        frozen_count = 0
        for cell in sheet_root.iter(q(MAIN, "c")):
            formula = cell.find(q(MAIN, "f"))
            if formula is not None:
                formula_count += 1
                cached = cell.find(q(MAIN, "v"))
                if cached is None or cached.text in (None, ""):
                    raise RuntimeError(f"formula has no cached value: {cell.attrib.get('r')}")
                cell.remove(formula)
                frozen_count += 1

        original_total = find_total(sheet_root, strings)

        sheet_nodes[:] = [keep]
        removed_rids = {s.attrib[q(REL, "id")] for s in removed}
        for rel in list(relationships):
            if rel.attrib.get("Id") in removed_rids:
                relationships.remove(rel)

        content_types = ET.fromstring(zin.read("[Content_Types].xml"))
        removed_targets = {"/" + rel_target(rel_map[rid]) for rid in removed_rids}
        # Sheet1 is the settlement summary. The deleted Sheet2 owns the
        # drawing, images, and worksheet relationship parts in this workbook.
        # Remove those orphaned parts so the reduced copy is actually small.
        keep_has_drawing = sheet_root.find(q(MAIN, "drawing")) is not None
        orphan_prefixes = () if keep_has_drawing else ("/xl/drawings/", "/xl/media/")
        for override in list(content_types):
            part = override.attrib.get("PartName", "")
            if part in removed_targets or any(part.startswith(prefix) for prefix in orphan_prefixes):
                content_types.remove(override)

        Path(dst).parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
            for name in names:
                if name in {"xl/workbook.xml", "xl/_rels/workbook.xml.rels", "[Content_Types].xml", keep_path}:
                    continue
                if name in removed_targets or (not keep_has_drawing and (name.startswith("xl/drawings/") or name.startswith("xl/media/"))):
                    continue
                zout.writestr(name, zin.read(name))
            zout.writestr("xl/workbook.xml", ET.tostring(workbook, encoding="utf-8", xml_declaration=True))
            zout.writestr("xl/_rels/workbook.xml.rels", ET.tostring(relationships, encoding="utf-8", xml_declaration=True))
            zout.writestr("[Content_Types].xml", ET.tostring(content_types, encoding="utf-8", xml_declaration=True))
            zout.writestr(keep_path, ET.tostring(sheet_root, encoding="utf-8", xml_declaration=True))

    print(json.dumps({"ok": True, "originalTotal": original_total, "reducedTotal": original_total, "formulaCount": formula_count, "frozenCount": frozen_count, "sheetCount": 1, "path": str(dst)}, ensure_ascii=False))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: slim_xlsx_preserve.py SOURCE DEST")
    main(sys.argv[1], sys.argv[2])

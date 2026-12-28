import json
import sys
from pathlib import Path

from openpyxl import load_workbook


def find_supplier(path):
    wb = load_workbook(path, data_only=True, read_only=True)
    preferred = ["Sheet1", "验收及结算页", "验收页"]
    sheets = sorted(wb.sheetnames, key=lambda s: preferred.index(s) if s in preferred else 99)
    for sheet_name in sheets:
        ws = wb[sheet_name]
        rows = list(ws.iter_rows(max_row=80, max_col=20, values_only=True))
        for r, row in enumerate(rows):
            for c, value in enumerate(row):
                text = str(value or "").strip()
                if "YOUDAO (HONG KONG) LIMITED" in text.upper():
                    return "有道（香港）有限公司"
                if value and "供应商名称" in str(value):
                    for offset in range(1, 5):
                        if c + offset < len(row) and row[c + offset]:
                            return str(row[c + offset]).strip()
                    if r + 1 < len(rows) and rows[r + 1][c]:
                        return str(rows[r + 1][c]).strip()
    return ""


def find_currency(path):
    wb = load_workbook(path, data_only=True, read_only=True)
    preferred = ["Sheet1", "验收及结算页", "验收页"]
    sheets = sorted(wb.sheetnames, key=lambda s: preferred.index(s) if s in preferred else 99)
    for sheet_name in sheets:
        ws = wb[sheet_name]
        for row in ws.iter_rows(max_row=100, max_col=30, values_only=True):
            for c, value in enumerate(row):
                text = str(value or "").upper()
                for currency in ("USD", "JPY", "EUR", "HKD", "CNY", "RMB"):
                    if currency in text:
                        return currency
                if value is None or "币种" not in str(value):
                    continue
                for offset in range(1, 5):
                    if c + offset < len(row) and row[c + offset] not in (None, ""):
                        return str(row[c + offset]).strip()
    return ""


def keep_first_sheet(path):
    src = Path(path)
    wb = load_workbook(src, data_only=False, read_only=False, keep_vba=src.suffix.lower() == ".xlsm")
    keep = wb.sheetnames[0]
    for sheet_name in list(wb.sheetnames):
        if sheet_name != keep:
            del wb[sheet_name]
    tmp = src.with_suffix(src.suffix + ".tmp.xlsx")
    wb.save(tmp)
    tmp.replace(src)


def main():
    mode = sys.argv[1]
    target = sys.argv[2]
    if mode == "supplier":
        print(json.dumps({"supplier": find_supplier(target)}, ensure_ascii=False))
    elif mode == "currency":
        print(json.dumps({"currency": find_currency(target)}, ensure_ascii=False))
    elif mode == "keep-first-sheet":
        keep_first_sheet(target)
        print(json.dumps({"ok": True}, ensure_ascii=False))
    else:
        raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()

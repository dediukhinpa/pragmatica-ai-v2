"""Сборка файла docs/templates/supplier-template.xlsx из описания листов (JSON на stdin).

Описание листов выдаёт код приложения (`buildSupplierTemplateRows`), поэтому файл всегда
совпадает с колонками, которые разбирает загрузка. Колонки листа «Поставщики» идут по разделам
10.1-10.9 ТЗ заказчика; лист «Как заполнить» называет раздел у каждой колонки. Логотип,
презентации и портфолио - колонки со ссылкой на файл в базе знаний, не вложения.
Правила ячеек (`supplierTemplateCellRules`) задают выпадающие списки (упаковка, стоимость
упаковки), числовые форматы с проверкой диапазона (скидка в процентах, оборот в рублях) и
текстовый формат кода ОКВЭД.
Нужен openpyxl. Запуск из корня репозитория:

    bun -e "import { buildSupplierTemplateRows, supplierTemplateCellRules } \
      from './src/agents/suppliers/supplier-template'; console.log(JSON.stringify({ \
      sheets: buildSupplierTemplateRows(), rules: supplierTemplateCellRules() }))" \
      | python3 docs/templates/build_supplier_template.py docs/templates/supplier-template.xlsx
"""

import json
import sys
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

COLUMN_MIN_WIDTH = 14
COLUMN_MAX_WIDTH = 60
DATA_SHEET = "Поставщики"
# Сколько строк листа данных получают формат и проверку значений.
RULE_ROWS = 2000


def apply_rules(worksheet, rules: list[dict]) -> None:
    """Выпадающие списки и числовые форматы колонок листа данных (по тексту заголовка)."""
    headers = {cell.value: cell.column for cell in worksheet[1]}
    for rule in rules:
        column = headers.get(rule["header"])
        if column is None:
            continue
        letter = get_column_letter(column)
        span = f"{letter}2:{letter}{RULE_ROWS}"
        if rule["kind"] == "text":
            # Текстовый формат: Excel не превратит «47.10» в число 47,1.
            for row in range(2, RULE_ROWS + 1):
                worksheet.cell(row=row, column=column).number_format = "@"
            continue
        if rule["kind"] == "list":
            validation = DataValidation(
                type="list",
                formula1='"' + ",".join(rule["values"]) + '"',
                allow_blank=True,
                showErrorMessage=True,
                errorTitle="Недопустимое значение",
                error="Выберите значение из списка: " + ", ".join(rule["values"]) + ".",
            )
        else:
            validation = DataValidation(
                type="decimal",
                operator="between",
                formula1=str(rule["min"]),
                formula2=str(rule["max"]),
                allow_blank=True,
                showErrorMessage=True,
                errorStyle="warning",
                errorTitle="Ожидается число",
                error=f"Число от {rule['min']} до {rule['max']} (текст вроде «150 млн» тоже "
                "разберётся при загрузке).",
            )
            for row in range(2, RULE_ROWS + 1):
                worksheet.cell(row=row, column=column).number_format = rule["format"]
            example = worksheet.cell(row=2, column=column)
            try:
                example.value = float(str(example.value).replace(",", "."))
            except ValueError:
                pass
        validation.add(span)
        worksheet.add_data_validation(validation)


def build(sheets: list[dict], target: Path, rules: list[dict] | None = None) -> None:
    """Записать книгу: заголовки жирным, ширина колонок по содержимому, правила ячеек."""
    book = Workbook()
    book.remove(book.active)
    for sheet in sheets:
        worksheet = book.create_sheet(title=sheet["name"])
        worksheet.append(sheet["columns"])
        for row in sheet["rows"]:
            worksheet.append(row)
        for cell in worksheet[1]:
            cell.font = Font(bold=True)
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        for index, column in enumerate(worksheet.columns, start=1):
            longest = max(len(str(cell.value or "")) for cell in column)
            width = min(max(longest + 2, COLUMN_MIN_WIDTH), COLUMN_MAX_WIDTH)
            worksheet.column_dimensions[worksheet.cell(row=1, column=index).column_letter].width = (
                width
            )
        # На листе данных колонок много: название поставщика остаётся на виду при прокрутке.
        worksheet.freeze_panes = "B2" if sheet["name"] == DATA_SHEET else "A2"
        if sheet["name"] == DATA_SHEET and rules:
            apply_rules(worksheet, rules)
    book.save(target)


def main() -> None:
    """Прочитать листы из stdin и записать файл по пути из аргумента."""
    if len(sys.argv) != 2:
        raise SystemExit("Укажите путь к итоговому xlsx.")
    payload = json.load(sys.stdin)
    if isinstance(payload, list):  # прежний вид входа: только листы
        build(payload, Path(sys.argv[1]))
    else:
        build(payload["sheets"], Path(sys.argv[1]), payload.get("rules"))


if __name__ == "__main__":
    main()

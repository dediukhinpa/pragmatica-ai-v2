"""Поля присланной формы Word: поиск по структуре и заполнение копии (синтетика)."""

from __future__ import annotations

import io
from typing import Any

import docx
import pytest
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

from documents.limits import DocumentLimits
from pragmatika_documents import form_docx
from pragmatika_documents.docx_amend import AmendError
from pragmatika_documents.form_docx import fill_docx, scan_docx
from pragmatika_documents.form_model import FieldValue, FillResult, FormScan
from spec_fixtures import all_text, content_control, table_rows, texts, to_bytes, with_part

LIMITS = DocumentLimits()


def _form() -> bytes:
    document = docx.Document()
    document.add_paragraph("АНКЕТА ПОСТАВЩИКА")
    document.add_paragraph("Наименование: ____________")
    split = document.add_paragraph("Договор ")
    for piece in ("{{contract", "_num", "ber}}"):
        split.add_run(piece).bold = True
    document.add_paragraph("Адрес склада [ЗАПОЛНИТЬ: адрес склада], въезд свободный")
    document.add_paragraph("______________")
    document.add_paragraph("(телефон диспетчера)")
    document.add_paragraph("Дата отгрузки «___» ________ 20__ г.")
    table = document.add_table(rows=3, cols=2)
    for row, (label, value) in enumerate((("Город", ""), ("Страна", "Россия"), ("", ""))):
        table.cell(row, 0).text = label
        table.cell(row, 1).text = value
    document.add_paragraph("Генеральный директор ____________ / ____________ /")
    return to_bytes(document)


def _fill(data: bytes, *values: FieldValue) -> FillResult:
    return fill_docx(data, values, LIMITS)


def _value(scan: FormScan, label: str, value: str, replace: str | None = None) -> FieldValue:
    found = next(item for item in [*scan.fields, *scan.occupied] if item.label == label)
    return FieldValue(found.id, found.label, value, replace)


def _single(element: Any) -> bytes:
    document = docx.Document()
    document.add_paragraph("Выбор: ")._p.append(element)
    return to_bytes(document)


def test_fields_are_found_by_structure() -> None:
    scan = scan_docx(_form(), LIMITS)
    assert [(item.label, item.kind) for item in scan.fields] == [
        ("Наименование", "blank"),
        ("contract number", "placeholder"),
        ("адрес склада", "placeholder"),
        ("телефон диспетчера", "blank"),
        ("Дата отгрузки", "date"),
        ("Город", "cell"),
    ]
    assert [(item.label, item.current) for item in scan.occupied] == [("Страна", "Россия")]
    # Обе черты строки подписи остаются для человека.
    assert scan.unsupported["signature"] == 2


def test_values_are_written_and_the_rest_is_untouched() -> None:
    source = _form()
    untouched = bytes(source)
    scan = scan_docx(source, LIMITS)
    result = _fill(
        source,
        _value(scan, "Наименование", "ООО «Вымысел»"),
        _value(scan, "contract number", "К-7"),
        _value(scan, "Город", "Вымышленск"),
        _value(scan, "Дата отгрузки", "05.12.2026"),
    )
    assert result.content is not None
    text = all_text(result.content)
    assert "Наименование: ООО «Вымысел»" in text
    assert "Договор К-7" in text
    assert "Дата отгрузки 05.12.2026" in text
    assert table_rows(result.content)[0] == ["Город", "Вымышленск"]
    changed = {"Наименование: ", "Договор ", "Дата отгрузки "}
    for before, after in zip(texts(source), texts(result.content), strict=True):
        if before and not any(before.startswith(prefix) for prefix in changed):
            assert before == after
    assert [item["label"] for item in result.report.remaining] == [
        "адрес склада", "телефон диспетчера",
    ]
    assert source == untouched


def test_split_run_keeps_its_format() -> None:
    source = _form()
    result = _fill(source, _value(scan_docx(source, LIMITS), "contract number", "К-7"))
    assert result.content is not None
    document = docx.Document(io.BytesIO(result.content))
    run = next(run for p in document.paragraphs for run in p.runs if run.text == "К-7")
    assert run.bold is True


def test_several_blanks_in_one_paragraph() -> None:
    document = docx.Document()
    document.add_paragraph("Фамилия ______ Имя ______ Город ______")
    source = to_bytes(document)
    scan = scan_docx(source, LIMITS)
    assert [item.label for item in scan.fields] == ["Фамилия", "Имя", "Город"]
    result = _fill(source, _value(scan, "Город", "Вымышленск"), _value(scan, "Имя", "Тест"))
    assert result.content is not None
    assert "Фамилия ______ Имя Тест Город Вымышленск" in all_text(result.content)


def test_occupied_cell_changes_only_on_exact_replace() -> None:
    source = _form()
    scan = scan_docx(source, LIMITS)
    for replace in (None, "Росси", "Беларусь"):
        result = _fill(source, _value(scan, "Страна", "Казахстан", replace))
        assert result.content is None
        assert result.report.skipped[0]["reason"] == "not_empty"
    result = _fill(source, _value(scan, "Страна", "Казахстан", "Россия"))
    assert result.content is not None
    assert table_rows(result.content)[1] == ["Страна", "Казахстан"]


def test_unknown_id_wrong_label_and_bad_values_are_not_written() -> None:
    source = _form()
    scan = scan_docx(source, LIMITS)
    good = _value(scan, "Город", "Вымышленск")
    result = _fill(
        source,
        FieldValue("f999", "Город", "x"),
        FieldValue(good.id, "Другая подпись", "x"),
        FieldValue(scan.fields[0].id, scan.fields[0].label, "  "),
        FieldValue(scan.fields[1].id, scan.fields[1].label, "а‮б"),
        FieldValue(scan.fields[2].id, scan.fields[2].label, "я" * 1001),
        good,
        good,
    )
    assert [item["reason"] for item in result.report.skipped] == [
        "unknown_field", "label_mismatch", "empty_value", "bad_value", "too_long", "duplicate",
    ]
    assert [item["label"] for item in result.report.filled] == ["Город"]


def test_grid_with_merged_total_row() -> None:
    document = docx.Document()
    table = document.add_table(rows=3, cols=3)
    for column, title in enumerate(("Товар", "Количество", "Цена")):
        table.cell(0, column).text = title
    table.cell(1, 0).text = "Кружка"
    table.cell(2, 0).merge(table.cell(2, 1)).text = "Итого"
    source = to_bytes(document)
    scan = scan_docx(source, LIMITS)
    assert [item.label for item in scan.fields] == [
        "Количество: Кружка", "Цена: Кружка", "Цена: Итого",
    ]
    result = _fill(source, _value(scan, "Количество: Кружка", "15"))
    assert result.content is not None
    assert table_rows(result.content) == [
        ["Товар", "Количество", "Цена"], ["Кружка", "15", ""], ["Итого", ""],
    ]


def test_empty_cell_takes_the_format_of_its_paragraph_mark() -> None:
    document = docx.Document()
    table = document.add_table(rows=1, cols=2)
    table.cell(0, 0).text = "Город"
    properties = table.cell(0, 1).paragraphs[0]._p.get_or_add_pPr()
    mark = OxmlElement("w:rPr")
    mark.append(OxmlElement("w:b"))
    properties.append(mark)
    source = to_bytes(document)
    result = _fill(source, _value(scan_docx(source, LIMITS), "Город", "Вымышленск"))
    assert result.content is not None
    cell = docx.Document(io.BytesIO(result.content)).tables[0].cell(0, 1)
    assert cell.paragraphs[0].runs[0].bold is True


def test_content_control_loses_hint_and_data_binding() -> None:
    source = _single(
        content_control(alias="Менеджер", text="Введите имя", placeholder=True, bound=True)
    )
    scan = scan_docx(source, LIMITS)
    assert [(item.label, item.kind) for item in scan.fields] == [("Менеджер", "control")]
    result = _fill(source, _value(scan, "Менеджер", "Тестов Т.Т."))
    assert result.content is not None
    body = docx.Document(io.BytesIO(result.content)).element.body
    assert "Выбор: Тестов Т.Т." in all_text(result.content)
    # Привязка к данным вернула бы прежнее значение при открытии файла.
    for tag in ("w:showingPlcHdr", "w:dataBinding"):
        assert next(body.iter(qn(tag)), None) is None


def test_list_control_accepts_only_its_values() -> None:
    source = _single(
        content_control(alias="Доставка", text="", placeholder=True, items=("Самовывоз", "Курьер"))
    )
    scan = scan_docx(source, LIMITS)
    assert scan.fields[0].options == ("Самовывоз", "Курьер")
    refused = _fill(source, _value(scan, "Доставка", "Дирижабль"))
    assert refused.content is None and refused.report.skipped[0]["reason"] == "not_in_list"
    result = _fill(source, _value(scan, "Доставка", "курьер"))
    assert result.content is not None and "Курьер" in all_text(result.content)


def test_filled_control_is_occupied() -> None:
    source = _single(content_control(alias="Менеджер", text="Прежний", placeholder=False))
    scan = scan_docx(source, LIMITS)
    assert scan.fields == [] and scan.occupied[0].current == "Прежний"
    assert _fill(source, _value(scan, "Менеджер", "Новый")).content is None


def test_field_without_label_is_counted_not_filled() -> None:
    document = docx.Document()
    document.add_paragraph("________")
    scan = scan_docx(to_bytes(document), LIMITS)
    assert scan.fields == [] and scan.unsupported == {"unlabelled": 1}


def test_unsafe_files_are_refused() -> None:
    with pytest.raises(AmendError) as macros:
        scan_docx(with_part(_form(), "word/vbaProject.bin", b"x"), LIMITS)
    assert macros.value.code == "macros_not_allowed"
    document = docx.Document(io.BytesIO(_form()))
    header = document.sections[0].header.paragraphs[0]._p
    deleted = OxmlElement("w:del")
    deleted.set(qn("w:id"), "1")
    header.append(deleted)
    with pytest.raises(AmendError) as tracked:
        scan_docx(to_bytes(document), LIMITS)
    assert tracked.value.code == "tracked_changes"


def test_change_outside_the_fields_stops_the_file(monkeypatch: pytest.MonkeyPatch) -> None:
    original = form_docx._apply

    def spoiled(targets: Any, accepted: Any) -> Any:
        expected = original(targets, accepted)
        paragraph = next(
            target.paragraph for target in targets.values() if hasattr(target, "paragraph")
        )
        form_docx._set(next(paragraph.iter(qn("w:t"))), "Подмена")
        return expected

    monkeypatch.setattr(form_docx, "_apply", spoiled)
    source = _form()
    with pytest.raises(AmendError) as caught:
        _fill(source, _value(scan_docx(source, LIMITS), "Город", "Вымышленск"))
    assert caught.value.code == "verification_failed"

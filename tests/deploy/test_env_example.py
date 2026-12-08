"""Образец deploy/.env.example: полнота, формат и значения ПДн по решениям владельца."""

from __future__ import annotations

import re
import unittest

import baseline_data as base
import compose_loader as loader

# Активная строка образца: `KEY=значение` (значение может быть пустым).
ACTIVE_RE = re.compile(r"^([A-Z_][A-Z0-9_]*)=(.*)$")
# Имена секретов: значение в образце должно быть пустым.
SECRET_NAME_RE = re.compile(r"_(TOKEN|API_KEY|PASSWORD|SECRET|PRIVATE_KEY)$")
# Решения владельца по ПДн: имя -> значение в образце.
PII_DECISIONS = {
    "PSEUDONYMIZER_STORE": "sqlite",
    "PSEUDONYMIZER_KEY_SCHEME": "v2",
    "PSEUDONYMIZER_ENABLE_INFLECT_SIGNATORY": "on",
    "PSEUDONYMIZER_ENABLE_DELETE_THREADS": "off",
    "PSEUDONYMIZER_ENABLE_EXPOSE_BOOT_ID": "off",
    "PSEUDONYMIZER_ENABLE_CASE_LABELS": "off",
    "PSEUDONYMIZER_MAX_INFLIGHT": "2",
    "PSEUDONYMIZER_ADDRESS_MASK": "on",
    "PSEUDONYMIZER_MASK_LEGAL_ENTITY": "false",
    "PSEUDONYMIZER_RETENTION_DAYS": "90",
    "IMAGE_TEXT_MODE": "tokens",
    "IMAGE_TEXT_OCR_IN_DOCUMENTS": "true",
    "IMAGE_TEXT_GATE": "enforce",
    "WEB_PAGE_PII_STRIP": "enforce",
}
# Новые переменные платформы 1.1.3: объявлены в образце только закомментированными
# (умолчания платформы, ничего не включено).
PLATFORM_1_1_3_COMMENTED = (
    "IMAGE_SEND_PHOTO",
    "MEDIA_MASKER_HIDE_UNREADABLE",
    "MEDIA_MASKER_PAINT_LOW_CONF",
    "MASK_URL",
    "MASK_TOKEN",
)
# Канал MAX (платформа 1.3.0+): Прагматике не нужен, в образце только закомментирован. Значения -
# умолчания compose.base.yml (пустой токен = канала нет).
MAX_CHANNEL_COMMENTED = {
    "MAX_BOT_TOKEN": "",
    "MAX_BOT_KEY": "max",
    "MAX_ALLOWED_USER_IDS": "",
    "MAX_API_BASE_URL": "",
    "MAX_POLL_INTERVAL_MS": "5000",
}
# Новые переменные платформы 1.3.3 (таблицы до 500 МиБ, п.12 от 08.12): в образце только
# закомментированы, и в описании каждой сказано, что она действует только с этим выпуском.
PLATFORM_1_3_3_COMMENTED = (
    "DOCUMENTS_MAX_TABLE_UPLOAD_BYTES",
    "BITRIX24_MAX_TABLE_FILE_BYTES",
    "B24_ATTACHMENT_MAX_TABLE_BYTES",
    "INTAKE_MAX_TOTAL_BYTES",
    "INTAKE_LARGE_FILE_RETENTION_DAYS",
    "LARGE_FILE_BYTES",
    "LARGE_FILE_MAX_CONCURRENT",
    "BITRIX24_LARGE_UPLOAD_MODE",
    "BITRIX24_LARGE_UPLOAD_FOLDER_ID",
)
ONLY_WITH_1_3_3 = "только с платформой 1.3.3"
# Устаревшие после 1.1.3 формулировки: mask больше не профиль и в боевой набор входит.
STALE_MASK_PHRASES = (
    "профиль compose mask",
    "COMPOSE_PROFILES=mask",
    "в боевой набор не входит",
    "(профиль mask)",
)
# Переменные образов подставляет images.lock, в образце они не объявляются.
IMAGE_VAR_PREFIX = "BAI_IMAGE_"
# Переменные, которые compose сам подставляет из окружения оболочки или обёртки.
SHELL_VARS = frozenset({"HOME", "PWD", "USER", "COMPOSE_PROJECT_NAME"})


def description_above(lines: list[str], name: str) -> str:
    """Описание закомментированной переменной: подряд идущие строки `# ...` над `#NAME=`."""
    index = next(number for number, line in enumerate(lines) if line.startswith(f"#{name}="))
    comment: list[str] = []
    for line in reversed(lines[:index]):
        if not line.startswith("# "):
            break
        comment.insert(0, line[2:])
    return " ".join(comment)


def active_values() -> dict[str, str]:
    """Активные (не закомментированные) пары образца."""
    values: dict[str, str] = {}
    for line in loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8").splitlines():
        match = ACTIVE_RE.match(line)
        if match:
            values[match.group(1)] = match.group(2)
    return values


class EnvExampleTest(unittest.TestCase):
    """Проверки образца окружения."""

    def test_all_prod_names_present(self) -> None:
        """Каждое из 163 имён боевого .env есть в образце или в compose."""
        known = loader.declared_in_example() | loader.referenced_vars()
        missing = sorted(set(base.PROD_ENV_NAMES) - known)
        self.assertEqual([], missing)

    def test_compose_vars_declared(self) -> None:
        """Все переменные compose объявлены в образце (кроме образов и оболочки)."""
        declared = loader.declared_in_example()
        missing = sorted(
            name
            for name in loader.referenced_vars()
            if name not in declared
            and not name.startswith(IMAGE_VAR_PREFIX)
            and name not in SHELL_VARS
        )
        self.assertEqual([], missing)

    def test_required_vars_declared(self) -> None:
        """Обязательные переменные (`:?`) объявлены в образце."""
        required = {n for n in loader.required_vars() if not n.startswith(IMAGE_VAR_PREFIX)}
        missing = sorted(required - loader.declared_in_example())
        self.assertEqual([], missing)

    def test_value_format(self) -> None:
        """Значения без кавычек и без хвостовых комментариев (формат docker compose)."""
        bad: list[str] = []
        for name, value in active_values().items():
            if name == "BITRIX24_BOTS":
                continue  # JSON допускает кавычки внутри значения
            if value[:1] in {'"', "'"} or " #" in value:
                bad.append(name)
        self.assertEqual([], bad)

    def test_no_duplicate_active_keys(self) -> None:
        """Ключ не повторяется среди активных строк."""
        keys = [
            m.group(1)
            for line in loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8").splitlines()
            if (m := ACTIVE_RE.match(line))
        ]
        duplicates = sorted({key for key in keys if keys.count(key) > 1})
        self.assertEqual([], duplicates)

    def test_secret_names_empty(self) -> None:
        """У секретных имён нет значений."""
        filled = [n for n, v in active_values().items() if SECRET_NAME_RE.search(n) and v]
        self.assertEqual([], filled)

    def test_pii_decisions(self) -> None:
        """Значения ПДн соответствуют решениям владельца."""
        values = active_values()
        for name, expected in PII_DECISIONS.items():
            with self.subTest(name=name):
                self.assertEqual(expected, values.get(name))

    def test_allowed_words_empty(self) -> None:
        """Слова-исключения ПДн в репозиторий не кладутся."""
        self.assertEqual("", active_values().get("PII_ALLOWED_WORDS"))

    def test_line_length(self) -> None:
        """Строки образца не длиннее 100 символов.

        Исключения: JSON-значения ботов и перечень шаблонов договоров - его построчно сверяет
        тест агентов с реестром имён файлов (`tests/agents/documents-contract-templates`).
        """
        long_lines = [
            number
            for number, line in enumerate(
                loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8").splitlines(), start=1
            )
            if len(line) > 100
            and "BITRIX24_BOTS" not in line
            and not line.startswith("#DOCUMENT_TEMPLATE_ALLOWLIST=")
        ]
        self.assertEqual([], long_lines)

    def test_platform_1_1_3_vars_commented(self) -> None:
        """Новые переменные 1.1.3 объявлены, но закомментированы: образец ничего не включает."""
        text = loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        active = active_values()
        for name in PLATFORM_1_1_3_COMMENTED:
            with self.subTest(name=name):
                self.assertRegex(text, rf"(?m)^#{name}=")
                self.assertNotIn(name, active)

    def test_platform_1_3_3_vars_commented(self) -> None:
        """Переменные 1.3.3 закомментированы, в описании - «только с платформой 1.3.3»."""
        lines = loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8").splitlines()
        active = active_values()
        for name in PLATFORM_1_3_3_COMMENTED:
            with self.subTest(name=name):
                self.assertNotIn(name, active)
                self.assertIn(ONLY_WITH_1_3_3, description_above(lines, name))

    def test_max_channel_off(self) -> None:
        """Канал MAX выключен: ни одной активной MAX_*, закомментированы с умолчаниями compose."""
        text = loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        self.assertEqual([], sorted(n for n in active_values() if n.startswith("MAX_")))
        for name, value in MAX_CHANNEL_COMMENTED.items():
            with self.subTest(name=name):
                self.assertRegex(text, rf"(?m)^#{name}={re.escape(value)}$")

    def test_platform_1_1_3_defaults(self) -> None:
        """Закомментированные значения равны умолчаниям платформы 1.1.3."""
        text = loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        defaults = {
            "IMAGE_SEND_PHOTO": "true",
            "MEDIA_MASKER_HIDE_UNREADABLE": "false",
            "MEDIA_MASKER_PAINT_LOW_CONF": "false",
        }
        for name, expected in defaults.items():
            with self.subTest(name=name):
                self.assertIn(f"\n#{name}={expected}\n", text)

    def test_no_stale_mask_profile_text(self) -> None:
        """В образце нет устаревших фраз про профиль mask и «не входит в боевой набор»."""
        text = loader.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        found = [phrase for phrase in STALE_MASK_PHRASES if phrase in text]
        self.assertEqual([], found)

    def test_compose_project_mask_comment_not_stale(self) -> None:
        """Комментарий mask в compose проекта не называет сервис выключенным профилем."""
        text = loader.PROJECT_COMPOSE_FILE.read_text(encoding="utf-8")
        self.assertNotIn("профиль mask, на бою выключен", text)


if __name__ == "__main__":
    unittest.main()

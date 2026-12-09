/*
 * Подделка сервиса псевдонимизации для тестов и счёта на синтетике (patch-145). Не детектор ПДн:
 * она повторяет правила labops_pii 1.3.3, которые задевают товарные слова (раздел «Правила» в
 * отчёте patch-145), и маскирует контакты, чтобы тесты видели и порчу, и нужные замены:
 * - R1 (NER PER, Natasha): слово с заглавной в начале фразы - в начале текста, после перевода
 *   строки, конца предложения, двоеточия или кавычки строки JSON - принимается за ФИО
 *   (замер 144: «Ложка чайная…» -> «[PERSON_1] чайная…»);
 * - R2 (название в «ёлочках»): слова с заглавной внутри «…» - ФИО;
 * - R3 (леммы треда, `_detect_known_names`): слово, уже заменённое в треде, заменяется везде, где
 *   оно с заглавной, - и в следующих текстах того же треда;
 * - R4 (ФИО по отчеству, `patronymic.py`): «Фамилия Имя Отчество» и «Фамилия Имя» перед
 *   отчеством - одним токеном;
 * - R5 (контакты): почта и телефон - `EMAIL`, `PHONE`.
 * Токены как у сервиса: `[ВИД_N]`, номер по треду и виду, тот же оригинал - тот же токен.
 */

/** Слово с заглавной (кириллица), с дефисом. */
const CAPITAL_WORD = /[А-ЯЁ][а-яё]+(?:-[А-ЯЁа-яё][а-яё]+)*/g;
/** Перед началом фразы: начало, перевод строки, конец предложения, двоеточие, кавычка. */
const PHRASE_START = /(?:^|[\n.!?:;]\s*|["«(]\s*)$/;
/** Название в ёлочках. */
const QUOTED = /«([^«»]{1,80})»/g;
/** ФИО с отчеством: два-три слова с заглавной, последнее - отчество. */
const FULL_NAME =
  /[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+(?:вич|вна|ична|ичу|вичу|вне)(?![а-яё])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g;
/** Короче - не берём (предлоги и сокращения с заглавной). */
const MIN_WORD = 3;

/** Находка подделки. */
interface Finding {
  start: number;
  end: number;
  type: string;
}

/** Таблица замен треда: оригинал -> токен, счётчики по видам, леммы ФИО. */
interface ThreadTable {
  tokens: Map<string, string>;
  counts: Map<string, number>;
  lemmas: Set<string>;
}

/** Лемма подделки: нижний регистр без окончания (падежи «Ложка/Ложки» - одна лемма). */
function lemmaOf(word: string): string {
  const low = word.toLowerCase().replaceAll('ё', 'е');
  return low.length > MIN_WORD + 1 ? low.slice(0, -1) : low;
}

/** Подделка сервиса: `/pseudonymize_batch` в памяти, по одному тексту по порядку. */
export class FakePseudonymizerService {
  private readonly threads = new Map<string, ThreadTable>();
  /** Пачки, как они пришли (размер), и сколько вызовов шло одновременно (максимум). */
  readonly batches: number[] = [];
  maxInFlight = 0;
  private inFlight = 0;

  /** Треды, у которых есть таблица замен (то, что останется в хранилище сервиса). */
  get storedThreads(): string[] {
    return [...this.threads.keys()];
  }

  async pseudonymizeBatch(threadId: string, texts: readonly string[]): Promise<string[]> {
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.batches.push(texts.length);
    try {
      await Promise.resolve();
      return texts.map((text) => this.pseudonymize(threadId, text));
    } finally {
      this.inFlight -= 1;
    }
  }

  /** Один текст: находки по правилам, без пересечений, токены по таблице треда. */
  pseudonymize(threadId: string, text: string): string {
    const table = this.table(threadId);
    const findings = resolve(this.detect(text, table));
    let out = '';
    let cursor = 0;
    for (const found of findings) {
      const original = text.slice(found.start, found.end);
      out += text.slice(cursor, found.start) + this.token(table, found.type, original);
      if (found.type === 'PERSON') {
        for (const word of original.matchAll(CAPITAL_WORD)) table.lemmas.add(lemmaOf(word[0]));
      }
      cursor = found.end;
    }
    return out + text.slice(cursor);
  }

  private table(threadId: string): ThreadTable {
    let table = this.threads.get(threadId);
    if (table === undefined) {
      table = { tokens: new Map(), counts: new Map(), lemmas: new Set() };
      this.threads.set(threadId, table);
    }
    return table;
  }

  private token(table: ThreadTable, type: string, original: string): string {
    const key = `${type}\u0000${original}`;
    const known = table.tokens.get(key);
    if (known !== undefined) return known;
    const next = (table.counts.get(type) ?? 0) + 1;
    table.counts.set(type, next);
    const token = `[${type}_${next}]`;
    table.tokens.set(key, token);
    return token;
  }

  private detect(text: string, table: ThreadTable): Finding[] {
    const found: Finding[] = [];
    const add = (re: RegExp, type: string): void => {
      for (const match of text.matchAll(re)) {
        const start = match.index ?? 0;
        found.push({ start, end: start + match[0].length, type });
      }
    };
    add(EMAIL, 'EMAIL');
    add(PHONE, 'PHONE');
    add(FULL_NAME, 'PERSON');
    for (const match of text.matchAll(CAPITAL_WORD)) {
      const start = match.index ?? 0;
      const word = match[0];
      if (word.length < MIN_WORD) continue;
      const phraseStart = PHRASE_START.test(text.slice(Math.max(0, start - 3), start));
      if (phraseStart || table.lemmas.has(lemmaOf(word))) {
        found.push({ start, end: start + word.length, type: 'PERSON' });
      }
    }
    for (const match of text.matchAll(QUOTED)) {
      const inner = match[1] ?? '';
      const base = (match.index ?? 0) + 1;
      for (const word of inner.matchAll(CAPITAL_WORD)) {
        const start = base + (word.index ?? 0);
        found.push({ start, end: start + word[0].length, type: 'PERSON' });
      }
    }
    return found;
  }
}

/** Убрать пересечения: раньше начало, при равенстве - длиннее (как `_resolve_overlaps`). */
function resolve(findings: Finding[]): Finding[] {
  const sorted = [...findings].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Finding[] = [];
  let end = -1;
  for (const item of sorted) {
    if (item.start < end) continue;
    out.push(item);
    end = item.end;
  }
  return out;
}

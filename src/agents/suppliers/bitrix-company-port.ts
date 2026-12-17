/**
 * Порт чтения компании Битрикс24 (задача 201): типы без зависимостей, чтобы модуль зависимостей
 * карточек мог их назвать, не импортируя инструмент.
 */

/** Реквизиты (одно юрлицо) компании портала; пустые поля адаптер не отдаёт. */
export interface BitrixRequisite {
  /** Полное юридическое название (`RQ_COMPANY_FULL_NAME`). */
  fullName?: string | undefined;
  inn?: string | undefined;
  kpp?: string | undefined;
  ogrn?: string | undefined;
  director?: string | undefined;
}

/** Ссылка на файл поля компании: как в ответе портала, файл не скачивается (задача 211). */
export interface BitrixCompanyFileLink {
  url: string;
  /** Имя файла, если портал его отдал. */
  name?: string | undefined;
}

/** Файловое поле компании («Презентация», «Портфолио», «Прайсы»...): подпись и ссылки. */
export interface BitrixCompanyFileField {
  label: string;
  links: BitrixCompanyFileLink[];
}

/** Компания Битрикс24 в момент вопроса. */
export interface BitrixCompanyCard {
  id: string;
  title: string;
  /** Ссылка на карточку компании в интерфейсе портала; нет адреса портала - нет и ссылки. */
  url?: string | undefined;
  /** Юрлица: реквизиты и пункты поля «Все юридические лица» (повторы по ИНН объединены). */
  requisites: BitrixRequisite[];
  /**
   * Поле «Все юридические лица» найдено на портале. false - поля нет (или не прочиталось): в
   * `requisites` только реквизиты, и об этом надо сказать, а не молчать.
   */
  legalFieldFound: boolean;
  /** Файловые поля компании; нет файлов - поля нет (пустые поля молча пропускаются). */
  files?: BitrixCompanyFileField[] | undefined;
}

/** Читатель компании портала: один `crm.item.get` и один `crm.requisite.list`, только чтение. */
export interface BitrixCompanyReader {
  /** Компания по id; null - в Битриксе её больше нет. Недоступность - `DomainError`. */
  read(companyId: string, signal?: AbortSignal): Promise<BitrixCompanyCard | null>;
}

/**
 * Возврат бюджета скачивания вложений Bitrix24. Платформенный `Bitrix24AttachmentReader` ведёт
 * общий на процесс бюджет байт (256 МиБ) и отдаёт результат `fetchAttachments` с
 * неперечисляемым методом `release()`: занятое место возвращается только по этому вызову. Порт
 * `BitrixAttachmentReader` метод в типе не показывает, и проект его не вызывал: после ~256 МиБ
 * прочитанных вложений все чтения отказывали до перезапуска процесса. Проверка утиная, как
 * `isReleasable` платформы (`read-attachments.ts`): у заглушек тестов и eval метода нет.
 *
 * Бюджет считает скачивания, а не живую память: байты освобождает сборщик мусора, когда на них
 * не осталось ссылок. Поэтому возвращать бюджет надо в `finally` после разбора и чтения
 * картинок (тогда байты действительно больше не нужны), а не сразу после скачивания.
 */

/** Результат чтения с резервом бюджета байт: его надо вернуть, когда байты не нужны. */
export interface ReleasableAttachments {
  release(): void;
}

/** Результаты, по которым бюджет уже возвращён: второй вызов ничего не делает. */
const released = new WeakSet<object>();

/** Есть ли у результата чтения `release()` (байты учтены общим бюджетом скачиваний). */
export function isReleasableAttachments(bundle: object): bundle is ReleasableAttachments {
  return typeof (bundle as { release?: unknown }).release === 'function';
}

/**
 * Вернуть бюджет скачивания результата `fetchAttachments`. Безопасно для результата без
 * `release()` (заглушки, пустой результат без скачивания), для `undefined` (скачивание не
 * дошло до результата: тогда резерв уже вернул сам читатель) и при повторном вызове: повтор
 * отсекается здесь, а не полагается на то, что `release()` конкретного читателя идемпотентен.
 */
export function releaseAttachments(bundle: object | undefined): void {
  if (bundle === undefined || !isReleasableAttachments(bundle) || released.has(bundle)) return;
  released.add(bundle);
  bundle.release();
}

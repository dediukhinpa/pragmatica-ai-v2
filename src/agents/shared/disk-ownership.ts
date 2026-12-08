import type { TempDiskFile } from '@business-ai/core';

/**
 * Передача владения временным файлом на диске получателю (п.9 от 07.12, таблицы до 500 МиБ).
 * Контракт `ChatFile.disk`: файл убирает тот, кто его передал, после возврата `sendFile`. Буфер
 * файлов хода (один файл правки за ход) отправляет файл позже, в конце хода, и раньше для этого
 * читал его в память - для таблицы в сотни МиБ это недопустимо. Теперь отправитель
 * «предлагает» файл: получатель может забрать владение и убрать файл сам после настоящей
 * отправки, а уборка отправителя тогда ничего не делает. Не забрал - всё как раньше.
 *
 * Использовать так:
 * `const disk = offerDiskOwnership(result); try { await chat.sendFile(..., { disk }) }
 * finally { await disk.dispose(); }`.
 */

/** Состояние предложенного файла. */
interface OfferState {
  /** Исходный файл с настоящей уборкой. */
  readonly original: TempDiskFile;
  /** Владение забрал получатель: уборка отправителя ничего не делает. */
  claimed: boolean;
  /** Отправитель уже убрал файл: забрать владение нельзя. */
  disposed: boolean;
}

/** Предложенные файлы (обёртки) и их состояние. */
const offers = new WeakMap<TempDiskFile, OfferState>();

/**
 * Предложить файл получателю. Возвращает обёртку с теми же путём, размером и способом
 * открытия; её `dispose` убирает исходный файл, только если владение никто не забрал.
 *
 * @param disk Временный файл отправителя.
 */
export function offerDiskOwnership(disk: TempDiskFile): TempDiskFile {
  const state: OfferState = { original: disk, claimed: false, disposed: false };
  const offered: TempDiskFile = {
    path: disk.path,
    size: disk.size,
    ...(disk.open === undefined ? {} : { open: disk.open }),
    dispose: async () => {
      if (state.claimed || state.disposed) return;
      state.disposed = true;
      await disk.dispose();
    },
  };
  offers.set(offered, state);
  return offered;
}

/**
 * Забрать владение предложенным файлом. Получатель обязан убрать возвращённый файл сам
 * (`dispose`), когда он больше не нужен.
 *
 * @param disk Файл из `ChatFile.disk`.
 * @returns Исходный файл с настоящей уборкой; `undefined`, если файл не предлагался, уже
 *   забран или уже убран отправителем (тогда владеет по-прежнему отправитель).
 */
export function claimDiskOwnership(disk: TempDiskFile | undefined): TempDiskFile | undefined {
  if (disk === undefined) return undefined;
  const state = offers.get(disk);
  if (state === undefined || state.claimed || state.disposed) return undefined;
  state.claimed = true;
  return state.original;
}

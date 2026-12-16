import type { CrmSuppliersRunner } from './crm-suppliers-run';

/**
 * Разовая команда `crm-suppliers-link` (задача 201): только привязка поставщиков к компаниям
 * Битрикс24 по ИНН, без полного прохода синхронизации. Портал только читается; в базу пишется
 * один столбец `suppliers.bitrix_company_id`, и только с `--apply`. Без `--apply` - пробный:
 * числа те же, записи нет. Карточки не создаются и не дополняются.
 */

const EXIT_OK = 0;
const EXIT_ERROR = 1;
/** Идёт другой проход или чтение оборвалось: повторить позже. */
const EXIT_RETRY = 2;
const APPLY_FLAG = '--apply';

/** Выполнить команду; вывод - только числа. */
export async function runCrmLinkCommand(
  argv: readonly string[],
  runner: CrmSuppliersRunner,
  print: (line: string) => void,
): Promise<number> {
  const unknown = argv.filter((arg) => arg !== APPLY_FLAG);
  if (unknown.length > 0) {
    print(`неизвестные аргументы: ${unknown.join(' ')}; допустим только ${APPLY_FLAG}`);
    return EXIT_ERROR;
  }
  const apply = argv.includes(APPLY_FLAG);
  if (runner.linkOnly === undefined) {
    print('привязка к Битриксу в этой сборке не подключена');
    return EXIT_ERROR;
  }
  const outcome = await runner.linkOnly({ apply });
  if (outcome.status !== 'done') {
    const busy = outcome.status === 'busy';
    print(busy ? 'идёт другой проход по CRM: повторите позже' : 'привязка не подключена');
    return busy ? EXIT_RETRY : EXIT_ERROR;
  }
  const { link, stoppedBy } = outcome;
  print(`режим: ${apply ? 'запись' : 'пробный, без записи'}`);
  print(`чтение списка: ${stoppedBy === 'none' ? 'полное' : `прервано (${stoppedBy})`}`);
  print(`итог: ${link.status}${link.reason === undefined ? '' : ` (${link.reason})`}`);
  print(
    `компаний ${link.companies}, без ИНН ${link.withoutInn}, ` +
      `${apply ? 'привязано' : 'было бы привязано'} ${link.linked}, ` +
      `уже привязано ${link.unchanged}, неоднозначно ${link.ambiguous}`,
  );
  return link.status === 'done' ? EXIT_OK : EXIT_RETRY;
}

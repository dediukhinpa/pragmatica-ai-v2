import { afterEach } from 'bun:test';
import { registerEventSeverity } from '@business-ai/adapters';
import { useTestProject } from '@business-ai/testing';
import { pragmatikaProject } from '../src';
import { resetSystemBlockPii } from '../src/assembly/system-block-pii';

// Тесты агентов собирают приложение манифестом Прагматики, а классы её событий попадают в
// общий реестр до первого теста (журнал и проверки читают их при каждом вызове).
registerEventSeverity(pragmatikaProject.eventSeverity, {
  allowOverride: pragmatikaProject.eventSeverityOverrides,
});
useTestProject(pragmatikaProject);

// Настройка очистки системных блоков (сервис ПДн) не должна переходить между тестами и файлами.
afterEach(() => {
  resetSystemBlockPii();
});

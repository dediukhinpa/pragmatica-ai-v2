import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import { configureFinalNumbersGuard } from '../../src/assembly/final-numbers-guard';
import { configureInterruptedTurn } from '../../src/assembly/interrupted-turn-wrap';
import { configureModelBusyRetry } from '../../src/assembly/model-busy-retry';
import { configureModelFailureSalvage } from '../../src/assembly/model-failure-salvage';
import { configureSiteFalseDone } from '../../src/assembly/site-false-done-guard';
import { configureSuspendedRelease } from '../../src/assembly/suspended-thread-release';
import { resetSystemBlockPii } from '../../src/assembly/system-block-pii';
import { configureToolSummaryGuard } from '../../src/assembly/tool-summary-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { clearPragmatikaRuntime } from '../../src/runtime';
import { configureSiteFilesFirst } from '../../src/site-files-first';

/**
 * Исходное состояние глобальных охран и обёрток рантайма. Сборка с боевыми флагами включает их
 * на весь процесс `bun test` (прототип рантайма и модульные настройки общие для всех файлов), и
 * без сброса они меняют запросы к модели в следующих файлах: `replay-synthetic` видел «дрейф»
 * записей (разница в токенах системного блока). Вызывать в `afterAll` файлов, которые собирают
 * проект, и в начале файлов, чьи запросы зависят от чистого состояния.
 */
export function resetAssemblyGuards(): void {
  configureToolSummaryGuard({ enabled: false });
  configureEmptyReplyGuard({ enabled: false });
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: false,
    pricesAgentId: PRICES_AGENT_ID,
  });
  configureDirectToolCall({ enabled: false });
  configureModelFailureSalvage({ enabled: false });
  configureFinalNumbersGuard({ enabled: false });
  configureFillReportGuard({ enabled: false });
  configureSiteFalseDone(undefined);
  configureSiteFilesFirst(undefined);
  configureModelBusyRetry({});
  configureInterruptedTurn({});
  configureSuspendedRelease({});
  resetSystemBlockPii();
  setIncomingReader(undefined);
  clearPragmatikaRuntime();
}

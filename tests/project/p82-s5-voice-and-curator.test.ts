import { beforeEach, describe, expect, test } from 'bun:test';
import type { ChatEvent } from '@business-ai/core';

import { sectionOfFile } from '../../src/file-origin-note';
import { notifyVoiceText, resetVoiceIncomingReports } from '../../src/assembly/voice-incoming';

/** D34: молчаливый выход обёртки голосовых пишет событие; фамилии кураторов в разделе. */

const EVENT = { kind: 'message' } as unknown as Extract<ChatEvent, { kind: 'message' }>;

function pumpOf(parts: Record<string, unknown>, logged: Array<[string, unknown]>): object {
  return {
    ...parts,
    options: { log: (event: string, fields: unknown) => logged.push([event, fields]) },
  };
}

describe('голосовые: нет частей насоса - событие в журнале', () => {
  beforeEach(() => resetVoiceIncomingReports());
  const voice = new WeakMap<ChatEvent, ChatEvent>();
  voice.set(EVENT, { kind: 'file' } as unknown as ChatEvent);

  test('нет origins', async () => {
    const logged: Array<[string, unknown]> = [];
    await notifyVoiceText(pumpOf({}, logged), EVENT);
    expect(logged).toEqual([['voice_incoming_hook_unavailable', { part: 'origins' }]]);
  });

  test('нет notifyIncoming и нет agentOf', async () => {
    const noNotify: Array<[string, unknown]> = [];
    await notifyVoiceText(pumpOf({ origins: voice, agentOf: () => 1 }, noNotify), EVENT);
    expect(noNotify).toEqual([['voice_incoming_hook_unavailable', { part: 'notifyIncoming' }]]);
    const noAgent: Array<[string, unknown]> = [];
    const notify = async () => undefined;
    await notifyVoiceText(pumpOf({ origins: voice, notifyIncoming: notify }, noAgent), EVENT);
    expect(noAgent).toEqual([['voice_incoming_hook_unavailable', { part: 'agentOf' }]]);
  });

  test('повтор той же причины не засоряет журнал, обычный текст ничего не пишет', async () => {
    const logged: Array<[string, unknown]> = [];
    const pump = pumpOf({}, logged);
    await notifyVoiceText(pump, EVENT);
    await notifyVoiceText(pump, EVENT);
    expect(logged).toHaveLength(1);
    const text: Array<[string, unknown]> = [];
    resetVoiceIncomingReports();
    await notifyVoiceText(pumpOf({ origins: new WeakMap(), notifyIncoming: 1 }, text), EVENT);
    expect(text).toEqual([]);
  });
});

describe('подпись раздела без фамилии куратора', () => {
  const sectionOf = (folder: string) => sectionOfFile(`produkciya/${folder}/Прайс.xlsx`, '?');

  test.each([
    ['Сувениры Иванов И.И.', 'Сувениры'],
    ['Сувениры Иванова И. И.', 'Сувениры'],
    ['Раздел Иванова И.И.', 'Раздел'],
    ['Раздел_Иванова И.И.', 'Раздел'],
    ['И.И. Иванова Сувениры', 'Сувениры'],
    ['И. И. Иванов_Сувениры', 'Сувениры'],
    ['7 Сувениры_Иванова', 'Сувениры'],
  ])('«%s» -> «%s»', (folder, expected) => {
    expect(sectionOf(folder)).toBe(expected);
  });

  test.each(['Кожаные изделия Премьер', 'Мед Перони', 'Ткани Сатин', 'Посуда Н. Новгород'])(
    'обычные слова папки не трогаются: «%s»',
    (folder) => {
      expect(sectionOf(folder)).toBe(folder);
    },
  );
});

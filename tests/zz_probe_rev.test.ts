import { test } from 'bun:test';
import { findUpdateForm } from '/home/labops/wt-prag-86/src/agents/suppliers/update-form-import';
import { FORM_ID_HEADER, FORM_CONTROL_HEADER } from '/home/labops/wt-prag-86/src/agents/suppliers/update-form-layout';
import { buildSupplierNameIndex } from '/home/labops/wt-prag-86/src/agents/shared/supplier-name-index';
test('probe', () => {
  for (const h of ['Товарные группы', 'Виды товарных групп работы / производства']) {
    const f = findUpdateForm([[[FORM_ID_HEADER, 'Название', h, FORM_CONTROL_HEADER], ['s1', 'А', 'пледы', 'x']]]);
    console.log(h, [...(f?.cards?.columns.keys() ?? [])], f?.warnings);
  }
  const idx = buildSupplierNameIndex([{ id: 'r', name: 'ООО Мастерская Кожи', unclearName: 'изделия из кожи' } as never]);
  console.log(idx.find('нужны изделия из кожи с логотипом').map((s) => s.id));
});

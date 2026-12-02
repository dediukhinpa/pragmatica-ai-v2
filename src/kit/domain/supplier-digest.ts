/**
 * Разделы краткой сводки о поставщике (доработки 01.12.2026, п.5). Один список для инструкции
 * модели и для проверки её ответа: раздел вне списка код отбрасывает.
 */
export const SUPPLIER_DIGEST_SECTIONS = [
  'activity',
  'production',
  'prices',
  'discounts',
  'pros',
  'risks',
] as const;
export type SupplierDigestSection = (typeof SUPPLIER_DIGEST_SECTIONS)[number];

/** Названия разделов для сотрудника. */
export const SUPPLIER_DIGEST_LABELS: Readonly<Record<SupplierDigestSection, string>> = {
  activity: 'Чем занимается',
  production: 'Производство и технологии',
  prices: 'Цены',
  discounts: 'Скидки и акции',
  pros: 'Плюсы',
  risks: 'Риски',
};

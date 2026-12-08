import type { CrmProfileField } from '../kit/ports/crm-suppliers';

/**
 * Коды полей анкеты поставщика на портале Bitrix24 Прагматики (ТЗ patch-137, решение владельца
 * 08.12.2026; коды сверены на бою координатором). Только данные: смысловой ключ порта -> код
 * пользовательского поля в виде `UF_CRM_<id>` (как в `crm.company.fields`). В ответе
 * `crm.item.list` то же поле называется `ufCrm_<id>` (перевод - `itemFieldKey`).
 *
 * Появится или сменится поле на портале - правится только эта таблица.
 */
export const BITRIX24_PROFILE_FIELD_CODES: Readonly<Record<CrmProfileField, string>> = {
  supplierType: 'UF_CRM_1772193986127',
  supplierKinds: 'UF_CRM_1773305827840',
  region: 'UF_CRM_1773304992192',
  productionCity: 'UF_CRM_1773305062849',
  warehouseAddress: 'UF_CRM_1773304759726',
  productGroups: 'UF_CRM_1773306271310',
  materials: 'UF_CRM_1773306455549',
  technologies: 'UF_CRM_1773306948818',
  personalizationTypes: 'UF_CRM_1773309537282',
  paymentTerms: 'UF_CRM_1773309867384',
  paymentNotes: 'UF_CRM_1773309887071',
  vat: 'UF_CRM_1773309954473',
  documentFlow: 'UF_CRM_1773312206272',
  edoTerms: 'UF_CRM_1773312227049',
  minBatch: 'UF_CRM_1773927415710',
  leadTime: 'UF_CRM_1773310337612',
  deliveryTerms: 'UF_CRM_1773310366827',
  freeDelivery: 'UF_CRM_1773311747582',
  agencyDiscount: 'UF_CRM_1773310462973',
  extraDiscounts: 'UF_CRM_1773310505507',
  minOrderAmount: 'UF_CRM_1773307170443',
  foundedYear: 'UF_CRM_1773305284597',
  customers: 'UF_CRM_1773312050896',
  strengths: 'UF_CRM_1773311523181',
  weaknesses: 'UF_CRM_1773311540584',
  competitiveAdvantages: 'UF_CRM_1773311574338',
  samples: 'UF_CRM_1773309755714',
  signalSamples: 'UF_CRM_1773310930017',
  claims: 'UF_CRM_1773311868313',
  packaging: 'UF_CRM_1773310248555',
  designers: 'UF_CRM_1773311311016',
  marketing: 'UF_CRM_1773310707844',
  marketingExtra: 'UF_CRM_1773310723228',
  training: 'UF_CRM_1773311927169',
  additionalServices: 'UF_CRM_1773312132745',
  qualityControl: 'UF_CRM_1773312081480',
  okved: 'UF_CRM_1755612797704',
  turnover: 'UF_CRM_1755675552',
  turnoverYear: 'UF_CRM_1755675185',
  employeeCount: 'UF_CRM_1755612807033',
  priceSegment: 'UF_CRM_1773307023582',
};

/** «ТЕХН - ИНН» компании: запасной ИНН, если в реквизитах его нет. */
export const BITRIX24_TECH_INN_FIELD = 'UF_CRM_1755675874';
/** Контакт: «уровень ЛПР» (список: менеджер / руководитель отдела / директор, собственник). */
export const BITRIX24_CONTACT_ROLE_FIELD = 'UF_CRM_1773384034057';
/** Контакт: «комментарий о контакте». */
export const BITRIX24_CONTACT_NOTE_FIELD = 'UF_CRM_1773384085001';
/** Контакт: «Уволен» (да/нет); уволенные в карточку не переносятся. */
export const BITRIX24_CONTACT_FIRED_FIELD = 'UF_CRM_1773830160839';

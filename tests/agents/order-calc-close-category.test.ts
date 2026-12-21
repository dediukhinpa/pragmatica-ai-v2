import { describe, expect, test } from "bun:test";
import {
  CLOSE_CATEGORY_SCORE,
  compoundParts,
  searchKnowledgeSuppliers,
} from "../../src/agents/order-calc/search-sources";
import { loadSourceResult } from "../../src/agents/order-calc/state";
import { CTX } from "./support";
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from "./order-support";

/** Склады с близкой категорией, но без слова товара в карточке (поток 78-C). Данные синтетические. */

async function world(
  product: string,
  cards: ReadonlyArray<{ id: string; name: string; categories: string[] }>,
): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({
    request: {
      id: REQUEST_ID,
      dealRef: "D-1",
      createdAt: "2026-11-01T00:00:00.000Z",
      items: [{ name: product, quantity: 10, unit: "шт" }],
    },
  });
  for (const card of cards) {
    await deps.suppliers.saveCard({
      id: card.id,
      name: card.name,
      status: "active",
      contacts: [],
      supplies: { categories: card.categories, brands: [], regions: [] },
      terms: {},
      notes: [],
    });
  }
  return deps;
}

async function foundIds(deps: OrderTestDeps): Promise<string[]> {
  // Интернет в этом поиске не нужен: любое обращение к нему - ошибка теста.
  deps.web = {
    search: () => Promise.reject(new Error("web must not be called")),
  } as unknown as OrderTestDeps["web"];
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, "knowledge");
  return (result?.candidates ?? []).map((candidate) => candidate.supplierId ?? "").sort();
}

describe("compoundParts", () => {
  test("составное слово делится на начало и конец без окончания", () => {
    expect(compoundParts("термокружки")).toEqual({ head: "термо", tail: "кружк" });
    expect(compoundParts("термокружка")).toEqual({ head: "термо", tail: "кружк" });
    // «сумка» и «сумки» - одна основа «сумк».
    expect(compoundParts("термосумка")).toEqual({ head: "термо", tail: "сумк" });
  });
  test("короткое слово не делится", () => {
    expect(compoundParts("кружка")).toBeUndefined();
    expect(compoundParts("ежедневник")).toEqual({ head: "ежедн", tail: "евник" });
  });
});

describe("поиск карточек: близкая категория составного товара", () => {
  const BASE = [
    { id: "w1", name: "Склад Один", categories: ["термосы и фляги", "кружки и стаканы"] },
    { id: "w2", name: "Склад Два", categories: ["термосы", "кружки"] },
    { id: "x1", name: "Чужая Компания", categories: ["металлообработка"] },
  ];

  test("обе основы у одной карточки находятся, чужая нет", async () => {
    const deps = await world("термокружки", BASE);
    expect(await foundIds(deps)).toEqual(["w1", "w2"]);
  });

  test("основы у РАЗНЫХ карточек близкой категорией не считаются", async () => {
    const deps = await world("термокружки", [
      { id: "h", name: "Склад Один", categories: ["термобельё", "термосы"] },
      { id: "t", name: "Склад Кружек", categories: ["кружки и стаканы"] },
    ]);
    expect(await foundIds(deps)).toEqual([]);
  });

  test("«термосумка»: конец слова находит и «сумки»", async () => {
    const deps = await world("термосумка", [
      { id: "b", name: "Склад Сумок", categories: ["термосы", "сумки"] },
    ]);
    expect(await foundIds(deps)).toEqual(["b"]);
  });

  test("свободные места берутся по силе совпадения, а не по id; балл ниже настоящих", async () => {
    const weak = Array.from({ length: 12 }, (_, index) => ({
      id: `a${String(index).padStart(2, "0")}`,
      name: `Слабый ${index}`,
      categories: ["термосы", "посуда кружки"],
    }));
    const strong = { id: "z99", name: "Сильный", categories: ["термосы и кружки"] };
    const deps = await world("термокружки", [...weak, strong]);
    const result = await (async () => {
      await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
      return loadSourceResult(deps, REQUEST_ID, "knowledge");
    })();
    const ids = (result?.candidates ?? []).map((candidate) => candidate.supplierId);
    expect(ids).toContain("z99");
    for (const candidate of result?.candidates ?? []) {
      expect(candidate.score).toBeLessThanOrEqual(CLOSE_CATEGORY_SCORE);
    }
  });

  test("часть слова без карточек в базе составным слово не делает", async () => {
    // «кружк» есть, а «термо» ни у кого: обрыв слова, близких категорий нет.
    const deps = await world("термокружки", [
      { id: "k", name: "Склад Кружек", categories: ["кружки и стаканы"] },
      BASE[2]!,
    ]);
    expect(await foundIds(deps)).toEqual([]);
  });

  test("другая категория товара: слово без частей в базе не даёт ничего", async () => {
    const deps = await world("ежедневники", BASE);
    expect(await foundIds(deps)).toEqual([]);
  });

  test("уже найденное по слову не вытесняется: места по пределу заняты", async () => {
    // Предел поиска по базе для первой выдачи - 40 поставщиков (E23): места заняты все.
    const exact = Array.from({ length: 40 }, (_, index) => ({
      id: `e${index}`,
      name: `Точный ${index}`,
      categories: ["термокружки"],
    }));
    const deps = await world("термокружки", [...exact, ...BASE]);
    const ids = await foundIds(deps);
    expect(ids).toEqual(exact.map((card) => card.id).sort());
  });
});

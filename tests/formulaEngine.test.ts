import { describe, expect, it } from 'vitest';
import { evaluateFormula, validateFormula } from '../src/airtable/formulaEngine.js';

describe('formulaEngine', () => {
  it('evalúa aritmética, condicionales IF, ternarios y campos con llaves', () => {
    const row = {
      price: 120,
      qty: 3,
      discount: 0.1,
      'Customer Tier': 'vip',
    };

    expect(evaluateFormula('price * qty', row)).toBe(360);
    expect(evaluateFormula('ROUND(price * qty * (1 - discount), 2)', row)).toBe(324);
    expect(
      evaluateFormula('IF({Customer Tier} == "vip", "Prioritario", "Normal")', row),
    ).toBe('Prioritario');
    expect(evaluateFormula('price > 100 ? "alto" : "bajo"', row)).toBe('alto');
    expect(evaluateFormula('CONCAT(UPPER({Customer Tier}), "-", qty)', row)).toBe('VIP-3');
  });

  it('evalúa funciones matemáticas y de texto (MIN, MAX, SUM, COALESCE, IS_BLANK)', () => {
    const row = { a: 10, b: 25, c: null, tags: ['x', 'y'], text: '  hola  ' };

    expect(evaluateFormula('SUM(a, b, 5)', row)).toBe(40);
    expect(evaluateFormula('MIN(a, b)', row)).toBe(10);
    expect(evaluateFormula('MAX(a, b)', row)).toBe(25);
    expect(evaluateFormula('COALESCE(c, "respaldo")', row)).toBe('respaldo');
    expect(evaluateFormula('IS_BLANK(c)', row)).toBe(true);
    expect(evaluateFormula('TRIM(UPPER(text))', row)).toBe('HOLA');
    expect(evaluateFormula('LEN(tags)', row)).toBe(2);
    expect(evaluateFormula('10 / 0', row)).toBeNull();
  });

  it('rechaza funciones no permitidas y sintaxis inválida o maliciosa', () => {
    expect(() => validateFormula('process.exit(1)')).toThrow();
    expect(() => validateFormula('eval("1+1")')).toThrow();
    expect(() => validateFormula('IF(1, 2')).toThrow();
    expect(() => validateFormula('{unclosed')).toThrow();
    expect(() => validateFormula('')).toThrow();
  });
});

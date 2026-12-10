import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyHostTheme } from '../app-theme.js';

describe('MCP App host theme fallback', () => {
  afterEach(() => vi.unstubAllGlobals());
  function documentFixture() {
    const values = new Map<string, string>();
    const root = { dataset: {} as Record<string,string>, style: { colorScheme: '', setProperty: (name:string,value:string) => values.set(name,value) } };
    vi.stubGlobal('document', { documentElement: root });
    return { root, values };
  }
  it('ignores absent SDK-normalized optional variables rather than writing CSS undefined', () => {
    const { root, values } = documentFixture();
    applyHostTheme({ theme: 'dark', styles: { variables: { '--color-background-primary': undefined, '--font-sans': null, '--color-text-primary': '#fafafa' } } });
    expect([...values]).toEqual([['--color-text-primary','#fafafa']]);
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
  });
  it('keeps previously supplied variables on partial theme updates', () => {
    const { root, values } = documentFixture();
    applyHostTheme({ theme: 'dark', styles: { variables: { '--color-text-primary': 'light-dark(#111,#eee)' } } });
    applyHostTheme({ theme: 'light', styles: { variables: { '--color-text-primary': undefined } } });
    expect(values.get('--color-text-primary')).toBe('light-dark(#111,#eee)');
    expect(root.dataset.theme).toBe('light');
    expect(root.style.colorScheme).toBe('light');
  });
  it('leaves system preference available when the host omits a theme', () => {
    const { root, values } = documentFixture();
    applyHostTheme();
    expect(root.dataset.theme).toBeUndefined();
    expect(root.style.colorScheme).toBe('light dark');
    expect(values.size).toBe(0);
  });
});

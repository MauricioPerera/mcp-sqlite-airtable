/** Use host styling when supplied; CSS retains the system-theme fallback. */
export function applyHostTheme(context = {}) {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(context.styles?.variables || {})) {
    if (name.startsWith('--') && value != null) root.style.setProperty(name, String(value));
  }
  if (context.theme === 'light' || context.theme === 'dark') {
    root.dataset.theme = context.theme;
    root.style.colorScheme = context.theme;
  } else if (!root.style.colorScheme) {
    root.style.colorScheme = root.dataset.theme || 'light dark';
  }
}

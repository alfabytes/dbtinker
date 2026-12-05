export type ThemePreference = 'system' | 'light' | 'dark';
export type Theme = Exclude<ThemePreference, 'system'>;

const darkModeQuery = '(prefers-color-scheme: dark)';

export function resolveTheme(
  preference: ThemePreference,
  systemDark = typeof window !== 'undefined' && (window.matchMedia?.(darkModeQuery).matches ?? false),
): Theme {
  if (preference !== 'system') return preference;
  return systemDark ? 'dark' : 'light';
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export function watchTheme(preference: ThemePreference, onChange: (theme: Theme) => void = applyTheme) {
  const query = window.matchMedia?.(darkModeQuery);
  const update = () => onChange(resolveTheme(preference, query?.matches));
  update();
  if (preference === 'system') query?.addEventListener('change', update);
  return () => query?.removeEventListener('change', update);
}

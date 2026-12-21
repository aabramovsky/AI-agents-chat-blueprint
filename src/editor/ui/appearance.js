import { THEMES, DEFAULT_THEME, themeById } from './themes.js';

// Shared by the window and Manager. Preferences belong to an Editor installation.
export const COLOR_PRESETS = THEMES;
export const DEFAULT_APPEARANCE = Object.freeze({
  theme: DEFAULT_THEME.id, fontFamily: 'default', fontSize: 13,
  backgroundColor: DEFAULT_THEME.backgroundColor, textColor: DEFAULT_THEME.textColor,
});
export const FONT_OPTIONS = ['default', 'Arial', 'Verdana', 'Tahoma', 'Georgia', 'Consolas', 'Courier New'];
export const FONT_MIN = 11, FONT_MAX = 24;
const valid = {
  theme: v => !!themeById(v),
  fontFamily: v => typeof v === 'string' && /^[\p{L}\p{N} ._-]{1,80}$/u.test(v),
  fontSize: v => Number.isInteger(v) && v >= FONT_MIN && v <= FONT_MAX,
  backgroundColor: v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v),
  textColor: v => v === 'auto' || typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v),
};
export function appearanceProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { message: 'Ожидаются настройки оформления.', i18n: { key: 'errors.appearance.expected', params: {} } };
  for (const [field, item] of Object.entries(value)) {
    if (!Object.hasOwn(valid, field)) return { field, message: 'Неизвестная настройка оформления.', i18n: { key: 'errors.appearance.unknown', params: {} } };
    if (valid[field](item)) continue;
    if (field === 'theme')
      return { field, message: 'Неизвестная тема оформления.', i18n: { key: 'errors.appearance.theme', params: {} } };
    return field === 'fontSize'
      ? { field, message: `Размер шрифта должен быть целым числом от ${FONT_MIN} до ${FONT_MAX}.`, i18n: { key: 'errors.appearance.fontSize', params: { min: FONT_MIN, max: FONT_MAX } } }
      : field === 'backgroundColor' || field === 'textColor'
        ? { field, message: 'Укажите цвет в формате #rrggbb.', i18n: { key: 'errors.appearance.color', params: {} } }
        : { field, message: 'Укажите название шрифта (до 80 символов).', i18n: { key: 'errors.appearance.font', params: {} } };
  }
  return null;
}
export function normalizeAppearance(value) {
  const theme = themeById(value?.theme);
  // A pre-theme installation starts on the paper palette. Preserve typography.
  const fontFamily = valid.fontFamily(value?.fontFamily) ? value.fontFamily : DEFAULT_APPEARANCE.fontFamily;
  const fontSize = valid.fontSize(value?.fontSize) ? value.fontSize : DEFAULT_APPEARANCE.fontSize;
  if (!theme) return { ...DEFAULT_APPEARANCE, fontFamily, fontSize };
  return {
    theme: theme.id, fontFamily, fontSize,
    backgroundColor: valid.backgroundColor(value.backgroundColor) ? value.backgroundColor.toLowerCase() : theme.backgroundColor,
    textColor: valid.textColor(value.textColor) ? value.textColor.toLowerCase() : theme.textColor,
  };
}

// On disk only overrides accompany the ID. New palette revisions then apply automatically.
export function patchAppearance(previous, changes) {
  const base = normalizeAppearance(previous);
  if (changes.theme && changes.theme !== base.theme) {
    delete base.backgroundColor;
    delete base.textColor;
  }
  const next = normalizeAppearance({ ...base, ...changes });
  const palette = themeById(next.theme);
  if (next.backgroundColor === palette.backgroundColor) delete next.backgroundColor;
  if (next.textColor === palette.textColor) delete next.textColor;
  return next;
}
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const mix = (a, b, amount) => '#' + rgb(a).map((v, i) => Math.round(v * (1 - amount) + rgb(b)[i] * amount).toString(16).padStart(2, '0')).join('');
function luminance(color) {
  const channels = rgb(color).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
export function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
export function appearanceColors(background, textColor = 'auto') {
  const black = contrast('#000000', background) >= contrast('#ffffff', background);
  const extreme = black ? '#000000' : '#ffffff';
  // Tint towards the contrasting extreme only as far as necessary. Even middle
  // greys and saturated colours retain readable text, links and small labels.
  const readable = candidate => {
    for (let i = 0; i <= 20; i++) {
      const color = mix(candidate, extreme, i / 20);
      if (contrast(color, background) >= 4.5) return color;
    }
    return extreme;
  };
  const autoInk = readable(black ? '#3f4855' : '#eef2f9');
  const ink = textColor === 'auto' ? autoInk : textColor;
  const control = readable(black ? '#20252e' : '#eef2f9');
  return {
    background, ink, input: textColor === 'auto' ? control : ink, control,
    muted: readable(mix(autoInk, background, .25)),
    web: readable(black ? '#285cc7' : '#adcaff'), file: readable(black ? '#7651a6' : '#dfbbff'),
    // This surface preserves contrast for the automatic palette. Custom text
    // colours are honoured exactly; the settings preview flags low contrast.
    surface: mix(background, black ? '#ffffff' : '#000000', .1),
    line: mix(background, autoInk, .32), dark: !black,
  };
}
export function applyAppearance(element, value) {
  const appearance = normalizeAppearance(value);
  const palette = themeById(appearance.theme);
  const customPaper = appearance.backgroundColor !== palette.backgroundColor;
  const customInk = appearance.textColor !== 'auto' && appearance.textColor !== palette.textColor;
  const colors = customPaper ? appearanceColors(appearance.backgroundColor, appearance.textColor) : null;
  element.classList.toggle('custom-colors', customPaper);
  const fallback = '"Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
  element.classList.add('chat-appearance');
  element.style.setProperty('--chat-font', appearance.fontFamily === 'default' ? fallback : `"${appearance.fontFamily}", ${fallback}`);
  element.style.setProperty('--chat-size', `${appearance.fontSize}px`);
  for (const key of ['background', 'ink', 'input', 'control', 'muted', 'web', 'file', 'surface', 'line']) {
    if (colors) element.style.setProperty('--chat-' + key, colors[key]);
    else if (customInk && (key === 'ink' || key === 'input')) element.style.setProperty('--chat-' + key, appearance.textColor);
    else element.style.removeProperty('--chat-' + key);
  }
  if (colors) element.style.colorScheme = colors.dark ? 'dark' : 'light';
  else element.style.removeProperty('color-scheme');
  return colors;
}

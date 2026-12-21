// One record per skin. Component styles use these roles, never a theme ID.
// The translation catalogs supply the names for the picker.
const light = {
  scheme: 'light', 'on-accent': '#ffffff', green: '#297755', red: '#a63842',
  'error-bg': '#f6deda', success: '#216141', 'success-bg': '#dcebdc', attention: '#844808',
  notice: '#f5e8d0', signal: '#924a08', 'on-signal': '#ffffff',
};
const dark = {
  scheme: 'dark', 'on-accent': '#20252a', green: '#88ce99', red: '#ffadb2',
  'error-bg': '#51363e', success: '#99deb7', 'success-bg': '#233e33', attention: '#ffd69a',
  notice: '#3b322b', signal: '#ffd293', 'on-signal': '#3b2819',
};

function palette(id, nameKey, colors) {
  return Object.freeze({
    id, nameKey, colors: Object.freeze(colors),
    backgroundColor: colors.bg, textColor: colors.ink,
  });
}

export const THEMES = Object.freeze([
  palette('sage', 'ui.appearance.preset.sage', {
    ...light,
    bg: '#f4eedf', ink: '#33382c', muted: '#595d4e', sidebar: '#dce1d1',
    'nav-ink': '#2e3e33', 'nav-muted': '#455945', 'nav-line': '#c0cab8', selected: '#3c614e',
    'on-selected': '#f8f6ea', 'nav-accent': '#33583f', bar: '#e9e8d9', accent: '#315e4b',
    'accent-soft': '#d6e3cf', tag: '#ece0c8', 'on-tag': '#805329', bubble: '#ebe6d5',
    'bubble-line': '#d9d5bd', line: '#d1d0b9', soft: '#eeeada', 'input-line': '#7b8672',
    brand: '#3b6853', field: '#f4eedf', rail: '#dce1d1', 'active-tab': '#f4eedf',
    'nav-green': '#297755',
  }),
  palette('terracotta', 'ui.appearance.preset.terracotta', {
    ...light,
    bg: '#f4eedf', ink: '#40352c', muted: '#685747', sidebar: '#e8deca',
    'nav-ink': '#443429', 'nav-muted': '#665341', 'nav-line': '#d4c5ab', selected: '#9b462e',
    'on-selected': '#fff9ed', 'nav-accent': '#8d3923', bar: '#eee5d4', accent: '#82431c',
    'accent-soft': '#efdcc6', tag: '#e7dbbf', 'on-tag': '#705028', bubble: '#eee2ce',
    'bubble-line': '#e0d0b5', line: '#dacbb2', soft: '#efe7d6', 'input-line': '#92816c',
    brand: '#a84d33', field: '#f4eedf', red: '#aa1541', 'error-bg': '#ffe2e7',
    rail: '#e8deca', 'active-tab': '#f4eedf', 'nav-green': '#297755',
  }),
  palette('pine', 'ui.appearance.preset.pine', {
    ...light,
    bg: '#f4eedf', ink: '#33382f', muted: '#555f55', sidebar: '#203e39',
    'nav-ink': '#f6f1df', 'nav-muted': '#c8d8ca', 'nav-line': '#38544e', selected: '#c6dbbd',
    'on-selected': '#233e31', 'nav-accent': '#bddcbf', bar: '#e7e6d6', accent: '#265b50',
    'accent-soft': '#d4e4d6', tag: '#ebdec5', 'on-tag': '#734e32', bubble: '#e8e6d5',
    'bubble-line': '#dcd4be', line: '#d0cbb5', soft: '#eee9d9', 'input-line': '#768572',
    brand: '#4b7965', field: '#f4eedf', rail: '#e7e6d6', 'active-tab': '#f4eedf',
    'nav-green': '#96d7ae',
  }),
  palette('fig', 'ui.appearance.preset.fig', {
    ...light,
    bg: '#f4eedf', ink: '#40333a', muted: '#69565e', sidebar: '#412c42',
    'nav-ink': '#fff1e7', 'nav-muted': '#e6cfdd', 'nav-line': '#624b60', selected: '#e9c9cb',
    'on-selected': '#4e253b', 'nav-accent': '#f2c6ad', bar: '#ede2db', accent: '#643968',
    'accent-soft': '#e8d9e8', tag: '#eddec6', 'on-tag': '#774626', bubble: '#efe3d8',
    'bubble-line': '#e0ccbe', line: '#d7c5bc', soft: '#efe6db', 'input-line': '#947c71',
    brand: '#aa5374', field: '#f4eedf', red: '#aa1541', 'error-bg': '#ffe2e7',
    rail: '#ede2db', 'active-tab': '#f4eedf', 'nav-green': '#96d7ae',
  }),
  palette('ink', 'ui.appearance.preset.ink', {
    ...light,
    bg: '#fbf8ef', ink: '#2b2a27', muted: '#64625c', sidebar: '#f1eee3',
    'nav-ink': '#262522', 'nav-muted': '#5f5d57', 'nav-line': '#d9d5c8', selected: '#e4dfd0',
    'on-selected': '#1c3552', 'nav-accent': '#205ea6', bar: '#f1eee3', accent: '#205ea6',
    'accent-soft': '#dbe7f3', tag: '#ece0cc', 'on-tag': '#805025', bubble: '#f5f2e8',
    'bubble-line': '#e3ddce', line: '#d7d2c3', soft: '#f5f2e8', 'input-line': '#8b857a',
    brand: '#275f99', field: '#fffdf8', rail: '#f1eee3', 'active-tab': '#fbf8ef',
    'nav-green': '#297755',
  }),
  palette('mist', 'ui.appearance.preset.mist', {
    ...light,
    bg: '#eef3f6', ink: '#243744', muted: '#475f71', sidebar: '#dae5ed',
    'nav-ink': '#21384b', 'nav-muted': '#405b70', 'nav-line': '#c2d2dd', selected: '#355f85',
    'on-selected': '#f5fbff', 'nav-accent': '#285578', bar: '#e6edf3', accent: '#285984',
    'accent-soft': '#d3e3f2', tag: '#e2e1ee', 'on-tag': '#644d78', bubble: '#e2ebf1',
    'bubble-line': '#cfdeeb', line: '#c8d7e2', soft: '#e9eff4', 'input-line': '#77889a',
    brand: '#3e6b94', field: '#eef3f6', rail: '#dae5ed', 'active-tab': '#eef3f6',
    'nav-green': '#297755',
  }),
  palette('cocoa', 'ui.appearance.preset.cocoa', {
    ...dark,
    bg: '#292523', ink: '#eee4d4', muted: '#c5b6a8', sidebar: '#211e1c',
    'nav-ink': '#f6e8d5', 'nav-muted': '#cbb8a7', 'nav-line': '#443b36', selected: '#70513c',
    'on-selected': '#fff1dd', 'nav-accent': '#e7b17c', bar: '#25211f', accent: '#f2bd89',
    'accent-soft': '#503e32', tag: '#334a41', 'on-tag': '#afd5bf', bubble: '#37302b',
    'bubble-line': '#54463e', line: '#4d443d', soft: '#302b27', 'input-line': '#826e61',
    brand: '#a56440', field: '#292523', rail: '#211e1c', 'active-tab': '#37302b',
    'nav-green': '#96d7ae',
  }),
  palette('graphite', 'ui.appearance.preset.graphite', {
    ...dark,
    bg: '#1c1f25', ink: '#e9edf5', muted: '#abb5c6', sidebar: '#14171c',
    'nav-ink': '#eff4fc', 'nav-muted': '#b0bbcb', 'nav-line': '#2e3441', selected: '#334666',
    'on-selected': '#eef4ff', 'nav-accent': '#96bbff', bar: '#191d24', accent: '#96bbff',
    'accent-soft': '#2d3b52', tag: '#483838', 'on-tag': '#f3c2a3', bubble: '#262d38',
    'bubble-line': '#364254', line: '#383f4d', soft: '#252a33', 'input-line': '#69758a',
    brand: '#466dac', field: '#171b22', rail: '#14171c', 'active-tab': '#2d3646',
    'nav-green': '#96d7ae',
  }),
]);

const byId = new Map(THEMES.map(theme => [theme.id, theme]));
export const DEFAULT_THEME = byId.get('sage');
export const themeById = id => byId.get(id);

// Built once by the server for the existing stylesheet. Only bundled palette
// values enter CSS. Personal overrides stay in the authenticated window.
export function themeStyles() {
  return THEMES.map(({ id, colors }) => {
    const selector = id === DEFAULT_THEME.id ? ':where(:root),' : '';
    const roles = Object.entries(colors).map(([role, value]) => `--${role}:${value}`).join(';');
    return `${selector}[data-theme="${id}"]{${roles}}`;
  }).join('\n');
}

export function applyTheme(element, id) {
  const theme = themeById(id) ?? DEFAULT_THEME;
  if (element.dataset.theme !== theme.id) element.dataset.theme = theme.id;
}

// The window's i18n modules for page tests that inline the UI scripts: imports are stripped, so the shared
// runtime, the browser module and both catalogs are put first. The language is fixed, never taken from the OS.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { themeStyles } from '../../../src/editor/ui/themes.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = file => readFileSync(root + file, 'utf8');
const inline = (file, names) => `const {${names}} = (()=>{${read(file).replace(/^import .*;\r?\n/gm, '').replace(/\bexport /g, '')}\nreturn {${names}};})();`;

export const editorStyles = () => read('src/editor/ui/style.css') + '\n' + themeStyles();

export function i18nSupport(language = 'ru') {
  return inline('src/i18n/runtime.mjs', 'createTranslator,normalizeLanguage,formatNumber,formatDate,renderDescriptor')
    + inline('src/editor/ui/i18n.js', 't,tNodes,tStored,currentLanguage,setLanguage,loadCatalogs,useCatalogs,localizeStatic,formatDateTime,formatCount')
    + inline('src/editor/ui/themes.js', 'THEMES,DEFAULT_THEME,themeById,applyTheme')
    + inline('src/editor/ui/sidebar.js', 'createSidebar,createSidebarReorder,orderedById,orderedProjectChats')
    + inline('src/editor/ui/limits.js', 'createLimits,displayCost')
    + inline('src/editor/questions.mjs', 'questionAnswers')
    + inline('src/editor/ui/questions.js', 'questionCards')
    + inline('src/editor/ui/composer-resize.js', 'createComposerResize')
    + inline('src/editor/ui/hints.js', 'createHints')
    + inline('src/editor/ui/tool-rail.js', 'createToolRail')
    + inline('src/editor/ui/sounds.js', 'createSounds')
    + inline('src/editor/ui/dictation.js', 'createDictation')
    + inline('src/editor/ui/markdown.js', 'renderMarkdown')
    + inline('src/editor/ui/message-actions.js', 'messageActions')
    + `useCatalogs({ru:${read('src/i18n/locales/ru.json')},en:${read('src/i18n/locales/en.json')}});setLanguage(${JSON.stringify(language)});\n`;
}

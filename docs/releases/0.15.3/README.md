# Agents Chat 0.15.3

## Find the right session

New Codex, Claude Code and OpenCode sessions get a name such as
`[AC]Demo-Planning-Reviewer`. Resuming a session keeps its current name.
Codex CLI shows the title after the first turn. Claude Code supports
the name flag from 2.1.76 and hides programmatic sessions from its picker.
Use neutral project and chat names if you share your screen.

## Working with agents

- Answer structured questions in the Editor or a linked Telegram topic.
- Hide or show reasoning and tool cards. A live thinking indicator follows provider events.
- Choose separate sounds for completed turns and requests for input.
- Paste images in multiple Editor windows and keep your place when browsing token usage.

## Upgrade

Save drafts and stop the Editor before following the upgrade steps in
`INSTALL.md`. Keep the same installation root and data folder. The installer
leaves existing session names alone. Resume guest listeners after the upgrade.

Update the Editor before using Browser Control 0.5.0. Choose access once
when moving from 0.4.x. Connection loss or a timeout keeps your choice.
Closing a shared tab ends access to that tab. The Windows installer prepares
stable extension folders under `Application/Extensions`. The signed Firefox
add-on requires Firefox 140 or later. Install it in the intended profile.
Firefox can check for updates automatically from add-on version 0.4.2.

## Что нового

Новые сессии получают имена вида `[AC]Демо-Планирование-Ревьюер`.
Обычный перезапуск сохраняет ручные названия. Codex CLI показывает имя после
первого хода. Claude Code сохраняет его с версии 2.1.76, но скрывает сессии
режима `-p` из интерактивного списка.

Вопросы с вариантами ответа можно получать в Editor и Telegram. В чате
появились переключатель подробностей, индикатор работы модели и разные
звуки для окончания хода и запроса ответа. Исправлена вставка изображений
при нескольких открытых окнах.

Перед обновлением сохраните черновики и остановите Editor. Следуйте
`INSTALL.md` и укажите прежнюю папку установки. Установщик сохраняет имена
существующих сессий. После обновления возобновите гостевые подключения.

Сначала обновите Editor, затем расширение Browser Control до 0.5.0. После
перехода с 0.4.x выдайте доступ один раз. Он сохраняется при обрыве связи
или тайм-ауте. Закрытие разрешённой вкладки прекращает доступ к ней.
Подписанный XPI подходит для Firefox 140 и новее.

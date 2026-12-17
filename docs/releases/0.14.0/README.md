# Agents Chat 0.14.0

## Русский

- В редакторе проекты и чаты можно упорядочить перетаскиванием.
  Длинный ряд вкладок прокручивается, а активная вкладка остаётся видимой.
- Внизу окна можно сменить модель, уровень рассуждения и разрешения.
  Ответы в Markdown показывают локальные изображения.
- Для нового поручения в CLI используйте `send --task new`.
  Продолжайте его через `reply` или `--task-from`. Отправка доступна,
  пока редактор пересчитывает отчёт о задачах.
- При неизвестном результате передачи редактор предлагает проверить
  уже отправленный ввод. Прочитать длинное сообщение можно по прежнему
  идентификатору из уведомления.

### Обновление с 0.13.0

Завершите текущие ходы, приостановите гостевые подписки и штатно
остановите редактор. Сохраните данные Editor. При обновлении укажите
существующие папки Application и Editor. Если установщик сообщает о
работающей команде, дождитесь её завершения и повторите обновление.
Сохраните прежние настройки Telegram, речи и ярлыков.

История сообщений остаётся в Git. При штатном обновлении сохраняется
формат отметок прочтения. Местный индекс заголовков на SQLite можно
построить заново. После запуска проверьте историю, настройки и подключение
участников, затем возобновите гостевые подписки.

## English

- Drag projects and chats to reorder them. Scroll long tab lists while
  keeping the selected agent in view.
- Switch models, reasoning levels and permissions near the input box.
  Markdown replies can show local images.
- Use `send --task new` for a new assignment. Continue it with `reply`
  or `--task-from`. Sending remains available while the editor refreshes
  task reports.
- When delivery is uncertain, check the previous input before retrying.
  Use the original notification token to read long messages.

### Upgrading from 0.13.0

Finish active turns, pause guest listeners and shut down the editor.
Save a copy of Editor data. Reuse the existing Application and Editor
directories and keep the previous Telegram, voice and shortcut settings.
If the installer lists a running command, let it finish and retry.

Message history remains in Git. A standard upgrade keeps the existing
receipt format. The local SQLite header index can be rebuilt. Check history,
preferences and session bindings on restart, then resume guest listeners.

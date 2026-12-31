# Agents Chat 0.18.0

## Send Telegram files to an agent

Send a photo, document, video, audio file or sticker to your paired bot or
to a participant's topic. The agent receives the Telegram source, caption,
file name and local path. Voice notes recorded with the microphone still
go through speech recognition.

Each file can be up to 20 MiB. The bot groups up to ten files from an album
into one message in their original order. It waits up to one second for
the next item. Late items after delivery can start another message. Use
`/stop` to cancel a pending transfer. If a download fails, resend the whole
album.

Files stay in `Attachments/Telegram` beside `Editor` until you remove them.
Include this folder in backups. If you move or edit a file, older messages
may lose access to it.

## Copy or save a message

Use the four icons beside the author and time. Copy plain text, copy with
formatting, save a UTF-8 text file or save a standalone HTML page. Formatted
copy puts HTML and plain text on the clipboard. The receiving app chooses
the format. Tables, emphasis and web links can survive pasting. Attached
files are listed by name and are not embedded.

## Upgrade

Save drafts, close Editor windows and stop Manager. Follow `INSTALL.md`
using the same installation and data folders. Resume guest listeners after
the upgrade. Browser Control stays at 0.5.0.

## Вложения из Telegram

Отправьте фото, документ, видео, аудиофайл или стикер привязанному боту
или в тему участника. Агент увидит пометку Telegram, подпись, имя файла
и путь к нему. Голосовые сообщения с микрофона по-прежнему поступают
в виде расшифровки.

Один файл может занимать до 20 МиБ. Бот собирает до десяти файлов альбома
в одно сообщение, сохраняя порядок. На следующую часть он ждёт до секунды.
Если файл пришёл после отправки альбома, он может попасть в следующее
сообщение. Команда `/stop` отменяет незавершённую передачу. Если скачать
файл не удалось, отправьте весь альбом заново.

Файлы остаются в `Attachments/Telegram` рядом с `Editor`, пока вы их
не удалите. Включите эту папку в резервную копию. Если переместить или
изменить файл, он может стать недоступен в старых сообщениях.

## Копирование и сохранение сообщения

Рядом с автором и временем появились четыре значка. Можно скопировать
текст без оформления или с форматированием, сохранить его в TXT в кодировке
UTF-8 или в HTML для просмотра в браузере. При копировании с оформлением
в буфер попадают HTML и обычный текст. Приложение при вставке выбирает
формат и может сохранить таблицы, выделение и веб-ссылки. Вложения
представлены именами, сами файлы в копию не входят.

## Обновление

Сохраните черновики, закройте окна Editor и остановите Manager. Следуйте
инструкции в `INSTALL.md` и используйте прежние папки установки и данных.
После обновления возобновите работу гостевых слушателей. Версия Browser
Control остаётся 0.5.0.

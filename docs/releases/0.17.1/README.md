# Agents Chat 0.17.1

## Send a message and keep dictating

In Windows Editor, click the microphone beside Send. Speak or type in the
same draft. Press **Ctrl+Enter** or click **Send** to send the visible text
and any attachments. The microphone stays on for the next message.

Any speech that has yet to appear in the draft is discarded when you send.
To include the last few words, click the microphone to stop, wait for the
text to settle and check the draft before sending.

Open **Environment and models → Speech recognition** to choose a language,
automatic language detection, CPU or GPU, thread count and vocabulary hints.
Russian is the default. A specific language works best for short phrases.
Automatic device selection can use the CPU when the GPU is unavailable.
Changing the shared Whisper settings stops dictation in all windows and
keeps your drafts. Telegram voice messages use the same settings.

Dictation requires the local voice input component on Windows x64.
Choose `-Voice yes` during setup and allow microphone access for desktop apps.
Telegram is optional. By default, the model unloads after two hours of inactivity.

## Отправка сообщений без остановки диктовки

В Editor для Windows нажмите микрофон рядом со стрелкой отправки.
Диктуйте и печатайте в одном поле. Нажмите **Ctrl+Enter** или стрелку.
Уйдут видимый текст и вложения. Микрофон останется включённым для
следующего сообщения.

Слова, которые ещё не появились в поле, при отправке отбрасываются.
Чтобы сохранить конец фразы, остановите запись кнопкой микрофона,
дождитесь последних слов и проверьте текст перед отправкой.

В разделе **Среда и модели → Распознавание речи** можно выбрать язык,
автоопределение, процессор или видеокарту, число потоков и подсказки
для распознавания терминов. По умолчанию выбран русский. Для коротких
фраз лучше указать язык явно. При автоматическом выборе устройства
распознавание может работать на процессоре, если видеокарта недоступна.
Изменение общих параметров Whisper останавливает диктовку во всех окнах.
Черновики сохраняются. Эти же параметры действуют для голосовых в Telegram.

Для диктовки нужен локальный компонент голосового ввода в Windows x64.
При установке выберите `-Voice yes` и разрешите доступ к микрофону
для классических приложений в Windows. Подключать Telegram необязательно.
По умолчанию модель выгружается через два часа простоя.

## Upgrade / Обновление

Save drafts, close Editor windows and stop Manager. Follow `INSTALL.md`
using the same installation and data folders. Resume guest listeners
after the upgrade. Browser Control stays at 0.5.0.

Сохраните черновики, закройте окна Editor и остановите Manager. Следуйте
инструкции в `INSTALL.md` и используйте прежние папки установки и данных.
После обновления возобновите работу гостевых слушателей. Версия Browser
Control остаётся 0.5.0.

# Design

## Context

Смотри proposal.md — Why. Лента рендерится одним клиентским компонентом `desktop/app/page.tsx` (Next.js static export), где `Message = { role: 'user' | 'buddy'; text: string }`. Окно Electron открывает `http://127.0.0.1:8080` (secure context) с `contextIsolation: true`, `sandbox: true` и без preload-моста; в `desktop/main/main.ts` установлен `setPermissionCheckHandler`, пропускающий только `media` через `isTrustedAudioPermission` в `desktop/main/permission-policy.ts`. Запись в буфер из renderer идёт через `navigator.clipboard.writeText()`, для которого Chromium запрашивает проверку разрешения `clipboard-sanitized-write`.

## Goals / Non-Goals

**Goals:**
- Копировать только `message.text` выбранной реплики, не завися от разметки подписи автора и соседних сообщений.
- Сохранить модель безопасности renderer без preload и без общего разрешения на буфер обмена.
- Не ломать push-to-talk по пробелу и клавиатурную доступность кнопки копирования.

**Non-Goals:**
- Копирование нескольких реплик, экспорт всего разговора, копирование с форматированием.
- Чтение из буфера обмена (`clipboard-read`), вставка в приложение.
- Изменения бэкенда, API или зависимостей.

## Decisions

**Буфер обмена: `navigator.clipboard.writeText()` + расширение permission-policy.** В `permission-policy.ts` добавляется проверка для `clipboard-sanitized-write`: разрешать только при совпадении origin с `BUDDY_ORIGIN` и `isMainFrame === true` (по аналогии с `isTrustedAudioPermission`). `main.ts` подключает её в `setPermissionCheckHandler` рядом с медиа-политикой. Альтернативы: Electron IPC через preload — потребовал бы нового preload и менял модель «plain web page, no preload bridge»; `document.execCommand('copy')` — устаревший API. Выбранный путь оставляет политику чистой функцией, покрываемой `npm run test:policy`.

**Источник текста: `message.text` из состояния `messages`.** Кнопка копирования рендерится внутри `<article className="message ...">` и при нажатии передаёт `message.text` в обработчик. Текст берётся из состояния сообщения, а не из DOM (`innerText`), поэтому подпись автора, подтверждение «Скопировано» и соседние сообщения в буфер не попадают.

**Обработка сбоя: существующий `notice`.** Успешная запись в буфер показывает локальную подпись «Скопировано» у нажатой реплики (сбрасывается по таймеру, таймер очищается при размонтировании/повторном нажатии). Отказ `navigator.clipboard.writeText()` переводит в `setNotice('Не удалось скопировать реплику.')` в футере, лента и состояние диалога не меняются.

**Фокус и push-to-talk.** Обработчик пробела в `page.tsx` игнорирует события, когда `event.target` — `button`. Кнопка копирования при клике мышью (`event.detail > 0`) вызывает `event.currentTarget.blur()`, поэтому фокус возвращается на окно и следующее нажатие пробела сразу запускает запись. При клавиатурной активации (`event.detail === 0`, Tab + Enter/Space) фокус остаётся на кнопке, чтобы повторное нажатие Space снова активировало копирование, а не запись.

**Вёрстка.** Для кнопки копирования и подписи «Скопировано» вводятся локальные классы (например, `.copy`, `.copy-done`), переопределяющие глобальный `button { ... }` в `globals.css`; они не меняют `.message`, `.message p` и `.message.buddy`, а подпись не выводится из потока так, чтобы не сдвигать тексты и не ломать отступ `.message.buddy`.

**Покрытие сценариев.** `e2e/spec-coverage.mjs` извлекает ID регуляркой `\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\]` через `matchAll`, поэтому оба ID `[SD-009][SD-010]` в одном названии теста распознаются; два отдельных E2E-теста не обязательны. Однако `npm run check:spec` сверяет E2E с основной спекой (`openspec/specs/**/spec.md`), поэтому до синхронизации дельты проверку запускают с обоими источниками: `node spec-coverage.mjs --spec openspec/specs/spoken-dialogue/spec.md --spec openspec/changes/copy-message/specs/spoken-dialogue/spec.md`; после архивации достаточно `npm run check:spec`.

## Risks / Trade-offs

- [Политика разрешений станет шире медиа] → проверка буфера ограничена точным origin `BUDDY_ORIGIN` и главным фреймом и покрыта отдельными тестами в `permission-policy.test.ts`.
- [CI `npm run check:spec` упадёт на `[SD-009]`/`[SD-010]` до синхронизации спеки, так как аннотации в E2E появятся раньше основной спеки] → в задачах зафиксирован прогон с `--spec` для дельты и синхронизация/архивация изменения как follow-up; при необходимости CI-шаг обновляется отдельно.
- [Подпись «Скопировано» может сдвинуть вёрстку `.message.buddy`] → локальные стили и проверка вёрстки в задаче реализации; подпись размещается в существующей строке заголовка реплики.
- [Клик мышью оставляет фокус на кнопке и перехватывает пробел] → принудительный `blur()` при `event.detail > 0`.

# Tasks

## 1. Клиентская логика озвучивания

- [x] 1.1 В `desktop/app/page.tsx` проверить отсутствие прямых селекторов `.message-head > .copy` в `e2e/buddy-recording.spec.ts`; добавить состояние `speakingIndex` и refs активного `SpeechSynthesisUtterance` и токена запуска; реализовать `stopSpeaking()` (инкремент токена, снятие `onend`/`onerror`, очистка ref, `speakingIndex = null`, `speechSynthesis.cancel()` в `try/catch`) и запуск озвучивания через `window.speechSynthesis`/`SpeechSynthesisUtterance` с проверкой существования API, `utterance.lang = 'en-US'` и текстом именно выбранного `message.text`; не блокировать запуск при пустом `getVoices()`; в `onerror` тихо игнорировать `'canceled'`/`'interrupted'`, а при отсутствии API, `throw` в `speak()` или прочих ошибках показывать notice «Озвучивание недоступно.»/«Не удалось озвучить ответ.» без изменения `messages`, `history`, `failedTurn` и `status`; проверить `cd desktop && npm run build`.
- [x] 1.2 В `desktop/app/page.tsx` вызывать `stopSpeaking()` при нажатии «Остановить», при запуске озвучивания другой реплики, синхронно в начале `startRecording()` до `await getUserMedia()` (кнопка «Записать» и `Space`), в `startNewConversation()` и в cleanup-эффекте размонтирования; при повторном запуске создавать новый `SpeechSynthesisUtterance` с тем же текстом (старт с начала); не менять поведение смены персонажа и озвучивать всегда текст выбранной реплики; проверить `cd desktop && npm run build`.

## 2. UI и стили

- [x] 2.1 В `desktop/app/page.tsx` в `.message-head` добавить `.message-actions` с `button.copy` и для `role === 'buddy'` кнопкой `button.speak` («Озвучить»/«Остановить», `aria-label` с именем speaker, `aria-pressed={speakingIndex === index}`, `disabled={status !== 'ready'}`); при мышином клике (`event.detail > 0`) снимать фокус, при активации с клавиатуры оставлять фокус; не расширять `<header>` и `<footer>`, не менять тексты/aria существующего копирования и экспорта; проверить `cd desktop && npm run build` и отсутствие регрессии селекторов копирования.
- [x] 2.2 В `desktop/app/globals.css` добавить локальные стили `.message-actions` и `.speak` по образцу `.copy` (палитра `#3e5b4b`/`#cfd8d1`, `:hover`, `:focus-visible`, `:disabled`, компактные размеры в одну строку с `.copy`); не затрагивать `.header-actions`, `.levels`, `.message`, `.copy`, `.meter`, `.mic-picker`, `button.export`, `.persona-picker`; проверить `cd desktop && npm run build`.

## 3. E2E

- [x] 3.1 В `e2e/buddy-recording.spec.ts` добавить `addInitScript`-хелпер подмены `window.speechSynthesis`/`SpeechSynthesisUtterance` (запись `text`, `lang`, счётчиков `speak`/`cancel`, удержание активного utterance, симуляция `onend`/`onerror`/синхронного `throw`) и обёртку `getUserMedia` с общим журналом порядка событий; POST считать через `page.on('request', ...)` с фильтром `POST /v1/turns`, без `page.route` поверх `/v1/turns`; в каждом тесте использовать scratch-каталог, `closeBuddy`, `stopProcess` и `rm(..., { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })` в `finally`; проверить `cd e2e && npm test`.
- [x] 3.2 Добавить E2E `[SD-026]` (нажатие «Озвучить» у конкретного ответа Buddy: текст остаётся в ленте, `speak` получает точный текст этой реплики и `lang = 'en-US'`, другие сообщения не озвучиваются) и `[SD-027]` (нажатие «Остановить» вызывает `cancel`, кнопка возвращается в «Озвучить»; повторный клик создаёт новый экземпляр utterance с тем же текстом с начала); каждый ID встречается в названиях тестов ровно один раз; проверить `cd e2e && npm test`.
- [x] 3.3 Добавить E2E `[SD-028]`: запуск озвучивания и последующая запись кнопкой «Записать» и через `Space`; проверить, что `cancel` вызывается строго до `getUserMedia`, кнопка возвращается в «Озвучить», запись и шкала работают, а в пользовательском транскрипте и истории нет текста ответа Buddy; ID `[SD-028]` встречается ровно один раз; проверить `cd e2e && npm test`.
- [x] 3.4 Добавить отдельный неаннотированный resilience-тест: отсутствие API, `onerror` и синхронный `throw` в `speak()` показывают notice, не ломают ленту/`failedTurn`, возвращают кнопку в «Озвучить» и позволяют записать следующий ход; коды `'canceled'`/`'interrupted'` не показывают ложный notice; переключение озвучивания на другую реплику останавливает первую; старые `onend`/`onerror` после `cancel` не ломают новый запуск; проверить `cd e2e && npm test`.

## 4. Итоговые проверки

- [x] 4.1 Проверить покрытие до синхронизации: `cd e2e && node spec-coverage.mjs --spec ../openspec/specs/spoken-dialogue/spec.md --spec ../openspec/changes/reply-speech/specs/spoken-dialogue/spec.md`, `node --test spec-coverage.test.mjs` и `openspec validate --all --strict`.
- [x] 4.2 Финальная регрессия: `cd desktop && npm run test:policy && npm run build`, `cd e2e && npm test`; убедиться, что `SD-001`–`SD-025`, `server/*`, `desktop/main/*`, `permission-policy.ts`, `next.config.mjs`, зависимости и логика задач №1–№6 и №8 не затронуты; при наличии Windows/реального голоса пройти ручной чек-лист из `design.md`; перед коммитом откатить патч `desktop/package-lock.json` от `next build`.

## Workflow follow-up

- Синхронизировать дельту в основную спеку, архивировать изменение и выполнить `cd e2e && npm run check:spec` без второго `--spec` и `openspec validate --all --strict`.

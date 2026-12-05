# Tasks

## 1. Мост и обработчик сохранения

- [x] 1.1 Добавить `desktop/main/preload.ts` с `contextBridge.exposeInMainWorld('buddyExport', { saveMarkdown })`.
- [x] 1.2 Подключить preload в `createWindow()` (`webPreferences.preload`), не меняя `sandbox`, `contextIsolation` и `nodeIntegration`.
- [x] 1.3 В `desktop/main/main.ts` добавить обработчик `buddy:export-conversation`: диалог `showSaveDialog` с именем `buddy-YYYY-MM-DD-HH-MM.md`, запись файла, ответ `saved | cancelled | error`.
- [x] 1.4 Убедиться, что `tsconfig.main.json` собирает `main/preload.ts` в `dist/preload.js`.

## 2. Сборка Markdown

- [x] 2.1 Вынести функцию сборки Markdown из `messages` в отдельный модуль (заголовок, дата экспорта, подписи `You` и `Buddy`).
- [x] 2.2 Тест: порядок реплик и подписи (EXP-05).
- [x] 2.3 Тест: пустой разговор не собирает файл (EXP-01 на уровне логики).

## 3. Кнопка в окне

- [x] 3.1 В `desktop/app/page.tsx` добавить кнопку «Export» в футер, неактивную при `messages.length === 0` (EXP-01, EXP-02).
- [x] 3.2 По нажатию вызывать `window.buddyExport.saveMarkdown` и показывать результат в `notice` (EXP-03, EXP-04, EXP-07).
- [x] 3.3 Обработать `cancelled` без изменения разговора (EXP-04).
- [x] 3.4 Показывать уведомление «Чат успешно экспортирован.» после успешной записи и скрывать его через несколько секунд (EXP-03, EXP-04).

## 4. Проверки

- [x] 4.1 E2E-сценарий: экспорт после двух реплик, проверка файла и порядка (EXP-03, EXP-05).
- [x] 4.2 E2E-сценарий: после перезапуска экспорт не содержит реплик предыдущего запуска (EXP-06).
- [x] 4.3 Выполнить `openspec validate export-conversation --strict`.

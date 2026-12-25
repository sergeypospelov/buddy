## Домашнее задание Buddy

### Выбранные задачи

| № | Название | ★ | Сценарии | Спецификация |
|---|----------|---|----------|--------------|
| 1 | Предложить первую тему | ★ | [SD-101]..[SD-103] | openspec/specs/spoken-dialogue/spec.md |
| 2 | Копировать реплику | ★ | [SD-104]..[SD-105] | —//— |
| 3 | Экспортировать разговор | ★ | [SD-106]..[SD-107] | —//— |
| 4 | Показывать живую шкалу микрофона | ★★ | [SD-108]..[SD-110] | —//— |
| 5 | Выбирать микрофон | ★★ | [SD-111]..[SD-112] | —//— |
| 6 | Менять сложность речи | ★★ | [SD-113]..[SD-114] | —//— |
| 8 | Выбирать собеседника | ★★ | [SD-115]..[SD-117] | —//— |
| 9 | Озвучивать ответы | ★★ | [SD-118]..[SD-120] | —//— |
| 13 | Получать итоговый разбор | ★★★ | [SD-121]..[SD-123] | —//— |
| 15 | Оценивать речь по критериям | ★★ | [SD-124]..[SD-126] | —//— |
| 17 | Тренировать конкретную трудность | ★★ | [SD-127]..[SD-128] | —//— |

Итого: 20★.

### Структура изменений

- **OpenSpec**: `openspec/specs/spoken-dialogue/spec.md` (SD-101..SD-128) + дельта в `openspec/changes/2026-12-24-buddy-homework-b/` (proposal, design, tasks, spec)
- **Server (Go)**: новые эндпоинты `/v1/review` и `/v1/exercise`, расширение `/v1/turns` (character, level), fake AI для E2E
- **Client (Next.js/Electron)**: обновлён `desktop/app/page.tsx` (все 11 задач), `globals.css`
- **E2E (Playwright)**: `e2e/buddy-homework.spec.ts` с ID `[SD-101]..[SD-128]`
- **PRODUCT.md**: актуализировано описание (разбор и оценки)

### Изменения API

| Method | Path | Описание |
|--------|------|----------|
| POST | /v1/turns | Добавлены поля character, level в form-data |
| POST | /v1/review | Итоговый разбор + оценки по критериям |
| POST | /v1/exercise | Упражнение по замечанию (start/check) |

### Видео

https://github.com/user-attachments/assets/25b79077-fab2-438f-b0d4-5949babc3f81

### Проверки

```sh
(cd server && go test ./...)
(cd desktop && npm ci && npm run build)
(cd e2e && npm ci && npm run check:spec && npm test)
```


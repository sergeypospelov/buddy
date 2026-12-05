# Архитектура Buddy

Buddy — голосовой тренажёр разговорного английского. Electron-окно показывает веб-интерфейс Next.js, а Go-сервер на `127.0.0.1:8080` принимает запись и обращается к Groq.

## Диаграмма компонентов

```mermaid
flowchart LR
    User([Пользователь]) -->|пробел / кнопка| Renderer

    subgraph Electron [desktop/ — Electron]
        Main["main/main.ts<br/>окно, политика микрофона,<br/>блокировка навигации"]
        Policy["main/permission-policy.ts<br/>разрешён только аудио с localhost"]
        Renderer["app/page.tsx — Next.js UI<br/>запись, лента диалога"]
        Main --> Policy
        Main -->|loadURL 127.0.0.1:8080| Renderer
    end

    subgraph Server [server/ — Go]
        Mux["main.go<br/>GET /healthz, POST /v1/turns,<br/>статика desktop/out"]
        Turns["turns.go<br/>разбор multipart, история,<br/>ошибки → HTTP"]
        Groq["groq.go<br/>Transcribe / Reply"]
        Fake["e2e_ai_fake.go<br/>подмена ИИ для E2E"]
        Mux --> Turns --> Groq
        Turns -.-> Fake
    end

    Renderer -->|"POST /v1/turns (аудио + история)"| Mux
    Renderer -->|GET /healthz| Mux
    Groq -->|"audio → текст"| GroqAPI[(Groq API<br/>whisper / LLM)]
    Groq -->|"история + текст → ответ"| GroqAPI
    Mux -->|статика| Renderer
```

## Поток одной реплики

1. Пользователь зажимает пробел (или кнопку) и говорит.
2. При отпускании `app/page.tsx` отправляет аудио и историю диалога на `POST /v1/turns`.
3. Go-сервер проверяет запрос, отбрасывает тишину и отправляет аудио в Groq для распознавания.
4. Затем сервер отправляет в Groq текст и историю, получает ответ Buddy и возвращает транскрипт и ответ клиенту.

## Запуск

`npm start` (из корня проекта) собирает UI и Electron-код, собирает Go-сервер, запускает его и открывает окно Electron.

## Безопасность

- `GROQ_API_KEY` читается из `.env` только на стороне Go; в окне его нет.
- Микрофон разрешён только для локального адреса приложения.
- Навигация и открытие новых окон из окна Electron заблокированы.

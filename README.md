# Buddy

Buddy — десктопное приложение для практики разговорного английского. Зажмите пробел, скажите фразу и отпустите: в ленте появятся транскрипт и ответ Buddy на английском. Вместо пробела можно использовать кнопку записи. Аудио распознаётся в Groq; для ответа туда передаются транскрипт и история текущего разговора. Выбранный текстовый ответ можно отдельно озвучить через ElevenLabs.

[Будущие улучшения Buddy](tasks.md) — 20 идей с оценками сложности, критериями приёмки и диаграммой зависимостей.

## Структура репозитория

- `desktop/` — окно Electron (`main/`) и интерфейс на Next.js (`app/`).
- `server/` — Go-бэкенд: принимает запись и историю диалога, обращается к Groq и по запросу озвучивает выбранный текстовый ответ через ElevenLabs.
- `e2e/` — сквозные тесты Playwright и Docker-образ для запуска под Linux.
- `openspec/` — спецификации продукта и архив изменений.

## Запуск на macOS и Linux

Нужны Node.js 22.x, Go 1.25.x, `ffmpeg` в `PATH` и микрофон. На macOS `ffmpeg` можно установить через `brew install ffmpeg`, на Ubuntu — через `sudo apt install ffmpeg`. Для запуска окна на Linux нужна графическая сессия и системные библиотеки Electron; [список пакетов для Ubuntu 22.04](.github/workflows/pr.yml) используется в CI. Выполняйте команды ниже из корня проекта на той системе, где будете запускать Buddy: `npm ci` устанавливает Electron для текущей ОС.

1. Создайте ключ в [Groq Console → API Keys](https://console.groq.com/keys). Скопируйте шаблон командой `cp -n .env.example .env` и заполните `GROQ_API_KEY` в `.env`. Не добавляйте ключ в Git.
2. Для облачного озвучивания создайте API key в ElevenLabs и заполните `ELEVENLABS_API_KEY` и `ELEVENLABS_VOICE_ID` в том же `.env`; `ELEVENLABS_MODEL_ID` необязателен и по умолчанию равен `eleven_multilingual_v2`. Настройки читает только Go-сервис. Не задавайте TTS-ключ как `NEXT_PUBLIC_*` и не включайте его в клиентскую сборку. При пустых переменных текстовые ответы и остальной разговор продолжают работать, а озвучивание сообщает, что провайдер не настроен.
3. Один раз установите зависимости: `npm ci --prefix desktop`.
4. Из корня проекта выполните `npm start`. Команда соберёт приложение, запустит Go-сервис и откроет окно Buddy.

Для синтеза Go-сервис отправляет только текст выбранного ответа Buddy на `POST /v1/speech` в ElevenLabs и получает аудио `audio/mpeg`. Транскрипт, история разговора и запись с микрофона в этот запрос не входят. Повтор уже загруженной реплики использует аудио в памяти приложения, не отправляя текст повторно.

Убедитесь, что выбранный в системе микрофон доступен приложению; если система запросит разрешение на запись, предоставьте его. Для выхода нажмите `Ctrl+C` в терминале или завершите приложение (`⌘Q` на macOS). Запущенный им сервер остановится автоматически.

## Проверки

Ключ Groq для автоматических тестов не нужен. Если Buddy запущен, остановите его Go-сервис перед E2E: тест сам занимает порт `8080`.

```sh
(cd server && go test ./...)
(cd desktop && npm ci && npm run build)
(cd e2e && npm ci && npm run check:spec && npm test)
```

На Linux без экрана вместо `npm test` используйте `xvfb-run -a npm test`.

### Как записать видео без видимого окна

**На macOS** запустите Docker Desktop и выполните из корня проекта:

```sh
docker build -f e2e/Dockerfile -t buddy-e2e:local .
mkdir -p e2e/test-results/video "$HOME/Library/Caches/buddy-playwright-linux"
docker run --init --rm --shm-size=1g \
  -v "$PWD/e2e/test-results/video:/videos" \
  -v "$HOME/Library/Caches/buddy-playwright-linux:/home/node/.cache/ms-playwright" \
  -e BUDDY_E2E_DEMO=1 -e BUDDY_E2E_VIDEO_DIR=/videos \
  buddy-e2e:local sh -ec 'npx --no-install playwright install ffmpeg && xvfb-run -a npm test -- --grep "\[SD-"'
```

Окно откроется только на виртуальном экране Linux внутри контейнера. Ролики появятся на Mac в `e2e/test-results/video/`. Для повторной записи без изменений достаточно `docker run`; после изменения кода пересоберите образ. Устанавливать Xvfb на Mac или передавать `.env` не нужно.

**На Linux** с Xvfb после сборки `desktop` и установки зависимостей `e2e` выполните из корня:

```sh
cd e2e
npx --no-install playwright install ffmpeg  # один раз: видеокодер Playwright
BUDDY_E2E_DEMO=1 BUDDY_E2E_VIDEO_DIR="$PWD/test-results/video" \
  xvfb-run -a npm test -- --grep '\[SD-'
```

Xvfb даёт Electron виртуальный экран. Playwright сам выполняет сценарии с небольшим замедлением (`slowMo: 150` мс) и записывает окно в `e2e/test-results/video/e2e-SD-*.webm`. Физический микрофон и ключ Groq не нужны. Для pull request это делает [GitHub Actions](.github/workflows/pr.yml).

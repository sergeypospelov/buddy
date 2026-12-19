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

## HTTPS-бэкенд

`server/Dockerfile` собирает статический интерфейс и Go API в одном образе. В runtime-образ входят `ffmpeg` и корневые сертификаты; контейнер слушает `PORT` (по умолчанию `8080`) и отдаёт health check на `/healthz`. Платформа должна завершать публичный TLS и направлять HTTPS-трафик на внутренний HTTP-порт контейнера.

Локально проверьте образ без провайдерских ключей:

```sh
docker build -f server/Dockerfile -t buddy-backend:local .
docker run --rm -p 8080:8080 buddy-backend:local
curl --fail http://127.0.0.1:8080/healthz
```

Для обработки речи хост должен передавать `GROQ_API_KEY` как runtime secret. Для синтеза ответа дополнительно задайте серверу `ELEVENLABS_API_KEY` и `ELEVENLABS_VOICE_ID`; `ELEVENLABS_MODEL_ID` необязателен. Не передавайте эти значения как Docker build arguments, не помещайте их в репозиторий и не задавайте их для Electron. Без `GROQ_API_KEY` health check продолжает работать, а запрос речи возвращает общую ошибку upstream без вывода ключа.

Для аккаунтных разговоров настройте `DATABASE_URL` и переменные OIDC из [руководства по аккаунтам](docs/account-authentication.md). Исходные аудиозаписи хранятся в закрытом S3-совместимом bucket: передайте серверу runtime secrets `BUDDY_AUDIO_S3_ENDPOINT`, `BUDDY_AUDIO_S3_BUCKET`, `BUDDY_AUDIO_S3_REGION`, `BUDDY_AUDIO_S3_ACCESS_KEY` и `BUDDY_AUDIO_S3_SECRET_KEY`. Bucket должен оставаться приватным; Buddy выдаёт аудио только через авторизованный поток и не создаёт публичные или долгоживущие ссылки. Для локальной разработки без S3 задайте постоянный каталог `BUDDY_AUDIO_DIR`; его права ограничиваются пользователем сервиса. Не используйте эфемерный файловый диск для продакшн-развёртывания.

Чтобы запустить Electron против опубликованного сервиса без локального Go-процесса, сначала соберите приложение, затем задайте Electron runtime origin:

```sh
npm run build --prefix desktop
BUDDY_BACKEND_ORIGIN=https://buddy.example npm start --prefix desktop
```

Удалённый origin обязан использовать HTTPS. HTTP разрешён только для loopback разработки (`localhost`, `127.0.0.0/8` или `::1`). Electron отправляет исходную запись на тот же origin через `/v1/turns`; транскрипт, ответ и provider credentials остаются в серверном потоке. При неверном `BUDDY_BACKEND_ORIGIN` Electron показывает ошибку конфигурации и закрывается. Без `BUDDY_BACKEND_ORIGIN` остаётся локальный origin `http://127.0.0.1:8080`.

Облачную проверку нужно выполнить после выбора хостинга и настройки runtime secrets: откройте HTTPS origin в браузере или Electron на компьютере без локального Go-сервиса, разрешите микрофон, отправьте короткую реплику и проверьте транскрипт и ответ. Без ключа Groq `/healthz` остаётся доступен, а запрос речи получает безопасную общую ошибку. В этом workspace публичный хостинг не выбран и живой voice smoke check не запускался.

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

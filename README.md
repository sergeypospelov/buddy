# Buddy

Buddy — десктопное приложение для практики разговорного английского. Зажмите пробел, скажите фразу и отпустите: в ленте появятся транскрипт и ответ Buddy на английском. Вместо пробела можно использовать кнопку записи. Аудио распознаётся в Groq; для ответа туда передаются транскрипт и история текущего разговора.

[Будущие улучшения Buddy](tasks.md) — 20 идей с оценками сложности, критериями приёмки и диаграммой зависимостей.

## Структура репозитория

- `desktop/` — окно Electron (`main/`) и интерфейс на Next.js (`app/`).
- `server/` — Go-бэкенд: принимает запись и историю диалога, обращается к Groq.
- `e2e/` — сквозные тесты Playwright и Docker-образ для запуска под Linux.
- `openspec/` — спецификации продукта и архив изменений.

## Запуск на macOS и Linux

Нужны Node.js 22.x, Go 1.25.x, `ffmpeg` в `PATH` и микрофон. На macOS `ffmpeg` можно установить через `brew install ffmpeg`, на Ubuntu — через `sudo apt install ffmpeg`. Для запуска окна на Linux нужна графическая сессия и системные библиотеки Electron; [список пакетов для Ubuntu 22.04](.github/workflows/pr.yml) используется в CI. Выполняйте команды ниже из корня проекта на той системе, где будете запускать Buddy: `npm ci` устанавливает Electron для текущей ОС.

1. Создайте ключ в [Groq Console → API Keys](https://console.groq.com/keys). Скопируйте шаблон командой `cp -n .env.example .env` и заполните `GROQ_API_KEY` в `.env`. Не добавляйте ключ в Git.
2. Один раз установите зависимости: `npm ci --prefix desktop`.
3. Из корня проекта выполните `npm start`. Команда соберёт приложение, запустит Go-сервис и откроет окно Buddy.

Убедитесь, что выбранный в системе микрофон доступен приложению; если система запросит разрешение на запись, предоставьте его. Для выхода нажмите `Ctrl+C` в терминале или завершите приложение (`⌘Q` на macOS). Запущенный им сервер остановится автоматически.

Для озвучивания ответов установите на сервере `espeak-ng` (на macOS — `brew install espeak-ng`, на Ubuntu — `sudo apt install espeak-ng`). Во время записи приложение отправляет промежуточные фрагменты в Groq для черновика примерно каждые четыре секунды. При отмене фрагменты, уже переданные в обработку, отозвать нельзя.

Для подключения Electron к своему доверенному HTTPS-серверу Buddy без локального Go запустите после установки зависимостей:

```sh
BUDDY_HTTPS_ORIGIN=https://buddy.example.org npm start --prefix desktop
```

Замените пример своим адресом без пути и завершающего слеша. Окно загружает интерфейс с этого сервера и разрешает ему доступ к микрофону.

## Проверки

Проверки экспорта, цитат, временных меток и частоты ошибок на Node.js 22.13+ запускаются из корня командой `node --experimental-strip-types --test desktop/practice.test.mjs`.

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


## Развёртывание Buddy на бесплатных тарифах

1. Создайте отдельный проект Supabase Free. В SQL Editor один раз выполните [server/schema.sql](server/schema.sql). Проверьте, что бакет recordings закрытый. База хранит текст, настройки, разбор и пути к объектам. Доступ ограничивают политики по идентификатору пользователя.
2. В Supabase Auth включите вход по почте. При стандартном шаблоне скопируйте адрес ссылки из письма без перехода по ней, вставьте его в поле «Ссылка или код из письма» в Buddy и нажмите «Войти». Если настроена отправка цифрового кода, введите его в то же поле. Не передавайте ссылку другим людям. Для проверки со стандартной почтовой службой используйте адрес участника команды проекта. Доставка писем сторонним пользователям может потребовать отдельного SMTP.
3. Подключите ветку `feature/buddy-tasks` к Render как Blueprint по [render.yaml](render.yaml). Перед созданием убедитесь, что выбран только один бесплатный Web Service. Если предлагается платный ресурс, отмените создание.
4. В Render укажите `NEXT_PUBLIC_SUPABASE_URL` без завершающего слеша и публичный `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` с префиксом `sb_publishable_`. Оба значения нужны при сборке и запуске. Не используйте service_role. Добавьте `GROQ_API_KEY` только в окружение сервера. Не сохраняйте ключи в Git. После изменения публичных параметров пересоберите сервис.
5. Проверьте /healthz, откройте HTTPS-адрес, войдите по коду и разрешите микрофон. Сохраните настройки и разговор с разбором. На втором устройстве войдите тем же аккаунтом, откройте запись, прослушайте и продолжите диалог. Проверьте, что другой аккаунт его не видит. Удалите разговор и обновите историю на втором устройстве.
6. Для локальной проверки логики выполните `node --experimental-strip-types --test desktop/*.test.mjs` на Node.js 22.13+. Тест облачного клиента использует имитацию API и не проверяет действующие политики PostgreSQL.

### Вход через Google

В Google Cloud создайте OAuth-клиент типа Web application. В Authorized JavaScript origins укажите HTTPS-адрес Buddy без завершающего слеша. В Authorized redirect URIs укажите адрес обратного вызова из панели Supabase Auth для Google. Включите Google в Supabase, сохраните там Client ID и Client Secret. Секрет не нужен клиенту или репозиторию.

В Supabase URL Configuration задайте Site URL равным HTTPS-адресу Buddy. В Redirect URLs добавьте этот же адрес с завершающим слешем и `http://127.0.0.1:49189/callback/*` для Electron. В режиме Testing добавьте адреса проверяющих в Test users в Google Cloud. Откройте веб-версию или Electron с BUDDY_HTTPS_ORIGIN, выберите «Войти через Google». Для Electron завершите вход в системном браузере и вернитесь к приложению.

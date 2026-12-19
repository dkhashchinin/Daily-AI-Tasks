# Мобильное приложение (Android APK)

## Что внутри

- Expo SDK 54, React Native 0.81, TypeScript strict.
- Тот же `@investai/api-client`, что и в вебе (архитектурный тест следит за этим).
- `EXPO_PUBLIC_API_URL` — базовый URL API, зашивается на этапе сборки Metro
  (`process.env.EXPO_PUBLIC_API_URL`); при отсутствии — `http://10.0.2.2:3000`
  (localhost хоста из Android-эмулятора).

## Локальный запуск

```bash
corepack enable
pnpm install
pnpm --filter @investai/mobile start   # Metro; эмулятор/устройство отдельно
```

Проверки без эмулятора: `pnpm --filter @investai/mobile typecheck` и `test`
(валидация app.json/eas.json).

## Сборка APK через EAS (выполнено, проверено)

1. Аккаунт Expo: `npx eas login` (или `EXPO_TOKEN` в CI/локально).
2. Проект привязан к EAS: `@dkhashchinin/investai`
   (https://expo.dev/accounts/dkhashchinin/projects/investai), projectId
   зашит в `apps/mobile/app.json` → `extra.eas.projectId`.
3. Профили в `apps/mobile/eas.json`:
   - `preview` — **APK** для установки напрямую (`buildType: apk`),
     `EXPO_PUBLIC_API_URL=http://77.95.201.172` (прод-API);
   - `production` — app-bundle для Google Play.
4. Сборка (токен нужен с правами владельца проекта):
   ```bash
   cd apps/mobile
   set EXPO_TOKEN=<токен>
   npx eas-cli build -p android --profile preview --non-interactive --no-wait
   npx eas-cli build:list --platform android --limit 1 --json   # статус/artifacts.buildUrl
   ```
   Фактический результат 2026-12-18: сборка FINISHED, APK 54 МБ
   (`investai-preview.apk` в корне task-31, в git не хранится — `*.apk`
   в .gitignore). Установка: передать файл на телефон и открыть
   (разрешить установку из неизвестных источников).

## Сборка APK из GitHub Actions

Workflow `.github/workflows/mobile-android.yml`:
- триггеры: ручной запуск или тег `mobile-v*`;
- требует секрет `EXPO_TOKEN`;
- делает typecheck + конфиг-проверку, запускает `eas build` (preview),
  дожидается сборки, скачивает APK и загружает его артефактом джобы
  (`investai-preview-apk`).

## Отладка API с эмулятора

- Android-эмулятор: API на хосте доступен по `http://10.0.2.2:3000`.
- Реальное устройство в той же Wi-Fi сети: `http://<IP-вашей-машины>:3000`
  (запустите API с `--host`: Metro и dev-сервер это умеют, NestJS слушает 0.0.0.0
  по умолчанию).

## Cleartext HTTP (важно)

Прод-API работает по `http://` (нет домена), а Android 9+ блокирует cleartext
по умолчанию. Поле `android.usesCleartextTraffic` в app.json SDK 54 **не**
применяет (проверено: в APK атрибут отсутствовал), нужен официальный плагин:

```json
"plugins": [["expo-build-properties", { "android": { "usesCleartextTraffic": true } }]]
```

Проверка результата: распаковать APK и убедиться, что в
`AndroidManifest.xml` (UTF-16LE) есть `usesCleartextTraffic` и
`android.permission.INTERNET`, а в `assets/index.android.bundle` — адрес
API. При переходе на HTTPS (домен) плагин-настройку можно убрать.

## Что не сделано (честно)

- iOS-сборка и публикация в сторы — вне рамок задачи.
- Прогон запроса на реальном телефоне требует установки APK вручную
  (автотестов на устройстве нет); сетевой слой идентичен вебу — тот же
  api-client, тот же контракт, проверено компиляцией Hermes-бандла
  (docs/verification.md).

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

## Сборка APK через EAS

1. Аккаунт Expo: `npx eas login` (или `EXPO_TOKEN` в CI).
2. Профили в `apps/mobile/eas.json`:
   - `preview` — **APK** для установки напрямую (`buildType: apk`);
   - `production` — app-bundle для Google Play.
3. В `eas.json` замените `EXPO_PUBLIC_API_URL` на публичный адрес вашего API
   (по умолчанию стоит плейсхолдер `https://REPLACE-WITH-YOUR-DOMAIN`).
4. Сборка:
   ```bash
   cd apps/mobile
   eas build --platform android --profile preview
   ```
   Готовый APK появится в EAS UI и/или придёт ссылкой.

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

## Что не сделано (честно)

- iOS-сборка и публикация в сторы — вне рамок задачи.
- EAS-сборка не выполнялась в этой среде: нет `EXPO_TOKEN`. Конфигурация
  (`eas.json`, workflow) готова и провалидирована локально, но сам APK
  должен собрать CI/EAS — см. docs/verification.md.

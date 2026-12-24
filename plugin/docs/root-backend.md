# Локальное реле Codex App Server

Стандартная установка запускает Codex от пользователя Telegram-моста. Реле подключает мост к отдельному Codex App Server, запущенному администратором под `root` на том же Linux-сервере. Используйте приватный Unix-сокет для одного моста и доверенного пользователя службы. App Server должен видеть тот же `/run`, что и реле.

## Установка

1. Выполните команды из корня репозитория. Храните установленные скрипты в каталоге, который может изменять только `root`.

   ```bash
   sudo apt install -y python3 python3-websockets
   sudo install -d -o root -g root -m 0755 /usr/libexec/krotov-plugin
   sudo install -o root -g root -m 0755 plugin/scripts/codex-root-relay.py plugin/scripts/codex-root-health.py /usr/libexec/krotov-plugin/
   sudo install -o root -g root -m 0644 plugin/scripts/root_backend.py /usr/libexec/krotov-plugin/
   sudo install -d -o root -g root -m 0755 /etc/krotov-plugin
   sudo test -e /etc/krotov-plugin/root-backend.json || sudo install -o root -g root -m 0600 examples/root-backend.json.example /etc/krotov-plugin/root-backend.json
   sudoedit /etc/krotov-plugin/root-backend.json
   ```

2. Укажите абсолютные пути своей установки. `socket` указывает на Unix-сокет вашего Codex App Server. `workspace` совпадает с `TELEGRAM_WORKSPACE_ROOT`. `telegram_inbox` совпадает с `inbox` внутри `TELEGRAM_STATE_DIR`. Для путей используйте результат `realpath`. Каталог сокета должен быть закрыт от записи пользователя моста. В `restart_unit` оставьте `null` или укажите точное имя одной службы systemd, если реле должно иметь право её перезапустить.

3. Через `visudo` разрешите пользователю моста запуск только установленного реле без аргументов. Замените `BRIDGE_USER` на имя этого пользователя.

   ```sudoers
   BRIDGE_USER ALL=(root) NOPASSWD: /usr/libexec/krotov-plugin/codex-root-relay.py ""
   ```

4. Добавьте строки в свои локальные `plugin/.env`, затем выполните `bun run doctor` из `plugin/` от пользователя моста. После успешной проверки перезапустите Telegram-мост и отправьте ему обычное сообщение.

   ```dotenv
   KROT_CODEX_APPROVALS=1
   KROT_CODEX_PROXY=/usr/libexec/krotov-plugin/codex-root-relay.py
   ```

Фото проходят через временные копии в закрытом каталоге реле. Допускается до 20 МиБ на файл, до 128 файлов и до 128 МиБ на одно соединение с App Server. Копии удаляются при закрытии соединения.

## Режим без карточек

Для выделенного реле задайте `"approval_policy": "never"` в его локальном JSON и `KROT_CODEX_PROXY_APPROVAL_POLICY=never` в `plugin/.env`. Мост использует этот явный выбор вместо `KROT_CODEX_APPROVALS` и `KROT_CODEX_APPROVAL_MODE`. Значение реле по умолчанию — `"on-request"`.

Обновите скрипты реле и мост вместе, затем перезапустите мост. Штатный `./update.sh` читает и сохраняет `plugin/.env`. При собственной схеме обновления можно задать переменную в окружении службы. Песочница встроенного реле остаётся `workspace-write`. Если отдельный хук Codex сам требует согласования, настройте его отдельно для этого App Server.

При обновлении с версии без выбора уровня рассуждений сначала установите актуальный `codex-root-relay.py` из репозитория по пути действующего реле. Затем перезапустите Telegram-мост с новой версией плагина.

## Проверка и мониторинг

Проверка сокета из административной сессии выполняется командой `sudo /usr/libexec/krotov-plugin/codex-root-health.py --probe`.

Для регулярной проверки установите шаблоны таймера. Если в конфиге указано имя службы, монитор перезапустит её после двух неудачных проверок подряд. При `restart_unit: null` монитор только проверяет доступность сокета.

```bash
sudo install -o root -g root -m 0644 examples/krot-codex-health.service examples/krot-codex-health.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now krot-codex-health.timer
```

Профиль агента, токен Telegram и рабочие данные хранятся на сервере пользователя. В каталоге `examples/` лежит конфиг с вымышленными путями.

## Проверка результатов и памяти

Без дополнительной настройки проверка и обучение используют локальный Codex пользователя моста. Если вход через ChatGPT выполнен только на выделенном сервере, можно направить анализ в этот же App Server через отдельный Unix-сокет. Он принимает только запросы проверки итога, короткого ответа и самообучения. Каждая проверка создаёт временный диалог только для чтения с отключёнными инструментами и MCP. Модель выбирает сервер. Доступ к основному сокету и файлам входа пользователю бота не требуется.

Сначала установите реле и настройте `root-backend.json` по инструкции выше. Серверный сокет должен быть виден из изолированной службы, по умолчанию в `/run`. Для установки из корня репозитория выполните команды ниже. В файле `krotov-review.socket` замените `BRIDGE_USER` на выделенного пользователя моста до запуска. Отдельным владельцам нужны разные сокеты и конфигурации.

```bash
sudo install -o root -g root -m 0644 plugin/scripts/codex-review.py /usr/libexec/krotov-plugin/
sudo install -o root -g root -m 0644 examples/krotov-review@.service examples/krotov-review.socket /etc/systemd/system/
sudoedit /etc/systemd/system/krotov-review.socket
sudo systemctl daemon-reload
sudo systemctl enable --now krotov-review.socket
sudo systemctl is-active krotov-review.socket
```

В приватном `plugin/.env` укажите `KROT_CODEX_REVIEW_SOCKET=/run/krotov-review.sock`. Мосту нужен сокет с режимом `0600`, принадлежащий пользователю службы. Выполните `bun run doctor` из каталога `plugin` и перезапустите мост. Проверьте обычное многошаговое поручение и наличие записи `Task outcome checked` в журнале. При ошибке проверьте журнал экземпляра `krotov-review@*.service` и вход на сервере. Отключение этой интеграции требует убрать переменную сокета и перезапустить мост. Для локальных проверок потребуется вход через CLI.

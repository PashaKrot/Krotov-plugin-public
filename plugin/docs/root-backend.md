# Локальное реле Codex App Server

## Администратор для пары ботов

Сначала установите помощника с `--profile assistant` и проверьте его в Telegram. Запишите логин Linux помощника. Для администратора нужны второй бот, другой пользователь моста, отдельный клон и явное согласие владельца на полный доступ к серверу. Оба Telegram-моста запускаются от обычных пользователей. Только исполнитель администратора работает от root.

**Риск.** Любой, кто получит управление учётной записью моста администратора или его личкой, потенциально может выполнять команды от root. Защитите Telegram, ограничьте права на домашние папки обоих пользователей и сохраните независимый вход по SSH. Помощник не должен иметь доступа к сокету, профилю, рабочей папке, токену или правам sudo администратора.

### 1. Подготовьте исполнителя

Административные команды выполняйте из отдельной доверенной сессии. Используйте проверенную копию исходников, недоступную для записи обоим ботам. Установите Codex CLI для сервера в каталог, который может менять только root. В шаблоне службы указан `/usr/local/bin/codex`. Проверьте путь к исполняемому файлу, его зависимости и все родительские каталоги. Если путь отличается, замените его в локальном юните и в команде входа. Убедитесь через `codex app-server --help`, что версия поддерживает `--listen unix://PATH`.

Далее приведены команды для новой установки из корня репозитория. При совпадении имён с существующей службой или конфигурацией остановитесь и проверьте, кому они принадлежат. Не заменяйте действующее реле или существующие настройки.

```bash
sudo apt install -y python3 python3-websockets sudo
sudo install -d -o root -g root -m 0700 /var/lib/krotov-admin-codex /var/lib/krotov-admin-codex/.codex
sudo env HOME=/var/lib/krotov-admin-codex CODEX_HOME=/var/lib/krotov-admin-codex/.codex /usr/local/bin/codex login --device-auth
sudo install -o root -g root -m 0644 examples/krotov-admin-codex.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now krotov-admin-codex.service
sudo systemctl is-active krotov-admin-codex.service
```

[Шаблон службы](../../examples/krotov-admin-codex.service) создаёт закрытый каталог для Unix-сокета. Не публикуйте его в сети. Вход в ChatGPT завершает владелец. Не копируйте файлы авторизации помощника. Для локальных дополнительных проверок моста его собственный пользователь также должен иметь доступ к Codex CLI.

### 2. Свяжите администратора с помощником

```bash
sudo install -d -o root -g root -m 0755 /usr/libexec/krotov-plugin /etc/krotov-plugin
sudo install -o root -g root -m 0755 plugin/scripts/codex-root-relay.py plugin/scripts/codex-root-health.py plugin/scripts/assistant-control.py /usr/libexec/krotov-plugin/
sudo install -o root -g root -m 0644 plugin/scripts/root_backend.py /usr/libexec/krotov-plugin/
sudo test -e /etc/krotov-plugin/root-backend.json || sudo install -o root -g root -m 0600 /dev/null /etc/krotov-plugin/root-backend.json
sudoedit /etc/krotov-plugin/root-backend.json
```

Заполните новый файл. Замените три значения в угловых скобках до сохранения. Для `workspace` укажите абсолютный путь к рабочей папке **администратора**. Для `telegram_inbox` нужен путь к `inbox` в каталоге состояния **администратора**. При стандартных путях выполните `realpath -m "$HOME/krotov-workspace" "$HOME/.local/state/krotov-plugin/inbox"` под пользователем моста администратора. В `assistant_user` укажите логин Linux **помощника**, под которым работает его пользовательская служба.

```json
{
  "socket": "/run/krotov-admin-codex/app-server.sock",
  "workspace": "<ADMIN_WORKSPACE>",
  "telegram_inbox": "<ADMIN_INBOX>",
  "restart_unit": null,
  "approval_policy": "never",
  "sandbox": "danger-full-access",
  "assistant_user": "<ASSISTANT_LOGIN>"
}
```

Эта конфигурация разрешает исполнителю полноценное администрирование сервера. Поле `assistant_user` задаёт цель утилиты восстановления. Оно не ограничивает остальные полномочия root. Сохраните файл с владельцем root и правами `0600`. Убедитесь, что `sudo /usr/libexec/krotov-plugin/codex-root-health.py --probe` сообщает о доступности сервера.

Через `sudo visudo -f /etc/sudoers.d/krotov-admin-relay` разрешите **только пользователю моста администратора** запуск установленного реле без аргументов. Подставьте его логин вместо `ADMIN_BRIDGE_USER`. Помощнику не выдавайте это правило.

```sudoers
ADMIN_BRIDGE_USER ALL=(root) NOPASSWD: /usr/libexec/krotov-plugin/codex-root-relay.py ""
```

Проверьте синтаксис через `sudo visudo -c`. Реле сверяет настройки с закрытым файлом и проверяет UID исполнителя на Unix-сокете. Одного изменения `.env` для получения роли недостаточно.

### 3. Установите второй мост

Вернитесь в сеанс пользователя моста администратора и продолжите [связывание с Telegram](../../INSTALL-WITH-AGENT.md#2-свяжи-личку-telegram) с `--profile admin`. В интерактивном режиме из корня его копии выполните `./install.sh --profile admin --start`. Установщик добавит [правила диагностики](../../examples/ADMIN.md) в новый профиль. Существующий профиль сохраняется, при необходимости перенесите в него правила отдельно.

Если doctor отклонил конфигурацию, устраните причину и повторите `./install.sh --start` без флага профиля при наличии готового `plugin/.env`. Не запускайте локальную копию вместо реле, чтобы обойти ошибку проверки.

## Проверка восстановления

1. Убедитесь, что оба бота ответили владельцу. Попросите администратора выполнить `id -u` и `/usr/libexec/krotov-plugin/assistant-control.py status`. Ожидается UID 0 и `ActiveState=active`. Сверьте `MainPID` с `systemctl --user show krotov-telegram.service -p MainPID` от пользователя помощника. У помощника `id -u` должен вернуть ненулевой UID.
2. Когда новый помощник свободен, в рамках согласованной проверки попросите администратора выполнить `/usr/libexec/krotov-plugin/assistant-control.py restart`, затем ещё раз `status`. Проверьте смену PID и активное состояние. Для запуска остановленной службы есть действие `start`. Утилита всегда обращается к пользовательской службе `krotov-telegram.service`, предварительно переключая команду systemd на пользователя помощника.
3. Проверьте обычный ответ помощника в личке после перезапуска. При отказе проверьте `loginctl show-user` для помощника, его пользовательский systemd и `bun run doctor` из его каталога `plugin/` **от его пользователя**. Не запускайте от root программы из домашней папки помощника. Для исправления конфигурации сначала сохраните резервную копию с исходными правами и не выводите секреты.
4. Это восстановление по поручению владельца. Отдельный таймер ниже следит за сокетом самого App Server. Он не следит за ответами второго бота. Если администратор недоступен, используйте независимый вход по SSH.

## Совместимость с предыдущими установками

[Прежний шаблон](../../examples/root-backend.json.example) продолжает работать с `workspace-write`. Одно поле `approval_policy=never` отключает запросы, сохраняя песочницу. Отсутствие `sandbox` сохраняет прежний режим. Для действующих установок не включайте права root при обычном обновлении. Обновляйте реле и мост согласованно.

Фото проходят через временные копии в закрытом каталоге реле. Допускается до 20 МиБ на файл, до 128 файлов и до 128 МиБ на одно соединение с App Server. Копии удаляются при закрытии соединения.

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

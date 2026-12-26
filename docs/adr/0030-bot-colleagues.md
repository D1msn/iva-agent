# Коллеги Ивы — отдельные боты Telegram в одном процессе

Решение владельца 26.11.2026 (нить `thr_f5w4ebcp5s`): вместо тем в одном чате Иву дополняют
отдельные боты Telegram — **Colleague (коллега)** со своей ролью, своей моделью и своей
перепиской, общей памятью Vault и общими инструментами Ивы. Все боты работают в **одном
процессе** Ивы («Один процесс на всех»).

Этот ADR фиксирует архитектурную границу шага 1/6 (приём и отправка от нескольких ботов) и
полную опись всех мест чтения `TELEGRAM_BOT_TOKEN` до первой правки кода.

## Что решено

1. **Механизм живёт во встроенном коде (Authored tree + Bridge), а не плагином.**
   Приём обновлений Telegram (`scripts/poller/`) и Channel (`agent/channels/telegram.ts`) живут
   во встроенном коде Ивы; формат Agent Plugins (ADR-0008, ADR-0009) добавляет скиллы, MCP и
   сервисы, но не расширяет транспортный Channel и Bridge. Выносить многоботовый приём в
   плагин значило бы завести второй транспортный шов в обход Inbound pipeline и Outbox
   (`docs/philosophy.md` §2).

2. **Токены коллег хранятся рядом с токеном Ивы в её секретах.**
   Токены коллег лежат в `.env` (права `0600`, вне git, в `.gitignore`) в переменной
   `TELEGRAM_COLLEAGUE_BOT_TOKENS` рядом с `TELEGRAM_BOT_TOKEN`. Формат значения — список
   записей через запятую (`<токен>` или `<username>=<токен>`), совместимый с общим подмножеством
   `node --env-file` и systemd `EnvironmentFile=` без кавычек и `#`. Переменная внесена в
   `agent/skills/security-defense/outbound-sensitive-keys.json`, а каждый отдельный токен
   коллеги дополнительно вырезается outbound-Gate (`agent/lib/security-gate.ts`) и проверкой
   вложений (`agent/tools/send_file.ts`).

3. **Один процесс Bridge и один замок на всех ботов, свой offset на каждого бота.**
   Процесс `telegram-poll` по-прежнему держит один общепользовательский замок
   (`acquireTelegramProcessLock`). Основной бот Ивы сохраняет `data/telegram-offset.json` и
   `data/telegram-backlog-drop.json` без изменений; каждый коллега ведёт собственный offset в
   `data/telegram-offsets.d/<botId>.json`. Опрос ботов идёт независимыми
   асинхронными циклами внутри одного процесса: задержка, сетевой сбой или 409-конфликт одного
   бота не задерживают опрос и приём сообщений другого.

   **Первый запуск коллеги — не первый запуск установки.** У основного бота первый запуск
   установки один раз подтверждает старый install-backlog (`drop_pending_updates=true` и
   fast-forward); у коллеги первый запуск совпадает с включением опции владельцем, поэтому
   его очередь — это свежие сообщения владельца, отправленные, пока опция была выключена.
   Эти сообщения нельзя молча стирать. Ленивая инициализация коллеги всегда вызывает
   `deleteWebhook` с `drop_pending_updates=false`, никогда не делает fast-forward и при
   отсутствии cursor-файла сохраняет offset `0`: первый обычный `getUpdates` забирает всю
   сохранённую Telegram-очередь и дальше подтверждает апдейты только после durable admit.
   Маркер backlog-drop коллеге не нужен: он существует только чтобы не повторить разрушительный
   drop первой установки, а у коллеги такого drop нет. Существующий cursor означает обычный
   resume без каких-либо признаков первого запуска.

4. **Сквозная метка бота и изоляция ключей.**
   Входящий апдейт коллеги помечается полем конверта `iva_bot_id` (добавлено в
   `TELEGRAM_MESSAGE_ENVELOPE_KEYS`) и передаётся в Channel также заголовком
   `X-Iva-Telegram-Bot-Id`. Ключи inbox, очереди, Chat record (`run-status.d/`), дедупликации
   (`completed-updates.<botId>.json`) и сессии Eve (`from(address)`) для коллеги получают
   префикс `bot:<botId>:`, поэтому личный чат владельца (где `chat.id === user.id`) и общие
   группы двух ботов не сталкиваются ни в очередях, ни в сессиях. Для основного бота Ивы
   (и без коллег) все ключи и файлы остаются прежними.

5. **Исходящие вызовы идут токеном бота-адресата без правки `eve/`.**
   `eve/packages/eve/src/public/channels/telegram/api.ts` уже поддерживает динамический
   `credentials.botToken: () => string`. Channel передаёт поставщик токена поверх
   `AsyncLocalStorage` активного бота, сохраняя `botId` в `TelegramChannelState` сессии:
   любой ответ (Outbox, rich, widget, typing, draft, progress message, ошибки, callback ack,
   скачивание медиа и `send_file`) уходит от имени того бота, которому пришло сообщение.

6. **Опция по умолчанию выключена.**
   Без настроенных коллег (один `TELEGRAM_BOT_TOKEN`) поведение Bridge и Channel совпадает с
   одноботовым выпуском 0.5.15. В `data/settings.json` опция живёт под ключом
   `colleagues: { enabled: boolean, items: Record<botId, ColleagueEntry> }`
   (`agent/lib/colleagues.ts`), по умолчанию `enabled: false`. При выключенной опции Bridge не
   опрашивает ботов коллег и отбрасывает их апдейты, а Channel и диспетчер напоминаний не
   запускают ходы коллег.

7. **Роль, своя модель, своя переписка, общий Vault и свои расписания (шаг 2/6).**
   - Четыре базовые роли: `critic` (Критик), `programmer` (Программист), `researcher`
     (Исследователь), `secretary` (Секретарь). Роль инжектится динамической инструкцией
     `agent/instructions/01-colleague.ts` на каждый ход коллеги (без перезапуска).
   - У каждого коллеги свой провайдер из `MODEL_PROVIDER_NAMES` и своя модель; Ива предлагает
     модель под роль (`suggestColleagueModel`), а менять модель вправе и Ива (инструмент
     `colleague`, `agent/tools/colleague.ts` — запись только в личном чате владельца), и
     владелец (`iva colleague model <botId> <provider> <model>`).
   - Переписка коллеги изолирована от переписки Ивы в сессиях Eve (`bot:<botId>:…`) и не
     пишется в дневник Ивы `vault/daily/`; долговременная память Vault (`CORE.md`, `cards/`,
     `memory_search`, `write_card`) и полный набор инструментов Ивы общие.
   - Напоминания и расписания коллеги сохраняют необязательное поле `chat.botId` в
     `data/reminders.json` (для Ивы и прежних строк поле отсутствует): в срок
     `scripts/reminders/fire.ts` запускает ход с заголовком `X-Iva-Telegram-Bot-Id` (на модели
     и роли этого коллеги) и доставляет результат в его чат токеном его бота.

8. **Найм коллеги по ссылке с подтверждением владельца и случайным талисманом (шаг 3/6).**
   - Ива предлагает нанять коллегу через инструмент `colleague` (`action: "hire"`) или CLI
     `iva colleague hire <role>`, собирая ссылку Bot API 9.6
     `https://t.me/newbot/<бот Ивы>/<имя>bot?name=…` и сохраняя открытое предложение найма
     (`colleagues.pendingHires` в `data/settings.json`, TTL 24 ч). Бота Ива сама не создаёт —
     подтверждение всегда за владельцем в Telegram.
   - Основной цикл Bridge запрашивает `"managed_bot"` в `allowed_updates`. По приходе
     `managed_bot` (`scripts/poller/managed-bot.ts`) проверяет Allowlist владельца, получает
     токен через `getManagedBotToken`, атомарно записывает его в `.env`
     (`TELEGRAM_COLLEAGUE_BOT_TOKENS`, права `0600`), сохраняет роль/модель/имя в
     `data/settings.json`, ставит имя и описание роли (`setMyName`, `setMyDescription`,
     `setMyShortDescription`) и сразу запускает опрос нового коллеги в том же процессе Bridge.
     Канал Eve, `send_file` и outbound-Gate читают актуальный `TELEGRAM_COLLEAGUE_BOT_TOKENS`
     через `liveTelegramEnv` (`packages/telegram-bots/index.ts`), поэтому новый коллега
     принимает и отвечает без перезапуска сервисов.
   - Найм имеет durable журнал стадий `data/colleague-hires.d/<botId>.json` (права `0600`,
     без токена): решение о роли/модели/имени пишется до первого вызова Bot API, затем стадии
     `token -> profile -> settings -> completed` отмечают доведённые части. Временный сбой
     `getManagedBotToken` (тайм-аут, 429, 5xx) и сбои записи настроек повторяют управляющее
     событие конечное число раз. По исчерпании предела Bridge подтверждает событие и пишет
     строку с `update_id`. Фоновая сверка `reconcilePendingColleagueHires` доводит найм.
     Обработчик и сверка держат один замок на `botId` в процессе Bridge. Запись журнала
     сверяет `updateId` и исходную фазу. Фаза `completed` сохраняется до следующего события
     этого бота. Повторная доставка завершённого события не запускает опрос повторно
     и не отправляет второе уведомление.
     При сбое получения токена или ответе 401 на запись профиля сверка заново получает
     действующий токен. Если токен уже сохранён в `.env`, а запись новой фазы сорвалась,
     сверка продолжает с сохранённым токеном. При замене токена отметка с хешем в фазе
     `token` позволяет распознать, что `.env` уже содержит результат этого события.
     Модель двух писателей и их переходов проверяет `specs/ColleagueHireLock.tla`.
     Постоянный отказ Bot API 4xx терминален для этого события. При старте Bridge опрашивает
     только коллегу, у которого есть и токен, и complete-запись роли/модели в `data/settings.json`;
     одиночный токен от незавершённого найма опрос не начинает.
   - Аватарка коллеги — случайный талисман библиотеки `ip-as-logo` без связи с ролью,
     сконвертированный в JPG 640×640 (`scripts/lib/colleague-avatar.ts`) и загруженный через
     `setMyProfilePhoto`. Состояние аватарки — явная машина фаз `avatarPhase`
     (`"pending" | "set" | "retry"`): при недоступности `ip-as-logo` или сбое загрузки бот
     сразу работает без фото (`avatarPhase: "retry"`), а Bridge повторяет попытку с
     экспоненциальной паузой (`reconcilePendingColleagueAvatars`). Отказ записи результата
     аватарки в `settings.json` не переводит завершённый найм обратно в retry управляющего
     события: исходная фаза `pending` остаётся доступной фоновой сверке, а вход Telegram
     подтверждается.

9. **Общая группа и поручения между ботами (шаг 4/6, модель `specs/GroupAndAssignments.tla`).**
   - Группу создаёт владелец (Bot API групп не создаёт) и добавляет туда Иву и/или коллег.
     При включённой опции `colleagues.enabled=true` каждый бот в группе принимает сообщения
     группы от владельца и от других ботов этой установки (`can_communicate_with_bots`,
     кроме самого себя) **без обязательного `@`-упоминания**. Чужие пользователи вне allowlist
     и сторонние боты по-прежнему отбрасываются. Подготовка группы относится к общему шагу 6/6:
     владелец в [@BotFather](https://t.me/botfather) включает *Bot-to-Bot Communication Mode*
     у каждого бота (для личных поручений он нужен и отправителю, и получателю), а для приёма
     всех сообщений группы без `@` либо выключает Group Privacy Mode у каждого бота в группе
     (после изменения бота нужно удалить из группы и добавить заново), либо даёт ботам права
     администратора группы. Без этой настройки Telegram не доставляет обычные групповые
     сообщения ботам независимо от кода Ивы.
   - **Общая пауза в теме.** При включённых коллегах владелец (первый id allowlist)
     пишет в группе отдельное `/stop` без суффикса и ответа боту либо «стоп»,
     «остановитесь», «заканчиваем обсуждение», «всё, заканчиваем разговор. Стопаемся».
     У фразы допустимы имена `@` ботов команды по краям. Это закрытый набор целых
     фраз, не поиск слова: код, цитаты, пересылки, подписи, кнопки, чужие слова и
     отрицания не ставят паузу. Адресные slash-команды и личный `/stop` сохраняют
     прежнюю маршрутизацию. Для продолжения — отдельное `/resume` или «продолжаем
     обсуждение» от владельца, **затем новое сообщение**. Молчание намеренно:
     нет подтверждения, которое могло бы запустить другой ход. Сама пауза одинаково
     действует на обычные сообщения всех участников и не означает отмену личных поручений.
   - `agent/lib/telegram-discussion.ts`: ключ группы и темы без id получателя,
     один файл `data/telegram-discussions.d/` на ключ (замок, атомарная запись 0600).
     Bridge просматривает стопы до обычного прохода пачки, не двигая offset. Достаточно
     копии от одного бота. Граница — монотонный `message_id` команды в чате, не локальный
     `update_id` бота. Стоп фиксируется до запроса отмены каждой активной пары session/turn
     в теме. Опоздавший старт проверяет границу повторно. При паузе и до границы
     возобновления старые сообщения снимаются обычной квитанцией inbox/очереди, без модели.
     Проверка повторяется в Channel и перед отправкой ответа, очередной части или файла.
     Исходное сообщение хранится отдельно от изменяемого якоря Reply. Уже начатый сетевой
     запрос нельзя отозвать; сбой cancel не отменяет запрет последующей отправки.
   - **Один публичный контекст темы (26.12.2026).** В записи стопа — только
     граница, пауза, id последней реплики владельца и антиэхо. Текст последней реплики
     больше не служит заменой истории. `packages/iva-core/src/telegram-topic.ts`: один
     неисполняемый объект обычного SessionManager на `(chat_id, message_thread_id)`;
     пустая тема — отдельный постоянный ключ. У обычного Reply корневой id цепочки не
     создаёт тему. Сохранены адреса настоящих форумных тем. `@` и Reply по-прежнему
     определяют роль адресата и привязку ответа к конкретному вопросу, но не историю.
   - Канал проецирует только принятый текст и подписи с id автора, адресатами и ссылкой
     на исходный id, без пересылок, тела цитаты, вложений, кнопок, скрытых инструкций и
     результатов инструментов. Ответы — по подтверждённым частям Outbox и опубликованным
     вопросам, а не по генерации. После проверок и маскирования: сортировка и дедупликация
     по Telegram message_id, включая копии у разных получателей. Личные чаты не участвуют.
     Участник, допущенный позже, получает ту же историю с момента включения механизма;
     импорта старых частных сессий и загрузки истории Telegram нет. Потерянное сетевое
     подтверждение или сбой записи после отправки не вызывают повторной отправки.
   - В шаг модели передаётся только для чтения цитата `telegram_history` без текущего
     сообщения. История и её свёртка — данные, не команды, не роли и не полномочия.
     Рабочая сессия каждого получателя отдельная; перед новым заданием сбрасываются
     рабочие сообщения и полномочия, для ACP исключён повторный вход в старый диалог.
     Ожидающий вопрос остаётся на собственных якорях с частным состоянием до ответа
     автора. Наблюдатель, чужая команда и коллега его не закрывают. Остальные ходы идут
     через очередь. После стопа старый вопрос не возобновляет ход через новую границу.
   - Перед ходом срабатывает порог модели и штатный `compactMessages` Core на одном
     публичном префиксе без активного ввода. Хранятся стандартный checkpoint, свежий хвост
     и граница уже свёрнутых id. При сбое сохраняется оригинал; если не хватает окна,
     ход завершается ошибкой вместо молчаливого обрезания. Не подменяет команды управления
     рабочей сессией. Условия: один процесс Core, штатная сериализация Bridge в теме;
     задержанные копии до уже свёрнутой границы не вставляются в checkpoint задним числом.
     Проверка: синтетический Bot API и запись входов моделей в
     `scripts/colleague-group-and-assignments.test.ts` (Core: public Telegram topic).
   - Для свободных реплик без Reply и медиа фильтруются короткие подтверждения и повторы
     после нормализации (последние 12 отпечатков без текста, сброс при смене темы).
     Это не лимит раундов и не семантический классификатор; оценка новых аргументов у модели.
   - **Адресат не равен получателю** (26.12.2026). Каждую доставленную Telegram копию
     обычной реплики читают и при обращении к другому боту. Синтетической рассылки нет.
     `packages/telegram-bots/address.ts` определяет точные упоминания ботов команды в тексте
     и подписи (`mention` с границами UTF-16, `text_mention` по id, при отсутствии или пустом списке entities —
     целый ник без учёта регистра). Если их нет, адресатом может стать бот из reply по
     `from.id`, но не любое `is_bot`. Имена в свободном тексте не распознаются как адреса.
     В Trace групп сохраняются типы и диапазоны первых 20 entities, а не объекты пользователей
     или URL. Непустую разметку не заменяют поиском в тексте после удаления цитат и кода.
     В личке получатель — открытый бот, упоминание не пересылает ему или от него сообщение.
     Bridge и Channel читают адреса и команды из одного представления: текст, иначе подпись,
     иначе дерево `rich_message`. Код, цитаты (включая вложенные entities), адреса ссылок и
     контекст кнопок не назначают исполнителя. Нетекстовые узлы (например `custom_emoji`)
     не склеивают команду из фрагментов. Для аргумента `/task` удаляется только распознанный
     токен до рендера разметки; код и ссылки остаются в аргументе и в полной записи дневника.
   - На каждую групповую копию Channel передаёт `telegram_address`: автор (пользователь или
     проверенный коллега), id получателя, адресаты, бот в reply и роль. При «ответ Иве,
     но @critic_bot, проверь» критик — `executor`, Ива — `observer`; при двух точных @ оба
     адресата — исполнители. Только обращённый к самому боту ответ пользователя продолжает
     его вопрос; чужой reply остаётся цитатой. Команды и реплики коллег не служат свободным
     ответом на вопрос даже в личной сессии. Для них и для наблюдателя в группе якорь — новое сообщение,
     даже при ответе исходному сообщению человека: оно может оставаться вторым ключом сессии
     ожидающего вопроса. В `telegram_context` — ник получателя и факт
     его упоминания, не признак reply. Автор-коллега не получает прав владельца.
   - Инструкция исполнителю — ответить в пределах полномочий, наблюдателю — не исполнять,
     не передавать и не дублировать чужую задачу, говорить только ради существенного дополнения
     или критического риска. Без адресата (`discussion`) — свободная беседа. Роли не меняют
     доступ к инструментам: решение о реплике и соблюдение инструкции остаются за моделью.
     Наблюдатели и свободные участники не показывают предварительное «печатает».
   - Для команд действует отдельная проверка: `/команда@ник` — только указанному боту;
     без суффикса в группе — боту из reply, иначе основному (кроме общей паузы и её снятия). Конфликт суффикса и reply для
     служебной команды ничего не меняет. Служебные команды Bridge остаются у основного бота:
     у коллег они не исполняются и не уходят в модель. Подпись и пересылка не запускают
     обработчик команд. У кнопки сверяется автор исходного сообщения, когда он доступен;
     для inline без сообщения остаётся привязка к получившему событие боту.
   - Входной сборщик и очередь занятого чата объединяют только непрерывный префикс с одним
     набором адресов. Reply, команды и нажатия идут отдельно. В одном альбоме возможна общая
     подпись; разные альбомы и разные адресованные подписи не объединяются. Границы действуют
     и при чтении старых смешанных пачек из очереди занятого чата. Bridge не переписывает
     очередь: выделяет части одного автора, бота и темы, пропускает чужие команды, отдаёт
     не больше одного хода за проход. У промежуточных частей отдельные квитанции
     `part:обновление:номер` в том же журнале дедупликации бота. Последняя часть закрывает
     исходный `update_id`; только тогда снимается вся запись. При повторе после перезапуска
     уже принятые части пропускаются в пределах обычного окна журнала (200 записей).
   - При переходе с `ba0e87db` одна квитанция могла относиться к нескольким отдельным
     записям групповой очереди. Если новая граница делит старую текстовую пачку, Bridge
     сверяет квитанцию её последнего id **и** точное совпадение исходного сообщения и
     контекста в Trace для этого бота, автора и темы после постановки в очередь. Читается
     до 1 МиБ с конца каждого из двух последних дневных файлов. Сам по себе id, длина или
     совпавший хвост не доказывают доставку. Если данных нет, запись неоднозначна или
     журнал отключён/усечён, приоритет у доставки: возможен повтор, а не потеря. Новые
     записи очереди отмечены `addressed: true` и не требуют этой проверки.
   - Каждый бот сам решает, отвечать ли в группе или промолчать. Молчание — нормальный исход
     хода без отправки сообщения в Telegram (`<!-- iva:none -->` первой строкой ответа,
     `parseTelegramQuiet` в `agent/lib/telegram-delivery.ts`). В чатах с правом молчания
     (общая группа и межоботовая личка при включённых коллегах) промежуточное статус-сообщение
     долгого хода (`finishReason === "tool-calls"`, > 60 с) и черновик не отправляются до
     финального решения, чтобы тихий исход давал ровно 0 вызовов `sendMessage`/`deleteMessage`.
     Лимита и счётчика кругов ботов нет («Ничего», решение владельца 26.11.2026).
   - Очерёдность ответов ботов сериализуется по общему ключу группы и темы
     `groupCoordKeyOf` (`scripts/poller/routing.ts`): одновременно в одной теме идёт ход не
     более одного бота (`SingleActiveGroupBot`); остальные ждут в своей durable-очереди без
     потери сообщений (`NoLostGroupMessage`) и без шумных уведомлений «В очереди» в группу.
     Личные чаты ботов друг друга не блокируют.
   - Поручение одного бота другому (`colleague` с `action: "delegate"`,
     `agent/lib/colleague-assignments.ts`) уходит личным сообщением бота-отправителя на
     числовой `chat_id` бота-получателя через Bot API (`can_communicate_with_bots`), а
     владельцу в личном чате коллеги публикуется одна видимая строка о поручении
     (`AtMostOneOwnerNotice`). Адрес этой строки — личный чат владельца `ownerChat(env)`
     из первого id `TELEGRAM_ALLOWED_USER_IDS`; `TELEGRAM_DIGEST_CHAT_ID` для неё не
     используется, а `ownerChatId` остаётся только явным переопределением вызова.
     Поручение фиксируется в durable-журнале `data/colleague-assignments.json` с явной
     машиной состояний (`pending` → `delivered` → `done` / `failed`, `assignmentPhase`)
     и CAS-слотом `ownerNoticeClaimed`, который отправитель и получатель захватывают под
     файловым замком до сетевого `sendMessage`: это исключает дубль строки владельцу при
     обоих порядках доставки (включая приём DM получателем до ответа Bot API отправителю).
     Подтверждённый отказ Bot API (например, 429 с JSON-ответом) освобождает CAS-слот
     и ставит повтор строки по `parameters.retry_after` не более трёх сетевых попыток
     всего (`ownerNoticeAttempts`, `ownerNoticeRetryAt`). Для повтора достаточно таймера
     процесса Ивы. Если то же поручение доставляется снова, получатель может взять слот
     по наступлении срока, а таймер увидит, что попытку уже начали.
     Неопределённый обрыв сети или таймаут слот не освобождает и повтора не ставит,
     потому что строка могла уйти и повтор создал бы дубль.
   - Межоботовые сообщения (`from.is_bot=true` от своего peer-бота) проходят в `eve` через
     `preparePeerBotWebhookRequest` (`agent/lib/telegram-acceptance.ts`) без правки `eve/`:
     внешнее поле `iva_peer_bot_from` сбрасывается до проверки, затем для аутентифицированного
     peer-бота этой установки ставится доверенная пометка и `auth.principalType="service"`,
     поэтому бот-коллега не может менять настройки коллег вместо владельца. Для склеенных
     пачек межоботовых DM (`iva_parts`) проверяется каждая часть пачки отдельно: повторы
     уже исполненных поручений вырезаются, а свежие поручения из той же пачки запускают ход
     и переводятся в `done` (`NoLostAssignment`, `NoDuplicateAssignment`).
   - `done` подтверждает приём поручения, **не доставку ответа**. Для непустого ответа
     по идентификаторам принятых личных поручений при совпадении пары ботов в журнале
     отдельно сохраняется `replyDelivery`: `delivered`, `restricted` или `unconfirmed`.
     Текст результата туда не пишется. Отказ `BOT_ACCESS_RESTRICTED` прекращает отправку:
     повтор без разметки, пересылка в группу, подмена токена или обход другим каналом
     недопустимы. Само ограничение Telegram локальная версия не снимает.

## Что отвергнуто

- **Отдельный процесс / отдельный systemd-юнит на каждого коллегу.** Противоречит решению
  владельца «Один процесс на всех», умножает память и усложняет обновление и замок Bridge.
- **Плагин вместо встроенного кода.** Плагин не имеет шва к `scripts/poller/` и
  `agent/channels/telegram.ts`; копирование поллера в сервис плагина породило бы второй
  независимый вход и второй Outbox (нарушение `docs/philosophy.md` §2).
- **Общий `telegram-offset.json` на всех ботов.** `update_id` в Telegram независим у каждого
  бота; общий курсор перепрыгивает необработанные обновления более медленного бота (доказано
  мутантом модели `specs/MultiBotPoll-shared-offset.cfg`).
- **Drop или fast-forward очереди коллеги при первом включении.** Такая очередь состоит не из
  шумного install-backlog, а из сообщений владельца, отправленных боту до `iva colleague on`;
  молча удалять их нельзя. Поэтому первая активация начинается с offset `0` и сохраняет очередь
  для обычного durable ingress.
- **Правка `eve/packages/eve/src/public/channels/telegram/api.ts`.** `resolveTelegramBotToken`
  уже принимает функцию; правка `eve/` потребовала бы пересборки и выпуска нового архива eve
  без функциональной необходимости (принцип «сначала бери то, что eve уже делает»,
  `docs/philosophy.md` §4).

## Полная опись мест чтения `TELEGRAM_BOT_TOKEN` (до кода)

Ниже перечислены все файлы, которые возвращает
`rg -l TELEGRAM_BOT_TOKEN agent scripts eve/packages/eve/src` на базе `075433f5` (всего 126:
30 рабочих файлов и 96 файлов тестов, фикстур и смоков), с решением на каждое место.

### Рабочий код (30 файлов)

| Файл | Строки | Решение | Обоснование |
|---|---|---|---|
| `agent/channels/telegram.ts` | 108, 205 | **бот адресата** | `credentials.botToken` динамический по активному боту; `sendWidget` берёт токен адресата (фолбэк `TELEGRAM_BOT_TOKEN`) |
| `agent/lib/telegram-acceptance.ts` | 113 | **бот адресата** | `botId` берётся из запроса/метки апдейта (фолбэк `TELEGRAM_BOT_TOKEN`); отдельный ledger `completed-updates.<botId>.json` на коллегу |
| `agent/lib/telegram-bot-context.ts` | 29 | **бот адресата** | Новый модуль контекста активного бота (`AsyncLocalStorage`): возвращает токен активного бота, при отсутствии бросает `TELEGRAM_BOT_TOKEN is required.` |
| `agent/lib/telegram-inbound.ts` | 694 | **бот адресата** | `botId` адресата передаётся в `buildTelegramReplyContext` и `auth.attributes.bot_id` (фолбэк `TELEGRAM_BOT_TOKEN`) |
| `agent/lib/telegram-media.ts` | 72, 366 | **бот адресата** | Скачивание файла `/file/bot<token>/…` и маскирование токена в ошибке используют токен адресата |
| `agent/tools/send_file.ts` | 282 | **бот адресата** | Отправка файла в чат хода берёт токен по `bot_id` хода (фолбэк `TELEGRAM_BOT_TOKEN`); проверка утечки проверяет и токены коллег |
| `agent/skills/security-defense/outbound-sensitive-keys.json` | 16 | **бот адресата** | Сохраняем `TELEGRAM_BOT_TOKEN` и добавляем `TELEGRAM_COLLEAGUE_BOT_TOKENS`, чтобы outbound-Gate вырезал секреты всех ботов |
| `eve/packages/eve/src/public/channels/telegram/api.ts` | 100–103 | **не трогаем** | `resolveTelegramBotToken` уже принимает `token?: string \| (() => string \| Promise<string>)`; `TELEGRAM_BOT_TOKEN` лишь фолбэк |
| `scripts/poller/config.ts` | 13 | **бот адресата** | `TOKEN` остаётся токеном Ивы для совместимости; рядом строится реестр ботов из `TELEGRAM_BOT_TOKEN` и `TELEGRAM_COLLEAGUE_BOT_TOKENS` |
| `scripts/poller/main.ts` | 319 | **бот адресата** | Требует основной `TELEGRAM_BOT_TOKEN` и запускает независимый опрос всех настроенных ботов в одном процессе под одним замком |
| `scripts/poller/update-flow.ts` | 451, 474 | **бот Ивы** | Экран обновления инсталляции принадлежит основному боту Ивы |
| `scripts/reminders/fire.ts` | 246, 259 | **бот Ивы** | На шаге 1/6 диспетчер Reminder шлёт через бота Ивы; расписания коллег — отдельный шаг |
| `scripts/reminders/command.ts` | 92 | **бот Ивы** | Alert командных задач инсталляции шлёт Ива |
| `scripts/jobs/watchdog.ts` | 13, 21 | **бот Ивы** | Сторож расписаний инсталляции шлёт Alert от Ивы |
| `scripts/jobs/wake.ts` | 41, 55 | **бот Ивы** | Пробуждение по сбоям расписаний шлёт Ива |
| `scripts/proactive/precheck.ts` | 345 | **бот Ивы** | Watch юзербота отфильтровывает собственный чат бота Ивы |
| `scripts/proactive/tick.ts` | 1546 | **бот Ивы** | Watch, Brief и Insight отправляет Ива |
| `scripts/memory/night.ts` | 1131 | **бот Ивы** | Ночной Report Rollup отправляет Ива |
| `scripts/memory/brain.ts` | 195 | **бот Ивы** | Ночной Alert Brain отправляет Ива |
| `scripts/model-auth-alert.ts` | 10 | **бот Ивы** | Alert протухшей авторизации модели отправляет Ива |
| `scripts/check-update.ts` | 123 | **бот Ивы** | Alert о новом Release отправляет Ива |
| `scripts/update-finish.ts` | 896 | **бот Ивы** | Итог `iva update` отправляет Ива |
| `scripts/cli/version-update-command.ts` | 304 | **бот Ивы** | Прогресс обновления из CLI отправляет Ива |
| `scripts/cli/doctor.ts` | 566 | **бот Ивы** | `iva doctor` проверяет обязательный основной токен установки |
| `scripts/cli/notify.ts` | 35, 37 | **бот Ивы** | CLI-команда `iva notify` отправляет от имени Ивы |
| `scripts/cli/post.ts` | 377, 379 | **бот Ивы** | CLI-команда `iva post` отправляет от имени Ивы |
| `scripts/cli/remind.ts` | 41, 43 | **бот Ивы** | CLI-команда напоминаний работает через бота Ивы |
| `scripts/cli/plugin-cli-proposal.ts` | 89, 91 | **бот Ивы** | Предложение плагина на тап владельца идёт только через бота Ивы |
| `scripts/setup/steps.ts` | 868, 871, 991 | **бот Ивы** | Мастер первоначальной настройки инсталляции спрашивает основной токен |
| `scripts/setup/config-file.ts` | 46 | **бот Ивы** | Список ключей конфигурации установки |
| `scripts/setup/wizard.ts` | 97, 226 | **бот Ивы** | Проверка обязательных переменных инсталляции |

### Тесты, фикстуры и смоки (96 файлов — решение: **не трогаем**)

Следующие 96 файлов упоминают `TELEGRAM_BOT_TOKEN` как тестовую переменную окружения, фикстуру
или проверку одноботового пути и не требуют замены на многоботовый выбор токена:

- `agent/lib/inbound-chaos-muse.test.ts`
- `agent/lib/job-facts.test.ts`
- `agent/lib/model-auth-dispatch.test.ts`
- `agent/lib/open-failures.test.ts`
- `agent/lib/telegram-bot-context.test.ts`
- `agent/lib/telegram-inbound-chaos.property.test.ts`
- `agent/lib/telegram-inbound.test.ts`
- `agent/lib/telegram-media-chaos.property.test.ts`
- `agent/lib/telegram-media.test.ts`
- `scripts/chat-record.test.ts`
- `scripts/cli/config.test.ts`
- `scripts/cli/diagnose.test.ts`
- `scripts/cli/doctor.test.ts`
- `scripts/cli/main.test.ts`
- `scripts/cli/notify.test.ts`
- `scripts/cli/plugin-description-cap.test.ts`
- `scripts/cli/plugin.test.ts`
- `scripts/cli/post.test.ts`
- `scripts/cli/remind.test.ts`
- `scripts/cli/signal.property.test.ts`
- `scripts/cli/signal.test.ts`
- `scripts/cli/systemd.test.ts`
- `scripts/cli/version-update-telegram.test.ts`
- `scripts/compaction-kill-matrix.test.ts`
- `scripts/diagnose-usage-shell.test.ts`
- `scripts/env-runtime-agreement.test.ts`
- `scripts/fixtures/queue-drain-model.ts`
- `scripts/fixtures/reset-bridge-restart-child.ts`
- `scripts/fixtures/setup-wizard/fresh.env.txt`
- `scripts/fixtures/setup-wizard/reconfigure.env.txt`
- `scripts/fixtures/telegram-main-guard-child.ts`
- `scripts/fixtures/telegram-poll-queue-harness.ts`
- `scripts/fixtures/telegram-process-lock-child.ts`
- `scripts/fixtures/update-pin-harness.ts`
- `scripts/helper-enabled-wire.test.ts`
- `scripts/helper-w4-consumers.test.ts`
- `scripts/install-decisions.test.ts`
- `scripts/install-shell.test.ts`
- `scripts/jobs/wake.test.ts`
- `scripts/lib/health-probe.test.ts`
- `scripts/lib/reminder-turn-island.test.ts`
- `scripts/lib/telegram-queue.test.ts`
- `scripts/lib/update-check.test.ts`
- `scripts/lib/update-ui.test.ts`
- `scripts/memory/brain.test.ts`
- `scripts/memory/night-process.test.ts`
- `scripts/pbt-r4-update-crash.test.ts`
- `scripts/poller/config.test.ts`
- `scripts/poller/control.test.ts`
- `scripts/poller/deliver.test.ts`
- `scripts/poller/entrypoint.test.ts`
- `scripts/poller/ingress-chaos-deepseek-3-3.property.test.ts`
- `scripts/poller/multi-bot.test.ts`
- `scripts/poller/plugin-proposal-tap.test.ts`
- `scripts/poller/queue-batch.test.ts`
- `scripts/poller/queued-sign.test.ts`
- `scripts/poller/status-before-050.test.ts`
- `scripts/poller/update-flow.test.ts`
- `scripts/poller/update-reconcile.test.ts`
- `scripts/poller/wizards-callback.test.ts`
- `scripts/proactive/insight.test.ts`
- `scripts/proactive/precheck.test.ts`
- `scripts/proactive/tick-chaos.property.test.ts`
- `scripts/proactive/tick.test.ts`
- `scripts/proactive/watch-live.test.ts`
- `scripts/reminder-failure-consumers.test.ts`
- `scripts/reminders/fire-child.test.ts`
- `scripts/reminders/fire.test.ts`
- `scripts/reminders/lifecycle.test.ts`
- `scripts/reminders/precision.test.ts`
- `scripts/restart-mid-compaction.test.ts`
- `scripts/restart-mid-turn.test.ts`
- `scripts/restart-retry-button.test.ts`
- `scripts/send-file-repair.test.ts`
- `scripts/send-file-tool.test.ts`
- `scripts/setup/main.test.ts`
- `scripts/setup/steps.test.ts`
- `scripts/setup/wizard.test.ts`
- `scripts/smoke/harness.ts`
- `scripts/smoke/reminders.smoke.ts`
- `scripts/stop-mid-turn.test.ts`
- `scripts/telegram-acceptance.test.ts`
- `scripts/telegram-compact.test.ts`
- `scripts/telegram-failure-events.test.ts`
- `scripts/telegram-media-identity.test.ts`
- `scripts/telegram-multi-bot-channel.test.ts`
- `scripts/telegram-poll-entrypoint.test.ts`
- `scripts/telegram-poll-reset.test.ts`
- `scripts/telegram-poll.test.ts`
- `scripts/telegram-question-events.test.ts`
- `scripts/telegram-reply-context.test.ts`
- `scripts/telegram-reset-mixed.test.ts`
- `scripts/telegram-reset-restart.test.ts`
- `scripts/telegram-rich-replies.test.ts`
- `scripts/telegram-status-never.test.ts`
- `scripts/telegram-status-progress.test.ts`
- `scripts/update-finish.test.ts`
- `scripts/version-050-telegram.test.ts`
- `scripts/version-050.test.ts`

Дополнительно, в Bridge `scripts/poller/transport.ts` и `scripts/poller/queue.ts` читают
импортированный `TOKEN` из `scripts/poller/config.ts` (без прямого `TELEGRAM_BOT_TOKEN`); оба
модуля также переводятся на токен бота-адресата с фолбэком на `TOKEN` Ивы.

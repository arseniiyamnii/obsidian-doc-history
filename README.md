# Doc History

Obsidian-плагин: история каждого документа в скрытом git-репозитории `.doc-history/` внутри vault и diff в стиле GitLab.

- Одна ветка на документ: `refs/heads/doc/<путь>`. Коммиты собираются через `hash-object`/`commit-tree`, рабочее дерево и основной git vault не трогаются.
- Типы коммитов (trailer `Doc-Kind`): `base` — исходная версия, `manual` — ручные правки (подряд идущие склеиваются amend'ом), `claude` — правка Claude (правки в рамках одного запроса склеиваются, текст запроса — сообщение коммита).
- Ручные правки ловит плагин (событие `modify` + задержка). Правки Claude ловят хуки Claude Code через `dist/doc-history-cli.cjs`.
- Синхронизация: в настройках указать git remote. Amend уже отправленного коммита перезаписывается через `--force-with-lease` только если удалённый коммит есть в нашем reflog; настоящее расхождение двух машин — конфликт, ничего не перезаписывается. Переименование удаляет старую ветку на remote.
- Diff: алгоритм строк — `git diff --diff-algorithm` (histogram, patience, myers, minimal). Подсветка внутри строки — умная (слова, склейка соседних изменений, сильно переписанная строка подсвечивается целиком), по словам, по буквам или без неё. Слова определяются по Unicode, кириллица считается словами.
- Кнопка «Markdown»: diff отрендеренным markdown. Блоки (абзацы, списки, таблицы, код) сравниваются отдельно, изменённые слова подсвечены внутри текста, таблицы — по строкам и ячейкам, неизменённые блоки свёрнуты.

## Установка через BRAT

1. В Obsidian: BRAT → «Add beta plugin» → `arseniiyamnii/obsidian-doc-history`.
2. Включить Doc History в Community plugins. В vault появится `.doc-history/`.
3. Для правок Claude: хуки и CLI (ниже), скилл из `skill/obsidian-doc-history/` положить в `~/.claude/skills/`.

## CLI

`dist/doc-history-cli.cjs` (удобно слинковать как `~/.local/bin/doc-history`):

```
doc-history begin <file...> [-m msg]        начать правку (sed, скрипты — что угодно)
doc-history end <file...>                   закончить, записать один коммит Claude
doc-history edit <file...> [-m msg] -- cmd  begin + команда + end
doc-history mv <old> <new>                  переименовать с сохранением истории
doc-history status <file> | log <file> | sync [vault]
```

Пока открыта сессия `begin`, плагин не пишет ручные коммиты для этого файла, а хуки Write/Edit не делают отдельных коммитов — всё попадает в коммит `end`.

## Сборка

```
npm install
npm run build
```

Плагин — `main.js`, `manifest.json`, `styles.css` в корне. Для разработки: симлинк репозитория в `<vault>/.obsidian/plugins/doc-history`.

## Хуки Claude Code

В `~/.claude/settings.json`:

```json
"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node <repo>/dist/doc-history-cli.cjs hook UserPromptSubmit" }] }],
"PreToolUse":  [{ "matcher": "Write|Edit|MultiEdit", "hooks": [{ "type": "command", "command": "node <repo>/dist/doc-history-cli.cjs hook PreToolUse" }] }],
"PreToolUse":  [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "sh -c 'i=$(cat); case \"$i\" in *doc-history*) printf \"%s\" \"$i\" | node <repo>/dist/doc-history-cli.cjs hook PreToolUse;; esac; exit 0'" }] }],
"PostToolUse": [{ "matcher": "Write|Edit|MultiEdit", "hooks": [{ "type": "command", "command": "node <repo>/dist/doc-history-cli.cjs hook PostToolUse" }] }]
```

CLI ничего не делает для файлов вне vault с `.doc-history/` и вне отслеживаемых папок плагина. Bash-хук нужен, чтобы `doc-history begin/edit` подписал коммит запросом именно своей сессии Claude, когда их открыто несколько.

## Отладка

Obsidian запускается с `--remote-debugging-port=9233`, затем:

```
node scripts/cdp.mjs eval 'return app.vault.getName()'
node scripts/cdp.mjs shot /tmp/shot.png
```

## Flatpak и SSH

Obsidian из flatpak использует свой ssh, который строже к правам `~/.ssh/config` (например, отказывается работать с group-writable файлом из dotfiles). Если sync падает с `Bad owner or permissions`, ключи всё равно доступны через проброшенный ssh-agent, и достаточно отключить конфиг только для репо истории:

```
GIT_DIR=<vault>/.doc-history git config core.sshCommand 'ssh -F /dev/null'
```

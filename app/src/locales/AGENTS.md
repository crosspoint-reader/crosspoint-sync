# Localization

One file per language: `en.json` is the source, `de.json` and the others follow it.
A text that is missing in a language shows in English. `npm run i18n:missing` in `app/`
lists those texts.

The words we use are in `glossary.md`, for all languages side by side. Each language also
has its own rules at the end of this file. Read both before you write a text.

## Adding or changing a text
- No visible text in the code: use `t('library.empty.title')` from `src/i18n.js`.
  That includes `aria-label`, `alt`, `placeholder`, `title` and error messages.
- Name a key after the place, not the words. Reuse `common` and `status`.
- Only English is required. Add another language if someone who speaks it can check the
  text, with the words from `glossary.md` and the rules of the language.
- Never change a translation that exists, unless it is wrong or the human asks.
- If the meaning of an English text changes, give it a new key. The old
  translations would be wrong otherwise.
- Whole sentences with `{{placeholders}}`. Don't join pieces: the word order
  differs between languages.
- Counts: `t('books', { count: n })` with `books_one` and `books_other`. Other
  languages can need more forms (`_few`, `_many`). Never add an "s" in the code.
- Links or bold text inside a sentence: `Trans` from `react-i18next`.
- Numbers in a text: `{{pages, number}}`. Numbers alone and dates:
  `toLocaleString(locale)` with `locale` from `src/i18n.js`.
- Never compare or store translated text. Use an id.

## Adding a language
1. Copy `en.json` to `<code>.json` (`fr`, `pt-BR`) and translate it. Add the plural forms
   the language needs.
2. In `errors`, the left side is the English message from the server. Keep it and translate
   only the right side.
3. Run `npm run i18n` in `app/` and commit the files it writes. The language is found
   automatically.
4. Add a column to `glossary.md`, and a section with the rules of the language at the end
   of this file.
5. One PR per language. Someone who speaks it well reads the texts before the merge.

## Style in every language
- Write how people talk. Short, friendly, clear. No exclamation marks or slogans
  that the English text doesn't have.
- Translate the meaning, not the words. Read the screen in the code first.
- Buttons and tabs must stay short. Many languages are longer than English, for example
  German is often a third longer. Look for a shorter word before the layout changes.
- One English word can need two words in another language. "Reading" can be a shelf, a
  status or an activity. Look at every place that shows the text.
- Words in a row must fit together, such as the statuses of a book. Read the whole list
  aloud.
- When the human changes a word, change it everywhere (also in `errors` and the
  native texts), fix the grammar around it, and update `glossary.md`.
- Unsure about a word? Show the human a few options in a real sentence, with your pick.
- Names of menus and settings on the reader match its firmware in that language, or
  people can't find them. Everything else uses the word that sounds best, even if the
  firmware has another one.
- Keep placeholders, line breaks, `…` and tags like `<b>` as they are.

## Never translate
- Names of apps, services, devices, fonts and companies. Also our own, even if they look
  like normal words: CrossPoint, CrossPoint Sync, CrossPoint Reader, CrossPaper, CrossInk
- Book titles, authors, chapter names and what people wrote
- File formats and technical short forms, such as EPUB, OPDS and ISBN
- File names, paths, addresses, network names, commands and codes
- Names of buttons and menus of other apps, unless that app has them in the language

Some languages also keep everyday English words. Those are in the rules of the language.

## Native texts
Widgets, Siri, the share screen and system dialogs can't read the JSON files. Their
texts are in `native` in the language files. After a change, run `npm run i18n` in
`app/`: it writes the files iOS and Android read. Don't edit those by hand. A test
fails if you forget it.
- `shared` is for both, `ios` and `android` for one of them.
- Android: the key in `shared` and `android` is the name of the string
  (`R.string.widget_continue`).
- iOS: Swift finds a text by its English words. Write them exactly as in `en.json`, with
  `String(localized:)` where Swift needs a `String`.
- `infoPlist` has the permission questions and file types. Its keys are fixed.
- Placeholders: `{{count, number}}` for a whole number, `{{name}}` for a text. In
  Swift and Kotlin the values come in the order of the English text. A text with
  plural forms needs `{{count, number}}`.

## Messages from the server and the Rust code
They stay English in the code. Their translation is in `errors` in the language file,
with the exact English message as the key. If you add or change a message, add it to
`en.json` with the same text on both sides. A message with a changing name or number in it
can't be translated this way.

## German
- Always "du", never "Sie". "du", "dein" and "dir" in lower case.
- Buttons: infinitive ("Buch hinzufügen"). Hints: imperative ("Öffne ein Buch").
- Sentence case, not English Title Case ("Auf diesem Handy").
- Use „…“ for quotes and a space before units and % ("62 %", "10 MB").
- Say it the way you would tell a friend. Read the German text without the English
  one: if nobody would say it like that, write a new sentence.
  - "Das hat nicht geklappt", not "Der Vorgang ist fehlgeschlagen".
  - "Hier erscheinen Stellen, die du auf deinem Reader markierst.", not "Markiere
    Stellen, dann sammeln sie sich hier."
  - Full sentences with articles: "Das Cover konnte nicht geändert werden", not
    "Cover konnte nicht geändert werden". Labels and buttons can stay short.
  - Join short sentences that belong together, but one "wenn" per sentence.
  - "Wenn" and "falls" go first: "Falls du dein Passwort vergisst, kommst du mit
    diesem Code wieder in dein Konto." "Sobald" goes last: "Bücher werden gesendet,
    sobald dein Reader verbunden ist."
  - Empty pages: what to do, then what happens. "Aktiviere CrossPoint Sync auf
    deinem Reader und lies los. Deine Bücher erscheinen dann hier."
  - Explain a feature in short sentences: what it is, what is in it, what you can do
    with it. "CrossPaper ist deine persönliche Tageszeitung. Sie enthält …"
  - No "Do this once, then that happens": "Wenn du einen Dienst verbindest, wird er
    beim Lesen automatisch aktualisiert.", not "Verbinde einen Dienst einmal, dann
    wird er automatisch aktualisiert."
  - The person after "um … zu" must be the one who acts. Not "Um Kindle zu
    verbinden, muss der Server aktualisiert werden."
  - Turn on is "aktivieren", off is "deaktiviert": "Aktiviere CrossPoint Sync auf
    deinem Reader", not "Schalte … ein" with the verb split over the sentence.
  - Labels above a number are nouns: "Gelesene Seiten", "Angefangene Bücher", not
    "Seiten gelesen" or just "Angefangen". If that gets too long for one line, use a
    short form: "Dieses Jahr gelesen".
  - The shortest clear label wins: "Schriftlizenzen", not "Lizenzen der Schriftarten";
    "Daten exportieren", not "Kontodaten exportieren". Buttons side by side match.
  - Two statements are two sentences: "Du bist offline. Auf diesem Gerät ist noch
    nichts gespeichert.", not joined with ", und".
  - Every "sie", "es" and "dort" must clearly point to one thing.
  - No half sentences as names: "Weiterlesen", not "Lese ich gerade".
  - No pictures and no jokes in explanations: "werden zusammengefasst", not "kommen
    zusammen"; "Hauptordner", not "SD-Karte (ganz oben)".
  - No reproach: "Am Lesen", not "Noch dran". "Noch" can sound like "still not done".
  - A hint is a sentence: "Deine Clippings werden zu Readwise übertragen.", not
    "Überträgt deine Clippings zu Readwise."
  - Say what to do in the order you do it, one step per sentence.
  - "nochmal" in sentences, not "noch einmal" or "erneut".
- "Autor" is fine for labels and search. Don't bend a sentence to avoid it.
- The word order and the number of sentences may differ from the English text.
- Compounds with names take a hyphen ("CrossPoint-Reader", "WLAN-Passwort").
- English words that people use in German stay: "Server", "App", "Link", "Cover",
  "Widget", "Feed", "Plugin", "Login", "Backup", "Sync", "Streak", "Session",
  "posten".
- Names from the reader's firmware: "Datentransfer", "Schriftarten verwalten".
- The statuses of a book, in a row: "Ungelesen, Am Lesen, Pausiert, Gelesen,
  Abgebrochen".
- Words from `glossary.md` that need a note:
  - "Currently Reading" is "Weiterlesen" as a shelf and "Am Lesen" as a status.
  - "das Clipping", not "Textstelle".
  - "Stats" is the tab and stands on buttons. In sentences it is "Statistik".
  - The shelf is "Auf dem Handy": it has room for about 13 letters.
  - With a number: "3 angefangen" for books you are reading, "3 Tage am Stück" for a
    streak, not "in Folge".
  - "das Wallpaper, die Wallpaper", without an "s". Keep the reader's own names
    ("Standby-Coverfilter").

## French
- Always "vous", never "tu", as on the reader.
- Buttons: infinitive ("Ajouter un livre"). Hints: imperative ("Ouvrez un livre").
- Sentence case, not English Title Case ("Sur ce téléphone").
- Use « … » for quotes. A no-break space goes inside them, before : ; ? ! and %, and
  between a number and its unit. Write the apostrophe as ’. Capitals keep their accents
  ("État", "À lire").
- 0 and 1 are singular in French. A `_one` text shows `{{count}}` wherever 0 is possible,
  not a written "1" or "un". `_many` is only for whole millions ("2 000 000 de pages",
  but "1 500 000 pages").
- Say it the way you would tell a friend. Read the French text without the English one:
  if nobody would say it like that, write a new sentence.
  - "Impossible d’ouvrir le livre.", not "Échec de l’ouverture du livre".
  - "Une erreur s’est produite", not "Quelque chose s’est mal passé".
  - No chains of "de": "Supprimer du compte", not "Suppression des données du compte".
  - Two statements are two sentences.
  - Empty pages: what to do, then what happens. With a past action, "Pas encore de livre
    terminé", not "Aucun livre terminé pour l’instant".
  - Headings are nouns: "Vos lectures", not "Ce que vous lisez".
  - No "Veuillez". The imperative is polite enough with "vous".
- A person’s gender is not known: "Connexion réussie", not "Vous êtes connecté(e)".
- Statuses and numbers about books agree with "livre": "Terminé", "3 terminés".
- Labels must stay short. Drop the article ("Taille de police") before the layout changes.
- "Liseuse" is the device and the tab. The part of the app that opens books is "lecteur".
- "Extrait" is a clipping, "marque-page" a bookmark, "couverture" a cover. A wallpaper
  is an "écran de veille", as on the reader, not a "fond d’écran".
- "Connecter" is for a service, "associer" for a book and its match in a service, "se
  connecter" for signing in.
- "Stats" is the tab and stands on buttons. In sentences it is "statistiques".
- "3 jours de suite" with a number, "Série" alone.
- English words that people use in French stay: "widget", "plugin", "Wi-Fi", "web". Say
  "e-mail", "lien", "flux" (feed), "sauvegarde" (backup), "mot de passe", "se connecter"
  (login), "publier" (post).
- Names from the reader’s firmware: "Réglages", "Transfert de fichiers", "Gérer les polices".

## Hungarian
- Use informal singular address (tegezés), without unnecessary personal pronouns.
- Use sentence case. Buttons and labels should be concise action nouns; hints should
  use natural imperatives. Use the Hungarian quotation marks „…” and accented letters.
- Nouns following a number are singular, including zero and numbers greater than one.
  Keep both English plural keys where present and preserve the count placeholder.
- Use the glossary consistently: „olvasóeszköz” for the physical device, „Olvasó”
  for the tab, „kiemelés” for a clipping, „könyvjelző” for a bookmark and
  „olvasási alkalom” for a reading session.
- Use „előrehaladás” for progress, „párosítás” for matching books and
  „összekapcsolás” for connecting services.
- Keep service names, file formats, API identifiers and literal configuration values
  unchanged. Do not translate the English lookup keys under errors.

## Russian
- Always "вы" and "ваш" in lower case, except at the start of a sentence or a label. Never "Вы". Buttons: infinitive ("Добавить книгу"). Hints: imperative ("Откройте книгу").
- Sentence case. Use «…» for quotes, `…` for ellipsis and `—` for a dash.
- Write how people talk. No exclamation marks or slogans that the English text doesn't have.
- No gender of the person where it can be avoided: "Вход выполнен", not "Вы вошли".
- Statuses of a book, in a row: "Не начата, Читаю, Отложена, Прочитана, Не дочитана".
- "Читаю сейчас" is the shelf; "Читаю" is the status.
- Reader (the device and the tab) is "Ридер", not "читалка".
- "Выписка" is a clipping, "заметка" a note. Don't call a clipping "клип".
- "Stats" is "Статистика" on the tab and on buttons; in sentences it is also "статистика".
- "Reading streak" is "Серия чтения", or just "Серия" on a label. "Longest streak" is "Самая длинная серия".
- A reading session is "сеанс" or "сеанс чтения".
- "Sleep screen" and "wallpaper" are "Заставка".
- "Sign in" is "Войти", "sign out" is "выйти". The sign-in screen is "Вход".
- "Account" is "Аккаунт" (only if it doesn't fit: "учётная запись").
- "Recovery token" is "Код восстановления".
- Connect a service is "подключить", match a book with a service is "сопоставить" ("привязка" as a noun).
- Follow a feed is "подписаться", unfollow is "отписаться".
- "Turn on" is "включить", "turn off" is "выключить".
- Merge books is "объединить"; merge clippings or service matches is "собрать" or "объединить".
- "Tracked with CrossPoint Sync" is "Отслеживается с помощью CrossPoint Sync" (short: "Учёт в CrossPoint Sync").
- "Send" (the tab) is "Отправка", "send to the reader" is "Отправить".
- The book's "Series" is "Серия"; don't confuse it with "Серия чтения".
- Apple Shortcuts is "Команды".
- "Clipping of the Day" is "Выписка дня".
- Do not translate: CrossPoint, CrossPoint Sync, CrossPoint Reader, CrossPaper, CrossInk, Micro.blog, Kagi News, Readwise, Hardcover, Spotify, Audiobookshelf, Goodreads, StoryGraph, KOReader, KOInsight, Project Gutenberg, Calibre, Kavita, Mayberry, EPUB, OPDS, ISBN, ACSM, Markdown, TTF/OTF/CPFONT.

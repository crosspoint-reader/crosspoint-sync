# Localization

One file per language: `en.json` is the source, `de.json` and the others follow it.
A text that is missing in a language shows in English.

## Adding or changing a text
- No visible text in the code: use `t('library.empty.title')` from `src/i18n.js`.
  That includes `aria-label`, `alt`, `placeholder`, `title` and error messages.
- Name a key after the place, not the words. Reuse `common` and `status`.
- Add the text to every language in the same change. Translate it yourself and follow
  the rules of that language below.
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
2. Copy `errors` from `de.json`, it is not in `en.json`. Keep the English keys and
   translate the texts.
3. Run `npm run i18n` in `app/` and commit the files it writes. The language is found
   automatically.
4. Add a section with its rules and words to this file, like the one for German.
5. One PR per language. Someone who speaks it well reads the texts before the merge.

## Style in every language
- Write how people talk. Short, friendly, clear. No exclamation marks or slogans
  that the English text doesn't have.
- Translate the meaning, not the words. Read the screen in the code first.
- Buttons and tabs must stay short. German is often a third longer than English:
  look for a shorter word before the layout changes.
- One English word can need two words. "Currently Reading" is "Weiterlesen" as a
  shelf and "Am Lesen" as a status. Look at every place that shows the text.
- Words in a row must fit together. Read the whole list aloud: "Ungelesen, Am
  Lesen, Pausiert, Gelesen, Abgebrochen".
- When the human changes a word, change it everywhere (also in `errors` and the
  native texts), fix the grammar around it, and update the list below.
- Unsure about a word? Show the human a few options in a real sentence, with your pick.
- Keep placeholders, line breaks, `…` and tags like `<b>` as they are.

## Never translate
- CrossPoint, CrossPoint Sync, CrossPoint Reader, CrossInk, CrossPaper, KOReader,
  KOSync, KOInsight, BookFusion, BookOrbit, Hardcover, Readwise, Goodreads,
  StoryGraph, Audiobookshelf, Spotify, Micro.blog, Calibre, Project Gutenberg
  and other names of apps, services, devices, fonts and companies
- Book titles, authors, chapter names and what people wrote
- EPUB, PDF, ACSM, OPDS, CSV, ZIP, Markdown, URL, ISBN, Wi-Fi network names,
  file names, paths, addresses, commands and codes
- Names of buttons and menus of other apps, unless that app has them in German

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

Names of menus and settings on the reader match its German firmware ("Datentransfer",
"Schriftarten verwalten"), or people can't find them. Everything else uses the word
that sounds best, even if the firmware has another one.

| English | German |
| --- | --- |
| Library | Bibliothek |
| Shelf, shelves | Regal, Regale |
| Clipping, clippings | das Clipping, die Clippings; not "Textstelle" |
| Clip (verb) | Clipping speichern |
| Note | Notiz |
| Stats | Stats as the tab and on buttons; "Statistik" in sentences |
| Reader, e-reader (device) | Reader |
| Reader (the tab) | Reader |
| On This Phone | Auf diesem Handy; on the shelf "Auf dem Handy" (room for about 13 letters) |
| Phone | Handy |
| Currently Reading (shelf) | Weiterlesen |
| Reading (status) | Am Lesen; with a number "3 angefangen" |
| Not started (status) | Ungelesen |
| Paused | Pausiert |
| Finished | Gelesen |
| Did Not Finish | Abgebrochen |
| Reading goal | Leseziel |
| Reading streak | Streak; with a number "3 Tage am Stück", not "in Folge" |
| Reading session | Session, Lese-Session |
| Longest streak | Längster Streak |
| Sleep screen, wallpaper | Bildschirmschoner; keep the reader's own setting names ("Standby-Coverfilter") |
| Retry (button) | Erneut versuchen; searching for a reader: Neu suchen |
| Catalog | Katalog |
| Chapter | Kapitel |
| Progress | Fortschritt |
| Font | Schriftart |
| Sync (verb) | synchronisieren |
| Sign in, sign out | Anmelden, abmelden |
| Account | Konto |
| Recovery token | Wiederherstellungscode |
| Connect, link (a service) | verbinden |
| Match (a book with a service) | verknüpfen |
| Your year in books | Dein Lesejahr |
| Tracked with | Getrackt mit |
| Follow (a feed) | abonnieren |
| Folder | Ordner |
| SD card root | Hauptordner |
| A passage worth keeping (on the shared picture) | Fundstück |
| Same as browser (language) | Automatisch |
| Metadata | Metadaten |
| Turn on, turn off | aktivieren, deaktivieren |
| Merge (books) | zusammenführen; clippings and services: zusammenfassen |
| Wi-Fi | WLAN |
| Send (to the reader) | senden |
| Publisher font | Schriftart aus dem Buch |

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
with the exact English message as the key. If you add or change a message, do the same
there. A message with a changing name or number in it can't be translated this way.

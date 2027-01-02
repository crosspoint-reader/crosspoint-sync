# App UI

- Copy spacing, sizes and wording from a similar screen. Reuse `src/ui.jsx`.
  If old code breaks a rule here, follow the rule, but don't clean up the rest.
- Use the color names in `src/index.css`. No hex values in JSX and no `dark:`
  classes: dark mode changes the same names.
- Every visible text goes through `t()` from `src/i18n.js`, in English. Other
  languages are welcome. Read `src/locales/AGENTS.md` before you add or change one.
- Runs on iOS, Android, desktop and web. `isApp` is also true on desktop, so
  check the platform for phone-only features.
- `src-tauri/gen/` contains handwritten native code. Don't regenerate it. Only
  `npm run i18n` writes there, the translated texts.
- Don't edit `src/epub/vendor/` or `src/fonts/vendor/`. Follow their READMEs.
- Rust commands that read large files are `async`.
- Check phone and desktop, light and dark, long titles, and the empty, loading
  and error states. Add a screenshot, or say you couldn't.

## Native components
- iPhone with iOS 26+: the tab bar and top buttons are real iOS components with
  Liquid Glass. Android, older iPhones and the web show the HTML versions.
- Add top buttons with `useNativeBack` or `useNativeButton` (`src/tabbar.js`) and
  keep the HTML button with `native-hide`. Every action must work in both.
  Without a `TabBar` (like `Login`), use only the HTML button, no `native-hide`.
- Don't imitate glass in CSS, and don't copy iOS looks to Android.
- iPhone and iPad with iOS 26+: sheets are native too. Android, older iOS and the
  web show the HTML `Sheet`.
- `ActionSheet` does both. If its text holds a control, also pass `rows`.
- For any other sheet, call `useNativeSheet` (`src/nativeSheet.js`) and render
  `Sheet` only when it returns false. `NativeSheet.swift` lists the row types.
- An HTML dialog without `Sheet` calls `useSheet`: it hides the native bar and
  turns off pull to refresh. Native sheets don't need it: iOS blocks the page.
- Android bridges (share, files, widget, theme, refresh) are in `MainActivity.kt`.
  Check that a bridge exists before calling it.
- Check iOS 26 and Android, or say which one you didn't test.

## Accessibility
- Use `button`, `a` and `input`, never a clickable `div`.
- Icon buttons and inputs need a name: a visible label or `aria-label`.
- Use `Sheet` or `ActionSheet` for dialogs. They handle keyboard focus.
- With `outline-none`, add a visible focus style.
- Text: `stone-500` or a higher number, and `stone-600` on `stone-200`. Contrast
  must be at least 4.5:1 in light and dark. `stone-400` is for icons only.
- Never show a state by color alone. Announce changes with `role="status"`,
  errors with `role="alert"`.
- Touch areas: 44 px if there is room, never under 24 px.
- Respect `prefers-reduced-motion`. Covers have an `alt`; decorative images
  have an empty one.
- Check with the keyboard. Say if you didn't test a screen reader.

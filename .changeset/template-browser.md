---
"@mark1russell7/runner-dispatch": patch
---

The template has a browser: the Chromium of Debian, with the fonts of Liberation. A link at `/opt/google/chrome/chrome` gives it to a job that asks Playwright for the channel `chrome`, as on the runner images of GitHub. The check of a clone starts the browser as the user of the runner program. The new exports `GUEST_BROWSER` and `CHROME_CHANNEL_PATH` give the two paths.

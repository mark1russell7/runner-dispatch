---
"@mark1russell7/runner-dispatch": patch
---

The template has the display and the fonts of the browser tests (`BROWSER_TEST_PACKAGES`). A job on a clone has no sudo, so `playwright install-deps chromium` finds each package that it needs.

# Repository guidelines

- Use Vietnamese in conversation and English for code, comments and documentation.
- Check `git status --short --branch` before editing. Preserve existing changes.
- Keep projects independent. Use plain Apps Script V8 JavaScript and keep sheet layouts in each project's `src/config.js`.
- Run `node --test` from the affected project or the repository root. Use fake services and synthetic fixtures outside `src/`.

## Safety

- Get explicit permission before pushing, deploying, changing triggers or writing to live Sheets or Gmail. Verify the target script and upload list first.
- Keep private values in Script Properties or ignored local files. Keep credentials and personal data out of Git, logs and tests.
- Validate destinations before writing. Preserve formulas, history and manual edits. Flush writes before releasing the script lock in `finally`.
- Isolate source failures. Retry only transient HTTP errors and verify uncertain writes before repeating them.

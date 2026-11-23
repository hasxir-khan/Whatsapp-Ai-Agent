// Never show a parser's raw message: V8 can include a slice of the input (keys,
// phone numbers, etc.). jsonc-parser supplies just the offset on the error path.
import fs from 'node:fs';
import { parse } from 'jsonc-parser';

export function readConfigJson(file, { optional = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (optional && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    const errors = [];
    parse(text, errors, { disallowComments: true, allowTrailingComma: false });
    const lines = text.slice(0, errors[0]?.offset ?? text.length).split(/\r\n|\r|\n/);
    throw Object.assign(
      new Error(
        `${file}: invalid JSON at line ${lines.length}, column ${lines.at(-1).length + 1}. Check for a missing value, double quotes or a trailing comma.`,
      ),
      { code: 'INVALID_CONFIG_JSON' },
    );
  }
}

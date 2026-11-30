#!/usr/bin/env node
import fs from 'node:fs';
import { readLibrary, ref, review } from '../src/playbooks/library.js';
const [op, ...args] = process.argv.slice(2);
const arg = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
try {
  const all = readLibrary();
  if (op === 'validate') {
    console.log(
      `${all.length} valid playbooks · ${all.filter((x) => x.book.status === 'approved').length} approved`,
    );
  } else if (op === 'review') {
    const target = arg('--item'),
      entries = all.filter((x) => !target || ref(x.book) === target);
    if (!entries.length) throw Error('Unknown item (use id@version).');
    for (const { file, book } of entries) {
      console.log(
        `\n${ref(book)} [${book.status}] · ${book.author} → ${book.reviewer || 'not reviewed'}\n${book.steps.join('\n')}\n${Object.values(book.guidance).join('\n')}\n${Object.values(book.wording).join('\n')}\nNever say: ${book.neverSay.join(' ')}\n[ ] industry fit  [ ] factual placeholders  [ ] three languages  [ ] consent and honest claims\nNotes: ${book.changelog.at(-1)}`,
      );
      if (arg('--decision')) {
        if (!target) throw Error('A decision must name one --item id@version.');
        const updated = review(book, arg('--decision'), arg('--reviewer'), arg('--notes'));
        fs.writeFileSync(file + '.tmp', JSON.stringify(updated, null, 2) + '\n', { flag: 'wx' });
        fs.renameSync(file + '.tmp', file);
        console.log(`Recorded: ${ref(updated)} [${updated.status}]`);
      }
    }
  } else throw Error('Use validate or review.');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}

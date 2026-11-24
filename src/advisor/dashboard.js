// Same services as the owner's chat commands. No general-purpose command
// execution over HTTP. A prepare button must carry the id from its own result.
import { featureOn } from '../services/profile.js';
import { advise, commands } from './advisor.js';
import { prepareAction, whyAction } from '../services/strategist.js';
import { active } from './history.js';
export async function dashboardRequest(body, now = new Date()) {
  if (!featureOn('advisor')) return { status: 404, error: 'advisor_off' };
  if (body?.op === 'prepare') {
    if (
      !Number.isSafeInteger(body.id) ||
      body.id < 1 ||
      !Number.isInteger(body.n) ||
      body.n < 1 ||
      body.n > 3
    )
      return { status: 400, error: 'invalid_draft' };
    const r = await prepareAction(body.n, { expectedId: body.id, now });
    return { status: r.ok ? 200 : 409, text: r.text, actions: [] };
  }
  if (body?.op !== 'ask' || typeof body.command !== 'string' || body.command.length > 640)
    return { status: 400, error: 'invalid_question' };
  const [cmd, ...args] = body.command.trim().replace(/^\./, '').split(/\s+/);
  if (cmd === 'why' && active() && /^[1-3]$/.test(args.join(' ')))
    return { status: 200, text: whyAction(Number(args[0])).text, actions: [] };
  if (!commands.has(cmd)) return { status: 400, error: 'advisor_commands_only' };
  const r = await advise({ cmd, args, now });
  if (!r || !featureOn('advisor')) return { status: 404, error: 'advisor_off' };
  return {
    status: 200,
    text: r.text,
    actions: r.actions.map(({ id, title }, i) => ({ id, n: i + 1, title })),
  };
}

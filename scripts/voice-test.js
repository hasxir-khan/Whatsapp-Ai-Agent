// Explicit operator diagnostic. No session, customer data, audio file or database writer.
import { pathToFileURL } from 'node:url';
import { config } from '../src/config/env.js';
import { allowedSpeech } from '../src/services/voicePolicy.js';
import { probeSpeech } from '../src/services/tts.js';
import { ttsReason } from '../src/services/ttsFailure.js';
const phrases = {
  en: 'Hello, can you hear me?',
  ur: 'سلام، کیا آپ مجھے سن سکتے ہیں؟',
  ar: 'مرحبا، هل تسمعني؟',
  hi: 'नमस्ते, क्या आप मुझे सुन सकते हैं?',
  ps: 'سلام، زما غږ اورئ؟',
  fr: 'Bonjour, vous m’entendez ?',
  es: 'Hola, ¿me oyes?',
};
export async function voiceTest({ probe = probeSpeech, print = console.log } = {}) {
  const languages = allowedSpeech(config.owner.profile?.business);
  if (!languages.length || !config.tts.providers.length) {
    print('FAIL: configure business.languages and TTS_PROVIDERS');
    return false;
  }
  let passed = true;
  for (const code of languages)
    for (const provider of new Set(config.tts.providers)) {
      const label = ['groq', 'edge'].includes(provider) ? provider : 'unknown';
      const phrase =
        phrases[code] ||
        new Intl.DateTimeFormat(code, { dateStyle: 'full', timeZone: 'UTC' }).format(Date.UTC(2025, 0, 1));
      try {
        await probe(provider, code, phrase);
        print(`${label} ${code}: PASS`);
      } catch (err) {
        passed = false;
        print(`${label} ${code}: FAIL (${ttsReason(err)})`);
      }
    }
  return passed;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  process.exitCode = (await voiceTest()) ? 0 : 1;

// Checks one valley's guide: node scripts/check-guide.mjs <region> <valley>
// Reads guides/<region>/<valley>.md and guides/<region>/facts/<valley>.md; writes nothing. Exits 1
// naming each fact the guide leaves out and each sentence over 25 words.
import { checkGuide } from '../src/guides/check.mjs';

process.exit(await checkGuide(process.argv[2], process.argv[3]));

// Checks the parts of a pass guide written so far against docs/pass-guide/: node scripts/check-pass.mjs <pass>
// Reads guides/passes/<pass>.md; writes nothing. Exits 1 naming each line that breaks a rule.
import { checkPass } from '../src/guides/passes.mjs';

process.exit(await checkPass(process.argv[2]));

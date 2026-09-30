import { sanitizeLexicalQuery } from './src/memory/memory-store-supabase';
import { config } from './src/config';

let pass = 0, fail = 0;
const t = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else      { fail++; console.log(`FAIL  ${name}  ${detail}`); }
};

const CAP = config.memory.lexicalQueryMaxChars;
console.log(`cap = ${CAP}\n`);

// 1. the real failure shape: a long paste
const paste = ('Discord Bot Timeout Recovery Spec. Overview: recovery should preserve a single ' +
  'coherent reply path when long-running agent runs exceed the live stream timeout. ').repeat(80);
const r1 = sanitizeLexicalQuery(paste, CAP);
t('long paste is bounded', r1.q.length <= CAP, `got ${r1.q.length}`);
t('long paste flagged truncated', r1.truncated === true);
t('truncates at a WORD boundary (no half-word tail)',
  !r1.q.endsWith(' ') && paste.includes(r1.q.split(' ').slice(-1)[0]),
  `tail="${r1.q.split(' ').slice(-1)[0]}"`);

// URL-encoded size is the thing that actually 414s
const enc = encodeURIComponent(r1.q).length;
t('URL-encoded stays well under limit', enc < 3000, `encoded=${enc}`);
console.log(`      raw ${paste.length} -> sent ${r1.q.length} -> encoded ${enc}`);

// 2. websearch OPERATORS must not leak through
const r2 = sanitizeLexicalQuery('- fix the "broken" thing\n- and (this) too', CAP);
t('leading-dash negation stripped', !/(^|\s)-/.test(r2.q), `got "${r2.q}"`);
t('quotes stripped', !r2.q.includes('"'), `got "${r2.q}"`);
t('parens stripped', !/[()]/.test(r2.q), `got "${r2.q}"`);
console.log(`      "${r2.q}"`);

// 3. mid-word hyphens PRESERVED (model ids must survive)
const r3 = sanitizeLexicalQuery('claude-sonnet-5 vs bumblebee/qwen-abliterated', CAP);
t('mid-word hyphen preserved', r3.q.includes('claude-sonnet-5'), `got "${r3.q}"`);

// 4. short queries untouched
const r4 = sanitizeLexicalQuery('litellm timeout', CAP);
t('short query passes through verbatim', r4.q === 'litellm timeout' && !r4.truncated, `got "${r4.q}"`);

// 5. degenerate inputs never throw / never send garbage
t('empty -> empty',       sanitizeLexicalQuery('', CAP).q === '');
t('whitespace -> empty',  sanitizeLexicalQuery('\n\n  \t ', CAP).q === '');
t('punctuation -> empty', sanitizeLexicalQuery('*** ((())) """', CAP).q === '');
t('null-safe',            sanitizeLexicalQuery(undefined as any, CAP).q === '');

// 6. newline collapse — each \n costs 3 bytes URL-encoded, pure waste
const r6 = sanitizeLexicalQuery('a\n\n\nb\t\tc', CAP);
t('whitespace collapsed', r6.q === 'a b c', `got "${r6.q}"`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

// Last line of defense before transcript text leaves this machine: when in
// doubt, redact. Every quantifier is anchored on a literal or bounded so that
// large inputs stay fast.

const MARK = '[redacted]';

// Vendor formats that are secrets wherever they appear.
const TOKEN_PATTERNS: RegExp[] = [
  /sk-(?:ant|proj|svcacct|admin)-[\w-]{4,}/g,
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))sk-[\w-]{16,}/g,
  /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|glpat-[\w-]{8,}/g,
  /xox[abeposr]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}/g,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  /AIza[\w-]{20,}|ya29\.[\w-]{8,}|GOCSPX-[\w-]{8,}/g,
  /(?<![A-Za-z0-9])(?:npm_|hf_|sbp_|sb_secret_|re_|gsk_|xai-|dop_v1_|shpat_)(?=[A-Za-z_-]{0,40}\d)[\w-]{16,}/g,
  /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, // raw private keys
  /SG\.[\w-]{16,}\.[\w-]{16,}/g,
  /(?:(?<![\w-])|(?<=\\[nrt]))eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g,
  /(?<=hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/)[\w/-]+/g,
];

// A value: quoted, quoted inside JSON-in-a-string (\"x\"), or a bare run.
const VALUE = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|${'`'}(?:\\.|[^${'`'}\\\n])*${'`'}|(\\+["'])[^\n]*?\3|["'${'`'}]?[^\s"'${'`'}]+`;

const KEYWORD =
  'password|passwd|passphrase|pwd|_pass(?![a-z])|secret|token|api[_ -]?key|access[_-]?key|private[_-]?key|' +
  'account[_-]?key|session[_-]?key|encryption[_-]?key|signing[_-]?key|auth[_-]?key|_auth(?![a-z])|' +
  'service[_-]?role|credentials?|cookie|connection[_-]?string|(?<![a-z])pw(?=[ \\t]*[:=])|(?<![a-z])pass(?=["\']?[ \\t]*[:=])';

// keyword (+ rest of the identifier), separator, value
const assignment = (keyword: string, flags: string) =>
  new RegExp(
    String.raw`((?:${keyword})([\w-]{0,60})(?:\\*["'${'`'}])?\]?\??[ \t]*(?:[*_~]{1,3}[ \t]*)?(?::[ \t]*(?:string|String|str|&str)(?:[ \t]*\|[ \t]*(?:null|undefined|None))?[ \t]*=|=>|={1,3}|!==?|:=|:|\?\?=?|\|\|=?|\|)(?:[*_~]{1,3}(?=[\s"'${'`'}]))?\s*(?:\[\s*(?=\\*["'${'`'}]))?)(${VALUE.replace('\\3', '\\4')})`,
    flags,
  );

const ASSIGNMENTS = [
  assignment(KEYWORD, 'gi'),
  // dbPass, smtpPass: case matters here, so that bypass and compass survive.
  assignment(String.raw`(?<=[a-z])Pass(?![a-z])(?=["']?[ \t]*[:=])`, 'g'),
];

const CLI_FLAG = new RegExp(
  String.raw`((?<![\w-])--?[\w-]{0,30}(?:password|passwd|token|secret|key)[ \t]+)((?!-)(?:${VALUE}))`,
  'gi',
);

// Secrets identified by their position: the first group is kept, the rest goes.
const POSITIONAL: RegExp[] = [
  // process.env.KEY || "fallback"
  new RegExp(
    String.raw`((?:${KEYWORD})[^\n]{0,80}?(?:\|\||\?\?)[ \t]*["'${'`'}])[^"'${'`'}\n]+`,
    'gi',
  ),
  // getenv("API_KEY", "default")
  new RegExp(
    String.raw`((?:getenv|environ\.get)\([ \t]*["'][\w-]{0,40}?(?:${KEYWORD})[\w-]{0,40}["'],[ \t]*["'])[^"'\n]+`,
    'gi',
  ),
  /(<[\w:-]{0,30}(?:password|passwd|secret|token|key)>)[^<\n]+(?=<\/)/gi,
  /((?:\s-u|--user)[ \t]+["']?[\w.@-]{1,60}:)[^\s"']+/g,
  /(\bsshpass[ \t]+-p[ \t]*)[^\s]+/g,
  // "password: several words" on a line of its own.
  /^([ \t]*[\w-]{0,30}(?:password|passphrase)[ \t]*[:=][ \t]+)[\w!@#$%^&*-]+(?: [\w!@#$%^&*-]+)+(?=[ \t]*$)/gim,
];

// "password: |" followed by more deeply indented lines.
const YAML_BLOCK = new RegExp(
  String.raw`^(([ \t]*)(?:- )?[\w.-]{0,30}?(?:${KEYWORD})[\w-]{0,30}[ \t]*:[ \t]*[|>][0-9+-]{0,3}[ \t]*\r?\n)(?:(?:[ \t]*\r?\n)*\2[ \t]+\S[^\n]*(?:\n|$))+`,
  'gim',
);

const TYPE = '(?:string|number|boolean|null|undefined|any|unknown)(?:\\[\\])?';
// Unquoted values that are plainly code rather than a secret.
const CODE_VALUE = [
  new RegExp(`^${TYPE}(?:\\|${TYPE})*$`),
  /^(?:true|false|None|nil|async|await|new|function)$/,
  /^(?:process\.env|import\.meta\.env|os\.environ|req|this|config|cfg|env|self)(?:\??\.[A-Za-z_]\w*)+$/,
  /^[A-Za-z_$]+(?:\.[A-Za-z_$]+)*\((?!\d)/,
  /^[[\](){}]*$/,
  /^[|>][0-9+-]{0,3}$/, // YAML block indicator; YAML_BLOCK masks what follows
];
const PLACEHOLDER = /^(?:\[redacted\][;,)}\]]*|\$\{[A-Za-z_]\w*\}|\$(?:[A-Z_][A-Z0-9_]*|[a-z_][A-Za-z_]*)|%\w+%|<[\w -]*>)?$/;

function maskValue(value: string): string {
  const quote = /^\\*["'`]/.exec(value)?.[0];
  if (quote && value.length >= quote.length * 2 && value.endsWith(quote)) {
    const inner = value.slice(quote.length, -quote.length);
    return PLACEHOLDER.test(inner) ? value : `${quote}${MARK}${quote}`;
  }
  const bare = value.replace(/[;,)}\]]+$/, '');
  if (PLACEHOLDER.test(value) || PLACEHOLDER.test(bare) || CODE_VALUE.some((re) => re.test(bare))) {
    return value;
  }
  return MARK;
}

function entropy(token: string): number {
  const counts = new Map<string, number>();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / token.length) * Math.log2(n / token.length);
  return bits;
}

function maskLongLiteral(token: string, offset: number, text: string): string {
  const assigned = /[=:][ \t]*(?:\\*["'`])?$/.test(text.slice(Math.max(0, offset - 8), offset));
  // Hex tops out at 4 bits per char, so entropy cannot catch it; position can.
  if (assigned && /^[0-9a-f]+$/i.test(token)) return MARK;
  if (entropy(token) <= 4) return token;
  const mixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9+]/.test(token);
  const solid = /\d/.test(token) && !/[-_/]/.test(token);
  return assigned || mixedCase || solid ? MARK : token;
}

export function redactSecrets(text: string): string {
  // Private keys first, including blocks whose END line was cut off.
  let out = text.replace(
    /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----END)[\s\S])*(?:-----END[A-Z ]{0,40}-----|$)/g,
    MARK,
  );
  // scheme://user:password@host, where the password may itself contain @ or /.
  out = out.replace(/(:\/\/)[^\s/"'<>]{1,300}@/g, `$1${MARK}@`);
  out = out.replace(/(:\/\/)[^\s/:@"'<>]{0,100}:[^\s"'<>@]{1,200}@/g, `$1${MARK}@`);
  for (const re of TOKEN_PATTERNS) out = out.replace(re, MARK);

  out = out.replace(
    /(authorization(?:\\*["'])?[ \t]*[:=][ \t]*(?:\\*["'])?)(Digest [^\n]+|(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?[^\s"',;\\]+)/gi,
    `$1${MARK}`,
  );
  out = out.replace(/\b(Bearer[ \t]+)([\w.~+/=-]{8,})/gi, (all, head: string, token: string) =>
    /[\d_~+/=]|\.(?=\w)/.test(token) ? `${head}${MARK}` : all,
  );
  out = out.replace(/(cookie[ \t]*:[ \t]*)(?=[^\n"'=]{1,200}=)[^\n"']+/gi, `$1${MARK}`);

  out = out.replace(YAML_BLOCK, (_all, head: string, indent: string) => `${head}${indent}  ${MARK}\n`);
  for (const re of POSITIONAL) out = out.replace(re, `$1${MARK}`);
  for (const re of ASSIGNMENTS) {
    out = out.replace(re, (all, head: string, suffix: string, value: string) => {
      // max_tokens: 4096 and friends are counts, not credentials.
      if (/token$/i.test(head.slice(0, head.toLowerCase().indexOf('token') + 5)) && /^s/i.test(suffix) && /^\d+\b/.test(value)) {
        return all;
      }
      return head + maskValue(value);
    });
  }
  out = out.replace(CLI_FLAG, (_all, head: string, value: string) => head + maskValue(value));
  out = out.replace(
    /\b((?:password|passwd|passphrase|secret|token|api key)(?: (?:for|to|of)(?: (?:the|a|an|our|my))? [\w.-]{1,30}){0,2} is:?[ \t]+)(?=\S{0,100}\d)\S{4,}/gi,
    `$1${MARK}`,
  );

  return out.replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, maskLongLiteral);
}

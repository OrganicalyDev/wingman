import { describe, expect, test } from 'vitest';
import { redactSecrets } from '../src/main/sessions/redact';

// Every value below is made up.
const gone = (input: string, ...secrets: string[]) => {
  const out = redactSecrets(input);
  for (const secret of secrets) expect(out).not.toContain(secret);
  expect(out).toContain('[redacted]');
  return out;
};

describe('pattern classes', () => {
  test('anthropic keys', () => {
    gone('use sk-ant-api03-Zx9_fakeFAKE-0123456789abcdefgh here', 'Zx9_fake', '0123456789');
    gone('literal\\nsk-ant-api03-Qw8fakefakefake0000', 'Qw8fake');
  });

  test('openai keys', () => {
    gone('OPENAI: sk-proj-abcDEF123456_fake-7890ghiJKL', 'abcDEF123456', '7890ghiJKL');
    gone('old style sk-abcdefghij1234567890ABCD', 'abcdefghij1234567890');
  });

  test('github tokens', () => {
    gone('git push with ghp_FAKEfake1234567890FAKEfake1234567890', 'FAKEfake1234');
    gone('github_pat_11AAAAAAA0fakefakefake_fakefake123', 'fakefakefake');
  });

  test('aws access key and secret pairs', () => {
    gone(
      'key AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'AKIAIOSFODNN7EXAMPLE',
      'wJalrXUtnFEMI',
      'bPxRfiCY',
    );
    gone('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'K7MDENG');
  });

  test('other vendor prefixes and JWTs', () => {
    gone('slack xoxb-1234567890-abcdefFAKE', 'abcdefFAKE');
    gone('google AIzaSyFAKEfakeFAKEfakeFAKEfake123456789', 'FAKEfakeFAKE');
    gone('stripe sk_live_FAKE51abcdefghijklmn', 'FAKE51abc');
    gone('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJlZmFrZQ', 'eyJzdWIi', 'c2lnbmF0');
  });

  test('authorization headers', () => {
    gone('Authorization: Bearer x.y.z', 'x.y.z');
    gone('curl -H "authorization: Basic dXNlcjpwYXNz" https://api.test', 'dXNlcjpwYXNz');
    gone('{"Authorization": "Bearer abc123def456"}', 'abc123def456');
    gone('sent Bearer 9f8e7d6c5b4a3210 to the api', '9f8e7d6c5b4a');
    gone('Cookie: sid=abc123; theme=dark', 'abc123');
  });

  test('password assignments, including unusual shapes', () => {
    gone('password=hunter2', 'hunter2');
    gone('DB_PASSWORD="correct horse battery"', 'correct horse', 'battery');
    gone('"password": "p@ss\\"word9"', 'p@ss', 'word9');
    gone('{\\"password\\": \\"hunter2\\"}', 'hunter2');
    gone('{\n  "client_secret":\n    "shh-1234"\n}', 'shh-1234');
    gone("env['API_KEY'] = 'abc-999'", 'abc-999');
    gone('PWD=ab,cd;ef&gh', 'ab,cd', 'ef&gh');
    gone('Server=db;User Id=sa;Password=Sup3r!Pw;', 'Sup3r!Pw');
    gone('if (password === "letmein") {', 'letmein');
    gone('mysql --password s3cretpw -h db', 's3cretpw');
    gone('the admin password is Tr0ub4dor&3 ok', 'Tr0ub4dor');
    gone('password: 1234', '1234');
    gone('GET /cb?access_token=zzz111&page=2', 'zzz111');
  });

  test('adversarial variants', () => {
    const cases = [
      'api_key => "zz9abc"',
      'const secret: string = "zz9abc";',
      'password: str = "zz9abc"',
      'apiKey ?? "zz9abc"',
      'const apiKey = process.env.KEY || "zz9abc";',
      'os.getenv("API_KEY", "zz9abc")',
      '<password>zz9abc</password>',
      '| password | zz9abc |',
      'curl -u admin:zz9abc https://x.test',
      'sshpass -p zz9abc ssh host',
      'pw: zz9abc',
      'PASSWORD=Secret(9zz9abc',
      'password: correct horse zz9abc',
      'password=$uperS3cret_zz9abc',
      'key 0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715zz9abc'.replace('zz9abc', 'b23b1d'),
    ];
    for (const input of cases) gone(input, 'zz9abc', 'b23b1d');
  });

  test('markdown emphasis around labels', () => {
    for (const input of [
      '**Password:** zzqq9x',
      '- **API Key:** zzqq9x',
      '**Token:** `zzqq9x`',
      '**Password**: zzqq9x',
    ]) gone(input, 'zzqq9x');
  });

  test('pass and camelCase *Pass keys', () => {
    for (const input of [
      "auth: { user: 'a@b.co', pass: 'zzqq9x' }",
      'pass: zzqq9x',
      'dbPass = "zzqq9x"',
      'smtpPass: "zzqq9x"',
    ]) gone(input, 'zzqq9x');
  });

  test('an earlier vendor mask does not shield the rest of the value', () => {
    gone('password=sk-abcdefghij1234567890!zzqq9x', 'zzqq9x');
    gone('password=AKIAIOSFODNN7EXAMPLE.zzqq9x', 'zzqq9x');
  });

  test('qualified prose and YAML block scalars', () => {
    gone('The password for staging is zzqq9x', 'zzqq9x');
    gone('the api key to the sandbox is: zzqq9x', 'zzqq9x');
    const yaml = gone('password: |\n  zzqq9x\n\n  qqzz8y\nuser: bob', 'zzqq9x', 'qqzz8y');
    expect(yaml).toContain('user: bob');
    gone('db:\r\n  - client_secret: >-\r\n      zzqq9x\r\n', 'zzqq9x');
  });

  test('connection string credentials', () => {
    const out = gone('postgres://admin:s3cr3t@db.internal:5432/app', 'admin', 's3cr3t');
    expect(out).toContain('db.internal');
    gone('mongodb+srv://bob:p@ss@cluster0.example.net/x', 'p@ss', 'bob:');
    gone('redis://:onlypass@localhost:6379', 'onlypass');
  });

  test('private key blocks, complete or cut off', () => {
    gone('-----BEGIN RSA PRIVATE KEY-----\nMIIfakeline1\nfakeline2\n-----END RSA PRIVATE KEY-----', 'MIIfake', 'fakeline2');
    gone('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaFAKE', 'b3BlbnNz');
  });

  test('high-entropy literals', () => {
    gone('const k = "Qm7xT2vLp9Rz4WnY8bHc3JdF6gKs1AeU5tZo0XiV"', 'Qm7xT2vLp9');
    gone('SALT=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', '9f86d081');
    gone('here it is Qm7xT2vLp9Rz4WnY8bHc3JdF6gKs1AeU5tZo0XiV', 'Qm7xT2vLp9');
    gone('seed: k3j9x2m7q4w8e1r5t6y0u9i3o7p2a4s8d6f1g5h', 'k3j9x2m7q4');
  });
});

test('ordinary prose and code identifiers survive', () => {
  const text = [
    'We discussed the billing refactor and the password reset flow for the next sprint.',
    'Bearer authentication is what the token budget review covered; the author: Jane.',
    'const getUserAuthenticationToken = async (userId: string) => fetchToken(userId);',
    'interface Creds { apiKey: string; password?: string; }',
    'const client = new Client({ apiKey: process.env.ANTHROPIC_API_KEY });',
    'const token = await getToken(); max_tokens: 4096, cacheReadInputTokens = 120',
    'See src/main/sessions/indexer.ts and docs/superpowers/specs/2026-12-29-meeting-assistant-design.md',
    'commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b fixed calculateMonthlyRecurringRevenueFromInvoices',
    'https://organicaly.example/blog/how-to-rank-for-organic-keywords-in-2026',
    'uuid 123e4567-e89b-12d3-a456-426614174000, task-list and risk-based-prioritisation-of-work',
    'bypass: enabled, compass: north, surpass = 3',
    'a one-key mute and a high-token budget; type Token = string | undefined;',
  ].join('\n');
  expect(redactSecrets(text)).toBe(text);
});

test('redacting twice changes nothing', () => {
  const once = redactSecrets(
    'password=hunter2 Authorization: Bearer abc123def456 postgres://u:p@h/d\n**Token:** `zz9`\npassword: |\n  zz9\nk = "[redacted]";',
  );
  expect(redactSecrets(once)).toBe(once);
});

test('pathological input stays fast', () => {
  const start = Date.now();
  for (const chunk of ['a', 'A1', 'token', 'password=', 'eyJ', '://', 'password: |\n', '  \n', 'pass', '**', 'password for ', 'sk-', '-----BEGIN PRIVATE KEY-----', '\\']) {
    redactSecrets(chunk.repeat(Math.ceil(64_000 / chunk.length)));
  }
  expect(Date.now() - start).toBeLessThan(3000);
});

const base = process.env.API_URL || 'https://kitaabbackend.onrender.com';

async function req(method, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json, headers: Object.fromEntries(res.headers) };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(ok ? 'PASS' : 'FAIL', name, detail || '');
}

const health = await req('GET', '/health');
check('health', health.status === 200 && health.json.ok === true, health.json);
check(
  'security header nosniff',
  String(health.headers?.['x-content-type-options'] || '').toLowerCase() === 'nosniff',
  health.headers?.['x-content-type-options']
);

const badLogin = await req('POST', '/api/auth/login', { name: 'nope', passcode: 'bad' });
check('login rejects bad creds', badLogin.status === 401, badLogin.status);

const noAuth = await req('GET', '/api/customers');
check('customers require auth', noAuth.status === 401, noAuth.status);

// Login with a known migrated jeweller is unknown passcode — skip success path
const leak =
  JSON.stringify(health.json).includes('5kkfU4Hv') ||
  JSON.stringify(badLogin.json).includes('password_hash');
check('no secret/hash leak', !leak, badLogin.json);

console.log('\nSummary:', results.filter((r) => r.ok).length, '/', results.length, 'passed');
process.exit(results.every((r) => r.ok) ? 0 : 1);

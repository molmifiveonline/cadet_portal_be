const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function loadModule(file, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(require.resolve(file), 'utf8'), {
    module,
    exports: module.exports,
    console,
    setImmediate,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected import: ${name}`);
      return dependencies[name];
    },
  }, { filename: file });
  return module.exports;
}

test('institute login works when bcrypt cannot generate its own OTP salt', async () => {
  const bcrypt = loadModule('bcryptjs', {
    crypto: {
      randomBytes() { throw new Error('bcrypt random source unavailable'); },
    },
  });
  await assert.rejects(bcrypt.hash('123456', 10), /Invalid string \/ salt: Not a string/);

  const institute = {
    id: 'test-institute',
    status: 'active',
    temp_expiry: new Date(Date.now() + 60_000),
  };
  let sentOtp;
  const { requestInstituteOtp, verifyInstituteOtp } = loadModule('../src/controllers/instituteOtpController', {
    'node:crypto': crypto,
    bcryptjs: bcrypt,
    jsonwebtoken: require('jsonwebtoken'),
    '../dao/instituteDao': {
      getInstituteByEmail: async () => institute,
      saveInstituteOtp: async (id, hash, expiresAt) => {
        assert.equal(id, institute.id);
        institute.otp = hash;
        institute.otp_expires_at = expiresAt;
      },
      clearInstituteOtp: async () => { institute.otp = null; },
    },
    '../services/emailService': {
      emailTemplates: { instituteOtpLogin: ({ otp }) => ({ subject: otp }) },
      sendEmail: async ({ subject }) => { sentOtp = subject; },
    },
    '../config/constants': {
      BCRYPT_SALT_ROUNDS: 10,
      INSTITUTE_OTP_EXPIRY_MINUTES: 10,
      JWT_SECRET: 'institute-otp-test-only',
      JWT_EXPIRE: '1h',
      ROLES: { INSTITUTE: 'Institute' },
    },
    '../dao/activityLogDao': { createLog: async () => {} },
  });

  const email = 'institute@example.invalid';
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await requestInstituteOtp({ body: { email }, ip: '127.0.0.1' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.match(sentOtp, /^\d{6}$/);
  assert.equal(bcrypt.getRounds(institute.otp), 10);

  await verifyInstituteOtp({ body: { email, otp: sentOtp }, ip: '127.0.0.1' }, res);
  assert.equal(res.body.success, true);
  assert.equal(res.body.user.id, institute.id);
  assert.equal(institute.otp, null);
});

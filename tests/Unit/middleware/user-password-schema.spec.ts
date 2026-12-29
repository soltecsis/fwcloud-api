import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { PgpHelper } from '../../../src/utils/pgp';
const shared = require('../../../src/middleware/joi_schemas/shared');
const user = require('../../../src/middleware/joi_schemas/user');

describe('FWCloud user passwords', () => {
  const change = (password: string) =>
    user.validate({ method: 'PUT', url: '/user/changepass', body: { password } });

  function safeError(password: string) {
    return (error: any) => {
      expect(error.fwcErr).to.equal(999999);
      expect(JSON.stringify(error)).not.to.include(password);
      return true;
    };
  }

  for (const [reason, password] of [
    ['too short', 'Abcde1!'],
    ['too long', 'Aa1!' + 'x'.repeat(61)],
    ['no uppercase', 'abcd123!'],
    ['no lowercase', 'ABCD123!'],
    ['no digit', 'Abcdefg!'],
    ['no symbol', 'Abcdefg1'],
    ['space only as symbol', 'Abcdef1 '],
    ['nonbreaking space only as symbol', 'Abcdef1\u00a0'],
  ]) {
    it(`rejects a password change with ${reason} without disclosing the value`, async () => {
      await rejects(change(password), safeError(password));
    });
  }

  it('accepts both length boundaries and supported punctuation and symbols', async () => {
    await change('Abcdef1_');
    await change('Aa1$' + 'x'.repeat(60));
    await change('Ab cd12£');
  });

  const account = { customer: 1, username: 'example', name: 'Example', enabled: 1, role: 1 };
  describe('encrypted account requests', () => {
    const pgp = new PgpHelper();
    before(async function () {
      this.timeout(10000);
      await pgp.init(2048);
    });

    for (const method of ['POST', 'PUT']) {
      it(`checks the decrypted password on ${method} /user`, async () => {
        const request = async (password: string) => ({
          method,
          url: '/user',
          session: { pgp: { private: pgp.privateKey, public: pgp.publicKey } },
          body: {
            ...account,
            ...(method === 'PUT' ? { user: 2 } : {}),
            password: await pgp.encrypt(password),
          },
        });
        await rejects(user.validate(await request('weakpass')), safeError('weakpass'));
        const invalid = await request('Valid123!');
        invalid.body.username = '!';
        await rejects(user.validate(invalid), safeError('Valid123!'));
        const valid = await request('Valid123!');
        await user.validate(valid);
        expect(valid.body.password).to.equal('Valid123!');
      });
    }
  });

  it('requires a password only on creation', async () => {
    await rejects(user.validate({ method: 'POST', url: '/user', body: account }));
    await user.validate({ method: 'PUT', url: '/user', body: { ...account, user: 2 } });
  });

  it('reports the missing user before the missing customer on updates', async () => {
    const body = { username: 'example', enabled: 1, role: 1 };
    await rejects(user.validate({ method: 'PUT', url: '/user', body }), (error: any) => {
      expect(error.details[0].path).to.deep.equal(['user']);
      return true;
    });
  });

  it('keeps legacy login credentials valid and sanitizes login failures', async () => {
    const login = (password: string) =>
      user.validate({
        method: 'POST',
        url: '/user/login',
        body: { customer: 1, username: 'example', password, publicKey: 'key' },
      });
    await login('legacy');
    await rejects(login('short'), safeError('short'));
  });

  it('keeps the SSH credential schema used by VPN operations unchanged', () => {
    expect(shared.linux_pass.validate('ab').error).to.equal(undefined);
  });
});

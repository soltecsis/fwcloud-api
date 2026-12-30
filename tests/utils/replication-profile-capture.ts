import request = require('supertest');
import type { Application } from '../../src/Application';
import { expect } from '../mocha/global-setup';

/** Existing profile round-trip tests need a saved template after reviewing the preview. */
export async function captureAndConfirmProfile(
  app: Application,
  url: string,
  cookie: string[],
  payload: object,
) {
  const preview = await request(app.express)
    .post(url)
    .set('Cookie', cookie)
    .send(payload)
    .expect(200);
  const { captureId, warnings, errors } = preview.body.data;
  expect(errors).to.deep.eq([]);
  const saved = await request(app.express)
    .post(`${url}/confirm`)
    .set('Cookie', cookie)
    .send({ captureId, acceptWarnings: true })
    .expect(201);
  expect(saved.body.data.warnings).to.deep.eq(warnings);
  return saved;
}

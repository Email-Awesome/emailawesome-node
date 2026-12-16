import { describe, expect, inject, it } from 'vitest';
import { EmailAwesome } from '../../src/index.js';
import { SKIP_MESSAGE } from './harness.js';

const prismUrl = inject('prismUrl');

describe.skipIf(prismUrl === '')('lists contract (Prism)', () => {
  const client = () => new EmailAwesome({ apiKey: 'ea_contract_test', baseUrl: prismUrl });

  it('createCsvList: upload succeeds and parses into a ValidationList', async () => {
    const out = await client().lists.upload({
      file: new Blob(['email\njane@example.com\n'], { type: 'text/csv' }),
      filename: 'emails.csv',
      contactListId: 'c-1',
    });
    expect(typeof out).toBe('object');
    expect(typeof out.id).toBe('string');
    expect(typeof out.raw).toBe('object');
  });

  it('getValidationList: get succeeds and parses into ValidationListDetails', async () => {
    const out = await client().lists.get('some-list-id');
    expect(typeof out.id).toBe('string');
    expect(typeof out.status).toBe('string');
    expect(typeof out.emailMetrics).toBe('object');
    expect(typeof out.validationEmailMetrics.total).toBe('number');
  });

  it('createValidationListExport: exportLink succeeds and returns a ListExport', async () => {
    const out = await client().lists.exportLink('some-list-id', {
      statuses: ['VALID', 'CATCH_ALL'],
    });
    expect(typeof out.id).toBe('string');
    expect(typeof out.downloadLink).toBe('string');
    expect(typeof out.raw).toBe('object');
    expect(out.raw['download_link']).toBe(out.downloadLink);
  });
});

describe.skipIf(prismUrl !== '')('lists contract (skipped)', () => {
  it.skip(SKIP_MESSAGE, () => {});
});

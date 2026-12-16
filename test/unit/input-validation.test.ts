/**
 * Local input validation parity, FR-005, data-model "Inputs" and
 * "Local input errors". Every rejection is a BadRequestError (httpStatus 400), sends no HTTP request
 * and has outcomeUnknown false. Message text is not asserted (D11 pending). The missing or
 * unreadable upload path is excluded until D5 is decided.
 */
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BadRequestError, EmailAwesome } from '../../src/index.js';
import { API_KEY, fakeFetch, json } from '../helpers/fake-fetch.js';

const validationWire = {
  id: 'v-1',
  status: 'PENDING',
  email_address: 'jane@example.com',
  email_address_status: 'PENDING',
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};
const bulkWire = { accepted_validations: [validationWire], rejected_validations: [] };
const listWire = {
  id: 'l-1',
  name: 'a.csv',
  status: 'PENDING',
  total_emails: 1,
  creation_date: '2026-11-01T10:00:00Z',
  last_modification_date: '2026-11-01T10:00:01Z',
};
const realtimeWire = { email_address: 'jane@example.com', status: 'VALID' };

function make(step = json(201, validationWire)) {
  const f = fakeFetch(step);
  const client = new EmailAwesome({ apiKey: API_KEY, fetch: f.fetch, sleep: async () => {} });
  return { client, calls: f.calls };
}

async function expectLocalReject(
  run: () => Promise<unknown>,
  calls: readonly unknown[],
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(BadRequestError);
  expect((caught as BadRequestError).httpStatus).toBe(400);
  expect((caught as { outcomeUnknown?: boolean }).outcomeUnknown ?? false).toBe(false);
  expect(calls).toHaveLength(0);
}

const URL_OK = 'https://hooks.example.com/cb';

describe('callback method is case-insensitive (item 1)', () => {
  for (const m of ['post', 'Post', 'pOsT']) {
    it(`create accepts ${m} and sends POST`, async () => {
      const { client, calls } = make();
      await client.validations.create({
        email: 'jane@example.com',
        callback: { url: URL_OK, method: m as never },
      });
      expect(calls).toHaveLength(1);
      const body = JSON.parse(calls[0]?.init.body as string) as {
        results_callback: { method: string };
      };
      expect(body.results_callback.method).toBe('POST');
    });
    it(`createBulk accepts ${m} and sends POST`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await client.validations.createBulk({
        emails: ['jane@example.com'],
        callback: { url: URL_OK, method: m as never },
      });
      expect(calls).toHaveLength(1);
      const body = JSON.parse(calls[0]?.init.body as string) as {
        results_callback: { method: string };
      };
      expect(body.results_callback.method).toBe('POST');
    });
  }
});

describe('callback url must be present and not blank (item 2)', () => {
  const urls: [string, unknown][] = [
    ['missing', undefined],
    ['empty', ''],
    ['spaces', '   '],
    ['NBSP', ' '],
    ['ideographic space', '　'],
    ['tab/newline', '\t\n'],
  ];
  for (const [label, url] of urls) {
    it(`create rejects a ${label} url`, async () => {
      const { client, calls } = make();
      await expectLocalReject(
        () =>
          client.validations.create({
            email: 'jane@example.com',
            callback: { url } as never,
          }),
        calls,
      );
    });
    it(`createBulk rejects a ${label} url`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await expectLocalReject(
        () =>
          client.validations.createBulk({
            emails: ['jane@example.com'],
            callback: { url } as never,
          }),
        calls,
      );
    });
  }
});

describe('createBulk emails must be an array (item 3)', () => {
  const bad: [string, unknown][] = [
    ['a string', 'jane@example.com'],
    ['an object', { length: 1, 0: 'jane@example.com' }],
    ['a plain object', {}],
  ];
  for (const [label, emails] of bad) {
    it(`rejects emails given as ${label}`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await expectLocalReject(
        () => client.validations.createBulk({ emails, callback: { url: URL_OK } } as never),
        calls,
      );
    });
  }
});

describe('realtime blank email (item 5)', () => {
  const blanks: [string, string][] = [
    ['empty', ''],
    ['space', ' '],
    ['NBSP U+00A0', ' '],
    ['ideographic space U+3000', '　'],
    ['NEL U+0085', '\u0085'],
    ['em space U+2003', ' '],
    ['line separator U+2028', ' '],
    ['mixed', ' \t 　\r\n'],
  ];
  for (const [label, email] of blanks) {
    it(`rejects ${label}`, async () => {
      const { client, calls } = make(json(200, realtimeWire));
      await expectLocalReject(() => client.realtime.validate(email), calls);
    });
  }

  const notBlank: [string, string][] = [
    ['U+001C', '\u001C'],
    ['U+001F', '\u001F'],
    ['U+200B', '​'],
    ['U+FEFF', '﻿'],
  ];
  for (const [label, email] of notBlank) {
    it(`does not treat ${label} as blank`, async () => {
      const { client, calls } = make(json(200, realtimeWire));
      await client.realtime.validate(email);
      expect(calls).toHaveLength(1);
    });
  }

  it('create applies the same rule (U+001C is not blank, U+3000 is)', async () => {
    const ok = make();
    await ok.client.validations.create({ email: '\u001C', callback: { url: URL_OK } });
    expect(ok.calls).toHaveLength(1);
    const bad = make();
    await expectLocalReject(
      () => bad.client.validations.create({ email: '　', callback: { url: URL_OK } }),
      bad.calls,
    );
  });
});

describe('list id path safety (item 6)', () => {
  const ids = ['', '.', '..'];
  for (const id of ids) {
    const label = JSON.stringify(id);
    it(`lists.get rejects ${label}`, async () => {
      const { client, calls } = make(json(200, listWire));
      await expectLocalReject(() => client.lists.get(id), calls);
    });
    it(`lists.exportLink rejects ${label}`, async () => {
      const { client, calls } = make(
        json(201, { id: 'e-1', download_link: 'https://x.example/f' }),
      );
      await expectLocalReject(() => client.lists.exportLink(id), calls);
    });
    it(`lists.download rejects ${label}`, async () => {
      const { client, calls } = make(
        json(201, { id: 'e-1', download_link: 'https://x.example/f' }),
      );
      await expectLocalReject(
        () => client.lists.download(id, new WritableStream<Uint8Array>()),
        calls,
      );
    });
  }
  it('lists.get still accepts an ordinary id', async () => {
    const { client, calls } = make(json(200, listWire));
    await client.lists.get('l-1');
    expect(calls).toHaveLength(1);
  });
});

describe('CR or LF in multipart field values (item 7)', () => {
  const bad = ['abc\r\nX-Injected: 1', 'abc\ndef', 'abc\rdef', '\n'];
  for (const value of bad) {
    it(`upload rejects contact_list_id ${JSON.stringify(value)}`, async () => {
      const { client, calls } = make(json(201, listWire));
      await expectLocalReject(
        () =>
          client.lists.upload({
            file: Readable.from([Buffer.from('email\njane@example.com\n')]),
            filename: 'a.csv',
            contactListId: value,
          }),
        calls,
      );
    });
  }
  it('upload still accepts a clean contact_list_id', async () => {
    const { client, calls } = make(json(201, listWire));
    await client.lists.upload({
      file: new Blob(['email\n']),
      filename: 'a.csv',
      contactListId: 'cl-1',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('multipart filename escaping, WHATWG form encoding (D8)', () => {
  async function sentBody(filename: string): Promise<string> {
    const { client, calls } = make(json(201, listWire));
    await client.lists.upload({ file: new Blob(['email\n']), filename });
    return new Response(calls[0]?.init.body as ReadableStream<Uint8Array>).text();
  }
  it('percent-escapes quote, CR and LF', async () => {
    const body = await sentBody('a"b\r\nc.csv');
    expect(body).toContain('filename="a%22b%0D%0Ac.csv"');
  });
  it('leaves a backslash unchanged', async () => {
    const body = await sentBody('a\\b.csv');
    expect(body).toContain('filename="a\\b.csv"');
  });
  it('leaves a plain name unchanged', async () => {
    const body = await sentBody('plain.csv');
    expect(body).toContain('filename="plain.csv"');
  });
});

describe('parity top-up: contact_list_id CR/LF on createBulk', () => {
  const bad = ['abc\r\nX-Injected: 1', 'abc\ndef', 'abc\rdef', '\n'];
  for (const value of bad) {
    it(`createBulk rejects contact_list_id ${JSON.stringify(value)}`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await expectLocalReject(
        () =>
          client.validations.createBulk({
            emails: ['jane@example.com'],
            callback: { url: URL_OK },
            contactListId: value,
          }),
        calls,
      );
    });
  }
});

describe('parity top-up: callback url blank set', () => {
  const blanks: [string, string][] = [
    ['NEL U+0085', '\u0085'],
    ['em space U+2003', '\u2003'],
    ['line separator U+2028', '\u2028'],
  ];
  for (const [label, url] of blanks) {
    it(`create rejects a ${label} url`, async () => {
      const { client, calls } = make();
      await expectLocalReject(
        () => client.validations.create({ email: 'jane@example.com', callback: { url } }),
        calls,
      );
    });
    it(`createBulk rejects a ${label} url`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await expectLocalReject(
        () => client.validations.createBulk({ emails: ['jane@example.com'], callback: { url } }),
        calls,
      );
    });
  }
  const notBlank: [string, string][] = [
    ['U+001C', '\u001C'],
    ['U+200B', '\u200B'],
    ['U+FEFF', '\uFEFF'],
  ];
  for (const [label, url] of notBlank) {
    it(`create does not treat a ${label} url as blank`, async () => {
      const { client, calls } = make();
      await client.validations.create({ email: 'jane@example.com', callback: { url } });
      expect(calls).toHaveLength(1);
    });
    it(`createBulk does not treat a ${label} url as blank`, async () => {
      const { client, calls } = make(json(201, bulkWire));
      await client.validations.createBulk({ emails: ['jane@example.com'], callback: { url } });
      expect(calls).toHaveLength(1);
    });
  }
});

describe('parity top-up: filename percent is left unchanged (D8)', () => {
  async function sentBody(filename: string): Promise<string> {
    const { client, calls } = make(json(201, listWire));
    await client.lists.upload({ file: new Blob(['email\n']), filename });
    return new Response(calls[0]?.init.body as ReadableStream<Uint8Array>).text();
  }
  it('keeps 100%.csv as is', async () => {
    expect(await sentBody('100%.csv')).toContain('filename="100%.csv"');
  });
  it('does not double-encode a%22b.csv', async () => {
    const body = await sentBody('a%22b.csv');
    expect(body).toContain('filename="a%22b.csv"');
    expect(body).not.toContain('%2522');
  });
});

describe('parity top-up: validations.get path id safety', () => {
  for (const id of ['', '.', '..']) {
    it(`validations.get rejects ${JSON.stringify(id)}`, async () => {
      const { client, calls } = make(json(200, validationWire));
      await expectLocalReject(() => client.validations.get(id), calls);
    });
  }
});
